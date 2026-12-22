import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	McpClient,
	StdioTransport,
	StreamableHttpTransport,
	normalizeMcpInputSchema,
} from "@earendil-works/pi-mcp";

const SELF_SERVER_RX =
	/^(?:repl|codemode|code-mode|codemode-repl|codemode_repl|antigravity-codemode|antigravity_codemode_repl|agy-turbo|agy-turbo-repl|agy-turbo_repl|agy_turbo_repl)$/i;

function isExcludedServer(name, cfg) {
	if (SELF_SERVER_RX.test(name)) return true;
	const parts = [cfg?.command, ...(Array.isArray(cfg?.args) ? cfg.args : [])]
		.filter((v) => typeof v === "string")
		.map((v) => v.replace(/\\/g, "/"));
	return parts.some((p) => /(?:^|\/)plugins\/(?:[^/]*\/)?(?:antigravity-codemode|agy-turbo)(?:\/|$)/i.test(p));
}

function readJsonSafe(filePath) {
	try {
		if (!fs.existsSync(filePath)) return null;
		const text = fs.readFileSync(filePath, "utf8").trim();
		if (!text) return null;
		return JSON.parse(text);
	} catch (error) {
		console.error(`[agy-turbo] Failed to parse ${filePath}: ${error.message}`);
		return null;
	}
}

function expandVars(value, vars) {
	if (typeof value === "string") {
		return value.replace(/\$\{(PLUGIN_ROOT|PLUGIN_DATA)\}/g, (_, k) => vars[k] ?? "");
	}
	if (Array.isArray(value)) {
		return value.map((item) => expandVars(item, vars));
	}
	if (value && typeof value === "object") {
		const out = {};
		for (const [k, v] of Object.entries(value)) {
			out[k] = expandVars(v, vars);
		}
		return out;
	}
	return value;
}

function normalizeSchema(raw) {
	const candidate = raw?.inputSchema ?? raw?.parameters;
	if (!candidate || typeof candidate !== "object") {
		return { type: "object", properties: {} };
	}
	try {
		return normalizeMcpInputSchema(candidate);
	} catch {
		return candidate;
	}
}

function extractMcpToolResult(result) {
	if (!result || typeof result !== "object") return result;
	const textBlocks = Array.isArray(result.content)
		? result.content.filter((c) => c?.type === "text" && typeof c.text === "string").map((c) => c.text)
		: [];
	const combinedText = textBlocks.join("\n");

	if (result.isError) {
		throw new Error(combinedText || "MCP tool returned an error");
	}
	if (result.structuredContent !== undefined) {
		return result.structuredContent;
	}
	if (Array.isArray(result.content) && result.content.some((c) => c?.type === "image")) {
		return result.content;
	}
	if (textBlocks.length === 1) {
		const trimmed = combinedText.trim();
		if (
			(trimmed.startsWith("{") && trimmed.endsWith("}")) ||
			(trimmed.startsWith("[") && trimmed.endsWith("]"))
		) {
			try {
				return JSON.parse(trimmed);
			} catch {
				// Return raw text if not valid JSON
			}
		}
		return combinedText;
	}
	if (textBlocks.length > 1) return combinedText;
	return result;
}

export class McpBridge {
	constructor(options = {}) {
		const home = os.homedir();
		const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

		this.configSources = options.configSources ?? [
			{ path: path.join(home, ".gemini", "antigravity", "mcp_config.json"), source: "antigravity" },
			{ path: path.join(home, ".gemini", "config", "mcp_config.json"), source: "antigravity" },
			{ path: path.join(home, ".gemini", "config", "codemode-mcp.json"), source: "user-codemode" },
			{ path: path.join(pluginRoot, "codemode-mcp.json"), source: "plugin-codemode" },
		];
		this.pluginsRoot =
			options.pluginsRoot !== undefined
				? options.pluginsRoot
				: path.join(home, ".gemini", "config", "plugins");
		this.userConfigPath =
			options.userConfigPath !== undefined
				? options.userConfigPath
				: path.join(home, ".gemini", "config", "config.json");
		this.pluginDataRoot =
			options.pluginDataRoot !== undefined
				? options.pluginDataRoot
				: path.join(home, ".gemini", "antigravity", "plugin_data");
		this.cacheDir =
			options.cacheDir !== undefined
				? options.cacheDir
				: path.join(home, ".gemini", "antigravity", "mcp");

		this.servers = new Map();
		this.aliases = new Map();
		this.pool = new Map();
		this.connecting = new Map();
		this.connectingMeta = new Map();
		this.connectGenerations = new Map();
		this.schemaIndex = new Map();
		this.getRoots = options.getRoots ?? (() => []);

		this.reloadConfigsAndCache();
	}

