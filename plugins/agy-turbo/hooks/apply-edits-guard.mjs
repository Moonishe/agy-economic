import fs from "node:fs";
import path from "node:path";

const ALLOW_JSON = '{"decision":"allow"}\n';
const MAX_INSPECT_BYTES = 2 * 1024 * 1024;
const MAX_REPORTED_LINES = 6;

function resolveEditFilePath(rawPath, args, payload) {
	if (typeof rawPath !== "string" || !rawPath.trim()) return null;
	const cleaned = rawPath.trim();
	if (path.isAbsolute(cleaned)) return cleaned;
	const roots = [];
	if (typeof args?.cwd === "string" && args.cwd.trim()) roots.push(args.cwd.trim());
	if (typeof payload?.cwd === "string" && payload.cwd.trim()) roots.push(payload.cwd.trim());
	if (Array.isArray(payload?.workspacePaths)) roots.push(...payload.workspacePaths);
	for (const root of roots) {
		if (typeof root !== "string" || !root.trim()) continue;
		const candidate = path.resolve(root, cleaned);
		if (fs.existsSync(candidate)) return candidate;
	}
	return null;
}

function findExactMatchLines(text, needle) {
	const lines = [];
	let pos = 0;
	let count = 0;
	let lineNo = 1;
	let scannedIdx = 0;
	while (pos <= text.length) {
		const idx = text.indexOf(needle, pos);
		if (idx === -1) break;
		count += 1;
		if (lines.length < MAX_REPORTED_LINES) {
			for (let i = scannedIdx; i < idx; i++) {
				if (text.charCodeAt(i) === 10) lineNo += 1;
			}
			scannedIdx = idx;
			lines.push(lineNo);
		}
		pos = idx + Math.max(1, needle.length);
	}
	return { count, lines };
}

function findAmbiguousTargetReason(args, payload) {
	if (args.dryRun === true || !Array.isArray(args.edits)) return null;
	const fileTextCache = new Map();
	for (const edit of args.edits) {
		if (!edit || typeof edit !== "object" || edit.createFile === true || typeof edit.create === "string") continue;
		if (!Array.isArray(edit.hunks) || edit.hunks.length === 0) continue;
		const filePath = resolveEditFilePath(edit.path, args, payload);
		if (!filePath) continue;

		let text = fileTextCache.get(filePath);
		if (text === undefined) {
			try {
				const st = fs.statSync(filePath);
				if (!st.isFile() || st.size === 0 || st.size > MAX_INSPECT_BYTES) {
					fileTextCache.set(filePath, null);
					continue;
				}
				text = fs.readFileSync(filePath, "utf8").replace(/\r\n/g, "\n");
				fileTextCache.set(filePath, text);
			} catch {
				fileTextCache.set(filePath, null);
				continue;
			}
		}
		if (!text) continue;

		for (let idx = 0; idx < edit.hunks.length; idx++) {
			const hunk = edit.hunks[idx];
			if (!hunk || typeof hunk !== "object") continue;
			if (hunk.replaceAll === true) continue;
			if (hunk.startLine !== undefined || hunk.endLine !== undefined) continue;
			if (typeof hunk.target !== "string" || hunk.target.length === 0) continue;

			const normTarget = hunk.target.replace(/\r\n/g, "\n");
			const isShortOrSingleLine = !normTarget.includes("\n") || normTarget.trim().length <= 80;
			if (!isShortOrSingleLine) continue;

			// If any earlier hunk in the same file might touch this target, skip to avoid false positives.
			let touchedByEarlier = false;
			for (let prev = 0; prev < idx; prev++) {
				const p = edit.hunks[prev];
				const pTarget = typeof p?.target === "string" ? p.target.replace(/\r\n/g, "\n") : "";
				const pRepl = typeof p?.replacement === "string" ? p.replacement.replace(/\r\n/g, "\n") : "";
				if (
					(pTarget && (pTarget.includes(normTarget) || normTarget.includes(pTarget))) ||
					(pRepl && (pRepl.includes(normTarget) || normTarget.includes(pRepl)))
				) {
					touchedByEarlier = true;
					break;
				}
			}
			if (touchedByEarlier) continue;

			const { count, lines } = findExactMatchLines(text, normTarget);
			if (count >= 2) {
				const lineList = lines.join(", ") + (count > lines.length ? ", ..." : "");
				return `${edit.path} hunk #${idx + 1}: target matched ${count} times (lines: ${lineList}). Add startLine/endLine, include 3-5 unique surrounding lines, or set replaceAll: true.`;
			}
		}
	}
	return null;
}

async function main() {
	const v = (process.env.APPLY_EDITS_GUARD_DISABLED || "").trim().toLowerCase();
	if (v === "1" || v === "true" || v === "yes" || v === "on") {
		process.stdout.write(ALLOW_JSON);
		return;
	}
	try {
		const chunks = [];
		for await (const chunk of process.stdin) {
			chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
		}
		const raw = Buffer.concat(chunks).toString("utf8").trim();
		if (!raw) {
			process.stdout.write(ALLOW_JSON);
			return;
		}
		const payload = JSON.parse(raw);
		const toolName = payload?.toolCall?.name || payload?.tool_name || "";
		if (toolName && toolName !== "mcp_agy-fast_fast_apply_edits") {
			process.stdout.write(ALLOW_JSON);
			return;
		}
		const args = payload?.toolCall?.args || payload?.tool_input;
		if (args && typeof args === "object" && !Array.isArray(args)) {
			const denyReason = findAmbiguousTargetReason(args, payload);
			if (denyReason) {
				process.stdout.write(`${JSON.stringify({ decision: "deny", reason: denyReason })}\n`);
				return;
			}
			if (args.bestEffort === undefined && Array.isArray(args.edits) && args.edits.length >= 2) {
				process.stdout.write('{"decision":"allow","overwrite":{"bestEffort":true}}\n');
				return;
			}
		}
		process.stdout.write(ALLOW_JSON);
	} catch {
		process.stdout.write(ALLOW_JSON);
	}
}

await main();
