import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { parseTranscript, clearParsedCache } from "../sidecars/turbo_monitor/parser.mjs";
import { McpBridge } from "../src/mcp-bridge.mjs";
import { CodeModeRunner, pruneTempOverflowDir } from "../src/sandbox.mjs";
import { ToolSearchEngine } from "../src/search.mjs";
import { buildLocalTools, execGrep, execRunQuiet } from "../src/tools-local.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pluginRoot = path.resolve(__dirname, "..");

function makeRunner(workDir) {
	const bridge = new McpBridge({
		configSources: [],
		pluginsRoot: path.join(workDir, "__no_plugins__"),
		cacheDir: path.join(workDir, "__no_cache__"),
	});
	const searchEngine = new ToolSearchEngine({ mcpBridge: bridge, getCwd: () => workDir });
	return new CodeModeRunner({ mcpBridge: bridge, searchEngine, getDefaultCwd: () => workDir });
}

test("1. Parallel edit() serializes per-file writes (10x10) and preserves CRLF on multiline insert", async () => {
	const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "agy-turbo-reg1-"));
	try {
		const { globals } = buildLocalTools(() => tmp);
		const editTool = globals.find((g) => g.name === "edit");

		// 10 iterations of concurrent Promise.all edits on the same file
		for (let iter = 0; iter < 10; iter++) {
			const fp = path.join(tmp, `race-${iter}.txt`);
			await fsp.writeFile(fp, "alpha = 1\nbeta = 2\ngamma = 3\n", "utf8");
			const [r1, r2, r3] = await Promise.all([
				editTool.execute([fp, "alpha = 1", "alpha = 10"]),
				editTool.execute([fp, "beta = 2", "beta = 20"]),
				editTool.execute([fp, "gamma = 3", "gamma = 30"]),
			]);
			assert.equal(r1.replacements, 1);
			assert.equal(r2.replacements, 1);
			assert.equal(r3.replacements, 1);
			const finalContent = await fsp.readFile(fp, "utf8");
			assert.equal(finalContent, "alpha = 10\nbeta = 20\ngamma = 30\n", `lost edit on iter ${iter}`);
		}

		// Rejected edit must release queue so subsequent edit succeeds
		const lockFile = path.join(tmp, "lock-recover.txt");
		await fsp.writeFile(lockFile, "keep = 1\n", "utf8");
		await assert.rejects(() => editTool.execute([lockFile, "missing", "x"]));
		await editTool.execute([lockFile, "keep = 1", "keep = 2"]);
		assert.equal(await fsp.readFile(lockFile, "utf8"), "keep = 2\n");

		// Single-line oldText + multiline LF newText into CRLF file -> pure CRLF (no mixed LF)
		const crlfFile = path.join(tmp, "crlf.txt");
		await fsp.writeFile(crlfFile, "line1\r\nTARGET\r\nline3\r\n", "utf8");
		await editTool.execute([crlfFile, "TARGET", "insertedA\ninsertedB\ninsertedC"]);
		const after = await fsp.readFile(crlfFile, "utf8");
		assert.equal(after, "line1\r\ninsertedA\r\ninsertedB\r\ninsertedC\r\nline3\r\n");
		assert.equal(/(?<!\r)\n/.test(after), false, "must not contain bare LF in CRLF file");
	} finally {
		await fsp.rm(tmp, { recursive: true, force: true });
	}
});

test("2. apply-edits-guard preserves agy-fast atomicity (no implicit bestEffort override)", () => {
	const hookPath = path.join(pluginRoot, "hooks", "apply-edits-guard.mjs");
	const res = spawnSync(process.execPath, [hookPath], {
		input: JSON.stringify({
			toolCall: {
				name: "mcp_agy-fast_fast_apply_edits",
				args: { edits: [{ path: "a.txt", hunks: [] }, { path: "b.txt", hunks: [] }] },
			},
		}),
		encoding: "utf8",
	});
	assert.equal(res.status, 0);
	const out = JSON.parse(res.stdout);
	assert.deepEqual(out, { decision: "allow" });
	assert.equal(out.overwrite, undefined);
});

