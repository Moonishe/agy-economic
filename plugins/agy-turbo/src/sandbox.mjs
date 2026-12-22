import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
	CodemodeSandbox,
	loadQuickJSWasm,
	parseCodemodeSource,
} from "@earendil-works/pi-codemode";
import { formatSmartOverflow } from "./digest.mjs";
import { buildLocalTools, getActiveBgLogPaths } from "./tools-local.mjs";

const DEFAULT_TIMEOUT_MS = 60_000;
const HEAVY_DEFAULT_TIMEOUT_MS = 170_000;
const MAX_TIMEOUT_MS = 170_000;
const HEAVY_CODE_RX = /\b(?:runQuiet|cargo|tauri|vitest|svelte-check|npm\s+(?:run|test)|pnpm|yarn|tsc|bun|pytest|go\s+test|external-models|ask_external_model|start_external_task|get_external_task|wait_external_tasks|manage_external_session)\b/;
const DEFAULT_MAX_OUTPUT_CHARS = 8_000;
const MAX_OUTPUT_CHARS_CAP = 9_000;
const MEMORY_LIMIT_BYTES = 256 * 1024 * 1024;

// Pre-warm QuickJS WASM compilation in the background; retryable on transient failure.
let wasmPromise;
function getWasmPromise() {
	if (!wasmPromise) {
		wasmPromise = loadQuickJSWasm().catch((err) => {
			wasmPromise = undefined;
			throw err;
		});
		wasmPromise.catch(() => undefined);
	}
	return wasmPromise;
}
getWasmPromise();

// Single-line lazy-on-await `$` and `$.pwsh` helper injected before user code.
// Preserves user line numbers and avoids firing unawaited commands twice across async ticks.
const DOLLAR_PRELUDE =
	'const __ag_eb=(v)=>{if(Array.isArray(v))return v.map(__ag_eb).join(" ");if(v===null||v===undefined)return "\'\'";return "\'"+String(v).replace(/\'/g,"\'\\\\\'\'")+"\'";};' +
	'const __ag_ep=(v)=>{if(Array.isArray(v))return v.map(__ag_ep).join(" ");if(v===null||v===undefined)return "\'\'";return "\'"+String(v).replace(/\'/g,"\'\'")+"\'";};' +
	'const __ag_sh=(runner,esc)=>{const mk=(cmd,opts={})=>{let p;const run=()=>{if(!p)p=Promise.resolve().then(async()=>{const r=await runner({command:cmd,...opts});if(r.exitCode!==0&&!opts.nothrow){const e=new Error("Command failed (exit "+r.exitCode+"): "+(r.stderr||r.stdout||"").trim().slice(0,300));e.exitCode=r.exitCode;e.stdout=r.stdout;e.stderr=r.stderr;throw e;}return r;});return p;};const ch={cwd:(d)=>mk(cmd,{...opts,cwd:d}),timeout:(ms)=>mk(cmd,{...opts,timeoutMs:ms}),env:(e)=>mk(cmd,{...opts,env:{...(opts.env||{}),...e}}),nothrow:(v=true)=>mk(cmd,{...opts,nothrow:v}),quiet:()=>ch,text:()=>run().then((r)=>r.stdout),json:()=>run().then((r)=>JSON.parse(r.stdout)),lines:()=>run().then((r)=>{const s=r.stdout.replace(/\\r\\n/g,"\\n").replace(/\\n$/,"");return s===""?[]:s.split("\\n");}),then:(a,b)=>run().then(a,b),catch:(b)=>run().catch(b),finally:(f)=>run().finally(f)};return ch;};return (s,...v)=>{if(Array.isArray(s)&&Array.isArray(s.raw)){let out=s[0];for(let i=0;i<v.length;i++)out+=esc(v[i])+s[i+1];return mk(out);}return mk(String(s),typeof v[0]==="object"&&v[0]?v[0]:{});};};' +
	"const $=__ag_sh(tools.bash,__ag_eb);$.pwsh=__ag_sh(tools.pwsh,__ag_ep);";

