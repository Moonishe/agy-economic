import fs from "node:fs";
import path from "node:path";
import {
	isInvokedDirectly,
	readJsonSafe,
	readTailText,
	resolvePluginDataDir,
	sanitizeId,
	withLockSync,
	writeJsonAtomic,
} from "../src/common.mjs";
import { formatScratchpadAnchor, getScratchpad } from "../src/scratchpad.mjs";
import { closeTurnCheckpoint, ensureTurnCheckpoint } from "../src/snapshots.mjs";

const EMPTY_JSON = "{}\n";
const ALLOW_JSON = '{"decision":"allow"}\n';
const TAIL_BYTES = 131072; // 128 KiB (matches agy-turbo context-guard)
const MAX_STATE_ENTRIES = 60;
const HOOK_OP_TIMEOUT_MS = 12_000; // Fits strictly inside hooks.json 15s timeout
const CODE_EXT_RX = /\.(?:[cm]?[jt]sx?|py|rs|go|java|kt|cs|cpp|c|h|hpp|rb|php|svelte|vue|sh|ps1)$/i;
const VERIFY_TOOL_NAMES = new Set([
	"run_command",
	"mcp_agy-turbo_repl_run_quiet",
	"mcp_agy-fast_fast_run_checks",
	"mcp_agy-turbo_repl_execute",
]);

function envBool(name, fallback = false) {
	const raw = (process.env[name] || "").trim().toLowerCase();
	if (!raw) return fallback;
	if (["1", "true", "yes", "on"].includes(raw)) return true;
	if (["0", "false", "no", "off"].includes(raw)) return false;
	return fallback;
}

function findNearestGitRoot(targetPath, stopAtRoot) {
	const normStop = path.resolve(stopAtRoot).toLowerCase();
	let cur = path.dirname(path.resolve(targetPath));
	while (true) {
		try {
			if (fs.existsSync(path.join(cur, ".git"))) return cur;
		} catch {
			// Ignore stat errors while walking up
		}
		const normCur = cur.toLowerCase();
		if (normCur === normStop) break;
		const parent = path.dirname(cur);
		if (parent === cur || !parent.toLowerCase().startsWith(normStop)) break;
		cur = parent;
	}
	return path.resolve(stopAtRoot);
}

function resolveWorkspace(payload) {
	const args = payload?.toolCall?.args || {};
	const argCwd = typeof args.cwd === "string" && args.cwd.trim() ? args.cwd.trim() : typeof args.Cwd === "string" && args.Cwd.trim() ? args.Cwd.trim() : "";
	if (argCwd) return argCwd;
	const targetPath = typeof args.Path === "string" && args.Path.trim() ? args.Path.trim() : typeof args.TargetFile === "string" && args.TargetFile.trim() ? args.TargetFile.trim() : "";
	if (targetPath && Array.isArray(payload?.workspacePaths)) {
		const normTarget = path.resolve(targetPath).toLowerCase();
		const matchWs = payload.workspacePaths.find((w) => {
			if (typeof w !== "string" || !w.trim()) return false;
			const rw = path.resolve(w).toLowerCase();
			return normTarget === rw || normTarget.startsWith(rw + path.sep);
		});
		if (matchWs) return findNearestGitRoot(targetPath, matchWs.trim());
		// Explicit target path outside all workspaces (e.g. brain artifacts / scratch) must NOT stall snapshotting workspacePaths[0]
		return null;
	}
	if (Array.isArray(payload?.workspacePaths) && typeof payload.workspacePaths[0] === "string" && payload.workspacePaths[0].trim()) {
		return payload.workspacePaths[0].trim();
	}
	if (typeof payload?.cwd === "string" && payload.cwd.trim()) {
		return payload.cwd.trim();
	}
	return null;
}

function getTrackedRootsFile(convId, dataDir) {
	return path.join(resolvePluginDataDir(dataDir), "open-roots", `${sanitizeId(convId, "default")}.json`);
}

function recordTrackedRoot(convId, workspace, dataDir) {
	const file = getTrackedRootsFile(convId, dataDir);
	const lock = `${file}.lock`;
	const resolved = path.resolve(workspace);
	try {
		withLockSync(lock, () => {
			const raw = readJsonSafe(file, []);
			const cur = Array.isArray(raw) ? raw : [];
			if (!cur.includes(resolved)) {
				writeJsonAtomic(file, [...cur, resolved]);
			}
		}, { timeoutMs: 500, staleMs: 10_000 });
	} catch {
		const raw = readJsonSafe(file, []);
		const cur = Array.isArray(raw) ? raw : [];
		if (!cur.includes(resolved)) writeJsonAtomic(file, [...cur, resolved]);
	}
}