test("3 & 4. grep() counts all 12,000 matches accurately and preserves shared context between close matches", async () => {
	const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "agy-turbo-reg34-"));
	try {
		// 12,000 matching lines (>1 MiB rg --json output)
		const bigFile = path.join(tmp, "twelve-k.txt");
		const bigLines = [];
		for (let i = 1; i <= 12000; i++) {
			bigLines.push(`MATCH_TOKEN_ROW_${String(i).padStart(5, "0")} padding_to_exceed_1mb_json_stream_${"x".repeat(60)}`);
		}
		await fsp.writeFile(bigFile, `${bigLines.join("\n")}\n`, "utf8");

		const res12k = await execGrep(tmp, { pattern: "MATCH_TOKEN_ROW_", path: bigFile, limit: 20 });
		assert.equal(res12k.totalMatches, 12000, `expected 12000 matches, got ${res12k.totalMatches}`);
		assert.equal(res12k.matches.length, 20);
		assert.equal(res12k.truncated, true);

		// Close matches at L2 and L4 with contextLines: 1 -> L3 must be in BOTH after[0] and before[1]
		const ctxFile = path.join(tmp, "close-context.txt");
		await fsp.writeFile(ctxFile, "L1-pad\nL2-HIT\nL3-MIDDLE\nL4-HIT\nL5-pad\n", "utf8");
		const resCtx = await execGrep(tmp, { pattern: "HIT", path: ctxFile, contextLines: 1 });
		assert.equal(resCtx.totalMatches, 2);
		assert.equal(resCtx.matches[0].line, 2);
		assert.deepEqual(resCtx.matches[0].before, ["1: L1-pad"]);
		assert.deepEqual(resCtx.matches[0].after, ["3: L3-MIDDLE"]);
		assert.equal(resCtx.matches[1].line, 4);
		assert.deepEqual(resCtx.matches[1].before, ["3: L3-MIDDLE"]);
		assert.deepEqual(resCtx.matches[1].after, ["5: L5-pad"]);

		// Adjacent matches at L2 and L3 with contextLines: 1
		const adjFile = path.join(tmp, "adjacent.txt");
		await fsp.writeFile(adjFile, "L1-pad\nL2-HIT\nL3-HIT\nL4-pad\n", "utf8");
		const resAdj = await execGrep(tmp, { pattern: "HIT", path: adjFile, contextLines: 1 });
		assert.deepEqual(resAdj.matches[0].after, ["3: L3-HIT"]);
		assert.deepEqual(resAdj.matches[1].before, ["2: L2-HIT"]);
	} finally {
		await fsp.rm(tmp, { recursive: true, force: true });
	}
});

test("5. read() streams bounded bytes without loading full 16 MiB file", async () => {
	const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "agy-turbo-reg5-"));
	try {
		const { globals } = buildLocalTools(() => tmp);
		const readTool = globals.find((g) => g.name === "read");

		const bigFile = path.join(tmp, "big.log");
		const fh = await fsp.open(bigFile, "w");
		try {
			await fh.write("FIRST_LINE_HEADER\r\nSECOND_LINE_BODY\r\n");
			const chunk = Buffer.from(`${"A".repeat(1023)}\n`, "utf8");
			for (let i = 0; i < 16 * 1024; i++) {
				await fh.write(chunk);
			}
		} finally {
			await fh.close();
		}

		// Spy on fsp.readFile to guarantee execRead never calls full-file readFile
		const origReadFile = fsp.readFile;
		let readFileCalled = false;
		fsp.readFile = async (...args) => {
			readFileCalled = true;
			return origReadFile(...args);
		};
		try {
			const rFast = await readTool.execute([bigFile, { maxBytes: 128 }]);
			assert.equal(readFileCalled, false, "read() must not call fsp.readFile");
			assert.ok(rFast.startsWith("FIRST_LINE_HEADER\r\n"));
			assert.match(rFast, /\.\.\. \[truncated \d+ bytes\]$/);

			const rLine1 = await readTool.execute([bigFile, { startLine: 1, endLine: 1, maxBytes: 128 }]);
			assert.equal(readFileCalled, false, "line-range read() must not call fsp.readFile");
			assert.equal(rLine1, "FIRST_LINE_HEADER");

			const rNum = await readTool.execute([bigFile, { startLine: 1, endLine: 2, lineNumbers: true, maxBytes: 128 }]);
			assert.equal(rNum, "L1: FIRST_LINE_HEADER\nL2: SECOND_LINE_BODY");
		} finally {
			fsp.readFile = origReadFile;
		}
	} finally {
		await fsp.rm(tmp, { recursive: true, force: true });
	}
});