	#bumpGeneration(serverName) {
		const next = (this.connectGenerations.get(serverName) ?? 0) + 1;
		this.connectGenerations.set(serverName, next);
		return next;
	}

	#transportSignature(entry) {
		if (!entry) return "";
		const c = entry.config || {};
		return JSON.stringify({
			transport: entry.transport,
			url: c.url ?? c.serverUrl ?? "",
			headers: c.headers ?? null,
			command: c.command ?? "",
			args: Array.isArray(c.args) ? c.args : [],
			env: c.env ?? null,
			cwd: c.cwd ?? "",
			timeout: c.timeout ?? null,
		});
	}

	#resolveServerName(name) {
		if (!name || typeof name !== "string") return name;
		if (this.servers.has(name)) return name;
		if (this.aliases.has(name)) return this.aliases.get(name);
		return name;
	}

	reloadConfigsAndCache() {
		this.servers.clear();
		this.aliases.clear();
		this.schemaIndex.clear();

		for (const { path: cfgPath, source } of this.configSources) {
			const data = readJsonSafe(cfgPath);
			const map = data?.mcpServers;
			if (!map || typeof map !== "object") continue;
			for (const [name, cfg] of Object.entries(map)) {
				if (!cfg || typeof cfg !== "object" || cfg.disabled === true) continue;
				if (isExcludedServer(name, cfg)) continue;
				const transportType = cfg.url || cfg.serverUrl ? "http" : cfg.command ? "stdio" : null;
				if (!transportType) continue;
				this.servers.set(name, { name, source, transport: transportType, config: cfg });
			}
		}

		if (this.pluginsRoot && fs.existsSync(this.pluginsRoot)) {
			const userCfg = this.userConfigPath ? readJsonSafe(this.userConfigPath) : null;
			const pluginStates = userCfg?.plugins && typeof userCfg.plugins === "object" ? userCfg.plugins : {};
			let dirs = [];
			try {
				dirs = fs.readdirSync(this.pluginsRoot, { withFileTypes: true });
			} catch {
				dirs = [];
			}
			for (const dirent of dirs) {
				if (!dirent.isDirectory()) continue;
				const dirName = dirent.name;
				if (SELF_SERVER_RX.test(dirName)) continue;

				const pRoot = path.join(this.pluginsRoot, dirName);
				const manifest = readJsonSafe(path.join(pRoot, "plugin.json"));
				const stateEntry = pluginStates[dirName] ?? (manifest?.name ? pluginStates[manifest.name] : undefined);
				if (stateEntry?.enabled === false || stateEntry?.disabled === true) continue;
				if (stateEntry?.enabled === undefined && manifest?.disabled === true) continue;

				const mcpDoc = readJsonSafe(path.join(pRoot, "mcp_config.json"));
				const map = mcpDoc?.mcpServers;
				if (!map || typeof map !== "object") continue;

				const vars = {
					PLUGIN_ROOT: pRoot,
					PLUGIN_DATA: path.join(this.pluginDataRoot, dirName),
				};

				for (const [srvKey, rawCfg] of Object.entries(map)) {
					if (!rawCfg || typeof rawCfg !== "object" || rawCfg.disabled === true) continue;
					const expandedCfg = expandVars(rawCfg, vars);
					const namespaced = `${dirName}_${srvKey}`;
					if (isExcludedServer(namespaced, expandedCfg) || isExcludedServer(srvKey, expandedCfg)) continue;
					const transportType =
						expandedCfg.url || expandedCfg.serverUrl ? "http" : expandedCfg.command ? "stdio" : null;
					if (!transportType) continue;

					if (!this.servers.has(namespaced)) {
						this.servers.set(namespaced, {
							name: namespaced,
							shortName: srvKey,
							source: `plugin:${dirName}`,
							transport: transportType,
							config: expandedCfg,
						});
					}
					if (!this.servers.has(srvKey) && !this.aliases.has(srvKey)) {
						this.aliases.set(srvKey, namespaced);
					}
				}
			}
		}

		if (this.cacheDir && fs.existsSync(this.cacheDir)) {
			let folders = [];
			try {
				folders = fs.readdirSync(this.cacheDir, { withFileTypes: true });
			} catch {
				folders = [];
			}
			for (const dirent of folders) {
				if (!dirent.isDirectory()) continue;
				const folderName = dirent.name;
				if (SELF_SERVER_RX.test(folderName)) continue;

				const serverDir = path.join(this.cacheDir, folderName);
				let files = [];
				try {
					files = fs.readdirSync(serverDir).filter((f) => f.endsWith(".json"));
				} catch {
					continue;
				}
				const canonicalName = this.#resolveServerName(folderName);
				const isCanonicalFolder = folderName === canonicalName;
				const existingMap = this.schemaIndex.get(canonicalName) ?? new Map();
				let addedOrUpdated = false;
				for (const file of files) {
					const toolDoc = readJsonSafe(path.join(serverDir, file));
					if (!toolDoc?.name) continue;
					const vis = toolDoc?._meta?.ui?.visibility;
					if (Array.isArray(vis) && vis.includes("app") && !vis.includes("model")) {
						continue;
					}
					if (!isCanonicalFolder && existingMap.has(toolDoc.name)) continue;
					existingMap.set(toolDoc.name, {
						name: toolDoc.name,
						description: typeof toolDoc.description === "string" ? toolDoc.description : "",
						inputSchema: normalizeSchema(toolDoc),
						source: "cache",
					});
					addedOrUpdated = true;
				}
				if (addedOrUpdated && existingMap.size > 0) {
					this.schemaIndex.set(canonicalName, existingMap);
				}
			}
		}

		// Preserve live connected server schemas and prune servers removed or transport-changed in config.
		for (const [name, live] of this.pool.entries()) {
			const nextCfg = this.servers.get(name);
			if (!nextCfg || (live.transportSig && live.transportSig !== this.#transportSignature(nextCfg))) {
				this.#bumpGeneration(name);
				this.pool.delete(name);
				live.client?.close?.().catch(() => {});
				continue;
			}
			if (live.tools) {
				this.schemaIndex.set(name, live.tools);
			}
		}
		for (const name of [...this.connecting.keys()]) {
			const nextCfg = this.servers.get(name);
			const meta = this.connectingMeta.get(name);
			if (!nextCfg || (meta?.transportSig && meta.transportSig !== this.#transportSignature(nextCfg))) {
				this.#bumpGeneration(name);
				this.connecting.delete(name);
				this.connectingMeta.delete(name);
			}
		}
	}

	listServers() {
		const names = new Set([...this.servers.keys(), ...this.schemaIndex.keys()]);
		const reverseAliases = new Map();
		for (const [alias, canonical] of this.aliases.entries()) {
			if (!reverseAliases.has(canonical)) reverseAliases.set(canonical, []);
			reverseAliases.get(canonical).push(alias);
		}
		const out = [];
		for (const name of [...names].sort()) {
			const cfg = this.servers.get(name);
			const live = this.pool.get(name);
			const cached = this.schemaIndex.get(name);
			const aliasList = reverseAliases.get(name);
			out.push({
				name,
				...(aliasList?.length ? { aliases: aliasList } : {}),
				source: cfg?.source ?? "cache-only",
				transport: cfg?.transport ?? "unknown",
				configured: Boolean(cfg),
				connected: Boolean(live),
				cachedToolCount: cached ? cached.size : 0,
				liveToolCount: live ? live.tools.size : 0,
			});
		}
		return out;
	}

	getAllIndexedTools() {
		const items = [];
		for (const [server, toolsMap] of this.schemaIndex.entries()) {
			const live = this.pool.has(server);
			const cfg = this.servers.get(server);
			const unambiguousShort =
				cfg?.shortName && this.#resolveServerName(cfg.shortName) === server ? cfg.shortName : undefined;
			for (const tool of toolsMap.values()) {
				items.push({
					server,
					shortServer: unambiguousShort,
					name: tool.name,
					fullName: `mcp__${server}__${tool.name}`,
					description: tool.description,
					inputSchema: tool.inputSchema,
					connected: live,
					configured: Boolean(cfg),
				});
			}
		}
		return items;
	}

	async connect(rawServerName, signal) {
		if (signal?.aborted) {
			throw new Error(`Aborted before connecting MCP server '${rawServerName}'`);
		}
		const serverName = this.#resolveServerName(rawServerName);
		const existing = this.pool.get(serverName);
		if (existing) {
			return {
				server: serverName,
				connected: true,
				toolCount: existing.tools.size,
				tools: [...existing.tools.keys()],
			};
		}

		let promise = this.connecting.get(serverName);
		if (!promise) {
			const gen = this.#bumpGeneration(serverName);
			const entry = this.servers.get(serverName);
			const transportSig = this.#transportSignature(entry);
			this.connectingMeta.set(serverName, { transportSig });
			promise = this.#connectImpl(serverName, gen, transportSig).finally(() => {
				if (this.connecting.get(serverName) === promise) {
					this.connecting.delete(serverName);
					this.connectingMeta.delete(serverName);
				}
			});
			this.connecting.set(serverName, promise);
		}
		if (!signal) return promise;
		return new Promise((resolve, reject) => {
			if (signal.aborted) {
				reject(new Error(`Aborted while connecting MCP server '${serverName}'`));
				return;
			}
			const onAbort = () => reject(new Error(`Aborted while connecting MCP server '${serverName}'`));
			signal.addEventListener("abort", onAbort, { once: true });
			promise.then(
				(val) => {
					signal.removeEventListener("abort", onAbort);
					resolve(val);
				},
				(err) => {
					signal.removeEventListener("abort", onAbort);
					reject(err);
				},
			);
		});
	}

	async #connectImpl(serverName, gen, transportSig) {
		const entry = this.servers.get(serverName);
		if (!entry) {
			throw new Error(
				`MCP server '${serverName}' is not configured in mcp_config.json, enabled plugins, or codemode-mcp.json`,
			);
		}

		const { config } = entry;
		const transport =
			entry.transport === "http"
				? new StreamableHttpTransport({
						url: config.url ?? config.serverUrl,
						headers: config.headers,
					})
				: new StdioTransport({
						command: config.command,
						args: Array.isArray(config.args) ? config.args : [],
						env: config.env && typeof config.env === "object" ? config.env : undefined,
						cwd: config.cwd,
						inheritEnv: true,
						stderr: "pipe",
					});

		const defaultTimeoutMs = /(?:^|_)external-models$/i.test(serverName) ? 165_000 : 60_000;
		const cfgTimeout = Number(config.timeout);
		const client = new McpClient({
			name: "agy-turbo-gateway",
			version: "1.1.0",
			requestTimeoutMs: Number.isFinite(cfgTimeout) && cfgTimeout > 0 ? cfgTimeout : defaultTimeoutMs,
			roots: () => this.getRoots(),
		});

		client.onClose(() => {
			const current = this.pool.get(serverName);
			if (current?.client === client) {
				this.pool.delete(serverName);
			}
		});
		client.onError((err) => {
			console.error(`[agy-turbo] MCP client error (${serverName}): ${err.message}`);
		});

		try {
			await client.connect(transport);
			if (this.connectGenerations.get(serverName) !== gen || !this.servers.has(serverName)) {
				await client.close().catch(() => {});
				throw new Error(`MCP server '${serverName}' connection superseded or removed`);
			}
			const liveToolsList = await client.listTools();
			if (this.connectGenerations.get(serverName) !== gen || !this.servers.has(serverName)) {
				await client.close().catch(() => {});
				throw new Error(`MCP server '${serverName}' connection superseded or removed`);
			}
			const toolsMap = new Map();
			for (const t of liveToolsList) {
				const vis = t?._meta?.ui?.visibility;
				if (Array.isArray(vis) && vis.includes("app") && !vis.includes("model")) {
					continue;
				}
				toolsMap.set(t.name, {
					name: t.name,
					description: typeof t.description === "string" ? t.description : "",
					inputSchema: normalizeSchema(t),
					source: "live",
				});
			}
			this.pool.set(serverName, {
				client,
				transport,
				transportSig,
				tools: toolsMap,
				connectedAt: Date.now(),
			});
			this.schemaIndex.set(serverName, toolsMap);

			return {
				server: serverName,
				connected: true,
				toolCount: toolsMap.size,
				tools: [...toolsMap.keys()],
			};
		} catch (error) {
			try {
				await client.close();
			} catch {
				// Ignore cleanup failure
			}
			throw new Error(`Failed to connect MCP server '${serverName}': ${error.message}`);
		}
	}

	async disconnect(rawServerName) {
		const serverName = this.#resolveServerName(rawServerName);
		this.#bumpGeneration(serverName);
		this.connecting.delete(serverName);
		this.connectingMeta.delete(serverName);
		const live = this.pool.get(serverName);
		if (!live) return { server: serverName, disconnected: false };
		this.pool.delete(serverName);
		try {
			await live.client.close();
		} catch {
			// Ignore close error
		}
		return { server: serverName, disconnected: true };
	}

	async disconnectAll() {
		const names = new Set([...this.pool.keys(), ...this.connecting.keys()]);
		await Promise.allSettled([...names].map((name) => this.disconnect(name)));
	}

	async call(rawServerName, toolName, args = {}, signal) {
		if (typeof rawServerName !== "string" || !rawServerName) {
			throw new Error("mcp.call requires serverName");
		}
		if (typeof toolName !== "string" || !toolName) {
			throw new Error("mcp.call requires toolName");
		}
		const serverName = this.#resolveServerName(rawServerName);
		if (!this.pool.has(serverName)) {
			await this.connect(serverName, signal);
		}
		const live = this.pool.get(serverName);
		if (!live) {
			throw new Error(`MCP server '${serverName}' is not connected`);
		}
		const result = await live.client.callTool(toolName, args ?? {}, { signal });
		return extractMcpToolResult(result);
	}

	async listResources(rawServerName, signal) {
		const serverName = this.#resolveServerName(rawServerName);
		if (!this.pool.has(serverName)) {
			await this.connect(serverName, signal);
		}
		const live = this.pool.get(serverName);
		return live.client.listResources({ signal });
	}

	async readResource(rawServerName, uri, signal) {
		const serverName = this.#resolveServerName(rawServerName);
		if (!this.pool.has(serverName)) {
			await this.connect(serverName, signal);
		}
		const live = this.pool.get(serverName);
		return live.client.readResource(uri, { signal });
	}

	getDynamicTools() {
		const dynamic = [];
		const targetServers = new Set(this.pool.keys());
		for (const [name, entry] of this.servers.entries()) {
			if (entry.source !== "antigravity") targetServers.add(name);
		}

		for (const serverName of targetServers) {
			const toolsMap = this.pool.get(serverName)?.tools ?? this.schemaIndex.get(serverName);
			if (!toolsMap) continue;
			for (const t of toolsMap.values()) {
				dynamic.push({
					name: `mcp__${serverName}__${t.name}`,
					namespace: serverName,
					description: t.description,
					inputSchema: t.inputSchema,
					execute: (args, ctx) => this.call(serverName, t.name, args ?? {}, ctx.signal),
				});
			}
		}
		return dynamic;
	}
}