function getTrackedRoots(convId, fallbackWorkspace, dataDir) {
	const file = getTrackedRootsFile(convId, dataDir);
	const raw = readJsonSafe(file, []);
	const cur = Array.isArray(raw) ? raw : [];
	const roots = new Set(cur.filter((r) => typeof r === "string" && r.trim()));
	if (fallbackWorkspace) roots.add(path.resolve(fallbackWorkspace));
	return [...roots];
}

function removeTrackedRoots(convId, closedRoots, dataDir) {
	if (!closedRoots.length) return;
	const file = getTrackedRootsFile(convId, dataDir);
	const lock = `${file}.lock`;
	const closedSet = new Set(closedRoots.map((r) => path.resolve(r)));
	const update = () => {
		const raw = readJsonSafe(file, []);
		const cur = Array.isArray(raw) ? raw : [];
		const remaining = cur.filter((r) => typeof r === "string" && !closedSet.has(path.resolve(r)));
		if (remaining.length === 0) {
			try {
				fs.unlinkSync(file);
			} catch {
				// Ignore cleanup failure
			}
		} else if (remaining.length !== cur.length) {
			writeJsonAtomic(file, remaining);
		}
	};
	try {
		withLockSync(lock, update, { timeoutMs: 500, staleMs: 10_000 });
	} catch {
		update();
	}
}