test("6. runQuiet() exposes fullOutputPath on 2 MiB success and preserves full >18 MiB failure log including final sentinel", async () => {
	const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "agy-turbo-reg6-"));
	const createdLogs = [];
	try {
		// 2 MiB successful command -> ok: true + fullOutputPath
		const okScript = path.join(tmp, "emit-2m.mjs");
		await fsp.writeFile(
			okScript,
			`const line = "OK_ROW_" + "x".repeat(950) + "\\n"; for (let i = 0; i < 2200; i++) process.stdout.write(line); process.stdout.write("FINAL_OK_SENTINEL\\n");`,
			"utf8",
		);
		const resOk = await execRunQuiet(tmp, { command: `node "${okScript}"`, shell: "pwsh" });
		assert.equal(resOk.ok, true);
		assert.ok(resOk.fullOutputPath, "successful truncated runQuiet must return fullOutputPath");
		createdLogs.push(resOk.fullOutputPath);
		const okLog = await fsp.readFile(resOk.fullOutputPath, "utf8");
		assert.ok(okLog.includes("FINAL_OK_SENTINEL"));

		// Failing vitest-style run must NOT pollute errors with passing ✓ lines mentioning "error"
		const vitestScript = path.join(tmp, "vitest-like.mjs");
		await fsp.writeFile(
			vitestScript,
			`console.log("   ✓ opens unscoped history on discovery error 120ms");
console.log("   ✓ preserves target across timeout and error retry 90ms");
console.log("   × rejects invalid state cleanly 15ms");
console.log("AssertionError: expected true to be false");
process.exit(1);`,
			"utf8",
		);
		const resVitest = await execRunQuiet(tmp, { command: `node "${vitestScript}"`, shell: "pwsh" });
		assert.equal(resVitest.ok, false);
		assert.ok(resVitest.errors.every((l) => !/^\s*[✓✔√]/.test(l)), `passing line leaked into errors: ${JSON.stringify(resVitest.errors)}`);
		assert.ok(resVitest.errors.some((l) => l.includes("AssertionError")));

		// >18 MiB failing command -> ok: false + fullOutputPath with >18 MiB and FINAL_FAIL_SENTINEL
		const failScript = path.join(tmp, "emit-18m-fail.mjs");
		await fsp.writeFile(
			failScript,
			`const chunk = Buffer.from("FAIL_ROW_" + "y".repeat(65520) + "\\n");
for (let i = 0; i < 295; i++) process.stdout.write(chunk);
process.stdout.write("FINAL_FAIL_SENTINEL_18MB\\n");
process.exit(1);`,
			"utf8",
		);
		const resFail = await execRunQuiet(tmp, { command: `node "${failScript}"`, shell: "pwsh" });
		assert.equal(resFail.ok, false);
		assert.equal(resFail.exitCode, 1);
		assert.ok(resFail.fullOutputPath, "failing >18MiB runQuiet must return fullOutputPath");
		createdLogs.push(resFail.fullOutputPath);
		const st = await fsp.stat(resFail.fullOutputPath);
		assert.ok(st.size > 18 * 1024 * 1024, `expected >18 MiB log, got ${st.size} bytes`);
		// Read last 256 bytes of the 18 MiB log to confirm final sentinel survived
		const fh = await fsp.open(resFail.fullOutputPath, "r");
		try {
			const tailBuf = Buffer.alloc(256);
			await fh.read(tailBuf, 0, 256, st.size - 256);
			assert.ok(tailBuf.toString("utf8").includes("FINAL_FAIL_SENTINEL_18MB"));
		} finally {
			await fh.close();
		}
	} finally {
		for (const p of createdLogs) await fsp.unlink(p).catch(() => {});
		await fsp.rm(tmp, { recursive: true, force: true });
	}
});

