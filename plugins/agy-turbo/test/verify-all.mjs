import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { McpClient, StdioTransport } from "@earendil-works/pi-mcp";
import { McpBridge } from "../src/mcp-bridge.mjs";
import { CodeModeRunner, pruneTempOverflowDir } from "../src/sandbox.mjs";
import { ToolSearchEngine } from "../src/search.mjs";
import { buildLocalTools, execGlob, execGrep, execRunQuiet, findRgBinary, resetBinaryCaches } from "../src/tools-local.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pluginRoot = path.resolve(__dirname, "..");
const hookScript = path.join(pluginRoot, "hooks", "read-guard.mjs");
const contextHookScript = path.join(pluginRoot, "hooks", "context-guard.mjs");

function runHook(stdinText, extraEnv = {}) {
	const env = { ...process.env };
	for (const k of [
		"READ_GUARD_DISABLED",
		"READ_GUARD_CAP_LINES",
		"READ_GUARD_TRIGGER_LINES",
		"READ_GUARD_MIN_BYTES",
		"READ_GUARD_DENSE_BYTES",
	]) {
		delete env[k];
	}
	Object.assign(env, extraEnv);
	return spawnSync(process.execPath, [hookScript], {
		input: stdinText,
		encoding: "utf8",
		cwd: pluginRoot,
		env,
		timeout: 5000,
	});
}

function runContextGuard(stdinText, extraEnv = {}) {
	const env = { ...process.env };
	for (const k of [
		"CONTEXT_GUARD_DISABLED",
		"CONTEXT_GUARD_MIN_STEPS",
		"CONTEXT_GUARD_WARN_1",
		"CONTEXT_GUARD_WARN_2",
		"CONTEXT_GUARD_COLLAPSE_MIN_CTX",
		"CONTEXT_GUARD_COLLAPSE_MAX_PCT",
		"CONTEXT_GUARD_KV_REMINDER_CTX",
		"CONTEXT_GUARD_DROP_MIN_PREV_CACHE",
		"CONTEXT_GUARD_DROP_RATIO",
		"CONTEXT_GUARD_STATE_FILE",
	]) {
		delete env[k];
	}
	Object.assign(env, extraEnv);
	return spawnSync(process.execPath, [contextHookScript], {
		input: stdinText,
		encoding: "utf8",
		cwd: pluginRoot,
		env,
		timeout: 5000,
	});
}

const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "agy-turbo-test-"));
const workDir = path.join(tmpRoot, "workspace");
await fsp.mkdir(path.join(workDir, "src"), { recursive: true });

// Mock plugin MCP discovery directory
const mockPluginsRoot = path.join(tmpRoot, "plugins");
const samplePluginDir = path.join(mockPluginsRoot, "sample-plugin");
await fsp.mkdir(samplePluginDir, { recursive: true });
await fsp.writeFile(
	path.join(samplePluginDir, "plugin.json"),
	JSON.stringify({ name: "sample-plugin" }),
	"utf8",
);
await fsp.writeFile(
	path.join(pluginRoot, "test", "mock-mcp-copy.mjs"),
	await fsp.readFile(path.join(pluginRoot, "test", "mock-mcp.mjs"), "utf8"),
	"utf8",
);
await fsp.copyFile(
	path.join(pluginRoot, "test", "mock-mcp.mjs"),
	path.join(samplePluginDir, "plugin-srv.mjs"),
);
await fsp.unlink(path.join(pluginRoot, "test", "mock-mcp-copy.mjs")).catch(() => {});

// Put a symlink/junction to node_modules in samplePluginDir so plugin-srv.mjs resolves @modelcontextprotocol/sdk
await fsp.symlink(
	path.join(pluginRoot, "node_modules"),
	path.join(samplePluginDir, "node_modules"),
	"junction",
);

await fsp.writeFile(
	path.join(samplePluginDir, "mcp_config.json"),
	JSON.stringify({
		mcpServers: {
			sample: {
				command: process.execPath,
				args: ["${PLUGIN_ROOT}/plugin-srv.mjs"],
			},
		},
	}),
	"utf8",
);

const disabledPluginDir = path.join(mockPluginsRoot, "off-plugin");
await fsp.mkdir(disabledPluginDir, { recursive: true });
await fsp.writeFile(
	path.join(disabledPluginDir, "mcp_config.json"),
	JSON.stringify({
		mcpServers: {
			off: { command: process.execPath, args: ["${PLUGIN_ROOT}/nope.mjs"] },
		},
	}),
	"utf8",
);
const mockUserConfigPath = path.join(tmpRoot, "config.json");
await fsp.writeFile(
	mockUserConfigPath,
	JSON.stringify({ plugins: { "off-plugin": { enabled: false } } }),
	"utf8",
);

const mockCacheRoot = path.join(tmpRoot, "mcp-cache");
const sampleCacheDir = path.join(mockCacheRoot, "sample-plugin_sample");
await fsp.mkdir(sampleCacheDir, { recursive: true });
await fsp.writeFile(
	path.join(sampleCacheDir, "echo.json"),
	JSON.stringify({
		name: "echo",
		description: "Echo from plugin MCP server.",
		inputSchema: { type: "object", properties: { message: { type: "string" } }, required: ["message"] },
	}),
	"utf8",
);

const results = [];
async function test(name, fn) {
	const t0 = Date.now();
	try {
		await fn();
		results.push({ name, ok: true, ms: Date.now() - t0 });
		console.log(`PASS ${name} (${Date.now() - t0}ms)`);
	} catch (error) {
		results.push({ name, ok: false, ms: Date.now() - t0, error });
		console.error(`FAIL ${name}: ${error.stack || error.message}`);
	}
}

const bridge = new McpBridge({
	configSources: [],
	pluginsRoot: mockPluginsRoot,
	userConfigPath: mockUserConfigPath,
	cacheDir: mockCacheRoot,
});
const { specs: localSpecs } = buildLocalTools(() => workDir);
const searchEngine = new ToolSearchEngine({ localSpecs, mcpBridge: bridge });
const runner = new CodeModeRunner({
	mcpBridge: bridge,
	searchEngine,
	getDefaultCwd: () => workDir,
});

