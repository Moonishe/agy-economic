import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
	CallToolRequestSchema,
	ListToolsRequestSchema,
	RootsListChangedNotificationSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { McpBridge } from "./mcp-bridge.mjs";
import { CodeModeRunner, pruneTempOverflowDir } from "./sandbox.mjs";
import { ToolSearchEngine } from "./search.mjs";
import { buildLocalTools, execRunQuiet } from "./tools-local.mjs";

function detectHostMode(argv = process.argv.slice(2), env = process.env) {
	for (const arg of argv) {
		if (arg === "--host=opencode") return "opencode";
		if (arg.startsWith("--host=")) {
			return arg.slice("--host=".length).trim().toLowerCase() || "antigravity";
		}
	}
	const idx = argv.indexOf("--host");
	if (idx !== -1 && argv[idx + 1]) {
		return String(argv[idx + 1]).trim().toLowerCase() || "antigravity";
	}
	if (env.TURBO_HOST) {
		return String(env.TURBO_HOST).trim().toLowerCase() || "antigravity";
	}
	return "antigravity";
}

const hostMode = detectHostMode();
const isOpenCode = hostMode === "opencode";

const HOST_LIMITS = isOpenCode
	? {
			defaultTimeoutMs: 90_000,
			heavyDefaultTimeoutMs: 240_000,
			maxTimeoutMs: 300_000,
			runQuietDefaultTimeoutMs: 180_000,
			defaultMaxOutputChars: 10_000,
			maxOutputCharsCap: 12_000,
		}
	: {
			defaultTimeoutMs: 60_000,
			heavyDefaultTimeoutMs: 170_000,
			maxTimeoutMs: 170_000,
			runQuietDefaultTimeoutMs: 165_000,
			defaultMaxOutputChars: 8_000,
			maxOutputCharsCap: 9_000,
		};

const EXECUTE_DESCRIPTION = [
	"USE INSTEAD OF chains of batch_search -> read_file -> batch_search: one call can grep, read N slices, astOutline/astExtract, and summarize in a single turn (replaces 3-20 round-trips and keeps raw dumps out of context).",
	'Quick recipe: `const g = await grep("pat", { path: "src", limit: 60 }); const slices = await Promise.all(g.files.slice(0, 6).map(async f => [f, await read(f, { startLine: 1, endLine: 120 })])); return { hits: g.matches.slice(0, 30), slices };` (or `astExtract(file, ["sym"])` / `astOutline(file, { view: "signatures" })`).',
	"Globals (all async — always await): `` $`cmd ${arg}` `` (.text(), .json(), .lines(), .nothrow(), .cwd(), .timeout(), .env(), $.pwsh),",
	"read(path, opts?), readJson(path), write(path, content, opts?), edit(path, oldText, newText, opts?),",
	"ls(dir?), glob(pattern, opts?), grep(pattern, opts?), astOutline(path, opts?), astSearch(pattern, opts?), astRewrite(pattern, rewrite, opts?), astScan(ruleYaml, opts?), astExtract(path, names, opts?),",
	"runQuiet(cmd, opts?) (auto pwsh/bash, 170s cap), bgStart(cmd, opts?)/bgWait(jobId, opts?) -> { jobId, running, ok, exitCode, timedOut, wallMs, tail: string[], logPath }/bgStatus(jobId?)/bgKill(jobId) (for >170s builds/tests with 0 async host <SYSTEM_MESSAGE>s), distill(data, opts?), digest(data, opts?), compact(logText, opts?), bash(cmd, opts?)/pwsh(cmd, opts?)/python(code, opts?)/py(...) (return { stdout, stderr, exitCode, wallMs, truncated }),",
	"tools.<name>(args), ALL_TOOLS, searchTools(q, opts?), describeTool(name), describeNamespace(ns),",
	"text(val), image(val), console.*, exit(), store(k, v)/load(k),",
	"mcp.{listServers,connect,disconnect,call,listResources,readResource}.",
	"Input `code` is raw JavaScript (async body: top-level `await` & `return` work; no markdown fences) or raw Python when `lang: \"python\"` (no JS escaping needed).",
	'Optional line 1 directive: `// @options: {"max_output_tokens": 2000, "timeout_ms": 60000}` (host MCP cap is 180s; use `run_quiet` for 10-165s builds or `bgStart`+`bgWait` for >170s finite builds/tests). Only text()/console.* or returned output reaches context.',
].join(" ");