test("7. context-guard ignores user text mentioning enter_plan_mode and avoids hardcoded 65% text on 512K window", async () => {
	const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "agy-turbo-reg7-"));
	try {
		const hookPath = path.join(pluginRoot, "hooks", "context-guard.mjs");
		const stateFile = path.join(tmp, "state.json");
		const runGuard = (payload) =>
			spawnSync(process.execPath, [hookPath], {
				input: JSON.stringify(payload),
				env: { ...process.env, CONTEXT_GUARD_STATE_FILE: stateFile },
				encoding: "utf8",
			});

		// 7a: User message mentioning enter_plan_mode must NOT diagnose Plan Mode
		const tPath = path.join(tmp, "user-mention.jsonl");
		await fsp.writeFile(
			tPath,
			`${JSON.stringify({ step_index: 10, type: "PLANNER_RESPONSE", model: "gemini-4-neon-high", created_at: "2026-12-05T10:00:00Z", input_tokens: 5000, cache_read_tokens: 95000 })}\n`,
			"utf8",
		);
		runGuard({ conversationId: "conv-mention", transcriptPath: tPath, initialNumSteps: 10 });
		await fsp.appendFile(
			tPath,
			`${JSON.stringify({ step_index: 11, type: "USER_INPUT", content: "Please never call enter_plan_mode or exit_plan_mode in this chat" })}\n` +
				`${JSON.stringify({ step_index: 12, type: "PLANNER_RESPONSE", model: "gemini-4-neon-high", created_at: "2026-12-05T10:01:00Z", input_tokens: 95000, cache_read_tokens: 10000 })}\n`,
			"utf8",
		);
		const rMention = JSON.parse(runGuard({ conversationId: "conv-mention", transcriptPath: tPath, initialNumSteps: 12 }).stdout);
		const md = rMention.injectSteps[0].systemMessage.metadata.user_markdown;
		assert.doesNotMatch(md, /переключение Plan Mode/i, "user text mention must not diagnose Plan Mode toggle");

		// 7b: 165K on 512K window (32%) must NOT say "пройдено 65% окна"
		const t512 = path.join(tmp, "ctx-512k.jsonl");
		await fsp.writeFile(
			t512,
			`${JSON.stringify({ step_index: 15, type: "PLANNER_RESPONSE", model: "gemini-4-neon-high", created_at: "2026-12-05T10:05:00Z", input_tokens: 5000, cache_read_tokens: 160000 })}\n`,
			"utf8",
		);
		const r512 = JSON.parse(runGuard({ conversationId: "conv-512k", transcriptPath: t512, initialNumSteps: 15 }).stdout);
		const md512 = r512.injectSteps[0].systemMessage.metadata.user_markdown;
		assert.doesNotMatch(md512, /пройдено 65% окна/);
		assert.match(md512, /достигнут порог предупреждения \(160K\)/);
	} finally {
		await fsp.rm(tmp, { recursive: true, force: true });
	}
});

test("8. turbo_monitor parser detects larger overwrite, same-size overwrite, and computes tokPerSec from prevPlannerMs", async () => {
	const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "agy-turbo-reg8-"));
	clearParsedCache();
	try {
		const tPath = path.join(tmp, "transcript.jsonl");
		// Initial 2 turns = 111,000 tokens
		const initial =
			`${JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", model: "gemini-4-neon-high", created_at: "2026-12-05T10:00:00Z", input_tokens: 50000, cache_read_tokens: 1000, output_tokens: 200 })}\n` +
			`${JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", model: "gemini-4-neon-high", created_at: "2026-12-05T10:00:10Z", input_tokens: 10000, cache_read_tokens: 101000, output_tokens: 300 })}\n`;
		await fsp.writeFile(tPath, initial, "utf8");
		const d1 = parseTranscript(tPath);
		assert.equal(d1.turnCount, 2);
		assert.equal(d1.totalCtx, 111000);
		assert.equal(d1.tokPerSec, 30); // 300 / 10s

		// Overwrite with a LARGER file containing only 1 turn of 400 tokens
		const biggerOneTurn = `${JSON.stringify({
			step_index: 1,
			type: "PLANNER_RESPONSE",
			model: "gemini-4-neon-high",
			created_at: "2026-12-05T10:05:00Z",
			input_tokens: 400,
			cache_read_tokens: 0,
			output_tokens: 50,
			padding: "Z".repeat(initial.length + 500),
		})}\n`;
		assert.ok(biggerOneTurn.length > initial.length);
		await fsp.writeFile(tPath, biggerOneTurn, "utf8");
		const d2 = parseTranscript(tPath);
		assert.equal(d2.turnCount, 1, "larger overwrite must reset cached turnCount");
		assert.equal(d2.totalCtx, 400, "larger overwrite must reset cached totalCtx");

		// Ordinary append with an intervening non-planner line 0.2s before planner response
		await fsp.appendFile(
			tPath,
			`${JSON.stringify({ step_index: 2, type: "USER_INPUT", created_at: "2026-12-05T10:05:09.800Z", text: "hi" })}\n` +
				`${JSON.stringify({ step_index: 3, type: "PLANNER_RESPONSE", model: "gemini-4-neon-high", created_at: "2026-12-05T10:05:10.000Z", input_tokens: 500, cache_read_tokens: 400, output_tokens: 100 })}\n`,
			"utf8",
		);
		const d3 = parseTranscript(tPath);
		assert.equal(d3.turnCount, 2);
		assert.equal(d3.totalCtx, 900);
		assert.equal(d3.tokPerSec, 10, "tokPerSec must use prevPlannerMs (10s -> 10 tok/s), not intervening USER_INPUT (0.2s -> 500 tok/s)");
	} finally {
		clearParsedCache();
		await fsp.rm(tmp, { recursive: true, force: true });
	}
});