function normalizeModel(name) {
	if (typeof name !== "string") return "";
	const s = name.trim().toLowerCase().replace(/^models\//, "");
	return !s || s === "auto" ? "" : s.replace(/[()\s_]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");
}

function extractStructuredToolNames(obj) {
	const names = [];
	if (!obj || typeof obj !== "object") return names;
	if (Array.isArray(obj.tool_calls)) {
		for (const tc of obj.tool_calls) {
			const n = tc?.name || tc?.tool_name || tc?.toolName;
			if (typeof n === "string") names.push(n);
		}
	}
	if (obj.tool_call && typeof obj.tool_call === "object") {
		const n = obj.tool_call.name || obj.tool_call.tool_name || obj.tool_call.toolName;
		if (typeof n === "string") names.push(n);
	}
	const typeUpper = typeof obj.type === "string" ? obj.type.toUpperCase() : "";
	if (typeUpper === "TOOL_CALL" || typeUpper === "TOOL_RESULT" || typeUpper === "FUNCTION_CALL") {
		const n = obj.name || obj.tool_name || obj.toolName;
		if (typeof n === "string") names.push(n);
	}
	return names;
}

function parseTranscriptTail(transcriptPath) {
	const tail = readTailText(transcriptPath, TAIL_BYTES);
	if (!tail) return { latest: null, sawVerifyRecent: false };
	const lines = tail.split(/\r?\n/);
	let latest = null;
	let sawVerifyRecent = false;
	let crossedUserBoundary = false;
	let plannerSeen = 0;

	for (let i = lines.length - 1; i >= 0; i -= 1) {
		const line = lines[i].trim();
		if (!line.startsWith("{")) continue;
		let obj;
		try {
			obj = JSON.parse(line);
		} catch {
			continue;
		}
		// Stop scanning for verify tools once we cross a user message boundary
		const typeUpper = typeof obj?.type === "string" ? obj.type.toUpperCase() : "";
		if (typeUpper === "USER_INPUT" || (typeof obj?.role === "string" && obj.role.toLowerCase() === "user")) {
			crossedUserBoundary = true;
			if (latest) break;
			continue;
		}

		if (!crossedUserBoundary && !sawVerifyRecent) {
			for (const name of extractStructuredToolNames(obj)) {
				if (VERIFY_TOOL_NAMES.has(name)) {
					sawVerifyRecent = true;
					break;
				}
			}
		}

		if (
			obj?.type === "PLANNER_RESPONSE" &&
			typeof obj.input_tokens === "number" &&
			typeof obj.cache_read_tokens === "number"
		) {
			plannerSeen += 1;
			if (!latest) {
				const totalCtx = Math.max(0, obj.input_tokens) + Math.max(0, obj.cache_read_tokens);
				const cachePct = totalCtx > 0 ? Math.round((Math.max(0, obj.cache_read_tokens) * 100) / totalCtx) : 0;
				latest = {
					totalCtx,
					cachePct,
					cacheReadTokens: Math.max(0, obj.cache_read_tokens),
					model: normalizeModel(obj.model || ""),
					stepIndex: obj.step_index ?? "",
					createdMs: typeof obj.created_at === "string" ? Date.parse(obj.created_at) || 0 : 0,
				};
			}
			// Keep scanning back up to 3 planner turns for recent structured verify tool calls
			if (plannerSeen >= 3 && (sawVerifyRecent || latest)) break;
		}
	}
	return { latest, sawVerifyRecent };
}

function pruneStateMap(state) {
	const entries = Object.entries(state);
	if (entries.length <= MAX_STATE_ENTRIES) return state;
	entries.sort((a, b) => (Number(b[1]?.updatedAt) || 0) - (Number(a[1]?.updatedAt) || 0));
	return Object.fromEntries(entries.slice(0, MAX_STATE_ENTRIES));
}

function handlePreToolUse(payload, { dataDir } = {}) {
	if (!envBool("AGYDIETION_SNAPSHOTS", true)) {
		return { decision: "allow" };
	}
	const workspace = resolveWorkspace(payload);
	const convId = payload?.conversationId || "default";
	const toolName = payload?.toolCall?.name || "mutation";
	if (!workspace) return { decision: "allow" };

	try {
		ensureTurnCheckpoint(workspace, convId, {
			label: `${toolName} step ${payload?.stepIdx ?? ""}`.trim(),
			dataDir,
			timeoutMs: HOOK_OP_TIMEOUT_MS,
		});
		recordTrackedRoot(convId, workspace, dataDir);
		return { decision: "allow" };
	} catch (err) {
		const reason = `[agydietion] snapshot unavailable: ${err?.message || String(err)}`;
		if (envBool("AGYDIETION_SNAPSHOT_STRICT", false)) {
			return { decision: "ask", reason };
		}
		process.stderr.write(`${reason}\n`);
		return { decision: "allow" };
	}
}

function handlePreInvocation(payload, { dataDir } = {}) {
	const wantMeter = envBool("AGYDIETION_METER", false);
	const wantRehydrate = envBool("AGYDIETION_REHYDRATE", true);
	if (!wantMeter && !wantRehydrate) return {};

	const transcriptPath = typeof payload?.transcriptPath === "string" ? payload.transcriptPath.trim() : "";
	if (!transcriptPath) return {};

	const { latest } = parseTranscriptTail(transcriptPath);
	if (!latest || latest.totalCtx <= 0) return {};

	// Unified conversation identity for both meter state and scratchpad
	const rawConvId =
		typeof payload?.conversationId === "string" && payload.conversationId.trim()
			? payload.conversationId.trim()
			: transcriptPath;
	const convKey = sanitizeId(rawConvId, "default");

	const dataRoot = resolvePluginDataDir(dataDir);
	const stateFile = path.join(dataRoot, "meter-state.json");
	const stateLock = path.join(dataRoot, "meter-state.lock");

	let userMarkdown = "";
	let modelNote = "";

	const updateState = () => {
		const state = readJsonSafe(stateFile, {}) || {};
		const prev = state[convKey] || {};

		const prevCtx = Number(prev.totalCtx) || 0;
		const prevModel = typeof prev.model === "string" ? prev.model : "";
		const sameKnownModel = Boolean(prevModel && latest.model && prevModel === latest.model);
		const probableCompaction =
			sameKnownModel &&
			prevCtx > 0 &&
			prevCtx - latest.totalCtx >= 5_000 &&
			(prevCtx - latest.totalCtx) / prevCtx >= 0.25;

		const t0 = Number(prev.t0) || latest.createdMs || Date.now();
		const elapsedMin = ((Date.now() - t0) / 60_000).toFixed(1);

		const lastMeterCtx = Number(prev.lastMeterCtx) || 0;
		const lastMeterCache = Number.isFinite(Number(prev.lastMeterCache)) ? Number(prev.lastMeterCache) : -1;
		const meterDelta =
			Math.abs(latest.totalCtx - lastMeterCtx) >= 15_000 ||
			Math.abs(latest.cachePct - lastMeterCache) >= 5;

		if (wantMeter && meterDelta) {
			const ctxK = `${Math.round(latest.totalCtx / 1000)}K`;
			userMarkdown = `🥗 agydietion · inv ${payload?.invocationNum ?? "?"} · ctx ${ctxK} · cache ${latest.cachePct}% · ${elapsedMin}m`;
		}

		if (probableCompaction && wantRehydrate) {
			const pad = getScratchpad(rawConvId, { dataDir });
			modelNote = formatScratchpadAnchor(pad);
		}

		const nextEntry = {
			t0,
			totalCtx: latest.totalCtx,
			cachePct: latest.cachePct,
			model: latest.model || prevModel,
			lastMeterCtx: userMarkdown ? latest.totalCtx : lastMeterCtx,
			lastMeterCache: userMarkdown ? latest.cachePct : lastMeterCache,
			updatedAt: Date.now(),
		};

		const changed =
			prev.totalCtx !== nextEntry.totalCtx ||
			prev.cachePct !== nextEntry.cachePct ||
			prev.model !== nextEntry.model ||
			prev.lastMeterCtx !== nextEntry.lastMeterCtx ||
			prev.lastMeterCache !== nextEntry.lastMeterCache;

		if (changed) {
			state[convKey] = nextEntry;
			writeJsonAtomic(stateFile, pruneStateMap(state));
		}
	};

	try {
		withLockSync(stateLock, updateState, { timeoutMs: 500, staleMs: 15_000 });
	} catch (err) {
		process.stderr.write(`[agydietion] pre-invocation state skipped: ${err?.message || String(err)}\n`);
	}

	if (!userMarkdown && !modelNote) return {};
	return {
		injectSteps: [
			{
				systemMessage: {
					systemMessage: modelNote,
					...(userMarkdown ? { metadata: { user_markdown: userMarkdown } } : {}),
				},
			},
		],
	};
}

function handleStop(payload, { dataDir } = {}) {
	if (payload?.fullyIdle === false) {
		return {};
	}

	const workspace = resolveWorkspace(payload);
	const convId = payload?.conversationId || "default";
	let closedNow = false;
	let changedFiles = [];

	if (envBool("AGYDIETION_SNAPSHOTS", true)) {
		const roots = getTrackedRoots(convId, workspace, dataDir);
		const deadline = Date.now() + HOOK_OP_TIMEOUT_MS;
		const closedRoots = [];
		for (const root of roots) {
			const remainingMs = deadline - Date.now();
			if (remainingMs < 500) break;
			try {
				const res = closeTurnCheckpoint(root, convId, { dataDir, timeoutMs: remainingMs });
				closedRoots.push(root);
				if (res?.closed) {
					closedNow = true;
					if (res?.entry?.changedFiles) changedFiles.push(...res.entry.changedFiles);
				}
			} catch (err) {
				process.stderr.write(`[agydietion] stop snapshot close failed (${root}): ${err?.message || String(err)}\n`);
			}
		}
		removeTrackedRoots(convId, closedRoots, dataDir);
	}

	// Optional bounded self-verification nudge (only if THIS turn actually closed a snapshot with code changes)
	if (
		closedNow &&
		envBool("AGYDIETION_VERIFY", false) &&
		payload?.continuationActive !== true &&
		payload?.terminationReason === "NO_TOOL_CALL"
	) {
		const touchedCode = changedFiles.filter((f) => CODE_EXT_RX.test(f.path));
		if (touchedCode.length > 0) {
			const transcriptPath = typeof payload?.transcriptPath === "string" ? payload.transcriptPath.trim() : "";
			const { sawVerifyRecent } = transcriptPath ? parseTranscriptTail(transcriptPath) : { sawVerifyRecent: false };
			if (!sawVerifyRecent) {
				return {
					decision: "continue",
					reason: `[agydietion] ${touchedCode.length} code file(s) changed (${touchedCode.slice(0, 4).map((f) => f.path).join(", ")}) with no recent test/check observed. Run a quick verification before finishing.`,
				};
			}
		}
	}

	return {};
}

export function dispatchHook(payload, { dataDir } = {}) {
	if (!payload || typeof payload !== "object") return {};
	switch (payload.hookEventName) {
		case "PreToolUse":
			return handlePreToolUse(payload, { dataDir });
		case "PreInvocation":
			return handlePreInvocation(payload, { dataDir });
		case "Stop":
			return handleStop(payload, { dataDir });
		default:
			return {};
	}
}

function fallbackForEvent(eventHint, err) {
	if (eventHint === "PreToolUse") {
		if (err && envBool("AGYDIETION_SNAPSHOT_STRICT", false)) {
			return `${JSON.stringify({ decision: "ask", reason: `[agydietion] hook error: ${err.message}` })}\n`;
		}
		return ALLOW_JSON;
	}
	return EMPTY_JSON;
}

async function main() {
	const eventHint = process.argv[2] || "";
	if (envBool("AGYDIETION_DISABLED", false)) {
		process.stdout.write(fallbackForEvent(eventHint, null));
		return;
	}
	const chunks = [];
	for await (const chunk of process.stdin) {
		chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
	}
	const raw = Buffer.concat(chunks).toString("utf8").trim();
	if (!raw) {
		process.stdout.write(fallbackForEvent(eventHint, null));
		return;
	}
	const payload = JSON.parse(raw);
	const out = dispatchHook(payload);
	process.stdout.write(`${JSON.stringify(out)}\n`);
}

if (isInvokedDirectly(import.meta.url)) {
	const eventHint = process.argv[2] || "";
	main().catch((err) => {
		process.stderr.write(`[agydietion] hook error: ${err?.message || String(err)}\n`);
		process.stdout.write(fallbackForEvent(eventHint, err));
	});
}