const OPENCODE_EVAL_DESCRIPTION = [
	"USE INSTEAD OF chains of shell/read/grep calls: one call can grep, read N slices, astOutline/astExtract, run quiet commands, and summarize in a single turn (replaces 3-20 round-trips and keeps raw dumps out of context).",
	'Quick recipe: `const g = await grep("pat", { path: "src", limit: 60 }); const slices = await Promise.all(g.files.slice(0, 6).map(async f => [f, await read(f, { startLine: 1, endLine: 120 })])); return { hits: g.matches.slice(0, 30), slices };` (or `astExtract(file, ["sym"])` / `astOutline(file, { view: "signatures" })`).',
	"Globals (all async — always await): `` $`cmd ${arg}` `` (.text(), .json(), .lines(), .nothrow(), .cwd(), .timeout(), .env(), $.pwsh),",
	"read(path, opts?), readJson(path), write(path, content, opts?), edit(path, oldText, newText, opts?),",
	"ls(dir?), glob(pattern, opts?), grep(pattern, opts?), astOutline(path, opts?), astSearch(pattern, opts?), astRewrite(pattern, rewrite, opts?), astScan(ruleYaml, opts?), astExtract(path, names, opts?),",
	"runQuiet(cmd, opts?) (auto pwsh/bash), bgStart(cmd, opts?)/bgWait(jobId, opts?) -> { jobId, running, ok, exitCode, timedOut, wallMs, tail: string[], logPath }/bgStatus(jobId?)/bgKill(jobId),",
	"distill(data, opts?), digest(data, opts?), compact(logText, opts?), bash(cmd, opts?)/pwsh(cmd, opts?)/python(code, opts?)/py(...) (return { stdout, stderr, exitCode, wallMs, truncated }),",
	"text(val), image(val), console.*, exit(), store(k, v)/load(k).",
	"Input `code` is raw JavaScript (async body: top-level `await` & `return` work; no markdown fences) or raw Python when `lang: \"python\"` (no JS escaping needed).",
	'Optional line 1 directive: `// @options: {"max_output_tokens": 2500, "timeout_ms": 90000}`. Only text()/console.* or returned output reaches context.',
].join(" ");

const OPENCODE_RUN_DESCRIPTION =
	"Run a build/test/check command (cargo, vitest, tsc, svelte-check, npm test) with auto pwsh/bash detection (defaults to pwsh on Windows), stripping ANSI/progress/compile noise and returning a compact summary or error block. Prefer over raw `shell` for noisy build or test commands.";

const SEARCH_DESCRIPTION = [
	"Zero-spawn BM25 search across local Code Mode helpers and all cached/enabled Antigravity plugin MCP tools",
	"(from mcp_config.json, enabled plugins/*/mcp_config.json, cached Antigravity schemas, and codemode-mcp.json).",
	"Returns TypeScript signatures and usage examples without loading schemas into the main prompt.",
].join(" ");

const RUN_QUIET_DESCRIPTION =
	"Run a 10-165s build/test command (incremental cargo, vitest, tsc, svelte-check) synchronously with auto pwsh/bash detection, stripping compile noise to avoid async run_command <SYSTEM_MESSAGE> cache drops. Host MCP hard-times out at 180s: for >170s finite builds/tests (cargo test --workspace, cargo build --release after clean/Cargo.lock change, tauri build, or reruns whose last wallMs > 120s), use `repl_execute` with `bgStart` + `bgWait` instead of `run_command`.";

let currentRoots = [];
let defaultCwd = process.cwd();

function applyRootsList(roots) {
	if (!Array.isArray(roots) || roots.length === 0) return;
	const resolved = [];
	for (const root of roots) {
		if (!root?.uri || !/^file:/i.test(root.uri)) continue;
		try {
			const fsPath = fileURLToPath(root.uri);
			if (fs.statSync(fsPath).isDirectory()) {
				resolved.push({ uri: root.uri, name: root.name, path: fsPath });
			}
		} catch {
			// Ignore malformed URI
		}
	}
	if (resolved.length > 0) {
		currentRoots = resolved.map(({ uri, name }) => ({ uri, ...(name ? { name } : {}) }));
		defaultCwd = resolved[0].path;
	}
}

const mcpBridge = isOpenCode
	? new McpBridge({
			configSources: [],
			pluginsRoot: null,
			userConfigPath: null,
			pluginDataRoot: null,
			cacheDir: null,
			getRoots: () => currentRoots,
		})
	: new McpBridge({
			getRoots: () => currentRoots,
		});