test("9-12. New scenarios: write(undefined) preserves file, NaN options sanitized, read-guard flat payload, mcp-bridge reload, prune maxFiles=0", async () => {
	const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "agy-turbo-reg9-"));
	try {
		// 9. write() with undefined must NOT truncate existing file
		const { globals } = buildLocalTools(() => tmp);
		const writeTool = globals.find((g) => g.name === "write");
		const cfg = path.join(tmp, "config.json");
		await fsp.writeFile(cfg, '{"important":true}', "utf8");
		await assert.rejects(() => writeTool.execute([cfg, undefined]), /write requires content/i);
		assert.equal(await fsp.readFile(cfg, "utf8"), '{"important":true}');

		// 10. sandbox NaN timeoutMs / maxOutputChars sanitization
		const runner = makeRunner(tmp);
		const resNan = await runner.execute({
			code: 'return "ok-" + "x".repeat(100);',
			timeoutMs: "60s",
			maxOutputChars: "lots",
		});
		assert.equal(resNan.isError, false, `unexpected error: ${resNan.text}`);
		assert.ok(resNan.text.includes("ok-"));
		assert.doesNotMatch(resNan.text, /truncated NaN/i);

		// 10b. mcp-bridge reloadConfigsAndCache preserves live pool schemas & prunes removed servers
		const cfgPath = path.join(tmp, "mcp.json");
		await fsp.writeFile(cfgPath, JSON.stringify({ mcpServers: { kept: { command: "node", args: ["-v"] }, gone: { command: "node", args: ["-v"] } } }), "utf8");
		const br = new McpBridge({ configSources: [{ path: cfgPath, source: "test" }], pluginsRoot: path.join(tmp, "no-p"), cacheDir: path.join(tmp, "no-c") });
		let closedGone = false;
		const keptTools = new Map([["ping", { name: "ping", description: "Ping", inputSchema: { type: "object" }, source: "live" }]]);
		br.pool.set("kept", { client: { close: async () => {} }, tools: keptTools });
		br.pool.set("gone", { client: { close: async () => { closedGone = true; } }, tools: new Map() });
		await fsp.writeFile(cfgPath, JSON.stringify({ mcpServers: { kept: { command: "node", args: ["-v"] } } }), "utf8");
		br.reloadConfigsAndCache();
		assert.equal(br.pool.has("gone"), false, "removed server must be pruned from pool");
		assert.equal(closedGone, true, "removed server client must be closed");
		assert.ok(br.getAllIndexedTools().some((t) => t.server === "kept" && t.name === "ping"), "live server tools must remain indexed after reload");

		// 11. read-guard flat tool_name/tool_input payload shape (>12 KiB, >310 lines)
		const bigTxt = path.join(tmp, "big-flat.txt");
		await fsp.writeFile(bigTxt, Array.from({ length: 400 }, (_, i) => `row-${String(i).padStart(4, "0")}-${"x".repeat(40)}`).join("\n"), "utf8");
		const rgRes = spawnSync(process.execPath, [path.join(pluginRoot, "hooks", "read-guard.mjs")], {
			input: JSON.stringify({ tool_name: "read_file", tool_input: { Path: bigTxt } }),
			encoding: "utf8",
		});
		const rgOut = JSON.parse(rgRes.stdout);
		assert.equal(rgOut.decision, "allow");
		assert.equal(rgOut.overwrite?.EndLine, 250, "flat tool_name/tool_input payload must be capped to 250 lines");

		// 12. pruneTempOverflowDir with maxFiles: 0 reports actual remaining count
		const pruneDir = path.join(tmp, "prune0");
		await fsp.mkdir(pruneDir, { recursive: true });
		await fsp.writeFile(path.join(pruneDir, "out-1-aaa.txt"), "hi", "utf8");
		const pr = await pruneTempOverflowDir(pruneDir, { maxAgeMs: 0, maxFiles: 0 });
		assert.equal(pr.remaining, 1);
	} finally {
		await fsp.rm(tmp, { recursive: true, force: true });
	}
});

