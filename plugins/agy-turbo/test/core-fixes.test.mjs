import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { McpClient, StdioTransport } from "@earendil-works/pi-mcp";
import { detectKind, digestJson, formatSmartOverflow } from "../src/digest.mjs";
import { McpBridge } from "../src/mcp-bridge.mjs";
import { CodeModeRunner, pruneTempOverflowDir } from "../src/sandbox.mjs";
import { ToolSearchEngine } from "../src/search.mjs";
import {
	buildLocalTools,
	execBgKill,
	execBgStart,
	execRunQuiet,
	selectUsePwsh,
} from "../src/tools-local.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pluginRoot = path.resolve(__dirname, "..");

function makeRunner(workDir, opts = {}) {
	const bridge = new McpBridge({
		configSources: [],
		pluginsRoot: null,
		userConfigPath: null,
		pluginDataRoot: null,
		cacheDir: null,
	});
	const { specs } = buildLocalTools(() => workDir, { maxTimeoutMs: opts.maxTimeoutMs ?? 170_000 });
	const searchEngine = new ToolSearchEngine({ localSpecs: specs, mcpBridge: bridge });
	return new CodeModeRunner({
		mcpBridge: bridge,
		searchEngine,
		getDefaultCwd: () => workDir,
		...opts,
	});
}

test("1. selectUsePwsh defaults to pwsh on win32 auto, picks bash only for POSIX-only syntax", () => {
	assert.equal(selectUsePwsh("auto", "npm test", true, "win32"), true);
	assert.equal(selectUsePwsh("auto", "npx vitest run", true, "win32"), true);
	assert.equal(selectUsePwsh("auto", "node -v", true, "win32"), true);
	assert.equal(selectUsePwsh("auto", "cargo check", true, "win32"), true);
	assert.equal(selectUsePwsh("auto", "$env:FOO='1'; npm test", true, "win32"), true);
	assert.equal(selectUsePwsh("auto", "$env:FOO='1' && echo ok", true, "win32"), true);

	assert.equal(selectUsePwsh("auto", "set -e\necho hi", true, "win32"), false);
	assert.equal(selectUsePwsh("auto", "export FOO=bar\necho $FOO", true, "win32"), false);
	assert.equal(selectUsePwsh("auto", "#!/bin/bash\necho hi", true, "win32"), false);
	assert.equal(selectUsePwsh("auto", "cat <<'EOF'\nhello\nEOF", true, "win32"), false);
	assert.equal(selectUsePwsh("auto", "echo a && echo b", true, "win32"), false);
	assert.equal(selectUsePwsh("auto", "rm -rf dist", true, "win32"), false);
	assert.equal(selectUsePwsh("auto", "ls -la | grep x", true, "win32"), false);
	assert.equal(selectUsePwsh("auto", "cat f | head -n 5", true, "win32"), false);
	assert.equal(selectUsePwsh("auto", "npm test 2>/dev/null", true, "win32"), false);
	assert.equal(selectUsePwsh("auto", "FOO=1 node x.js", true, "win32"), false);
	assert.equal(selectUsePwsh("auto", "sleep 8 & wait", true, "win32"), false);

	assert.equal(selectUsePwsh("bash", "npm test", true, "win32"), false);
	assert.equal(selectUsePwsh("pwsh", "export FOO=bar", true, "win32"), true);
	assert.equal(selectUsePwsh("auto", "export FOO=bar", false, "win32"), true);
	assert.equal(selectUsePwsh("auto", "npm test", true, "linux"), false);
});

test("2. execRunQuiet normalizes bare CR progress lines and clamps summary lines to 260 chars", async () => {
	const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "agy-turbo-cr-"));
	try {
		const script = path.join(tmp, "cr-emit.mjs");
		await fsp.writeFile(
			script,
			`for (let i = 1; i <= 500; i++) process.stdout.write("Rewrite step " + i + "/500\\r");
process.stdout.write("FINAL_PROGRESS_OK\\n");
process.stdout.write("LONG_" + "x".repeat(500) + "\\n");`,
			"utf8",
		);
		const res = await execRunQuiet(tmp, { command: `node "${script}"`, shell: "pwsh" });
		assert.equal(res.ok, true);
		assert.equal(res.shellUsed, "pwsh");
		assert.ok(res.summary.some((l) => l === "FINAL_PROGRESS_OK"), `expected FINAL_PROGRESS_OK in ${JSON.stringify(res.summary)}`);
		assert.ok(res.summary.every((l) => l.length <= 260), "every summary line must be <= 260 chars");
		assert.ok(res.summary.every((l) => !l.includes("\r")), "no bare CR should remain in summary");
	} finally {
		await fsp.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
	}
});

