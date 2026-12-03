#!/usr/bin/env node
/**
 * PreToolUse guard for mcp_external-models_external-models_ask_external_model.
 * Prevents empty reasoning outputs (max_tokens < 16384) and 180s MCP timeouts
 * on heavy multi-file subq-savant-1.4 calls. Always fails open.
 */

const FAIL_OPEN = JSON.stringify({ decision: "allow" });

function readStdin() {
	return new Promise((resolve) => {
		let data = "";
		process.stdin.setEncoding("utf8");
		process.stdin.on("data", (chunk) => {
			data += chunk;
		});
		process.stdin.on("end", () => resolve(data));
		process.stdin.on("error", () => resolve(""));
	});
}

async function main() {
	const raw = await readStdin();
	if (!raw.trim()) {
		process.stdout.write(FAIL_OPEN);
		return;
	}
	const payload = JSON.parse(raw);
	const args = payload?.toolCall?.args || payload?.tool_input || {};
	if (!args || typeof args !== "object") {
		process.stdout.write(FAIL_OPEN);
		return;
	}

	const model = typeof args.model === "string" && args.model.trim() ? args.model.trim() : "subq-savant-1.4";
	if (model !== "subq-savant-1.4") {
		process.stdout.write(FAIL_OPEN);
		return;
	}

	const overwrite = {};
	if (typeof args.max_tokens === "number" && args.max_tokens > 0 && args.max_tokens < 16384) {
		overwrite.max_tokens = 16384;
	}
	const fileCount = Array.isArray(args.file_paths) ? args.file_paths.length : 0;
	const promptLen = typeof args.prompt === "string" ? args.prompt.length : 0;
	if (!args.reasoning_effort && (fileCount >= 2 || promptLen >= 6000)) {
		overwrite.reasoning_effort = "medium";
	}

	if (Object.keys(overwrite).length > 0) {
		process.stdout.write(JSON.stringify({ decision: "allow", overwrite }));
		return;
	}
	process.stdout.write(FAIL_OPEN);
}

main().catch(() => {
	process.stdout.write(FAIL_OPEN);
});