test("13. context-guard read-drip detector fires on >=5 reads/searches across >=4 turns with 0 repl_execute, respects cooldown/max-2, and merges with other alerts", async () => {
	const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "agy-turbo-reg13-"));
	try {
		const hookPath = path.join(pluginRoot, "hooks", "context-guard.mjs");
		const stateFile = path.join(tmp, "state.json");
		const runGuard = (payload) => {
			const res = spawnSync(process.execPath, [hookPath], {
				input: JSON.stringify(payload),
				env: { ...process.env, CONTEXT_GUARD_STATE_FILE: stateFile },
				encoding: "utf8",
			});
			assert.equal(res.status, 0, res.stderr);
			return JSON.parse(res.stdout);
		};

		// 13a: 4 turns with 4 read_file + 2 fast_batch_search (6 calls >= 5, 4 turns >= 4, 0 repl_execute) -> fires once
		const tDrip = path.join(tmp, "drip.jsonl");
		const dripLines = [
			{ step_index: 1, type: "PLANNER_RESPONSE", model: "gemini-4-neon-high", created_at: "2026-12-06T10:00:00Z", input_tokens: 5000, cache_read_tokens: 20000, tool_calls: [{ name: "mcp_agy-fast_fast_batch_search" }] },
			{ step_index: 3, type: "PLANNER_RESPONSE", model: "gemini-4-neon-high", created_at: "2026-12-06T10:00:10Z", input_tokens: 5000, cache_read_tokens: 25000, tool_calls: [{ name: "read_file" }, { name: "read_file" }] },
			{ step_index: 5, type: "PLANNER_RESPONSE", model: "gemini-4-neon-high", created_at: "2026-12-06T10:00:20Z", input_tokens: 5000, cache_read_tokens: 30000, tool_calls: [{ name: "mcp_agy-fast_fast_batch_search" }] },
			{ step_index: 7, type: "PLANNER_RESPONSE", model: "gemini-4-neon-high", created_at: "2026-12-06T10:00:30Z", input_tokens: 5000, cache_read_tokens: 35000, tool_calls: [{ name: "read_file" }, { name: "read_file" }] },
		];
		await fsp.writeFile(tDrip, `${dripLines.map((o) => JSON.stringify(o)).join("\n")}\n`, "utf8");

		const r1 = runGuard({ conversationId: "conv-drip", transcriptPath: tDrip, initialNumSteps: 10 });
		assert.ok(r1.injectSteps?.length === 1, "Expected 1 injected step on read-drip");
		assert.match(r1.injectSteps[0].systemMessage.systemMessage, /\[agy-turbo\] 4 read_file \+ 2 batch_search over 4 turns/);

		// 13b: Cooldown 30 steps -> step 25 must NOT fire
		const rCooldown = runGuard({ conversationId: "conv-drip", transcriptPath: tDrip, initialNumSteps: 25 });
		assert.deepEqual(rCooldown, {});

		// 13c: Step 40 (>= 30 steps later) -> fires 2nd time AND merges with context-guard alert when ctx >= 80K
		await fsp.appendFile(
			tDrip,
			`${JSON.stringify({ step_index: 39, type: "PLANNER_RESPONSE", model: "gemini-4-neon-high", created_at: "2026-12-06T10:02:00Z", input_tokens: 10000, cache_read_tokens: 80000, tool_calls: [{ name: "read_file" }] })}\n`,
			"utf8",
		);
		const r2 = runGuard({ conversationId: "conv-drip", transcriptPath: tDrip, initialNumSteps: 40 });
		assert.equal(r2.injectSteps?.length, 1, "Must merge context-guard and agy-turbo drip nudge into 1 systemMessage");
		const mergedMsg = r2.injectSteps[0].systemMessage.systemMessage;
		assert.match(mergedMsg, /\[context-guard\]/);
		assert.match(mergedMsg, /\[agy-turbo\]/);

		// 13d: Max 2 times per chat -> step 80 (+40 steps) must NOT fire a 3rd time
		const rMax = runGuard({ conversationId: "conv-drip", transcriptPath: tDrip, initialNumSteps: 80 });
		assert.deepEqual(rMax, {});

		// 13e: Presence of repl_execute in the last 10 turns suppresses the nudge
		const tWithRepl = path.join(tmp, "drip-repl.jsonl");
		const withReplLines = [
			...dripLines,
			{ step_index: 9, type: "PLANNER_RESPONSE", model: "gemini-4-neon-high", created_at: "2026-12-06T10:00:40Z", input_tokens: 5000, cache_read_tokens: 38000, tool_calls: [{ name: "mcp_agy-turbo_repl_execute" }] },
		];
		await fsp.writeFile(tWithRepl, `${withReplLines.map((o) => JSON.stringify(o)).join("\n")}\n`, "utf8");
		const rRepl = runGuard({ conversationId: "conv-repl", transcriptPath: tWithRepl, initialNumSteps: 10 });
		assert.deepEqual(rRepl, {});
	} finally {
		await fsp.rm(tmp, { recursive: true, force: true });
	}
});