test("3. pwsh tool strips ANSI escape codes from stdout/stderr", async () => {
	const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "agy-turbo-ansi-"));
	try {
		const { globals } = buildLocalTools(() => tmp);
		const pwshTool = globals.find((g) => g.name === "pwsh");
		const res = await pwshTool.execute([`Write-Output ("$([char]27)[32mCLEAN_GREEN$([char]27)[0m")`], {});
		assert.equal(res.exitCode, 0);
		assert.match(res.stdout, /CLEAN_GREEN/);
		assert.equal(/\x1b/.test(res.stdout), false, `ANSI escaped survived: ${JSON.stringify(res.stdout)}`);
	} finally {
		await fsp.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
	}
});

test("4. digestJson uses maxChars budget proportionally for ~8.5KB JSON and summarizes >60KB JSON", () => {
	const medium = {};
	for (let i = 0; i < 25; i++) {
		medium[`field_${i}`] = `value_${i}_` + "detail_content_".repeat(20);
	}
	const mediumRaw = JSON.stringify(medium);
	assert.ok(mediumRaw.length > 7500 && mediumRaw.length < 12000, `raw len=${mediumRaw.length}`);
	const out = digestJson(mediumRaw, { maxChars: 6000 });
	assert.ok(out.length <= 6000, `digest exceeded maxChars: ${out.length}`);
	assert.ok(out.length > 2000, `expected rich budgeted output (>2000 chars), got ${out.length}: ${out.slice(0, 300)}`);
	assert.ok(out.includes("field_0") && out.includes("detail_content_"), "real keys and values must be preserved");

	const huge = Array.from({ length: 1200 }, (_, i) => ({
		id: i,
		name: `item-${i}`,
		payload: "p".repeat(60),
	}));
	const hugeRaw = JSON.stringify(huge);
	assert.ok(hugeRaw.length > 60_000);
	const hugeOut = digestJson(hugeRaw, { maxChars: 4500 });
	assert.ok(hugeOut.length <= 4500);
	assert.match(hugeOut, /JSON Array: 1200 items/);

	// Strict clamp on small maxChars budgets (no 200/120 overshoot floor)
	const smallOut = digestJson(mediumRaw, { maxChars: 150 });
	assert.ok(smallOut.length <= 150, `expected <= 150 chars, got ${smallOut.length}`);
});

test("5. detectKind avoids false-positive markdown on code/log files with # comments", () => {
	const pyCode = [
		"# Header comment",
		"import os",
		"from pathlib import Path",
		"# Helper section",
		"def run():",
		"    return Path('.').exists()",
	].join("\n");
	assert.notEqual(detectKind(pyCode), "markdown");

	const realMd = [
		"# Title",
		"",
		"## Overview",
		"- Item one with **bold** text",
		"- Item two with [link](https://example.com)",
	].join("\n");
	assert.equal(detectKind(realMd), "markdown");

	const logWithHashes = Array.from({ length: 12 }, (_, i) =>
		i % 5 === 0 ? `# Section ${i}` : `2026-12-23T00:00:0${i % 10}Z INFO step ${i} ok`,
	).join("\n");
	assert.equal(detectKind(logWithHashes), "log");

	const mdWithIndentedCode = [
		"# Guide",
		"",
		"## Examples",
		"    const a = 1;",
		"    const b = 2;",
		"    let c = a + b;",
	].join("\n");
	assert.equal(detectKind(mdWithIndentedCode), "markdown");
});

test("6. formatSmartOverflow omits the misleading Drill down footer", () => {
	const longMd = [
		"# Architecture",
		"",
		...Array.from({ length: 40 }, (_, i) => `## Section ${i}\n- Detail line ${i} ${"text ".repeat(30)}\n`),
	].join("\n");
	const overflow = formatSmartOverflow(longMd, 2000, "C:/tmp/out-123.txt");
	assert.equal(overflow.includes("Drill down: pass"), false, `unexpected drill-down footer:\n${overflow}`);
	assert.match(overflow, /full output saved to C:\/tmp\/out-123\.txt/);
});

