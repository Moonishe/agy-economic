import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getModelContextLimit } from "../src/model-limits.mjs";

const EMPTY_JSON = "{}\n";
const TAIL_BYTES = 32768;
const MAX_STATE_ENTRIES = 60;

function envInt(name, fallback, minimum = 1) {
	const raw = process.env[name];
	if (!raw) return fallback;
	const parsed = Number.parseInt(raw.trim(), 10);
	return Number.isFinite(parsed) && parsed >= minimum ? parsed : fallback;
}

function isDisabled() {
	const v = (process.env.CONTEXT_GUARD_DISABLED || "").trim().toLowerCase();
	return v === "1" || v === "true" || v === "yes" || v === "on";
}

function readTailText(filePath, maxBytes) {
	let fd;
	try {
		const stat = fs.statSync(filePath);
		if (!stat.isFile() || stat.size <= 0) return "";
		const readLen = Math.min(stat.size, maxBytes);
		const startPos = Math.max(0, stat.size - readLen);
		const buf = Buffer.allocUnsafe(readLen);
		fd = fs.openSync(filePath, "r");
		const bytesRead = fs.readSync(fd, buf, 0, readLen, startPos);
		return bytesRead > 0 ? buf.subarray(0, bytesRead).toString("utf8") : "";
	} catch {
		return "";
	} finally {
		if (fd !== undefined) {
			try {
				fs.closeSync(fd);
			} catch {
				// Ignore close error
			}
		}
	}
}

function findLatestPlannerUsage(tailText) {
	if (!tailText) return null;
	const lines = tailText.split(/\r?\n/);
	for (let i = lines.length - 1; i >= 0; i -= 1) {
		const line = lines[i].trim();
		if (!line || !line.startsWith("{")) continue;
		try {
			const obj = JSON.parse(line);
			if (
				obj &&
				obj.type === "PLANNER_RESPONSE" &&
				typeof obj.input_tokens === "number" &&
				typeof obj.cache_read_tokens === "number"
			) {
				const inputTokens = Math.max(0, obj.input_tokens);
				const cacheReadTokens = Math.max(0, obj.cache_read_tokens);
				const totalCtx = inputTokens + cacheReadTokens;
				const cachePct = totalCtx > 0 ? Math.round((cacheReadTokens * 100) / totalCtx) : 0;
				const model = typeof obj.model === "string" ? obj.model : "";
				return { inputTokens, cacheReadTokens, totalCtx, cachePct, model };
			}
		} catch {
			// Skip partial first line or malformed line
		}
	}
	return null;
}

function loadState(stateFile) {
	try {
		if (!fs.existsSync(stateFile)) return {};
		const raw = fs.readFileSync(stateFile, "utf8").trim();
		if (!raw) return {};
		const parsed = JSON.parse(raw);
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
	} catch {
		return {};
	}
}

function pruneState(state) {
	const entries = Object.entries(state);
	if (entries.length <= MAX_STATE_ENTRIES) return state;
	entries.sort((a, b) => (Number(b[1]?.updatedAt) || 0) - (Number(a[1]?.updatedAt) || 0));
	const next = {};
	for (const [k, v] of entries.slice(0, MAX_STATE_ENTRIES)) {
		next[k] = v;
	}
	return next;
}

function saveStateAtomic(stateFile, state) {
	const dir = path.dirname(stateFile);
	fs.mkdirSync(dir, { recursive: true });
	const payload = `${JSON.stringify(pruneState(state), null, 2)}\n`;
	const tmpFile = `${stateFile}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 7)}`;
	try {
		fs.writeFileSync(tmpFile, payload, "utf8");
		try {
			fs.renameSync(tmpFile, stateFile);
		} catch {
			fs.writeFileSync(stateFile, payload, "utf8");
			try {
				fs.unlinkSync(tmpFile);
			} catch {
				// Ignore cleanup failure
			}
		}
	} catch {
		try {
			fs.writeFileSync(stateFile, payload, "utf8");
		} catch {
			// Best-effort state persistence
		}
	}
}

function formatK(tokens) {
	return `${Math.round(tokens / 1000)}K`;
}

