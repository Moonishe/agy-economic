const ALLOW_JSON = '{"decision":"allow"}\n';
const VALID_TYPES = new Set(["text", "regex", "glob", "fuzzy", "git"]);
const VALID_OUTPUT_MODES = new Set(["content", "files_with_matches", "count"]);
const VALID_QUERY_KEYS = new Set([
	"type",
	"pattern",
	"path",
	"glob",
	"multiline",
	"outputMode",
	"fileType",
	"sortBy",
	"caseSensitive",
	"contextLines",
	"maxResults",
]);

function parseNumeric(val) {
	if (typeof val === "number" && Number.isFinite(val)) {
		return { num: Math.trunc(val), wasString: false };
	}
	if (typeof val === "string" && val.trim() !== "") {
		const n = Number(val.trim());
		if (Number.isFinite(n)) return { num: Math.trunc(n), wasString: true };
	}
	return null;
}

function normalizeQuery(q) {
	if (!q || typeof q !== "object" || Array.isArray(q)) return { item: q, changed: false, unknownKeys: [] };
	let changed = false;
	const next = { ...q };

	const unknownKeys = Object.keys(next).filter((k) => !VALID_QUERY_KEYS.has(k));
	if (unknownKeys.length > 0) {
		return { item: next, changed: false, unknownKeys };
	}

	// Coerce & clamp contextLines to schema 0..10 (seen: contextLines=25 -> INVALID)
	const parsedCtx = parseNumeric(next.contextLines);
	if (parsedCtx !== null) {
		const clamped = Math.max(0, Math.min(10, parsedCtx.num));
		if (parsedCtx.wasString || clamped !== next.contextLines) {
			next.contextLines = clamped;
			changed = true;
		}
	}

	// Coerce & clamp maxResults to schema 1..200
	const parsedMaxRes = parseNumeric(next.maxResults);
	if (parsedMaxRes !== null) {
		const clamped = Math.max(1, Math.min(200, parsedMaxRes.num));
		if (parsedMaxRes.wasString || clamped !== next.maxResults) {
			next.maxResults = clamped;
			changed = true;
		}
	}

	// Reject outputMode value placed into type instead of guessing regex vs text
	if (typeof next.type === "string" && !VALID_TYPES.has(next.type) && VALID_OUTPUT_MODES.has(next.type)) {
		return {
			item: next,
			changed: false,
			unknownKeys: [],
			invalidTypeMsg: `'${next.type}' is an outputMode value; specify type explicitly (text|regex|glob|fuzzy|git).`,
		};
	}

	// Repair invalid outputMode synonyms (e.g. "glob"/"files"/"paths" or "lines"/"matches"/"text"/"regex")
	if (typeof next.outputMode === "string" && !VALID_OUTPUT_MODES.has(next.outputMode)) {
		const lowerMode = next.outputMode.toLowerCase();
		if (lowerMode === "glob" || lowerMode === "files" || lowerMode === "paths") {
			next.outputMode = "files_with_matches";
			changed = true;
		} else if (lowerMode === "lines" || lowerMode === "matches" || lowerMode === "text" || lowerMode === "regex") {
			next.outputMode = "content";
			changed = true;
		}
	}

	return { item: next, changed, unknownKeys: [] };
}

async function main() {
	const v = (process.env.BATCH_SEARCH_GUARD_DISABLED || "").trim().toLowerCase();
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
		if (toolName && toolName !== "mcp_agy-fast_fast_batch_search") {
			process.stdout.write(ALLOW_JSON);
			return;
		}
		const args = payload?.toolCall?.args || payload?.tool_input;
		if (!args || typeof args !== "object") {
			process.stdout.write(ALLOW_JSON);
			return;
		}

		// Catch top-level `pattern` (seen in 84c7dee9 L4360) -> deny with crisp schema hint
		if (typeof args.pattern === "string") {
			process.stdout.write(
				`${JSON.stringify({
					decision: "deny",
					reason:
						"Invalid batch_search args: move top-level `pattern` inside `queries: [{ type, pattern, path?, outputMode? }]` (valid types: text|regex|glob|fuzzy|git).",
				})}\n`,
			);
			return;
		}

		if (!Array.isArray(args.queries)) {
			process.stdout.write(ALLOW_JSON);
			return;
		}
		if (args.queries.length === 0) {
			process.stdout.write(
				`${JSON.stringify({
					decision: "deny",
					reason: "Invalid batch_search args: `queries` must be a non-empty array.",
				})}\n`,
			);
			return;
		}

		const overwrite = {};
		const parsedMaxChars = parseNumeric(args.maxChars);
		if (parsedMaxChars !== null) {
			const clamped = Math.max(500, Math.min(8800, parsedMaxChars.num));
			if (parsedMaxChars.wasString || clamped !== args.maxChars) {
				overwrite.maxChars = clamped;
			}
		}

		let anyQueryChanged = false;
		const unknownFound = [];
		const invalidTypeMsgs = [];
		const fixedQueries = args.queries.map((q) => {
			const res = normalizeQuery(q);
			if (res.unknownKeys.length > 0) unknownFound.push(...res.unknownKeys);
			if (res.invalidTypeMsg) invalidTypeMsgs.push(res.invalidTypeMsg);
			if (res.changed) anyQueryChanged = true;
			return res.item;
		});

		if (invalidTypeMsgs.length > 0) {
			process.stdout.write(
				`${JSON.stringify({
					decision: "deny",
					reason: `Invalid batch_search query: ${invalidTypeMsgs[0]}`,
				})}\n`,
			);
			return;
		}

		if (unknownFound.length > 0) {
			const uniq = [...new Set(unknownFound)];
			process.stdout.write(
				`${JSON.stringify({
					decision: "deny",
					reason: `Invalid batch_search query key(s): ${uniq.join(", ")}. Allowed query keys: ${[...VALID_QUERY_KEYS].join(", ")}.`,
				})}\n`,
			);
			return;
		}

		if (anyQueryChanged) {
			overwrite.queries = fixedQueries;
		}
		if (Object.keys(overwrite).length > 0) {
			process.stdout.write(`${JSON.stringify({ decision: "allow", overwrite })}\n`);
			return;
		}
		process.stdout.write(ALLOW_JSON);
	} catch {
		process.stdout.write(ALLOW_JSON);
	}
}

await main();