test("7. Sandbox block wrap allows const tools / const console / trailing comments in QuickJS", async () => {
	const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "agy-turbo-wrap-"));
	try {
		const runner = makeRunner(tmp);
		const r1 = await runner.execute({
			code: `const tools = { ok: true, count: 7 }; return tools; // trailing comment`,
		});
		assert.equal(r1.isError, false, r1.text);
		assert.match(r1.text, /"count": 7/);

		const r2 = await runner.execute({
			code: `const console = { log: () => "shadowed" }; return console.log();`,
		});
		assert.equal(r2.isError, false, r2.text);
		assert.match(r2.text, /shadowed/);
	} finally {
		await fsp.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
	}
});

test("8. pruneTempOverflowDir protects active running bgJobs logs while pruning stale finished logs", async () => {
	const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "agy-turbo-bgprune-"));
	let started;
	try {
		started = await execBgStart(tmp, { command: `node -e "setTimeout(() => {}, 30000)"` });
		const logDir = path.dirname(started.logPath);
		const oldFinished = path.join(logDir, `bg-stale-${Date.now().toString(36)}.log`);
		await fsp.writeFile(oldFinished, "old finished log", "utf8");
		const oldDate = new Date(Date.now() - 48 * 60 * 60 * 1000);
		await fsp.utimes(oldFinished, oldDate, oldDate);

		// Simulate active log being old too — must STILL be protected while running
		await fsp.utimes(started.logPath, oldDate, oldDate).catch(() => {});

		await pruneTempOverflowDir(logDir, { maxAgeMs: 60_000, maxFiles: 1 });

		await assert.doesNotReject(() => fsp.access(started.logPath));
		await assert.rejects(() => fsp.access(oldFinished));
	} finally {
		if (started?.jobId) {
			await execBgKill(started.jobId).catch(() => {});
			await fsp.unlink(started.logPath).catch(() => {});
		}
		await fsp.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
	}
});

test("9. --host=opencode exposes only turbo_eval & turbo_run with OpenCode schemas and limits", async () => {
	const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "agy-turbo-oc-"));
	const client = new McpClient({
		name: "verify-opencode",
		version: "1.0.0",
		roots: [{ uri: pathToFileURL(tmp).href, name: "workspace" }],
	});
	const transport = new StdioTransport({
		command: process.execPath,
		args: [path.join(pluginRoot, "src", "server.mjs"), "--host=opencode"],
		cwd: pluginRoot,
		stderr: "pipe",
	});
	try {
		await client.connect(transport);
		const tools = await client.listTools();
		assert.deepEqual(tools.map((t) => t.name).sort(), ["turbo_eval", "turbo_run"]);

		const evalTool = tools.find((t) => t.name === "turbo_eval");
		const runTool = tools.find((t) => t.name === "turbo_run");
		assert.equal(evalTool.inputSchema.properties.maxOutputChars.maximum, 12000);
		assert.equal(evalTool.inputSchema.properties.timeoutMs.maximum, 300000);
		assert.equal(evalTool.inputSchema.required.includes("toolSummary"), false);
		assert.equal(runTool.inputSchema.properties.timeoutMs.maximum, 300000);
		assert.deepEqual(runTool.inputSchema.required, ["command"]);
		assert.equal(runTool.inputSchema.required.includes("toolSummary"), false);
		assert.equal(evalTool.description.includes("<SYSTEM_MESSAGE>"), false);
		assert.equal(evalTool.description.includes("batch_search"), false);

		const evalRes = await client.callTool("turbo_eval", { code: "const tools = 99; return tools + 1;" });
		assert.equal(evalRes.isError ?? false, false);
		assert.match(evalRes.content[0].text, /100/);

		const runRes = await client.callTool("turbo_run", { command: "node -v" });
		assert.equal(runRes.isError ?? false, false);
		const parsed = JSON.parse(runRes.content[0].text);
		assert.equal(parsed.ok, true);
		assert.match(parsed.summary[0], /^v\d+/);
	} finally {
		await client.close();
		await fsp.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
	}
});

test("10. McpBridge with cacheDir: null stays null and skips ~/.gemini/antigravity/mcp discovery", () => {
	const bridge = new McpBridge({
		configSources: [],
		pluginsRoot: null,
		userConfigPath: null,
		pluginDataRoot: null,
		cacheDir: null,
	});
	assert.equal(bridge.cacheDir, null);
	assert.equal(bridge.schemaIndex.size, 0);
});