const { specs: localSpecs } = buildLocalTools(() => defaultCwd, { maxTimeoutMs: HOST_LIMITS.maxTimeoutMs });
const searchEngine = new ToolSearchEngine({ localSpecs, mcpBridge });
const runner = new CodeModeRunner({
	mcpBridge,
	searchEngine,
	getDefaultCwd: () => defaultCwd,
	defaultTimeoutMs: HOST_LIMITS.defaultTimeoutMs,
	heavyDefaultTimeoutMs: HOST_LIMITS.heavyDefaultTimeoutMs,
	maxTimeoutMs: HOST_LIMITS.maxTimeoutMs,
	defaultMaxOutputChars: HOST_LIMITS.defaultMaxOutputChars,
	maxOutputCharsCap: HOST_LIMITS.maxOutputCharsCap,
});

const server = new Server(
	{ name: "agy-turbo-repl", version: "1.1.0" },
	{ capabilities: { tools: {} } },
);

async function refreshClientRoots() {
	try {
		const caps = server.getClientCapabilities();
		if (!caps?.roots) return;
		const res = await server.listRoots(undefined, { timeout: 1000 });
		applyRootsList(res?.roots);
	} catch {
		// Non-fatal if client doesn't answer roots/list within 1s
	}
}

server.oninitialized = () => {
	void refreshClientRoots();
};

server.setNotificationHandler(RootsListChangedNotificationSchema, () => {
	void refreshClientRoots();
});

const EVAL_TOOL_SCHEMA = {
	type: "object",
	properties: {
		code: {
			type: "string",
			description: "Raw JavaScript script body (top-level await and return supported; no markdown fences) or raw Python source when lang='python'.",
		},
		lang: {
			type: "string",
			enum: ["js", "python"],
			description: "Execution language: 'js' (default QuickJS sandbox) or 'python' (direct UTF-8 Python without JS escaping).",
		},
		args: {
			type: "array",
			items: { type: "string" },
			description: "Optional CLI arguments (sys.argv[1:]) when lang='python'.",
		},
		cwd: {
			type: "string",
			description: "Working directory override (defaults to active workspace root).",
		},
		timeoutMs: {
			type: "integer",
			minimum: 100,
			maximum: HOST_LIMITS.maxTimeoutMs,
			description: isOpenCode
				? "Execution deadline in ms (default 90000, auto-240000 for build/test, max 300000)."
				: "Execution deadline in ms (default 60000, auto-170000 for runQuiet/cargo/tauri/vitest, max 170000 due to 180s host MCP cap).",
		},
		maxOutputChars: {
			type: "integer",
			minimum: 120,
			maximum: HOST_LIMITS.maxOutputCharsCap,
			description: `Max inline characters before overflowing to a temp file (default ${HOST_LIMITS.defaultMaxOutputChars}, max ${HOST_LIMITS.maxOutputCharsCap}).`,
		},
		...(isOpenCode
			? { toolSummary: { type: "string", description: "Optional short summary of the script." } }
			: {}),
	},
	required: ["code"],
};

const RUN_QUIET_TOOL_SCHEMA = {
	type: "object",
	properties: {
		command: { type: "string", description: "Shell command (defaults to pwsh on Windows; bash on POSIX or when POSIX-only syntax is used)." },
		cwd: { type: "string", description: "Working directory override." },
		timeoutMs: {
			type: "integer",
			minimum: 1000,
			maximum: HOST_LIMITS.maxTimeoutMs,
			description: isOpenCode
				? "Timeout in ms (default 180000, max 300000)."
				: "Timeout in ms (default 165000, max 170000 due to 180s host MCP cap).",
		},
		shell: { type: "string", enum: ["auto", "pwsh", "bash"], description: "Shell mode (default: auto)." },
		maxLines: { type: "integer", minimum: 5, maximum: 120, description: "Max error/summary lines returned (default 35)." },
		...(isOpenCode
			? { toolSummary: { type: "string", description: "Optional short summary of the command." } }
			: {}),
	},
	required: ["command"],
};

server.setRequestHandler(ListToolsRequestSchema, async () => {
	if (isOpenCode) {
		return {
			tools: [
				{
					name: "turbo_eval",
					description: OPENCODE_EVAL_DESCRIPTION,
					inputSchema: EVAL_TOOL_SCHEMA,
				},
				{
					name: "turbo_run",
					description: OPENCODE_RUN_DESCRIPTION,
					inputSchema: RUN_QUIET_TOOL_SCHEMA,
				},
			],
		};
	}
	return {
		tools: [
			{
				name: "execute",
				description: EXECUTE_DESCRIPTION,
				inputSchema: EVAL_TOOL_SCHEMA,
			},
			{
				name: "search_tools",
				description: SEARCH_DESCRIPTION,
				inputSchema: {
					type: "object",
					properties: {
						query: {
							type: "string",
							description: "Keyword or natural-language query (omit or empty to list tools).",
						},
						namespace: {
							type: "string",
							description: "Optional namespace or MCP server filter (e.g., fs, shell, mcp, codemode, context7).",
						},
						detail: {
							type: "string",
							enum: ["summary", "signatures", "full"],
							description: "Output detail level (default: signatures).",
						},
						limit: {
							type: "integer",
							minimum: 1,
							maximum: 100,
							description: "Maximum tools to return (default: 6).",
						},
					},
				},
			},
			{
				name: "run_quiet",
				description: RUN_QUIET_DESCRIPTION,
				inputSchema: RUN_QUIET_TOOL_SCHEMA,
			},
		],
	};
});