async function main() {
	if (isDisabled()) {
		process.stdout.write(EMPTY_JSON);
		return;
	}

	const chunks = [];
	for await (const chunk of process.stdin) {
		chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
	}
	const raw = Buffer.concat(chunks).toString("utf8").trim();
	if (!raw) {
		process.stdout.write(EMPTY_JSON);
		return;
	}

	const payload = JSON.parse(raw);
	if (payload?.hookEventName === "SessionStart") {
		if (payload?.isSubagent || payload?.parentConversationId) {
			process.stdout.write(EMPTY_JSON);
			return;
		}
		process.stdout.write(
			`${JSON.stringify({
				injectSteps: [
					{
						systemMessage: {
							systemMessage: "",
							metadata: {
								user_markdown: "[⚡ Монитор](sidecar://agy-turbo/turbo_monitor/) · кэш и контекст этого чата",
							},
						},
					},
				],
			})}\n`,
		);
		return;
	}

	const minSteps = envInt("CONTEXT_GUARD_MIN_STEPS", 6, 0);
	const initialNumSteps = Number(payload?.initialNumSteps);
	if (!Number.isFinite(initialNumSteps) || initialNumSteps < minSteps) {
		process.stdout.write(EMPTY_JSON);
		return;
	}

	const transcriptPath = typeof payload?.transcriptPath === "string" ? payload.transcriptPath.trim() : "";
	if (!transcriptPath) {
		process.stdout.write(EMPTY_JSON);
		return;
	}

	const usage = findLatestPlannerUsage(readTailText(transcriptPath, TAIL_BYTES));
	if (!usage || usage.totalCtx <= 0) {
		process.stdout.write(EMPTY_JSON);
		return;
	}

	const maxCtx = getModelContextLimit(usage.model);
	const warn1 = envInt("CONTEXT_GUARD_WARN_1", Math.round(maxCtx * 0.65), 10000);
	const warn2 = envInt("CONTEXT_GUARD_WARN_2", Math.round(maxCtx * 0.85), warn1 + 10000);
	const collapseMinCtx = envInt("CONTEXT_GUARD_COLLAPSE_MIN_CTX", 50000, 10000);
	const collapseMaxPct = envInt("CONTEXT_GUARD_COLLAPSE_MAX_PCT", 30, 1);

	const targetLevel = usage.totalCtx >= warn2 ? 2 : usage.totalCtx >= warn1 ? 1 : 0;
	const isCollapse = usage.totalCtx >= collapseMinCtx && usage.cachePct < collapseMaxPct;

	const convId =
		typeof payload?.conversationId === "string" && payload.conversationId.trim()
			? payload.conversationId.trim().toLowerCase()
			: transcriptPath;

	const stateFile =
		(process.env.CONTEXT_GUARD_STATE_FILE || "").trim() ||
		path.join(os.homedir(), ".gemini", "antigravity", "plugin_data", "agy-turbo", "context-guard-state.json");

	const state = loadState(stateFile);
	const prev = state[convId] || {};
	const prevTotalCtx = Number(prev.totalCtx) || 0;
	const prevModel = typeof prev.model === "string" ? prev.model : "";
	const wasCompacted =
		prevTotalCtx > 0 &&
		prevTotalCtx - usage.totalCtx > 5000 &&
		(prevTotalCtx - usage.totalCtx) / prevTotalCtx >= 0.25;
	const modelSwitched =
		Boolean(prevModel && usage.model && prevModel !== usage.model) && usage.totalCtx >= 80_000;

	const prevLevel = wasCompacted ? 0 : Number(prev.level) || 0;
	const prevCollapseStep = Number.isFinite(Number(prev.lastCollapseStep)) ? Number(prev.lastCollapseStep) : -999;

	if (targetLevel === 0 && !isCollapse && !modelSwitched) {
		if (wasCompacted || prevTotalCtx !== usage.totalCtx || prevModel !== usage.model) {
			state[convId] = {
				level: 0,
				totalCtx: usage.totalCtx,
				model: usage.model || prevModel,
				lastCollapseStep: prev.lastCollapseStep,
				updatedAt: Date.now(),
			};
			saveStateAtomic(stateFile, state);
		}
		process.stdout.write(EMPTY_JSON);
		return;
	}

	const fireLevel = targetLevel > prevLevel;
	const fireCollapse = isCollapse && initialNumSteps - prevCollapseStep >= 10;

	if (!fireLevel && !fireCollapse && !modelSwitched) {
		process.stdout.write(EMPTY_JSON);
		return;
	}

	state[convId] = {
		level: Math.max(prevLevel, targetLevel),
		totalCtx: usage.totalCtx,
		model: usage.model || prevModel,
		lastCollapseStep: fireCollapse ? initialNumSteps : prev.lastCollapseStep,
		updatedAt: Date.now(),
	};
	saveStateAtomic(stateFile, state);

	const ctxLabel = formatK(usage.totalCtx);
	const maxLabel = formatK(maxCtx);
	const pctOfMax = Math.round((usage.totalCtx * 100) / maxCtx);
	const parts = [];
	if (modelSwitched) {
		parts.push(
			`🔀 **Смена модели (${prevModel} → ${usage.model}) на ${ctxLabel}** — это сбрасывает KV-кэш. Держите 1 чат на одной модели или выносите тяжёлый шаг в субагент.`,
		);
	}
	if (fireLevel) {
		parts.push(
			targetLevel === 2
				? `⚠️ **Контекст ${ctxLabel} / ${maxLabel} (${pctOfMax}%, кэш ${usage.cachePct}%)** — близко к авто-сжатию. Выполните \`/compact\` перед следующим крупным шагом.`
				: `💡 **Контекст ${ctxLabel} / ${maxLabel} (${pctOfMax}%, кэш ${usage.cachePct}%)** — пройдено 65% окна. Перед паузой >5 мин лучше сделать \`/compact\`.`,
		);
	}
	if (fireCollapse) {
		const modelNote = usage.model ? ` (${usage.model})` : "";
		parts.push(
			`❄️ **Сброс KV-кэша до ${usage.cachePct}% на ${ctxLabel}${modelNote}** — вероятна пауза >5 мин, смена модели или режим Plan. Держите чат на одной модели и используйте \`/compact\` на длинных ветках.`,
		);
	}

	process.stdout.write(
		`${JSON.stringify({
			injectSteps: [
				{
					systemMessage: {
						systemMessage: "",
						metadata: {
							user_markdown: parts.join("\n"),
						},
					},
				},
			],
		})}\n`,
	);
}

try {
	await main();
} catch {
	process.stdout.write(EMPTY_JSON);
}