function isPlainObject(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatValue(val) {
	if (typeof val === "string") return val;
	try {
		const compact = JSON.stringify(val);
		if (compact.length <= 250) return JSON.stringify(val, null, 2);
		return compact;
	} catch {
		return String(val);
	}
}

const OVERFLOW_TTL_MS = 24 * 60 * 60 * 1000;
const OVERFLOW_MAX_FILES = 200;
const OVERFLOW_FILE_RX = /^(?:(?:out|cmd|bg)-.+\.(?:txt|log)|spool-.+\.tmp)$/;

export async function pruneTempOverflowDir(
	dir = path.join(os.tmpdir(), "agy-turbo"),
	{ maxAgeMs = OVERFLOW_TTL_MS, maxFiles = OVERFLOW_MAX_FILES, now = Date.now(), protectedPaths } = {},
) {
	let entries;
	try {
		entries = await fsp.readdir(dir);
	} catch {
		return { pruned: 0, remaining: 0 };
	}
	const protectedSet = getActiveBgLogPaths();
	if (protectedPaths) {
		for (const p of protectedPaths) {
			if (!p) continue;
			const resolved = path.resolve(String(p));
			protectedSet.add(process.platform === "win32" ? resolved.toLowerCase() : resolved);
			protectedSet.add(path.basename(resolved).toLowerCase());
		}
	}
	const isProtected = (fp, name) => {
		const resolved = path.resolve(fp);
		const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
		return protectedSet.has(key) || protectedSet.has(name.toLowerCase());
	};
	const kept = [];
	let protectedCount = 0;
	let pruned = 0;
	for (const name of entries) {
		if (!OVERFLOW_FILE_RX.test(name)) continue;
		const fp = path.join(dir, name);
		if (isProtected(fp, name)) {
			protectedCount += 1;
			continue;
		}
		try {
			const st = await fsp.stat(fp);
			if (!st.isFile()) continue;
			if (maxAgeMs > 0 && now - st.mtimeMs > maxAgeMs) {
				try {
					await fsp.unlink(fp);
					pruned += 1;
				} catch {
					// Ignore unlink error
				}
			} else {
				kept.push({ fp, mtimeMs: st.mtimeMs });
			}
		} catch {
			// Ignore per-file stat errors
		}
	}
	let remaining = kept.length + protectedCount;
	if (maxFiles > 0 && kept.length > maxFiles) {
		kept.sort((a, b) => a.mtimeMs - b.mtimeMs);
		const excess = kept.slice(0, kept.length - maxFiles);
		for (const item of excess) {
			try {
				await fsp.unlink(item.fp);
				pruned += 1;
				remaining -= 1;
			} catch {
				// Ignore unlink error
			}
		}
	}
	return { pruned, remaining };
}

async function persistOverflowText(fullText) {
	const dir = path.join(os.tmpdir(), "agy-turbo");
	await fsp.mkdir(dir, { recursive: true });
	const filePath = path.join(
		dir,
		`out-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.txt`,
	);
	await fsp.writeFile(filePath, fullText, "utf8");
	return filePath;
}

async function truncateWithOverflow(text, maxChars) {
	if (text.length <= maxChars) return text;
	let savedPath = "";
	try {
		savedPath = await persistOverflowText(text);
	} catch {
		// Best effort
	}
	void pruneTempOverflowDir().catch(() => {});
	return formatSmartOverflow(text, maxChars, savedPath);
}

export class CodeModeRunner {
	constructor({
		mcpBridge,
		searchEngine,
		getDefaultCwd,
		defaultTimeoutMs = DEFAULT_TIMEOUT_MS,
		heavyDefaultTimeoutMs = HEAVY_DEFAULT_TIMEOUT_MS,
		maxTimeoutMs = MAX_TIMEOUT_MS,
		defaultMaxOutputChars = DEFAULT_MAX_OUTPUT_CHARS,
		maxOutputCharsCap = MAX_OUTPUT_CHARS_CAP,
	}) {
		this.mcpBridge = mcpBridge;
		this.searchEngine = searchEngine;
		this.getDefaultCwd = getDefaultCwd ?? (() => process.cwd());
		this.defaultTimeoutMs = defaultTimeoutMs;
		this.heavyDefaultTimeoutMs = heavyDefaultTimeoutMs;
		this.maxTimeoutMs = maxTimeoutMs;
		this.defaultMaxOutputChars = defaultMaxOutputChars;
		this.maxOutputCharsCap = maxOutputCharsCap;
		this.store = {};
	}

	async execute({ code, lang = "js", args, cwd, timeoutMs, maxOutputChars, signal } = {}) {
		const startedAt = Date.now();
		const normLang = typeof lang === "string" ? lang.trim().toLowerCase() : "js";
		if (normLang !== "js" && normLang !== "python") {
			return {
				text: `Script failed (0ms, 0 calls)\nScript error: Error: Unsupported lang '${lang}'. Expected 'js' or 'python'.`,
				images: [],
				isError: true,
				rawResult: null,
			};
		}

		if (normLang === "python") {
			let rawSource = typeof code === "string" ? code : "";
			if (!rawSource.trim()) {
				return {
					text: "Script failed (0ms, 0 calls)\nScript error: Error: code must be a non-empty Python string.",
					images: [],
					isError: true,
					rawResult: null,
				};
			}
			if (signal?.aborted) {
				return {
					text: "Script failed (0ms, 0 calls)\nScript error: Error: Command aborted before start",
					images: [],
					isError: true,
					rawResult: null,
				};
			}
			let pyOptions = {};
			const firstNl = rawSource.indexOf("\n");
			const firstLine = (firstNl === -1 ? rawSource : rawSource.slice(0, firstNl)).trim();
			const optMatch = /^(?:#|\/\/)\s*@options:\s*(\{.*\})$/.exec(firstLine);
			if (optMatch) {
				try {
					pyOptions = JSON.parse(optMatch[1]);
					rawSource = firstNl === -1 ? "" : rawSource.slice(firstNl + 1);
				} catch {
					// Keep source untouched on malformed directive
				}
			}
			if (!rawSource.trim()) {
				return {
					text: "Script failed (0ms, 0 calls)\nScript error: Error: code must contain Python statements after @options.",
					images: [],
					isError: true,
					rawResult: null,
				};
			}
			const activeCwd = cwd ? path.resolve(this.getDefaultCwd(), cwd) : this.getDefaultCwd();
			let cwdIsDir = false;
			try {
				cwdIsDir = fs.statSync(activeCwd).isDirectory();
			} catch {
				cwdIsDir = false;
			}
			if (!cwdIsDir) {
				return {
					text: `Script failed (0ms, 0 calls)\nScript error: Error: Working directory does not exist or is not a directory: ${activeCwd}`,
					images: [],
					isError: true,
					rawResult: null,
				};
			}
			const rawTimeout = pyOptions.timeout_ms ?? pyOptions.timeoutMs ?? timeoutMs;
			const parsedTimeout = rawTimeout !== undefined && rawTimeout !== null && rawTimeout !== "" ? Number(rawTimeout) : NaN;
			const effectiveTimeoutMs = Math.min(
				this.maxTimeoutMs,
				Math.max(100, Number.isFinite(parsedTimeout) && parsedTimeout > 0 ? parsedTimeout : this.defaultTimeoutMs),
			);
			const deadlineMs = startedAt + effectiveTimeoutMs;
			let charLimit = this.defaultMaxOutputChars;
			const optTok = Number(pyOptions.max_output_tokens ?? pyOptions.maxOutputTokens);
			if (Number.isFinite(optTok) && optTok > 0) {
				charLimit = Math.min(this.maxOutputCharsCap, Math.max(120, optTok * 4));
			} else {
				const parsedLimit = Number(maxOutputChars);
				if (Number.isFinite(parsedLimit) && parsedLimit > 0) {
					charLimit = Math.min(this.maxOutputCharsCap, Math.max(120, parsedLimit));
				}
			}

			const { specs } = buildLocalTools(() => activeCwd, {
				getRemainingMs: () => Math.max(1000, deadlineMs - Date.now()),
				getAbortSignal: () => signal,
				maxTimeoutMs: this.maxTimeoutMs,
			});
			const pySpec = specs.find((s) => s.name === "python");
			if (!pySpec) {
				return {
					text: "Script failed (0ms, 0 calls)\nScript error: Error: Python runner is unavailable.",
					images: [],
					isError: true,
					rawResult: null,
				};
			}
			let pyRes;
			try {
				pyRes = await pySpec.run(
					{
						code: rawSource,
						args: Array.isArray(args) ? args.map((a) => String(a)) : [],
						cwd: activeCwd,
						timeoutMs: Math.max(100, deadlineMs - Date.now()),
					},
					{ signal },
				);
			} catch (err) {
				const wallMs = Date.now() - startedAt;
				return {
					text: `Python failed (${wallMs}ms)\nScript error: ${err?.name || "Error"}: ${err?.message || String(err)}`,
					images: [],
					isError: true,
					rawResult: null,
				};
			}
			const wallMs = Date.now() - startedAt;
			const ok = pyRes.exitCode === 0 && !pyRes.timedOut;
			const fullRef = pyRes.fullOutputPath ? `, fullOutput: ${pyRes.fullOutputPath}` : "";
			const header = `${ok ? "Python completed" : "Python failed"} (${wallMs}ms, exit ${pyRes.exitCode}${fullRef})`;
			const sections = [];
			if (pyRes.stdout) sections.push(pyRes.stdout.trimEnd());
			if (pyRes.stderr) sections.push(`<stderr>\n${pyRes.stderr.trimEnd()}\n</stderr>`);
			if (pyRes.timedOut) sections.push(`Timed out after ${effectiveTimeoutMs}ms.`);
			const body = await truncateWithOverflow(sections.join("\n\n"), charLimit);
			return {
				text: body ? `${header}\n${body}` : header,
				images: [],
				isError: !ok,
				rawResult: pyRes,
			};
		}

		let parsed;
		try {
			parsed = parseCodemodeSource(typeof code === "string" ? code : "");
		} catch (error) {
			return {
				text: `Script failed (0ms, 0 calls)\nScript error: ${error.name}: ${error.message}`,
				images: [],
				isError: true,
				rawResult: null,
			};
		}

		const activeCwd = cwd ? path.resolve(this.getDefaultCwd(), cwd) : this.getDefaultCwd();
		let cwdIsDir = false;
		try {
			cwdIsDir = fs.statSync(activeCwd).isDirectory();
		} catch {
			cwdIsDir = false;
		}
		if (!cwdIsDir) {
			return {
				text: `Script failed (0ms, 0 calls)\nScript error: Error: Working directory does not exist or is not a directory: ${activeCwd}`,
				images: [],
				isError: true,
				rawResult: null,
			};
		}

		const fallbackTimeoutMs = HEAVY_CODE_RX.test(parsed.code) ? this.heavyDefaultTimeoutMs : this.defaultTimeoutMs;
		const rawTimeout = parsed.options.timeoutMs ?? timeoutMs;
		const parsedTimeout = rawTimeout !== undefined && rawTimeout !== null && rawTimeout !== "" ? Number(rawTimeout) : NaN;
		const effectiveTimeoutMs = Math.min(
			this.maxTimeoutMs,
			Math.max(100, Number.isFinite(parsedTimeout) && parsedTimeout > 0 ? parsedTimeout : fallbackTimeoutMs),
		);
		const deadlineMs = Date.now() + effectiveTimeoutMs;

		let charLimit = this.defaultMaxOutputChars;
		if (parsed.options.maxOutputTokens !== undefined) {
			const tok = Number(parsed.options.maxOutputTokens);
			if (Number.isFinite(tok) && tok > 0) {
				charLimit = Math.min(this.maxOutputCharsCap, Math.max(120, tok * 4));
			}
		} else if (Number.isFinite(Number(maxOutputChars)) && Number(maxOutputChars) > 0) {
			charLimit = Math.min(this.maxOutputCharsCap, Math.max(120, Number(maxOutputChars)));
		}

		const { tools: localTools, globals: localGlobals } = buildLocalTools(() => activeCwd, {
			getRemainingMs: () => Math.max(1000, deadlineMs - Date.now()),
			getAbortSignal: () => signal,
			maxTimeoutMs: this.maxTimeoutMs,
		});
		const dynamicMcpTools = this.mcpBridge.getDynamicTools();

		const gatewayGlobals = [
			{
				name: "searchTools",
				description: "Search local and MCP tools via BM25.",
				spread: true,
				execute: (args) => {
					const [qOrObj, opts] = args;
					if (isPlainObject(qOrObj)) {
						return this.searchEngine.searchTools(qOrObj.query ?? "", qOrObj);
					}
					return this.searchEngine.searchTools(qOrObj ?? "", isPlainObject(opts) ? opts : {});
				},
			},
			{
				name: "describeTool",
				description: "Describe a tool and render its TypeScript signature.",
				spread: true,
				execute: ([name]) => this.searchEngine.describeTool(name),
			},
			{
				name: "describeNamespace",
				description: "Describe a tool namespace or MCP server.",
				spread: true,
				execute: ([name]) => this.searchEngine.describeNamespace(name),
			},
			{
				name: "mcp.listServers",
				description: "List configured and cached MCP servers.",
				spread: true,
				execute: () => this.mcpBridge.listServers(),
			},
			{
				name: "mcp.connect",
				description: "Connect lazily to a configured MCP server.",
				spread: true,
				execute: ([arg], ctx) =>
					this.mcpBridge.connect(isPlainObject(arg) ? arg.server : arg, ctx?.signal),
			},
			{
				name: "mcp.disconnect",
				description: "Disconnect a live MCP server.",
				spread: true,
				execute: ([arg]) =>
					this.mcpBridge.disconnect(isPlainObject(arg) ? arg.server : arg),
			},
			{
				name: "mcp.call",
				description: "Invoke a tool on a configured MCP server (auto-connecting lazily).",
				spread: true,
				execute: (args, ctx) => {
					if (args.length === 1 && isPlainObject(args[0])) {
						const { server, tool, args: toolArgs } = args[0];
						return this.mcpBridge.call(server, tool, toolArgs ?? {}, ctx.signal);
					}
					return this.mcpBridge.call(args[0], args[1], args[2] ?? {}, ctx.signal);
				},
			},
			{
				name: "mcp.listResources",
				description: "List MCP resources from a server.",
				spread: true,
				execute: ([arg], ctx) =>
					this.mcpBridge.listResources(isPlainObject(arg) ? arg.server : arg, ctx.signal),
			},
			{
				name: "mcp.readResource",
				description: "Read an MCP resource URI from a server.",
				spread: true,
				execute: (args, ctx) => {
					if (args.length === 1 && isPlainObject(args[0])) {
						return this.mcpBridge.readResource(args[0].server, args[0].uri, ctx.signal);
					}
					return this.mcpBridge.readResource(args[0], args[1], ctx.signal);
				},
			},
		];

		let globalCallCount = 0;
		const countedGlobals = [...localGlobals, ...gatewayGlobals].map((g) => ({
			...g,
			execute: (...execArgs) => {
				globalCallCount += 1;
				return g.execute(...execArgs);
			},
		}));

		const sandbox = new CodemodeSandbox({
			wasm: getWasmPromise(),
			tools: [...localTools, ...dynamicMcpTools],
			globals: countedGlobals,
			timeoutMs: effectiveTimeoutMs,
			memoryLimitBytes: MEMORY_LIMIT_BYTES,
		});

		const wrappedCode = parsed.code.startsWith("\n")
			? `${DOLLAR_PRELUDE}{\n${parsed.code}\n}`
			: `${DOLLAR_PRELUDE}{ ${parsed.code}\n}`;

		let result;
		try {
			result = await sandbox.execute(wrappedCode, {
				timeoutMs: effectiveTimeoutMs,
				store: { ...this.store },
				...(signal ? { signal } : {}),
			});
		} finally {
			await sandbox.close().catch(() => {});
		}

		if (result.ok && result.storeWrites) {
			for (const [key, val] of Object.entries(result.storeWrites.set ?? {})) {
				this.store[key] = val;
			}
			for (const key of result.storeWrites.delete ?? []) {
				delete this.store[key];
			}
		}

		const wallMs = Date.now() - startedAt;
		const callCount = (Array.isArray(result.calls) ? result.calls.length : 0) + globalCallCount;
		const header = `${result.ok ? "Script completed" : "Script failed"} (${wallMs}ms, ${callCount} call${callCount === 1 ? "" : "s"})`;

		const textItems = [];
		const consoleLines = [];
		const images = [];

		for (const item of result.output ?? []) {
			if (item.type === "text") {
				if (item.console) {
					consoleLines.push(item.text);
				} else {
					textItems.push(item.text);
				}
			} else if (item.type === "image") {
				images.push({ type: "image", data: item.data, mimeType: item.mimeType });
			}
		}

		if (result.ok && result.value !== undefined) {
			textItems.push(formatValue(result.value));
		}

		const bodySections = [];
		if (textItems.length === 1) {
			bodySections.push(textItems[0]);
		} else if (textItems.length > 1) {
			textItems.forEach((txt, idx) => {
				bodySections.push(`==> text ${idx + 1}/${textItems.length} <==\n${txt}`);
			});
		}

		if (consoleLines.length > 0) {
			bodySections.push(`<console_output>\n${consoleLines.join("\n")}\n</console_output>`);
		}

		if (!result.ok && result.error) {
			const prefix = result.error.name ? `${result.error.name}: ` : "";
			const stack = result.error.stack ? `\n${result.error.stack}` : "";
			const awaitHint = /not a function/i.test(result.error.message || "")
				? "\nHint: All Code Mode globals (read, write, edit, ls, glob, grep, distill, bash, pwsh, python, mcp.*) are async and return Promises — did you forget 'await'?"
				: "";
			bodySections.push(`Script error: ${prefix}${result.error.message}${stack}${awaitHint}`);
		}

		const body = await truncateWithOverflow(bodySections.join("\n\n"), charLimit);
		const fullResponse = body ? `${header}\n${body}` : header;

		return {
			text: fullResponse,
			images,
			isError: !result.ok,
			rawResult: result,
		};
	}
}
