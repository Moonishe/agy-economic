import fs from "node:fs";
import path from "node:path";

const ALLOW_JSON = '{"decision":"allow"}\n';
const MAX_INSPECT_BYTES = 2 * 1024 * 1024;
const MAX_REPORTED_LINES = 6;
const MAX_REPORTED_CONFLICTS = 20;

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

function computeLineStarts(text) {
	const starts = [0];
	for (let i = 0; i < text.length; i++) {
		if (text.charCodeAt(i) === 10) starts.push(i + 1);
	}
	if (text.length > 0 && starts[starts.length - 1] === text.length) {
		starts.pop();
	}
	return starts;
}

function offsetToLine(lineStarts, offset) {
	let lo = 0;
	let hi = lineStarts.length - 1;
	while (lo <= hi) {
		const mid = (lo + hi) >> 1;
		if (lineStarts[mid] <= offset) lo = mid + 1;
		else hi = mid - 1;
	}
	return Math.max(1, hi + 1);
}

function getLineWindow(text, lineStarts, startLine, endLine) {
	let windowStart = 0;
	let windowEnd = text.length;
	if (startLine !== undefined && startLine !== null) {
		const s = Number.isFinite(Number(startLine)) ? Math.trunc(Number(startLine)) : 0;
		if (s >= 1) {
			if (s > lineStarts.length) return { windowStart: text.length, windowEnd: text.length };
			windowStart = lineStarts[s - 1];
		}
	}
	if (endLine !== undefined && endLine !== null) {
		const e = Number.isFinite(Number(endLine)) ? Math.trunc(Number(endLine)) : 0;
		if (e >= 1 && e < lineStarts.length) {
			windowEnd = lineStarts[e];
		}
	}
	if (windowEnd < windowStart) return { windowStart, windowEnd: windowStart };
	return { windowStart, windowEnd };
}

function parseMaybeArray(val) {
	if (Array.isArray(val)) return val;
	if (typeof val === "string") {
		try {
			const parsed = JSON.parse(val);
			return Array.isArray(parsed) ? parsed : null;
		} catch {
			return null;
		}
	}
	return null;
}

function resolveHunkTarget(hunk) {
	if (typeof hunk.target === "string") return hunk.target;
	if (typeof hunk.oldText === "string") return hunk.oldText;
	if (typeof hunk.old_string === "string") return hunk.old_string;
	return "";
}

function findConflicts(args, payload) {
	if (args.dryRun === true) return [];
	const edits = parseMaybeArray(args.edits);
	if (!edits) return [];
	const fileCache = new Map();
	const mergedByFile = new Map();
	const conflicts = [];

	for (const edit of edits) {
		if (!edit || typeof edit !== "object" || edit.createFile === true || typeof edit.create === "string") continue;
		const hunks = parseMaybeArray(edit.hunks);
		if (!hunks || hunks.length === 0) continue;
		const filePath = resolveEditFilePath(edit.path, args, payload);
		if (!filePath) continue;
		const fileKey = process.platform === "win32" ? filePath.toLowerCase() : filePath;
		let entry = mergedByFile.get(fileKey);
		if (!entry) {
			entry = { filePath, displayPath: edit.path, hunks: [] };
			mergedByFile.set(fileKey, entry);
		}
		entry.hunks.push(...hunks);
	}

	for (const { filePath, displayPath, hunks } of mergedByFile.values()) {
		let cached = fileCache.get(filePath);
		if (cached === undefined) {
			try {
				const st = fs.statSync(filePath);
				if (!st.isFile() || st.size === 0 || st.size > MAX_INSPECT_BYTES) {
					fileCache.set(filePath, null);
					continue;
				}
				const text = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
				cached = { text, lineStarts: computeLineStarts(text) };
				fileCache.set(filePath, cached);
			} catch {
				fileCache.set(filePath, null);
				continue;
			}
		}
		if (!cached) continue;
		const { text, lineStarts } = cached;

		const spans = [];
		for (let idx = 0; idx < hunks.length; idx++) {
			const hunk = hunks[idx];
			if (!hunk || typeof hunk !== "object") continue;
			const rawTarget = resolveHunkTarget(hunk);
			if (rawTarget.length === 0) continue;

			const normTarget = rawTarget.replace(/\r\n/g, "\n");
			const { windowStart, windowEnd } = getLineWindow(text, lineStarts, hunk.startLine, hunk.endLine);

			const offsets = [];
			let pos = windowStart;
			while (pos <= windowEnd - normTarget.length) {
				const found = text.indexOf(normTarget, pos);
				if (found === -1 || found + normTarget.length > windowEnd) break;
				offsets.push(found);
				pos = found + Math.max(1, normTarget.length);
			}

			if (hunk.replaceAll !== true) {
				if (offsets.length >= 2) {
					const lines = offsets.slice(0, MAX_REPORTED_LINES).map((o) => offsetToLine(lineStarts, o));
					const lineList = lines.join(", ") + (offsets.length > lines.length ? ", ..." : "");
					conflicts.push(
						`${displayPath} hunk #${idx + 1}: target matched ${offsets.length} times (lines: ${lineList}). Add startLine/endLine, include 3-5 unique surrounding lines, or set replaceAll: true.`,
					);
					continue;
				}
				if (offsets.length === 1) {
					if (normTarget.length > 1) {
						const nextOverlap = text.indexOf(normTarget, offsets[0] + 1);
						if (nextOverlap !== -1 && nextOverlap + normTarget.length <= windowEnd) {
							const line = offsetToLine(lineStarts, offsets[0]);
							conflicts.push(
								`${displayPath} hunk #${idx + 1}: target has overlapping matches (line: ${line}). Include more surrounding text or set replaceAll: true.`,
							);
							continue;
						}
					}
					spans.push({ start: offsets[0], end: offsets[0] + normTarget.length, hunkIndex: idx });
				}
			} else {
				for (const start of offsets) {
					spans.push({ start, end: start + normTarget.length, hunkIndex: idx });
				}
			}
		}

		if (spans.length >= 2) {
			spans.sort((a, b) => a.start - b.start || a.end - b.end);
			let maxEndSpan = spans[0];
			const reportedPairs = new Set();
			for (let i = 1; i < spans.length; i++) {
				const curr = spans[i];
				if (curr.start < maxEndSpan.end && curr.hunkIndex !== maxEndSpan.hunkIndex) {
					const a = Math.min(maxEndSpan.hunkIndex, curr.hunkIndex);
					const b = Math.max(maxEndSpan.hunkIndex, curr.hunkIndex);
					const pairKey = `${a}:${b}`;
					if (!reportedPairs.has(pairKey)) {
						reportedPairs.add(pairKey);
						const line = offsetToLine(lineStarts, curr.start);
						conflicts.push(
							`${displayPath}: hunk #${a + 1} and hunk #${b + 1} overlap near line ${line}. Combine them into one hunk using the current file text.`,
						);
					}
				}
				if (curr.end > maxEndSpan.end) {
					maxEndSpan = curr;
				}
			}
		}
	}
	return conflicts;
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
			const conflicts = findConflicts(args, payload);
			if (conflicts.length > 0) {
				const shown = conflicts.slice(0, MAX_REPORTED_CONFLICTS);
				if (conflicts.length > shown.length) {
					shown.push(`... (+${conflicts.length - shown.length} more conflict(s))`);
				}
				process.stdout.write(`${JSON.stringify({ decision: "deny", reason: shown.join("\n") })}\n`);
				return;
			}
		}
		process.stdout.write(ALLOW_JSON);
	} catch {
		process.stdout.write(ALLOW_JSON);
	}
}

await main();