server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
	const { name, arguments: args = {} } = request.params;

	if (!isOpenCode && name === "search_tools") {
		try {
			const report = searchEngine.formatSearchReport({
				query: typeof args.query === "string" ? args.query : "",
				namespace: typeof args.namespace === "string" ? args.namespace : undefined,
				detail: typeof args.detail === "string" ? args.detail : "signatures",
				limit: args.limit,
			});
			return { content: [{ type: "text", text: report }] };
		} catch (error) {
			return {
				content: [{ type: "text", text: `search_tools error: ${error.message}` }],
				isError: true,
			};
		}
	}

	if (isOpenCode ? name === "turbo_eval" : name === "execute") {
		if (typeof args.code !== "string" || args.code.trim() === "") {
			return {
				content: [{ type: "text", text: `${name} requires a non-empty \`code\` JavaScript string.` }],
				isError: true,
			};
		}
		if (defaultCwd === process.cwd() && currentRoots.length === 0) {
			await refreshClientRoots();
		}
		let runRes;
		try {
			runRes = await runner.execute({
				code: args.code,
				lang: args.lang,
				args: args.args,
				cwd: typeof args.cwd === "string" ? path.resolve(defaultCwd, args.cwd) : undefined,
				timeoutMs: args.timeoutMs,
				maxOutputChars: args.maxOutputChars,
				signal: extra?.signal,
			});
		} catch (err) {
			return {
				content: [{ type: "text", text: `Script failed: ${err?.message || String(err)}` }],
				isError: true,
			};
		}
		const content = [{ type: "text", text: runRes.text }];
		for (const img of runRes.images) {
			content.push({ type: "image", data: img.data, mimeType: img.mimeType });
		}
		return {
			content,
			...(runRes.isError ? { isError: true } : {}),
		};
	}

	if (isOpenCode ? name === "turbo_run" : name === "run_quiet") {
		const command =
			typeof args.command === "string" && args.command.trim() !== ""
				? args.command
				: typeof args.cmd === "string" && args.cmd.trim() !== ""
					? args.cmd
					: "";
		if (!command) {
			return {
				content: [{ type: "text", text: `${name} requires a non-empty \`command\` string.` }],
				isError: true,
			};
		}
		if (defaultCwd === process.cwd() && currentRoots.length === 0) {
			await refreshClientRoots();
		}
		try {
			const res = await execRunQuiet(defaultCwd, {
				command,
				cwd: typeof args.cwd === "string" ? path.resolve(defaultCwd, args.cwd) : undefined,
				timeoutMs: args.timeoutMs ?? HOST_LIMITS.runQuietDefaultTimeoutMs,
				maxTimeoutMs: HOST_LIMITS.maxTimeoutMs,
				shell: args.shell,
				maxLines: args.maxLines,
			}, extra?.signal);
			return {
				content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
				...(res.ok ? {} : { isError: true }),
			};
		} catch (error) {
			return {
				content: [{ type: "text", text: `${name} error: ${error.message}` }],
				isError: true,
			};
		}
	}

	return {
		content: [{ type: "text", text: `Unknown tool: ${name}` }],
		isError: true,
	};
});

let shuttingDown = false;
async function shutdown(exitCode = 0) {
	if (shuttingDown) return;
	shuttingDown = true;
	const failsafe = setTimeout(() => process.exit(exitCode), 300);
	failsafe.unref();
	await mcpBridge.disconnectAll().catch(() => {});
	await server.close().catch(() => {});
	process.exit(exitCode);
}

process.stdout.on("error", (err) => {
	if (
		shuttingDown ||
		err.code === "EPIPE" ||
		err.code === "EOF" ||
		err.code === "ECONNRESET" ||
		err.code === "ERR_STREAM_DESTROYED"
	) {
		void shutdown(0);
	}
});
process.on("SIGINT", () => void shutdown(0));
process.on("SIGTERM", () => void shutdown(0));
if (process.platform === "win32") {
	process.on("SIGBREAK", () => void shutdown(0));
}
process.stdin.on("end", () => void shutdown(0));

const transport = new StdioServerTransport();
void pruneTempOverflowDir();
await server.connect(transport);