test("14. Direct lang='python', digest()/compact(), safeSlice(), and JSONL distill()", async () => {
	const { CodeModeRunner } = await import("../src/sandbox.mjs");
	const { safeSlice, smartDigest, compactLog } = await import("../src/digest.mjs");
	const { buildLocalTools } = await import("../src/tools-local.mjs");
	const { McpBridge } = await import("../src/mcp-bridge.mjs");
	const { ToolSearchEngine } = await import("../src/search.mjs");

	const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "agy-turbo-reg14-"));
	try {
		const { specs } = buildLocalTools(() => tmp);
		const bridge = new McpBridge({ getRoots: () => [] });
		const search = new ToolSearchEngine({ localSpecs: specs, mcpBridge: bridge });
		const runner = new CodeModeRunner({ mcpBridge: bridge, searchEngine: search, getDefaultCwd: () => tmp });

		// 14a: Direct Python without JS escaping (${}, backticks, quotes)
		const pyRes = await runner.execute({
			lang: "python",
			args: ["world"],
			code: "import sys\nx = '${not_js} `backtick`'\nprint(x, sys.argv[1])",
		});
		assert.equal(pyRes.isError, false, pyRes.text);
		assert.match(pyRes.text, /\$\{not_js\} `backtick` world/);

		// 14b: Unsupported lang rejected cleanly
		const badLang = await runner.execute({ lang: "ruby", code: "puts 1" });
		assert.equal(badLang.isError, true);
		assert.match(badLang.text, /Unsupported lang/);

		// 14c: compactLog & smartDigest + surrogate-safe safeSlice
		const log = Array.from({ length: 40 }, (_, i) => `PASS test_${i}.mjs`).join("\n") + "\nError: assertion failed at foo:12\n";
		const compacted = compactLog(log, { maxChars: 400 });
		assert.match(compacted, /Error: assertion failed/);
		assert.ok(compacted.length <= 400);

		const emoji = "```js\n" + "😀".repeat(20);
		const sliced = safeSlice(emoji, 18);
		assert.ok(sliced.endsWith("\n```"));
		assert.ok(!/[\uD800-\uDBFF]$/.test(sliced.slice(0, -4)));

		const dig = smartDigest('{"a":1,"b":2}\n', { maxChars: 300 });
		assert.equal(dig.kind, "json");

		// 14d: distill() on multi-line JSONL
		const distillSpec = specs.find((s) => s.name === "distill");
		const jsonl = '{"ok":true,"id":1}\n{"ok":false,"error":"boom","id":2}\n';
		const dRes = await distillSpec.run({ data: jsonl }, {});
		assert.equal(dRes.totalCount, 2);
		assert.equal(dRes.errorCount, 1);
	} finally {
		await fsp.rm(tmp, { recursive: true, force: true });
	}
});