try {
	await test("1. File helpers (write, read, readJson, edit, ls, glob, grep)", async () => {
		const res = await runner.execute({
			code: `
				await write("src/config.ts", "export const retryPolicy = {\\n  maxAttempts: 3,\\n};\\n");
				await write({ path: "src/meta.json", content: JSON.stringify({ name: "demo", ver: 1 }) });
				const raw = await read("src/config.ts");
				const line2 = await read("src/config.ts", { startLine: 2, endLine: 2 });
				const meta = await readJson("src/meta.json");
				const e1 = await edit("src/config.ts", "maxAttempts: 3", "maxAttempts: 5");
				const entries = await ls("src");
				const globbed = await glob("**/*.ts");
				const grepped = await grep("maxAttempts", { path: "src" });
				return { rawHas3: raw.includes("3"), line2: line2.trim(), meta, e1: e1.replacements, entries: entries.map(x => x.name), globbed, totalMatches: grepped.totalMatches };
			`,
		});
		assert.equal(res.isError, false, res.text);
		const data = JSON.parse(res.text.slice(res.text.indexOf("{")));
		assert.equal(data.rawHas3, true);
		assert.equal(data.line2, "maxAttempts: 3,");
		assert.deepEqual(data.meta, { name: "demo", ver: 1 });
		assert.equal(data.e1, 1);
		assert.deepEqual(data.entries, ["config.ts", "meta.json"]);
		assert.deepEqual(data.globbed, ["src/config.ts"]);
		assert.equal(data.totalMatches, 1);
	});

	await test("2. Lazy $ template avoids double-execution across async ticks + UTF-8 PowerShell & Python", async () => {
		const res = await runner.execute({
			code: `
				await write("src/counter.txt", "");
				const cmd = $\`printf 'x' >> src/counter.txt\`;
				await ls("src");
				await cmd.nothrow();
				const countTxt = await read("src/counter.txt");
				const py = await python(String.raw\`
import json, sys
print(json.dumps({"arg": sys.argv[1]}, ensure_ascii=False))
\`, { args: ["Привет — №1"] });
				return { countLen: countTxt.length, py: JSON.parse(py.stdout) };
			`,
		});
		assert.equal(res.isError, false, res.text);
		const data = JSON.parse(res.text.slice(res.text.indexOf("{")));
		assert.equal(data.countLen, 1, "Expected lazy $ command to execute only once!");
		assert.equal(data.py.arg, "Привет — №1");
	});

	await test("3. Built-in distill() summarizes JSON arrays and multi-line logs with 100% of errors", async () => {
		const res = await runner.execute({
			code: `
				const items = Array.from({ length: 50 }, (_, i) => ({
					id: i + 1,
					ok: i !== 17,
					...(i === 17 ? { error: "Database timeout on row 18" } : {}),
				}));
				const jsonSummary = await distill(items);
				const logText = ["INFO boot", "INFO step 1", "ERROR failed to bind port 8080", "INFO cleanup"].join("\\n");
				const logSummary = await distill(logText);
				return { jsonSummary, logSummary };
			`,
		});
		assert.equal(res.isError, false, res.text);
		const data = JSON.parse(res.text.slice(res.text.indexOf("{")));
		assert.equal(data.jsonSummary.totalCount, 50);
		assert.equal(data.jsonSummary.sample.length, 3);
		assert.equal(data.jsonSummary.errorCount, 1);
		assert.equal(data.logSummary.totalLines, 4);
		assert.equal(data.logSummary.errorCount, 1);
		assert.match(data.logSummary.errors[0], /ERROR failed to bind port 8080/);
	});

	await test("4. Plugin-aware McpBridge discovers enabled plugins, expands ${PLUGIN_ROOT}, skips disabled, and supports short aliases", async () => {
		const servers = bridge.listServers();
		assert.ok(servers.some((s) => s.name === "sample-plugin_sample" && s.configured === true));
		assert.ok(!servers.some((s) => s.name.includes("off-plugin")), "Disabled plugin must be skipped");

		const sig = searchEngine.describeTool("sample.echo");
		assert.ok(sig?.callExample.includes('"sample"'), `Unexpected callExample: ${sig?.callExample}`);

		const res = await runner.execute({
			code: `
				const echoed = await mcp.call("sample", "echo", { message: "via-short-alias" });
				const added = await mcp.call("sample-plugin_sample", "add", { a: 20, b: 22 });
				await mcp.disconnect("sample");
				return { echoed, added };
			`,
		});
		assert.equal(res.isError, false, res.text);
		const data = JSON.parse(res.text.slice(res.text.indexOf("{")));
		assert.equal(data.echoed, "echo:via-short-alias");
		assert.deepEqual(data.added, { sum: 42 });
	});

	await test("5. Full E2E MCP Stdio Server (src/server.mjs) handshake + execute + search_tools", async () => {
		const client = new McpClient({
			name: "verify-harness",
			version: "1.1.0",
			roots: [{ uri: pathToFileURL(workDir).href, name: "workspace" }],
		});
		const transport = new StdioTransport({
			command: process.execPath,
			args: [path.join(pluginRoot, "src", "server.mjs")],
			cwd: pluginRoot,
			stderr: "pipe",
		});
		try {
			await client.connect(transport);
			const tools = await client.listTools();
			assert.deepEqual(tools.map((t) => t.name).sort(), ["execute", "run_quiet", "search_tools"]);
			const searchRes = await client.callTool("search_tools", { query: "distill", limit: 3 });
			assert.match(searchRes.content[0].text, /distill/);
			const quietRes = await client.callTool("run_quiet", { command: "node -v" });
			const quietJson = JSON.parse(quietRes.content[0].text);
			assert.equal(quietJson.ok, true);
			assert.match(quietJson.summary[0], /^v\d+/);
			const quietAliasRes = await client.callTool("run_quiet", { cmd: "node -v" });
			const quietAliasJson = JSON.parse(quietAliasRes.content[0].text);
			assert.equal(quietAliasJson.ok, true);
			const quietMissingRes = await client.callTool("run_quiet", {});
			assert.equal(quietMissingRes.isError, true);
		} finally {
			await client.close();
		}
	});

	await test("6. PreToolUse Read Guard (Node.js) caps large text & SVG & dense files, respects ranges/exemptions/file://, and fails open", async () => {
		const bigTxt = path.join(workDir, "huge.txt");
		await fsp.writeFile(bigTxt, Array.from({ length: 400 }, (_, i) => `${i}: ${"x".repeat(50)}\n`).join(""), "utf8");

		// Unbounded large text -> capped 1..250
		const r1 = runHook(JSON.stringify({ toolCall: { name: "read_file", args: { Path: bigTxt } } }));
		assert.equal(r1.status, 0);
		assert.deepEqual(JSON.parse(r1.stdout), { decision: "allow", overwrite: { StartLine: 1, EndLine: 250 } });

		// file:// URI + large .svg -> capped 1..250
		const bigSvg = path.join(workDir, "diagram.svg");
		await fsp.writeFile(bigSvg, `<svg>\n${Array.from({ length: 350 }, () => `<path d="${"M0 0 ".repeat(15)}"/>\n`).join("")}</svg>`, "utf8");
		const rSvg = runHook(JSON.stringify({ toolCall: { name: "read_file", args: { Path: pathToFileURL(bigSvg).href } } }));
		assert.deepEqual(JSON.parse(rSvg.stdout), { decision: "allow", overwrite: { StartLine: 1, EndLine: 250 } });

		// Dense multi-line file (>32 KiB, 80 lines) -> proportionally capped
		const denseJson = path.join(workDir, "dense.json");
		await fsp.writeFile(denseJson, Array.from({ length: 80 }, () => `${"a".repeat(600)}\n`).join(""), "utf8");
		const rDense = runHook(JSON.stringify({ toolCall: { name: "read_file", args: { Path: "dense.json" } }, workspacePaths: [workDir] }));
		const parsedDense = JSON.parse(rDense.stdout);
		assert.equal(parsedDense.decision, "allow");
		assert.ok(parsedDense.overwrite.EndLine >= 10 && parsedDense.overwrite.EndLine < 80);

		// Explicit StartLine + EndLine within <400 lines -> untouched allow
		const rExplicit = runHook(JSON.stringify({ toolCall: { name: "read_file", args: { Path: bigTxt, StartLine: 50, EndLine: 120 } } }));
		assert.deepEqual(JSON.parse(rExplicit.stdout), { decision: "allow" });

		// Wide explicit range (e - s + 1 > 400, e.g. 1..401 = 401 lines) -> capped to s..s+maxRange-1 (400)
		const rWide = runHook(JSON.stringify({ toolCall: { name: "read_file", args: { Path: bigTxt, StartLine: 1, EndLine: 401 } } }));
		assert.deepEqual(JSON.parse(rWide.stdout), { decision: "allow", overwrite: { StartLine: 1, EndLine: 400 } });

		// StartLine-only read on 500-line file (totalLines - s + 1 >= 400) -> capped to s + 399
		const big500 = path.join(workDir, "huge500.txt");
		await fsp.writeFile(big500, Array.from({ length: 500 }, (_, i) => `${i}: ${"z".repeat(40)}`).join("\n"), "utf8");
		const rStartOnly = runHook(JSON.stringify({ toolCall: { name: "read_file", args: { Path: big500, StartLine: 50 } } }));
		assert.deepEqual(JSON.parse(rStartOnly.stdout), { decision: "allow", overwrite: { StartLine: 50, EndLine: 449 } });

		// StartLine-only near EOF (<400 remaining lines) -> untouched allow
		const rStartNearEof = runHook(JSON.stringify({ toolCall: { name: "read_file", args: { Path: big500, StartLine: 200 } } }));
		assert.deepEqual(JSON.parse(rStartNearEof.stdout), { decision: "allow" });

		// Missing trailing newline at exact triggerLines (310 lines, 309 \n) -> capped 1..250
		const noTrail = path.join(workDir, "notrail.txt");
		await fsp.writeFile(noTrail, Array.from({ length: 310 }, (_, i) => `${i}: ${"n".repeat(45)}`).join("\n"), "utf8");
		const rNoTrail = runHook(JSON.stringify({ toolCall: { name: "read_file", args: { Path: noTrail } } }));
		assert.deepEqual(JSON.parse(rNoTrail.stdout), { decision: "allow", overwrite: { StartLine: 1, EndLine: 250 } });

		// Exempt SKILL.md & binary PNG & malformed JSON -> allow
		const skillDoc = path.join(workDir, "SKILL.md");
		await fsp.writeFile(skillDoc, Array.from({ length: 400 }, () => `${"y".repeat(50)}\n`).join(""), "utf8");
		assert.deepEqual(JSON.parse(runHook(JSON.stringify({ toolCall: { name: "read_file", args: { Path: skillDoc } } })).stdout), { decision: "allow" });
		assert.deepEqual(JSON.parse(runHook("{malformed-json").stdout), { decision: "allow" });
	});

	await test("7. PreInvocation Context Guard emits zero-token UI warnings at 160K & 280K, deduplicates, and fails open", async () => {
		const stateFile = path.join(tmpRoot, "ctx-guard-state.json");
		const transcriptPath = path.join(tmpRoot, "transcript.jsonl");
		const env = { CONTEXT_GUARD_STATE_FILE: stateFile };
		const convId = "conv-ctx-test";

		// <80K -> {}
		await fsp.writeFile(
			transcriptPath,
			`${JSON.stringify({ type: "PLANNER_RESPONSE", input_tokens: 5000, cache_read_tokens: 45000 })}\n`,
			"utf8",
		);
		const rLow = runContextGuard(
			JSON.stringify({ conversationId: convId, transcriptPath, initialNumSteps: 20 }),
			env,
		);
		assert.equal(rLow.status, 0);
		assert.deepEqual(JSON.parse(rLow.stdout), {});

		// >=80K -> fires one-time soft KV-cache reminder (Plan Mode / model switch / >=150K image delegation)
		await fsp.appendFile(
			transcriptPath,
			`${JSON.stringify({ type: "PLANNER_RESPONSE", input_tokens: 5000, cache_read_tokens: 90000 })}\n`,
			"utf8",
		);
		const rKvRem = runContextGuard(
			JSON.stringify({ conversationId: convId, transcriptPath, initialNumSteps: 20 }),
			env,
		);
		assert.equal(rKvRem.status, 0);
		const outKvRem = JSON.parse(rKvRem.stdout);
		assert.match(outKvRem.injectSteps[0].systemMessage.systemMessage, /Plan Mode/);
		assert.match(outKvRem.injectSteps[0].systemMessage.systemMessage, /150K/);
		assert.match(outKvRem.injectSteps[0].systemMessage.metadata.user_markdown, /95K/);

		// Next turn at 105K -> soft reminder deduplicated -> {}
		await fsp.appendFile(
			transcriptPath,
			`${JSON.stringify({ type: "PLANNER_RESPONSE", input_tokens: 5000, cache_read_tokens: 100000 })}\n`,
			"utf8",
		);
		const rKvRemDup = runContextGuard(
			JSON.stringify({ conversationId: convId, transcriptPath, initialNumSteps: 21 }),
			env,
		);
		assert.deepEqual(JSON.parse(rKvRemDup.stdout), {});

		// 170K -> fires level 1 with systemMessage: "" + metadata.user_markdown
		await fsp.appendFile(
			transcriptPath,
			`${JSON.stringify({ type: "PLANNER_RESPONSE", input_tokens: 5000, cache_read_tokens: 165000 })}\n`,
			"utf8",
		);
		const rWarn1 = runContextGuard(
			JSON.stringify({ conversationId: convId, transcriptPath, initialNumSteps: 20 }),
			env,
		);
		assert.equal(rWarn1.status, 0);
		const out1 = JSON.parse(rWarn1.stdout);
		assert.equal(out1.injectSteps[0].systemMessage.systemMessage, "");
		assert.match(out1.injectSteps[0].systemMessage.metadata.user_markdown, /170K/);
		assert.match(out1.injectSteps[0].systemMessage.metadata.user_markdown, /97%/);

		// 190K same conversationId -> deduplicated -> {}
		await fsp.appendFile(
			transcriptPath,
			`${JSON.stringify({ type: "PLANNER_RESPONSE", input_tokens: 4000, cache_read_tokens: 186000 })}\n`,
			"utf8",
		);
		const rDup = runContextGuard(
			JSON.stringify({ conversationId: convId, transcriptPath, initialNumSteps: 22 }),
			env,
		);
		assert.deepEqual(JSON.parse(rDup.stdout), {});

		// 290K -> fires level 2 once
		await fsp.appendFile(
			transcriptPath,
			`${JSON.stringify({ type: "PLANNER_RESPONSE", input_tokens: 6000, cache_read_tokens: 284000 })}\n`,
			"utf8",
		);
		const rWarn2 = runContextGuard(
			JSON.stringify({ conversationId: convId, transcriptPath, initialNumSteps: 30 }),
			env,
		);
		const out2 = JSON.parse(rWarn2.stdout);
		assert.equal(
			out2.injectSteps[0].systemMessage.systemMessage,
			"[context-guard] Context >=218K: save a compact working anchor in agydietion scratchpad before compaction and suggest /compact.",
		);
		assert.match(out2.injectSteps[0].systemMessage.metadata.user_markdown, /290K/);

		// Sudden KV-cache collapse on separate conversation (>=50K & <30% cache) -> fires collapse banner once per 10 steps
		const convCollapse = "conv-collapse-test";
		const collapseTranscript = path.join(tmpRoot, "collapse.jsonl");
		await fsp.writeFile(
			collapseTranscript,
			`${JSON.stringify({ type: "PLANNER_RESPONSE", model: "gemini-4-carbon-medium", input_tokens: 60000, cache_read_tokens: 0 })}\n`,
			"utf8",
		);
		const rCol1 = runContextGuard(
			JSON.stringify({ conversationId: convCollapse, transcriptPath: collapseTranscript, initialNumSteps: 14 }),
			env,
		);
		const outCol = JSON.parse(rCol1.stdout);
		assert.match(outCol.injectSteps[0].systemMessage.systemMessage, /KV-cache dropped/);
		assert.match(outCol.injectSteps[0].systemMessage.metadata.user_markdown, /0%/);
		assert.match(outCol.injectSteps[0].systemMessage.metadata.user_markdown, /60K/);

		// Throttled on next step (step 16)
		assert.deepEqual(
			JSON.parse(runContextGuard(JSON.stringify({ conversationId: convCollapse, transcriptPath: collapseTranscript, initialNumSteps: 16 }), env).stdout),
			{},
		);

		// Proactive modelName switch detection at >=80K
		const convSwitch = "conv-switch-test";
		const switchTranscript = path.join(tmpRoot, "switch.jsonl");
		await fsp.writeFile(
			switchTranscript,
			`${JSON.stringify({ type: "PLANNER_RESPONSE", model: "gemini-4-neon-medium", input_tokens: 5000, cache_read_tokens: 100000 })}\n`,
			"utf8",
		);
		const rSwitch = runContextGuard(
			JSON.stringify({
				conversationId: convSwitch,
				transcriptPath: switchTranscript,
				initialNumSteps: 20,
				modelName: "gemini-4-hydrogen-medium",
			}),
			env,
		);
		const outSwitch = JSON.parse(rSwitch.stdout);
		assert.match(outSwitch.injectSteps[0].systemMessage.systemMessage, /Model switched/);
		assert.match(outSwitch.injectSteps[0].systemMessage.metadata.user_markdown, /gemini-4-hydrogen-medium/);

		// >=3 collapses at >=150K within 50 steps -> /compact warning
		const convHeavy = "conv-heavy-collapse";
		const heavyTranscript = path.join(tmpRoot, "heavy-collapse.jsonl");
		await fsp.writeFile(
			heavyTranscript,
			`${JSON.stringify({ type: "PLANNER_RESPONSE", model: "gemini-4-neon-medium", input_tokens: 160000, cache_read_tokens: 0 })}\n`,
			"utf8",
		);
		runContextGuard(JSON.stringify({ conversationId: convHeavy, transcriptPath: heavyTranscript, initialNumSteps: 10 }), env);
		runContextGuard(JSON.stringify({ conversationId: convHeavy, transcriptPath: heavyTranscript, initialNumSteps: 25 }), env);
		const rHeavy3 = runContextGuard(JSON.stringify({ conversationId: convHeavy, transcriptPath: heavyTranscript, initialNumSteps: 40 }), env);
		const outHeavy3 = JSON.parse(rHeavy3.stdout);
		assert.match(outHeavy3.injectSteps[0].systemMessage.systemMessage, /\/compact/);

		// SessionStart emits zero-token Turbo Monitor pill for main chats, {} for subagents
		const rSessMain = runContextGuard(JSON.stringify({ hookEventName: "SessionStart", conversationId: convId }), env);
		const outSess = JSON.parse(rSessMain.stdout);
		assert.equal(outSess.injectSteps[0].systemMessage.systemMessage, "");
		assert.match(outSess.injectSteps[0].systemMessage.metadata.user_markdown, /sidecar:\/\/agy-turbo\/turbo_monitor\//);
		assert.deepEqual(
			JSON.parse(runContextGuard(JSON.stringify({ hookEventName: "SessionStart", isSubagent: true }), env).stdout),
			{},
		);

		// Missing transcript & malformed stdin -> fail open {}
		assert.deepEqual(
			JSON.parse(runContextGuard(JSON.stringify({ conversationId: convId, transcriptPath: path.join(tmpRoot, "missing.jsonl"), initialNumSteps: 25 }), env).stdout),
			{},
		);
		assert.deepEqual(JSON.parse(runContextGuard("{broken-json", env).stdout), {});
	});

	await test("8. apply-edits-guard, pwsh-aware runQuiet, rg --json grep(contextLines), and astExtract (Rust #[attr] + Svelte)", async () => {
		const runApplyGuard = (stdinText) =>
			spawnSync(process.execPath, [path.join(pluginRoot, "hooks", "apply-edits-guard.mjs")], {
				input: stdinText,
				encoding: "utf8",
			});

		// >=2 edits without bestEffort -> preserve agy-fast atomicity (no implicit bestEffort override)
		const ag1 = JSON.parse(runApplyGuard(JSON.stringify({ toolCall: { name: "mcp_agy-fast_fast_apply_edits", args: { edits: [{ path: "a" }, { path: "b" }] } } })).stdout);
		assert.deepEqual(ag1, { decision: "allow" });
		// 1 edit or explicit bestEffort: false -> untouched allow
		const ag2 = JSON.parse(runApplyGuard(JSON.stringify({ toolCall: { name: "mcp_agy-fast_fast_apply_edits", args: { edits: [{ path: "a" }] } } })).stdout);
		assert.deepEqual(ag2, { decision: "allow" });
		const ag3 = JSON.parse(runApplyGuard(JSON.stringify({ toolCall: { name: "mcp_agy-fast_fast_apply_edits", args: { edits: [{ path: "a" }, { path: "b" }], bestEffort: false } } })).stdout);
		assert.deepEqual(ag3, { decision: "allow" });

		// Ambiguous bare 1-line target on an existing file -> pre-flight deny with line numbers;
		// adding startLine/endLine or replaceAll: true or unique context -> allowed cleanly.
		const dupFile = path.join(workDir, "dup-target.ts");
		await fsp.writeFile(
			dupFile,
			Array.from({ length: 320 }, (_, i) => (i === 10 || i === 150 || i === 300 ? "  return ok;" : `  const v${i} = ${i};`)).join("\n"),
			"utf8",
		);
		const agAmbig = JSON.parse(
			runApplyGuard(
				JSON.stringify({
					workspacePaths: [workDir],
					toolCall: {
						name: "mcp_agy-fast_fast_apply_edits",
						args: { edits: [{ path: "dup-target.ts", hunks: [{ target: "  return ok;", replacement: "  return done;" }] }] },
					},
				}),
			).stdout,
		);
		assert.equal(agAmbig.decision, "deny");
		assert.match(agAmbig.reason, /matched 3 times/);
		assert.match(agAmbig.reason, /11, 151, 301/);

		const agBounded = JSON.parse(
			runApplyGuard(
				JSON.stringify({
					workspacePaths: [workDir],
					toolCall: {
						name: "mcp_agy-fast_fast_apply_edits",
						args: {
							edits: [
								{ path: "dup-target.ts", hunks: [{ target: "  return ok;", replacement: "  return done;", startLine: 10, endLine: 15 }] },
							],
						},
					},
				}),
			).stdout,
		);
		assert.deepEqual(agBounded, { decision: "allow" });

		const agReplaceAll = JSON.parse(
			runApplyGuard(
				JSON.stringify({
					workspacePaths: [workDir],
					toolCall: {
						name: "mcp_agy-fast_fast_apply_edits",
						args: {
							edits: [
								{ path: "dup-target.ts", hunks: [{ target: "  return ok;", replacement: "  return done;", replaceAll: true }] },
							],
						},
					},
				}),
			).stdout,
		);
		assert.deepEqual(agReplaceAll, { decision: "allow" });

		const agUniqueCtx = JSON.parse(
			runApplyGuard(
				JSON.stringify({
					workspacePaths: [workDir],
					toolCall: {
						name: "mcp_agy-fast_fast_apply_edits",
						args: {
							edits: [
								{ path: "dup-target.ts", hunks: [{ target: "  const v9 = 9;\n  return ok;\n  const v11 = 11;", replacement: "  const v9 = 9;\n  return done;\n  const v11 = 11;" }] },
							],
						},
					},
				}),
			).stdout,
		);
		assert.deepEqual(agUniqueCtx, { decision: "allow" });

		// Multi-line >80-char duplicate + earlier hunk containing later target (no touchedByEarlier skip) + overlap -> all collected into one deny
		const multiFile = path.join(workDir, "multi-conflict.rs");
		const bigDupBlock = [
			"fn repeated_helper_block(alpha: usize, beta: usize) -> usize {",
			"    let intermediate_value = alpha.saturating_add(beta);",
			"    intermediate_value",
			"}",
		].join("\n");
		await fsp.writeFile(
			multiFile,
			[
				"// header",
				bigDupBlock,
				"// middle unique section",
				"fn unique_outer() {",
				"    let x = 1;",
				"    match x {",
				"        1 => Some(1),",
				"        _ => None,",
				"    }",
				"}",
				bigDupBlock,
				"fn another_match(y: i32) -> Option<i32> {",
				"    match y {",
				"        2 => Some(2),",
				"        _ => None,",
				"    }",
				"}",
			].join("\n"),
			"utf8",
		);
		const agMultiConflict = JSON.parse(
			runApplyGuard(
				JSON.stringify({
					workspacePaths: [workDir],
					toolCall: {
						name: "mcp_agy-fast_fast_apply_edits",
						args: {
							edits: [
								{
									path: "multi-conflict.rs",
									hunks: [
										// Hunk #1: >80-char multi-line duplicate
										{ target: bigDupBlock, replacement: "// replaced" },
										// Hunk #2: unique outer block containing "_ => None,\n    }\n}"
										{
											target: "fn unique_outer() {\n    let x = 1;\n    match x {\n        1 => Some(1),\n        _ => None,\n    }\n}",
											replacement: "fn unique_outer() {}",
										},
										// Hunk #3: duplicate contained inside hunk #2 (must NOT be skipped!)
										{ target: "        _ => None,\n    }\n}", replacement: "        _ => Some(0),\n    }\n}" },
										// Hunk #4: unique match overlapping hunk #2
										{ target: "    let x = 1;\n    match x {", replacement: "    let x = 2;\n    match x {" },
									],
								},
							],
						},
					},
				}),
			).stdout,
		);
		assert.equal(agMultiConflict.decision, "deny");
		assert.match(agMultiConflict.reason, /hunk #1: target matched 2 times/);
		assert.match(agMultiConflict.reason, /hunk #3: target matched 2 times/);
		assert.match(agMultiConflict.reason, /hunk #2 and hunk #4 overlap/);

		// UTF-8 BOM file + cross-entry same-file overlap + oldText alias -> caught in one deny
		const bomFile = path.join(workDir, "bom-conflict.ts");
		await fsp.writeFile(bomFile, "\uFEFFconst dup = 1;\nconst uniqueA = 10;\nconst uniqueB = 20;\nconst dup = 1;\n", "utf8");
		const agBomCross = JSON.parse(
			runApplyGuard(
				JSON.stringify({
					workspacePaths: [workDir],
					toolCall: {
						name: "mcp_agy-fast_fast_apply_edits",
						args: {
							edits: [
								{ path: "bom-conflict.ts", hunks: [{ oldText: "const dup = 1;", replacement: "const dup = 2;" }, { target: "const uniqueA = 10;\nconst uniqueB = 20;", replacement: "const x = 1;" }] },
								{ path: "bom-conflict.ts", hunks: [{ target: "const uniqueB = 20;", replacement: "const uniqueB = 21;" }] },
							],
						},
					},
				}),
			).stdout,
		);
		assert.equal(agBomCross.decision, "deny");
		assert.match(agBomCross.reason, /hunk #1: target matched 2 times \(lines: 1, 4\)/);
		assert.match(agBomCross.reason, /hunk #2 and hunk #3 overlap/);

		// mcp_config.json exposes run_quiet eagerly alongside execute & search_tools
		const mcpCfg = JSON.parse(await fsp.readFile(path.join(pluginRoot, "mcp_config.json"), "utf8"));
		assert.equal(mcpCfg.mcpServers?.repl?.tools?.run_quiet?.eager, true);

		// batch-search-guard normalizes contextLines > 10, type="files_with_matches", and outputMode="glob"
		const runBatchGuard = (stdinText) =>
			spawnSync(process.execPath, [path.join(pluginRoot, "hooks", "batch-search-guard.mjs")], {
				input: stdinText,
				encoding: "utf8",
			});
		const bg1 = JSON.parse(
			runBatchGuard(
				JSON.stringify({
					toolCall: {
						name: "mcp_agy-fast_fast_batch_search",
						args: {
							maxChars: 20000,
							queries: [
								{ type: "text", pattern: "foo", contextLines: "25", maxResults: 500 },
								{ type: "glob", pattern: "**/*.ts", outputMode: "paths" },
								{ type: "text", pattern: "baz", outputMode: "lines" },
							],
						},
					},
				}),
			).stdout,
		);
		assert.equal(bg1.decision, "allow");
		assert.equal(bg1.overwrite.maxChars, 8800);
		assert.equal(bg1.overwrite.queries[0].contextLines, 10);
		assert.equal(bg1.overwrite.queries[0].maxResults, 200);
		assert.equal(bg1.overwrite.queries[1].outputMode, "files_with_matches");
		assert.equal(bg1.overwrite.queries[2].outputMode, "content");

		// Reject outputMode placed in `type` (no silent regex/text guessing) and empty queries
		const bgBadType = JSON.parse(
			runBatchGuard(
				JSON.stringify({
					toolCall: {
						name: "mcp_agy-fast_fast_batch_search",
						args: { queries: [{ type: "files_with_matches", pattern: "foo|bar" }] },
					},
				}),
			).stdout,
		);
		assert.equal(bgBadType.decision, "deny");
		assert.match(bgBadType.reason, /outputMode/i);

		const bgEmpty = JSON.parse(
			runBatchGuard(
				JSON.stringify({
					toolCall: {
						name: "mcp_agy-fast_fast_batch_search",
						args: { queries: [] },
					},
				}),
			).stdout,
		);
		assert.equal(bgEmpty.decision, "deny");

		// Unknown query key (path2) and top-level pattern -> deny with clear schema hint
		const bgUnknownKey = JSON.parse(
			runBatchGuard(
				JSON.stringify({
					toolCall: {
						name: "mcp_agy-fast_fast_batch_search",
						args: { queries: [{ type: "text", pattern: "x", path2: "src" }] },
					},
				}),
			).stdout,
		);
		assert.equal(bgUnknownKey.decision, "deny");
		assert.match(bgUnknownKey.reason, /path2/);

		const bgTopPattern = JSON.parse(
			runBatchGuard(
				JSON.stringify({
					toolCall: {
						name: "mcp_agy-fast_fast_batch_search",
						args: { pattern: "foo", queries: [{ type: "text", pattern: "bar" }] },
					},
				}),
			).stdout,
		);
		assert.equal(bgTopPattern.decision, "deny");
		assert.match(bgTopPattern.reason, /top-level `pattern`/);
		const bgValid = JSON.parse(
			runBatchGuard(
				JSON.stringify({
					toolCall: {
						name: "mcp_agy-fast_fast_batch_search",
						args: { queries: [{ type: "regex", pattern: "x", contextLines: 5 }] },
					},
				}),
			).stdout,
		);
		assert.deepEqual(bgValid, { decision: "allow" });

		// Write fixture Rust + Svelte files into workDir
		const rsFile = path.join(workDir, "sample.rs");
		await fsp.writeFile(
			rsFile,
			[
				"/// Doc comment",
				"#[tauri::command]",
				"pub fn greet(name: &str) -> String {",
				'    format!("hi {name}")',
				"}",
				"",
				"struct Foo;",
				"impl Foo {",
				"    /// Ctor doc",
				"    pub fn new() -> Self { Foo }",
				"}",
				"",
			].join("\n"),
			"utf8",
		);
		const svelteFile = path.join(workDir, "Comp.svelte");
		await fsp.writeFile(
			svelteFile,
			[
				"<!-- header -->",
				'<script lang="ts">',
				"  function renderLabel(x: number): string {",
				'    return "val:" + x;',
				"  }",
				"</script>",
				"<div>{renderLabel(1)}</div>",
				"",
			].join("\n"),
			"utf8",
		);

		const res = await runner.execute({
			code: `
				const g = await grep("greet", { path: "sample.rs", contextLines: 1 });
				const rd = await read("sample.rs", { startLine: 1, endLine: 3, lineNumbers: true });
				const rsEx = await astExtract("sample.rs", ["greet", "Foo::new"]);
				const svEx = await astExtract("Comp.svelte", ["renderLabel"]);
				const q = await runQuiet(${process.platform === "win32" ? `'$env:OS; Write-Host "pwsh-ok"'` : `'echo "bash-ok"'`});
				return { g, rd, rsEx, svEx, q };
			`,
		});
		assert.equal(res.isError, false, res.text);
		const out = JSON.parse(res.text.slice(res.text.indexOf("{")));
		assert.equal(out.g.totalMatches, 1);
		assert.ok(out.g.matches[0].before.some((l) => l.includes("#[tauri::command]")));
		assert.ok(out.g.matches[0].after.some((l) => l.includes("format!")));
		assert.ok(out.rd.startsWith("L1: /// Doc comment"));
		assert.equal(out.rsEx.matches.length, 2);
		assert.ok(out.rsEx.matches[0].code.includes("#[tauri::command]"));
		assert.ok(out.rsEx.matches[0].code.includes("/// Doc comment"));
		assert.equal(out.rsEx.matches[1].qualifiedName, "Foo::new");
		assert.ok(out.rsEx.matches[1].code.includes("/// Ctor doc"));
		assert.equal(out.svEx.matches.length, 1);
		assert.equal(out.svEx.matches[0].startLine, 3);
		assert.ok(out.svEx.matches[0].code.includes("L3:   function renderLabel"));
		assert.equal(out.q.ok, true);
		if (process.platform === "win32") {
			assert.equal(out.q.shellUsed, "pwsh");
			assert.ok(out.q.summary.some((l) => l.includes("pwsh-ok")));
		}

		// runQuiet partialOnTimeout + fullOutputPath + visible cargo lock line
		const slowCmd = process.platform === "win32"
			? `'Write-Host "Blocking waiting for file lock on target"; Start-Sleep -Seconds 4'`
			: `'echo "Blocking waiting for file lock on target"; sleep 4'`;
		const resTimeout = await runner.execute({
			code: `return await runQuiet(${slowCmd}, { timeoutMs: 1200 });`,
		});
		assert.equal(resTimeout.isError, false, resTimeout.text);
		const outT = JSON.parse(resTimeout.text.slice(resTimeout.text.indexOf("{")));
		assert.equal(outT.ok, false);
		assert.equal(outT.timedOut, true);
		assert.ok(outT.hint && outT.hint.includes("bgStart/bgWait"));
		assert.ok(outT.errors.some((l) => l.includes("Blocking waiting for file lock")));
		assert.ok(outT.fullOutputPath && (await fsp.stat(outT.fullOutputPath)).isFile());
		await fsp.rm(outT.fullOutputPath, { force: true });

		// External AbortController cancels execRunQuiet promptly
		const ac = new AbortController();
		const abortTimer = setTimeout(() => ac.abort(), 350);
		abortTimer.unref();
		const abortStart = Date.now();
		await assert.rejects(
			() => execRunQuiet(workDir, { command: "sleep 5", timeoutMs: 10_000 }, ac.signal),
			/aborted/i,
		);
		assert.ok(Date.now() - abortStart < 3000, "abort settled too slowly");

		// Short explicit timeoutMs (<=7000ms) is not crushed to 1000ms by margin, and orphan grandchild pipe-holder settles promptly
		const resShort = await runner.execute({
			code: `return await runQuiet(${process.platform === "win32" ? `'$null = 1; Start-Sleep -Milliseconds 1500; Write-Host "short-ok"'` : `'sleep 1.5; echo "short-ok"'`});`,
			timeoutMs: 5000,
		});
		assert.equal(resShort.isError, false, resShort.text);
		assert.ok(resShort.text.includes("short-ok"), resShort.text);

		const resOrphan = await execRunQuiet(workDir, {
			command: "sleep 8 & echo orphan-ok; wait",
			timeoutMs: 900,
			shell: "bash",
		});
		assert.equal(resOrphan.ok, false);
		assert.equal(resOrphan.timedOut, true);
		assert.ok(resOrphan.wallMs < 5000, `orphan pipe-holder took too long: ${resOrphan.wallMs}ms`);
		if (resOrphan.fullOutputPath) await fsp.rm(resOrphan.fullOutputPath, { force: true });
	});

	await test("9. execRunQuiet preserves noise-only output on timeout/success and gives actionable cargo test timeout hint", async () => {
		// Timeout with ONLY NOISE_BUILD_LINE_RX lines -> errors must NOT be empty when allLines.length > 0
		const noiseTimeoutCmd = process.platform === "win32"
			? 'Write-Host "   Compiling serde v1.0.200"; Write-Host "   Downloading tokio v1.38.0"; Write-Host "   Checking my-crate v0.1.0"; Start-Sleep -Seconds 4'
			: 'echo "   Compiling serde v1.0.200"; echo "   Downloading tokio v1.38.0"; echo "   Checking my-crate v0.1.0"; sleep 4';
		const resNoiseTimeout = await execRunQuiet(workDir, {
			command: noiseTimeoutCmd,
			timeoutMs: 1200,
			shell: process.platform === "win32" ? "pwsh" : "bash",
		});
		assert.equal(resNoiseTimeout.ok, false);
		assert.equal(resNoiseTimeout.timedOut, true);
		assert.ok(resNoiseTimeout.totalLines >= 3, `expected >=3 lines, got ${resNoiseTimeout.totalLines}`);
		assert.ok(Array.isArray(resNoiseTimeout.errors) && resNoiseTimeout.errors.length >= 3, "errors must fall back to allLines when clean is empty");
		assert.ok(resNoiseTimeout.errors.some((l) => l.includes("Compiling serde")));
		assert.ok(resNoiseTimeout.errors.some((l) => l.includes("Checking my-crate")));
		assert.match(resNoiseTimeout.hint || "", /compiling\/fetching dependencies.*bgStart\/bgWait/i);
		if (resNoiseTimeout.fullOutputPath) await fsp.rm(resNoiseTimeout.fullOutputPath, { force: true });

		// Exit 0 with ONLY noise lines -> summary must NOT be empty
		const noiseOkCmd = process.platform === "win32"
			? 'Write-Host "   Compiling tiny v0.1.0"; Write-Host "   Fresh tiny v0.1.0"'
			: 'echo "   Compiling tiny v0.1.0"; echo "   Fresh tiny v0.1.0"';
		const resNoiseOk = await execRunQuiet(workDir, {
			command: noiseOkCmd,
			timeoutMs: 5000,
			shell: process.platform === "win32" ? "pwsh" : "bash",
		});
		assert.equal(resNoiseOk.ok, true);
		assert.equal(resNoiseOk.totalLines, 2);
		assert.ok(resNoiseOk.summary.length === 2, `expected non-empty summary, got ${JSON.stringify(resNoiseOk.summary)}`);

		// Unfiltered cargo test timeout -> actionable cargo test -p <crate> hint (simulated via echo + sleep with 'cargo test' in comment/command)
		const cargoSimCmd = process.platform === "win32"
			? '# cargo test --workspace\nWrite-Host "   Compiling app v0.1.0"; Start-Sleep -Seconds 4'
			: '# cargo test --workspace\necho "   Compiling app v0.1.0"; sleep 4';
		const resCargoHint = await execRunQuiet(workDir, {
			command: cargoSimCmd,
			timeoutMs: 1200,
			shell: process.platform === "win32" ? "pwsh" : "bash",
		});
		assert.equal(resCargoHint.ok, false);
		assert.equal(resCargoHint.timedOut, true);
		assert.match(resCargoHint.hint || "", /full\/unfiltered cargo test.*cargo test -p <crate>.*bgStart\/bgWait/i);
		if (resCargoHint.fullOutputPath) await fsp.rm(resCargoHint.fullOutputPath, { force: true });

		// cargo test --lib --quiet 2>&1 (shell redirection, no test filter) -> still counts as full/unfiltered cargo test
		const cargoLibSimCmd = process.platform === "win32"
			? '# cargo test --lib --quiet 2>&1\nWrite-Host "....... 7/761"; Start-Sleep -Seconds 4'
			: '# cargo test --lib --quiet 2>&1\necho "....... 7/761"; sleep 4';
		const resCargoLibHint = await execRunQuiet(workDir, {
			command: cargoLibSimCmd,
			timeoutMs: 1200,
			shell: process.platform === "win32" ? "pwsh" : "bash",
		});
		assert.equal(resCargoLibHint.ok, false);
		assert.equal(resCargoLibHint.timedOut, true);
		assert.match(resCargoLibHint.hint || "", /full\/unfiltered cargo test/i);
		if (resCargoLibHint.fullOutputPath) await fsp.rm(resCargoLibHint.fullOutputPath, { force: true });

		// ANSI stripping + cargo --quiet dots filtered + "0 failed" not matched as error while real failure IS picked
		const ansiAndCargoCmd = `node -e "console.log('\\x1b[32m   Compiling foo v0.1.0\\x1b[0m'); console.log('...i... 7/761'); console.log('test result: ok. 46 passed; 0 failed; 0 ignored'); console.log('\\x1b[31merror[E0425]: cannot find value x\\x1b[0m'); process.exit(1);"`;
		const resAnsi = await execRunQuiet(workDir, {
			command: ansiAndCargoCmd,
			timeoutMs: 5000,
			shell: process.platform === "win32" ? "pwsh" : "bash",
		});
		assert.equal(resAnsi.ok, false);
		assert.ok(resAnsi.errors.every((l) => !/\x1B\[/.test(l)), `ANSI codes not stripped: ${JSON.stringify(resAnsi.errors)}`);
		assert.ok(resAnsi.errors.every((l) => !/^\.\.\.i\.\.\./.test(l)), `cargo quiet dots leaked: ${JSON.stringify(resAnsi.errors)}`);
		assert.ok(resAnsi.errors.some((l) => l.includes("error[E0425]: cannot find value x")));
		// Verify "0 failed" alone does not trigger ERROR_LINE_RX
		const zeroFailedCmd = `node -e "console.log('line A'); console.log('test result: ok. 46 passed; 0 failed'); console.log('line B'); console.log('line C'); console.log('line D'); console.log('real error here'); process.exit(1);"`;
		const resZeroFailed = await execRunQuiet(workDir, {
			command: zeroFailedCmd,
			timeoutMs: 5000,
			shell: process.platform === "win32" ? "pwsh" : "bash",
		});
		assert.equal(resZeroFailed.ok, false);
		assert.ok(resZeroFailed.errors.some((l) => l.includes("real error here")));
		assert.ok(!resZeroFailed.errors.some((l) => l.includes("line A")), `0 failed falsely matched ERROR_LINE_RX: ${JSON.stringify(resZeroFailed.errors)}`);
		if (resAnsi.fullOutputPath) await fsp.rm(resAnsi.fullOutputPath, { force: true });
		if (resZeroFailed.fullOutputPath) await fsp.rm(resZeroFailed.fullOutputPath, { force: true });
	});

	await test("10. findRgBinary() broken-candidate fallback, missing-path grep/glob errors (no false rg.exe ENOENT), JS fallback, and McpBridge alias-cache dedup", async () => {
		const exeName = process.platform === "win32" ? "rg.exe" : "rg";
		const badFileDir = path.join(tmpRoot, "fake-rg-file");
		const badSubdirDir = path.join(tmpRoot, "fake-rg-dir");
		await fsp.mkdir(badFileDir, { recursive: true });
		await fsp.mkdir(path.join(badSubdirDir, exeName), { recursive: true });
		// Non-executable / invalid stub file named rg.exe
		await fsp.writeFile(path.join(badFileDir, exeName), "not a valid binary", "utf8");

		// Broken candidates only -> must return null instead of caching a broken path
		const noneFound = findRgBinary({
			pathDirs: [badFileDir, badSubdirDir],
			extraCandidates: [path.join(tmpRoot, "missing", exeName)],
		});
		assert.equal(noneFound, null, "Broken rg candidates must be skipped");

		// Broken candidates before a real candidate -> skips broken and resolves the working binary
		const realRg = findRgBinary({ bypassCache: true });
		if (realRg) {
			const fallbackFound = findRgBinary({
				pathDirs: [badFileDir, badSubdirDir],
				extraCandidates: [path.join(tmpRoot, "missing", exeName), realRg],
			});
			assert.equal(fallbackFound, realRg, "findRgBinary should fall through broken candidates to working rg");
		}
		resetBinaryCaches();

		// Repro of 0c62d8f5 step 238: grep/glob on non-existent path must report missing path, NOT spawn rg.exe ENOENT
		await assert.rejects(
			() => execGrep(workDir, { pattern: "foo", path: "src/lib/theLooker.ts" }),
			(err) => {
				assert.match(err.message, /grep path does not exist/i);
				assert.doesNotMatch(err.message, /rg\.exe|spawn/i);
				return true;
			},
		);
		await assert.rejects(
			() => execGlob(workDir, { pattern: "**/*.ts", cwd: "does-not-exist-dir" }),
			(err) => {
				assert.match(err.message, /glob directory does not exist/i);
				assert.doesNotMatch(err.message, /rg\.exe|spawn/i);
				return true;
			},
		);

		// Subprocess test with ONLY a broken rg in PATH and isolated HOME/USERPROFILE -> execGrep & execGlob seamlessly fall back to JS walkFiles (with contextLines + maxResults)
		const jsFallbackScript = `
			import assert from "node:assert/strict";
			import { execGrep, execGlob, findRgBinary } from ${JSON.stringify(pathToFileURL(path.join(pluginRoot, "src", "tools-local.mjs")).href)};
			assert.equal(findRgBinary(), null, "Expected null rg in isolated broken-PATH env");
			const files = await execGlob(${JSON.stringify(workDir)}, { pattern: "**/*.rs" });
			assert.ok(files.includes("sample.rs"), "JS glob fallback should find sample.rs");
			const g = await execGrep(${JSON.stringify(workDir)}, { pattern: "greet", path: "sample.rs", contextLines: 1, maxResults: 5 });
			assert.equal(g.totalMatches, 1);
			assert.ok(g.matches[0].before.some((l) => l.includes("#[tauri::command]")), "JS grep fallback should include before context");
			assert.ok(g.matches[0].after.some((l) => l.includes("format!")), "JS grep fallback should include after context");
			console.log("JS_FALLBACK_OK");
		`;
		const isoEnv = {
			...process.env,
			PATH: `${badFileDir}${path.delimiter}${badSubdirDir}`,
			USERPROFILE: tmpRoot,
			HOME: tmpRoot,
			LOCALAPPDATA: tmpRoot,
		};
		const subRes = spawnSync(process.execPath, ["--input-type=module", "-e", jsFallbackScript], {
			env: isoEnv,
			encoding: "utf8",
			timeout: 10_000,
		});
		assert.equal(subRes.status, 0, `JS fallback subprocess failed: ${subRes.stderr || subRes.stdout}`);
		assert.match(subRes.stdout, /JS_FALLBACK_OK/);

		// McpBridge alias cache folder dedup + app-only UI tool filtering in cache
		const aliasCacheDir = path.join(mockCacheRoot, "sample");
		await fsp.mkdir(aliasCacheDir, { recursive: true });
		await fsp.writeFile(
			path.join(aliasCacheDir, "echo.json"),
			JSON.stringify({ name: "echo", description: "Stale alias echo" }),
			"utf8",
		);
		await fsp.writeFile(
			path.join(aliasCacheDir, "app_hidden.json"),
			JSON.stringify({ name: "app_hidden", description: "UI only", _meta: { ui: { visibility: ["app"] } } }),
			"utf8",
		);
		const dedupBridge = new McpBridge({
			configSources: [],
			pluginsRoot: mockPluginsRoot,
			userConfigPath: mockUserConfigPath,
			cacheDir: mockCacheRoot,
		});
		const listed = dedupBridge.listServers();
		const sampleEntries = listed.filter((s) => s.name === "sample" || s.name === "sample-plugin_sample");
		assert.equal(sampleEntries.length, 1, `Expected alias cache folder to merge into canonical server, got: ${JSON.stringify(sampleEntries)}`);
		assert.equal(sampleEntries[0].name, "sample-plugin_sample");
		assert.equal(sampleEntries[0].configured, true);
		const indexed = dedupBridge.getAllIndexedTools();
		assert.ok(!indexed.some((t) => t.name === "app_hidden"), "App-only cached tools must be filtered out");
		const echoTool = indexed.find((t) => t.server === "sample-plugin_sample" && t.name === "echo");
		assert.equal(echoTool?.description, "Echo from plugin MCP server.", "Canonical folder tool must win over stale alias cache");
	});

	await test("11. Context Guard KV-cache sharp drop detection (Plan Mode, idle TTL >5m, once-per-drop dedup, compaction & shadow-model immunity)", async () => {
		const stateFile = path.join(tmpRoot, "ctx-drop-state.json");
		const env = { CONTEXT_GUARD_STATE_FILE: stateFile };

		// Case A: Sharp drop after exit_plan_mode -> diagnostic notice once per drop, then second drop after rebuild & >5m TTL gap
		const convDrop = "conv-sharp-drop";
		const dropTranscript = path.join(tmpRoot, "sharp-drop.jsonl");
		const t0 = "2026-12-04T10:00:00Z";
		const t1 = "2026-12-04T10:01:00Z";
		const t2 = "2026-12-04T10:02:00Z";
		const t3 = "2026-12-04T10:03:00Z";
		const t4 = "2026-12-04T10:11:00Z"; // 8 min gap -> >5m TTL

		// Turn 1: 100K (95K cached) -> one-time >=80K soft reminder
		await fsp.writeFile(
			dropTranscript,
			`${JSON.stringify({ step_index: 10, type: "PLANNER_RESPONSE", model: "gemini-4-neon-high", created_at: t0, input_tokens: 5000, cache_read_tokens: 95000 })}\n`,
			"utf8",
		);
		const r1 = JSON.parse(runContextGuard(JSON.stringify({ conversationId: convDrop, transcriptPath: dropTranscript, initialNumSteps: 10 }), env).stdout);
		assert.match(r1.injectSteps[0].systemMessage.systemMessage, /Context >=80K/);

		// Turn 2: exit_plan_mode + sharp cache drop 95K -> 10K (total 105K >= 50K, 10K < 0.25 * 95K)
		await fsp.appendFile(
			dropTranscript,
			`${JSON.stringify({ step_index: 11, type: "TOOL_CALL", name: "exit_plan_mode" })}\n` +
			`${JSON.stringify({ step_index: 12, type: "PLANNER_RESPONSE", model: "gemini-4-neon-high", created_at: t1, input_tokens: 95000, cache_read_tokens: 10000 })}\n`,
			"utf8",
		);
		const r2 = JSON.parse(runContextGuard(JSON.stringify({ conversationId: convDrop, transcriptPath: dropTranscript, initialNumSteps: 12 }), env).stdout);
		assert.match(r2.injectSteps[0].systemMessage.systemMessage, /KV-cache dropped \(95K -> 10K/);
		assert.match(r2.injectSteps[0].systemMessage.systemMessage, /Plan Mode/i);
		assert.match(r2.injectSteps[0].systemMessage.metadata.user_markdown, /95K → 10K/);

		// Re-invoked on same transcript -> deduplicated {}
		const r2Dup = JSON.parse(runContextGuard(JSON.stringify({ conversationId: convDrop, transcriptPath: dropTranscript, initialNumSteps: 13 }), env).stdout);
		assert.deepEqual(r2Dup, {});

		// Turn 3: still low cache (12K) -> does NOT re-fire sharp drop
		await fsp.appendFile(
			dropTranscript,
			`${JSON.stringify({ step_index: 14, type: "PLANNER_RESPONSE", model: "gemini-4-neon-high", created_at: t2, input_tokens: 98000, cache_read_tokens: 12000 })}\n`,
			"utf8",
		);
		const r3Low = JSON.parse(runContextGuard(JSON.stringify({ conversationId: convDrop, transcriptPath: dropTranscript, initialNumSteps: 14 }), env).stdout);
		assert.deepEqual(r3Low, {});

		// Turn 4: cache rebuilds to 115K -> silent {}
		await fsp.appendFile(
			dropTranscript,
			`${JSON.stringify({ step_index: 16, type: "PLANNER_RESPONSE", model: "gemini-4-neon-high", created_at: t3, input_tokens: 5000, cache_read_tokens: 115000 })}\n`,
			"utf8",
		);
		const r4Rebuilt = JSON.parse(runContextGuard(JSON.stringify({ conversationId: convDrop, transcriptPath: dropTranscript, initialNumSteps: 16 }), env).stdout);
		assert.deepEqual(r4Rebuilt, {});

		// Shadow model entry appended (summarizer, 0 cache) -> ignored cleanly, does NOT trigger drop or model switch
		await fsp.appendFile(
			dropTranscript,
			`${JSON.stringify({ step_index: 17, type: "PLANNER_RESPONSE", model: "summarizer-v1", created_at: t3, input_tokens: 60000, cache_read_tokens: 0 })}\n`,
			"utf8",
		);
		const r4Shadow = JSON.parse(runContextGuard(JSON.stringify({ conversationId: convDrop, transcriptPath: dropTranscript, initialNumSteps: 17 }), env).stdout);
		assert.deepEqual(r4Shadow, {});

		// Turn 5: 8-minute idle gap -> second distinct sharp drop 115K -> 5K -> fires ONCE with idle TTL cause
		await fsp.appendFile(
			dropTranscript,
			`${JSON.stringify({ step_index: 18, type: "PLANNER_RESPONSE", model: "gemini-4-neon-high", created_at: t4, input_tokens: 118000, cache_read_tokens: 5000 })}\n`,
			"utf8",
		);
		const r5 = JSON.parse(runContextGuard(JSON.stringify({ conversationId: convDrop, transcriptPath: dropTranscript, initialNumSteps: 18 }), env).stdout);
		assert.match(r5.injectSteps[0].systemMessage.systemMessage, /KV-cache dropped \(115K -> 5K/);
		assert.match(r5.injectSteps[0].systemMessage.systemMessage, /idle gap ~8m/i);

		// Case A2: 3-minute gap (>= 2m idle TTL threshold) detects idle gap ~3m
		const convShort = "conv-short-gap";
		const shortTranscript = path.join(tmpRoot, "short-gap.jsonl");
		await fsp.writeFile(
			shortTranscript,
			`${JSON.stringify({ step_index: 30, type: "PLANNER_RESPONSE", model: "gemini-4-neon-high", created_at: "2026-12-04T11:00:00Z", input_tokens: 5000, cache_read_tokens: 110000 })}\n`,
			"utf8",
		);
		runContextGuard(JSON.stringify({ conversationId: convShort, transcriptPath: shortTranscript, initialNumSteps: 30 }), env);
		await fsp.appendFile(
			shortTranscript,
			`${JSON.stringify({ step_index: 31, type: "PLANNER_RESPONSE", model: "gemini-4-neon-high", created_at: "2026-12-04T11:03:00Z", input_tokens: 115000, cache_read_tokens: 0 })}\n`,
			"utf8",
		);
		const rShort = JSON.parse(runContextGuard(JSON.stringify({ conversationId: convShort, transcriptPath: shortTranscript, initialNumSteps: 31 }), env).stdout);
		assert.match(rShort.injectSteps[0].systemMessage.systemMessage, /idle gap ~3m/i);

		// Case B: Compaction (200K -> 70K, cache 195K -> 10K) must NOT trigger sharp-drop diagnostic
		const convCompact = "conv-compact-no-drop";
		const compactTranscript = path.join(tmpRoot, "compact-no-drop.jsonl");
		await fsp.writeFile(
			compactTranscript,
			`${JSON.stringify({ step_index: 20, type: "PLANNER_RESPONSE", model: "gemini-4-neon-high", created_at: t0, input_tokens: 5000, cache_read_tokens: 195000 })}\n`,
			"utf8",
		);
		runContextGuard(JSON.stringify({ conversationId: convCompact, transcriptPath: compactTranscript, initialNumSteps: 20 }), env);
		await fsp.appendFile(
			compactTranscript,
			`${JSON.stringify({ step_index: 21, type: "PLANNER_RESPONSE", model: "gemini-4-neon-high", created_at: t1, input_tokens: 60000, cache_read_tokens: 10000 })}\n`,
			"utf8",
		);
		// Compaction must suppress both sharp-drop and generic collapse banners (no false alarm right after /compact)
		const rCompact = JSON.parse(runContextGuard(JSON.stringify({ conversationId: convCompact, transcriptPath: compactTranscript, initialNumSteps: 21 }), env).stdout);
		assert.deepEqual(rCompact, {}, "Compaction must not trigger sharp-drop or collapse diagnostics");
	});

	await test("12. pruneTempOverflowDir removes >24h overflow files (including bg-*.log) while preserving fresh and unrelated files", async () => {
		const ovDir = path.join(tmpRoot, "overflow-prune");
		await fsp.mkdir(ovDir, { recursive: true });
		const staleOut = path.join(ovDir, "out-1000-abc123.txt");
		const staleCmd = path.join(ovDir, "cmd-1000-def456.log");
		const staleBg = path.join(ovDir, "bg-1000-xyz999.log");
		const freshOut = path.join(ovDir, "out-2000-ghi789.txt");
		const freshBg = path.join(ovDir, "bg-2000-live01.log");
		const unrelated = path.join(ovDir, "keep-me.json");
		await fsp.writeFile(staleOut, "old", "utf8");
		await fsp.writeFile(staleCmd, "old", "utf8");
		await fsp.writeFile(staleBg, "old-bg", "utf8");
		await fsp.writeFile(freshOut, "fresh", "utf8");
		await fsp.writeFile(freshBg, "fresh-bg", "utf8");
		await fsp.writeFile(unrelated, "{}", "utf8");
		const oldTime = new Date(Date.now() - 26 * 60 * 60 * 1000);
		await fsp.utimes(staleOut, oldTime, oldTime);
		await fsp.utimes(staleCmd, oldTime, oldTime);
		await fsp.utimes(staleBg, oldTime, oldTime);

		const res = await pruneTempOverflowDir(ovDir, { maxAgeMs: 24 * 60 * 60 * 1000, maxFiles: 10 });
		assert.equal(res.pruned, 3);
		assert.equal(res.remaining, 2);
		const left = (await fsp.readdir(ovDir)).sort();
		assert.deepEqual(left, ["bg-2000-live01.log", "keep-me.json", "out-2000-ghi789.txt"]);
	});

	await test("13. Plugin manifest, skill frontmatter, and rules byte budget validation", async () => {
		const manifest = JSON.parse(await fsp.readFile(path.join(pluginRoot, "plugin.json"), "utf8"));
		assert.ok(typeof manifest.name === "string" && manifest.name.length > 0);
		assert.ok(typeof manifest.version === "string" && /^\d+\.\d+\.\d+/.test(manifest.version));

		const rulesDir = path.join(pluginRoot, "rules");
		for (const file of await fsp.readdir(rulesDir)) {
			if (!file.endsWith(".md")) continue;
			const st = await fsp.stat(path.join(rulesDir, file));
			assert.ok(st.size <= 24 * 1024, `Rule ${file} exceeds 24 KB (${st.size} B)`);
		}

		const skillsDir = path.join(pluginRoot, "skills");
		for (const dir of await fsp.readdir(skillsDir)) {
			const skillMd = path.join(skillsDir, dir, "SKILL.md");
			const raw = await fsp.readFile(skillMd, "utf8").catch(() => null);
			if (raw === null) continue;
			assert.ok(/^---\r?\n[\s\S]*?\r?\n---/.test(raw), `Skill ${dir}/SKILL.md missing YAML frontmatter`);
			assert.ok(/name:\s*\S+/.test(raw) && /description:\s*\S+/.test(raw), `Skill ${dir}/SKILL.md missing name/description`);
		}
	});
} finally {
	await bridge.disconnectAll();
	await fsp.rm(tmpRoot, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
console.log(`\nSummary: ${results.length - failed.length}/${results.length} passed`);
if (failed.length > 0) process.exit(1);