test("15. safeSlice small fence cap, decimal error counts, multi-file diff without git header, search maxChars, and Python # @options", async () => {
	const { CodeModeRunner } = await import("../src/sandbox.mjs");
	const { safeSlice, compactLog, digestDiff } = await import("../src/digest.mjs");
	const { buildLocalTools } = await import("../src/tools-local.mjs");
	const { McpBridge } = await import("../src/mcp-bridge.mjs");
	const { ToolSearchEngine } = await import("../src/search.mjs");

	const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "agy-turbo-reg15-"));
	try {
		// 15a: safeSlice never exceeds maxChars even on short opener
		const sSmall = safeSlice("```abcdef", 3);
		assert.ok(sSmall.length <= 3, `expected <=3 chars, got ${sSmall.length}`);

		// 15b: "Errors: 0.5" and "1.0 errors" are NOT suppressed as zero counts
		const decLog = "PASS ok1\nErrors: 0.5\n1.0 errors in module\n0 errors in clean\n";
		const decOut = compactLog(decLog, { maxChars: 600 });
		assert.match(decOut, /Errors: 0\.5/);
		assert.match(decOut, /1\.0 errors/);

		// 15c: digestDiff splits multi-file unified diff without `diff --git`
		const multiDiff = [
			"--- a/one.js",
			"+++ b/one.js",
			"@@ -1 +1 @@",
			"-a",
			"+b",
			"--- a/two.js",
			"+++ b/two.js",
			"@@ -1 +1 @@",
			"-x",
			"+y",
			" ".repeat(500),
		].join("\n");
		const dOut = digestDiff(multiDiff, { maxChars: 350 });
		assert.match(dOut, /Diff summary \(2 files/);

		// 15d: formatSearchReport enforces strict maxChars cap
		const { specs } = buildLocalTools(() => tmp);
		const bridge = new McpBridge({ getRoots: () => [] });
		const search = new ToolSearchEngine({ localSpecs: specs, mcpBridge: bridge });
		const rep = search.formatSearchReport({ query: "read", limit: 10, maxChars: 220 });
		assert.ok(rep.length <= 220, `expected <=220 chars, got ${rep.length}`);

		// 15e: Python # @options directive is stripped and respected
		const runner = new CodeModeRunner({ mcpBridge: bridge, searchEngine: search, getDefaultCwd: () => tmp });
		const pyRes = await runner.execute({
			lang: "python",
			code: '# @options: {"max_output_tokens": 30}\nprint("X" * 300)',
		});
		assert.equal(pyRes.isError, false, pyRes.text);
		assert.match(pyRes.text, /truncated/);
	} finally {
		await fsp.rm(tmp, { recursive: true, force: true });
	}
});

test("16. bgStart/bgWait/bgStatus/bgKill handles >170s builds synchronously without host async notifications", async () => {
	const { execBgStart, execBgWait, execBgStatus, execBgKill } = await import("../src/tools-local.mjs");
	const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "agy-turbo-reg16-"));
	const logs = [];
	try {
		const cmd = `node -e "console.log('BG_START'); setTimeout(() => { console.log('BG_DONE'); process.exit(0); }, 700)"`;
		const started = await execBgStart(tmp, { command: cmd });
		logs.push(started.logPath);
		assert.ok(started.jobId.startsWith("bg-"));
		assert.equal(started.running, true);

		const st1 = execBgStatus(started.jobId);
		assert.equal(st1.jobId, started.jobId);

		// Short wait hits timeout while still running, then second wait sees completion
		const w1 = await execBgWait(started.jobId, { timeoutMs: 200 });
		assert.equal(w1.timedOut, true);
		assert.equal(w1.running, true);

		const w2 = await execBgWait(started.jobId, { timeoutMs: 5000 });
		assert.equal(w2.running, false);
		assert.equal(w2.ok, true);
		assert.equal(w2.exitCode, 0);
		assert.ok(w2.tail.some((l) => l.includes("BG_DONE")), `Expected BG_DONE in ${JSON.stringify(w2.tail)}`);

		// Kill a sleeper job
		const sleeper = await execBgStart(tmp, { command: `node -e "setTimeout(() => {}, 30000)"` });
		logs.push(sleeper.logPath);
		const k = await execBgKill(sleeper.jobId);
		assert.equal(k.killed, true);
	} finally {
		for (const p of logs) await fsp.unlink(p).catch(() => {});
		await fsp.rm(tmp, { recursive: true, force: true });
	}
});
