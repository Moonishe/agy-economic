import { isInvokedDirectly } from "./common.mjs";
import { formatDietReport, runDietAudit } from "./diet-audit.mjs";
import {
	clearScratchpad,
	deleteScratchpadEntry,
	getScratchpad,
	setScratchpadEntry,
} from "./scratchpad.mjs";
import { listCheckpoints, undoCheckpoint } from "./snapshots.mjs";

const SERVER_INFO = { name: "agydietion", version: "1.0.0" };
const SUPPORTED_PROTOCOLS = new Set(["2024-11-05", "2025-03-26", "2025-06-18"]);
const DEFAULT_PROTOCOL = "2025-03-26";
const MAX_LINE_BYTES = 4 * 1024 * 1024;

export const TOOL_DEFINITIONS = [
	{
		name: "diet_audit",
		description:
			"Read-only audit of Antigravity plugin prefix bloat: measures always-on AGENTS.md tokens, skill frontmatter index, eager vs lazy MCP tools, cross-plugin duplicate rule topics, and concrete savings.",
		inputSchema: {
			type: "object",
			properties: {
				workspaceDir: {
					type: "string",
					description: "Optional workspace path to include workspace rules and .agents/plugins.",
				},
				globalPluginsDir: {
					type: "string",
					description: "Optional override for global plugins directory.",
				},
				configPath: {
					type: "string",
					description: "Optional override for Antigravity config.json path.",
				},
				format: {
					type: "string",
					enum: ["markdown", "json"],
					description: "Output format (default: markdown).",
				},
			},
			additionalProperties: false,
		},
	},
	{
		name: "snapshot_list",
		description:
			"List shadow-Git per-turn checkpoints captured for a workspace and conversation (stored outside project .git).",
		inputSchema: {
			type: "object",
			properties: {
				workspaceDir: { type: "string", description: "Absolute workspace path." },
				conversationId: { type: "string", description: "Active Conversation ID (default: 'default')." },
			},
			required: ["workspaceDir"],
			additionalProperties: false,
		},
	},
	{
		name: "snapshot_undo",
		description:
			"Preview (dryRun: true default, read-only) or apply a conflict-aware 3-way undo of a turn checkpoint via git merge-file without touching project .git.",
		inputSchema: {
			type: "object",
			properties: {
				workspaceDir: { type: "string", description: "Absolute workspace path." },
				conversationId: { type: "string", description: "Active Conversation ID (default: 'default')." },
				checkpointId: {
					type: "string",
					description: "Optional checkpoint ID or >=6-char commit prefix (defaults to newest active checkpoint).",
				},
				dryRun: {
					type: "boolean",
					description: "Preview restore plan without modifying files or metadata (default: true).",
				},
				force: {
					type: "boolean",
					description: "Overwrite conflicting edits instead of failing closed (default: false).",
				},
				allowOverlap: {
					type: "boolean",
					description: "Allow undo even if another session overlapped this turn (default: false).",
				},
			},
			required: ["workspaceDir"],
			additionalProperties: false,
		},
	},
	{
		name: "scratchpad",
		description:
			"Persistent per-conversation working memory (8 KiB UTF-8 cap) stored in PLUGIN_DATA that survives /compact. Always pass the active conversationId so post-compaction rehydration finds it.",
		inputSchema: {
			type: "object",
			properties: {
				action: {
					type: "string",
					enum: ["get", "set", "delete", "clear"],
					description: "Operation to perform.",
				},
				conversationId: { type: "string", description: "Active Conversation ID (default: 'default')." },
				key: { type: "string", description: "Entry key (required for set/delete)." },
				value: { description: "JSON-serializable value (required for set)." },
			},
			required: ["action"],
			additionalProperties: false,
		},
	},
];

const TOOL_MAP = new Map(TOOL_DEFINITIONS.map((t) => [t.name, t]));

function toolOk(text) {
	return { content: [{ type: "text", text: String(text) }], isError: false };
}

function toolErr(message) {
	return { content: [{ type: "text", text: String(message) }], isError: true };
}

function validateArgs(toolDef, args) {
	const allowed = new Set(Object.keys(toolDef.inputSchema.properties || {}));
	for (const k of Object.keys(args)) {
		if (!allowed.has(k)) return `Unknown argument '${k}' for tool '${toolDef.name}'`;
	}
	for (const req of toolDef.inputSchema.required || []) {
		if (args[req] === undefined) return `Missing required argument '${req}'`;
	}
	for (const [k, prop] of Object.entries(toolDef.inputSchema.properties || {})) {
		const v = args[k];
		if (v === undefined) continue;
		if (prop.type === "string" && typeof v !== "string") return `Argument '${k}' must be a string`;
		if (prop.type === "boolean" && typeof v !== "boolean") return `Argument '${k}' must be a boolean`;
		if (Array.isArray(prop.enum) && !prop.enum.includes(v)) {
			return `Argument '${k}' must be one of: ${prop.enum.join(", ")}`;
		}
	}
	return null;
}

export function executeTool(name, args = {}, { dataDir } = {}) {
	const toolDef = TOOL_MAP.get(name);
	if (!toolDef) return null;
	const validationErr = validateArgs(toolDef, args);
	if (validationErr) return toolErr(validationErr);

	try {
		switch (name) {
			case "diet_audit": {
				const report = runDietAudit({
					workspaceDir: typeof args.workspaceDir === "string" ? args.workspaceDir : null,
					...(typeof args.globalPluginsDir === "string" ? { globalPluginsDir: args.globalPluginsDir } : {}),
					...(typeof args.configPath === "string" ? { configPath: args.configPath } : {}),
				});
				return toolOk(args.format === "json" ? JSON.stringify(report, null, 2) : formatDietReport(report));
			}
			case "snapshot_list": {
				if (!args.workspaceDir.trim()) return toolErr("workspaceDir must be non-empty");
				const res = listCheckpoints(args.workspaceDir, args.conversationId || "default", { dataDir });
				return toolOk(JSON.stringify(res, null, 2));
			}
			case "snapshot_undo": {
				if (!args.workspaceDir.trim()) return toolErr("workspaceDir must be non-empty");
				const res = undoCheckpoint(args.workspaceDir, args.conversationId || "default", {
					checkpointId: typeof args.checkpointId === "string" ? args.checkpointId : null,
					dryRun: args.dryRun !== false,
					force: args.force === true,
					allowOverlap: args.allowOverlap === true,
					dataDir,
				});
				return toolOk(JSON.stringify(res, null, 2));
			}
			case "scratchpad": {
				const conv = typeof args.conversationId === "string" && args.conversationId.trim()
					? args.conversationId
					: "default";
				switch (args.action) {
					case "get":
						return toolOk(JSON.stringify(getScratchpad(conv, { dataDir }), null, 2));
					case "set":
						if (!args.key || !args.key.trim()) return toolErr("key is required for set");
						if (args.value === undefined) return toolErr("value is required for set");
						return toolOk(JSON.stringify(setScratchpadEntry(conv, args.key, args.value, { dataDir }), null, 2));
					case "delete":
						if (!args.key || !args.key.trim()) return toolErr("key is required for delete");
						return toolOk(JSON.stringify(deleteScratchpadEntry(conv, args.key, { dataDir }), null, 2));
					case "clear":
						return toolOk(JSON.stringify(clearScratchpad(conv, { dataDir }), null, 2));
					default:
						return toolErr(`Unknown scratchpad action: ${String(args.action)}`);
				}
			}
			default:
				return null;
		}
	} catch (err) {
		return toolErr(err?.message || String(err));
	}
}

function isValidRpcId(id) {
	return id === null || typeof id === "string" || (typeof id === "number" && Number.isFinite(id));
}

function handleSingleMessage(msg, { dataDir } = {}) {
	if (!msg || typeof msg !== "object" || Array.isArray(msg) || msg.jsonrpc !== "2.0") {
		return {
			jsonrpc: "2.0",
			id: null,
			error: { code: -32600, message: "Invalid JSON-RPC 2.0 request" },
		};
	}

	const hasId = Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== undefined;
	if (hasId && !isValidRpcId(msg.id)) {
		return {
			jsonrpc: "2.0",
			id: null,
			error: { code: -32600, message: "Invalid JSON-RPC 'id' type" },
		};
	}

	if (typeof msg.method !== "string" || !msg.method) {
		if (!hasId) return null;
		return {
			jsonrpc: "2.0",
			id: msg.id,
			error: { code: -32600, message: "Invalid Request: 'method' must be a non-empty string" },
		};
	}

	if (!hasId) {
		// Notifications receive NO response
		return null;
	}

	const { id, method, params } = msg;
	try {
		switch (method) {
			case "initialize": {
				const requested = typeof params?.protocolVersion === "string" ? params.protocolVersion.trim() : "";
				const protocolVersion = SUPPORTED_PROTOCOLS.has(requested) ? requested : DEFAULT_PROTOCOL;
				return {
					jsonrpc: "2.0",
					id,
					result: {
						protocolVersion,
						capabilities: { tools: {} },
						serverInfo: SERVER_INFO,
					},
				};
			}
			case "ping":
				return { jsonrpc: "2.0", id, result: {} };
			case "tools/list":
				return { jsonrpc: "2.0", id, result: { tools: TOOL_DEFINITIONS } };
			case "tools/call": {
				if (!params || typeof params !== "object" || Array.isArray(params) || typeof params.name !== "string") {
					return {
						jsonrpc: "2.0",
						id,
						error: { code: -32602, message: "Invalid params: tools/call requires string 'name'" },
					};
				}
				if (!TOOL_MAP.has(params.name)) {
					return {
						jsonrpc: "2.0",
						id,
						error: { code: -32602, message: `Unknown tool: ${params.name}` },
					};
				}
				const toolArgs = params.arguments === undefined ? {} : params.arguments;
				if (!toolArgs || typeof toolArgs !== "object" || Array.isArray(toolArgs)) {
					return {
						jsonrpc: "2.0",
						id,
						error: { code: -32602, message: "Invalid params: 'arguments' must be an object" },
					};
				}
				const toolResult = executeTool(params.name, toolArgs, { dataDir });
				return { jsonrpc: "2.0", id, result: toolResult };
			}
			default:
				return {
					jsonrpc: "2.0",
					id,
					error: { code: -32601, message: `Method not found: ${method}` },
				};
		}
	} catch (err) {
		return {
			jsonrpc: "2.0",
			id,
			error: { code: -32603, message: err?.message || "Internal error" },
		};
	}
}

export function handleJsonRpcMessage(msg, { dataDir } = {}) {
	if (Array.isArray(msg)) {
		if (msg.length === 0) {
			return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Empty JSON-RPC batch" } };
		}
		const replies = msg.map((item) => handleSingleMessage(item, { dataDir })).filter((r) => r !== null);
		return replies.length > 0 ? replies : null;
	}
	return handleSingleMessage(msg, { dataDir });
}

export function startStdioServer({ input = process.stdin, output = process.stdout, dataDir } = {}) {
	let chunks = [];
	let pendingBytes = 0;
	let droppingUntilNewline = false;

	const send = (obj) => {
		if (!obj || output.destroyed || output.writableEnded) return;
		try {
			output.write(`${JSON.stringify(obj)}\n`);
		} catch {
			// Ignore broken pipe
		}
	};

	const processLine = (lineBuf) => {
		if (lineBuf.length > MAX_LINE_BYTES) {
			send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Message exceeds 4 MiB line limit" } });
			return;
		}
		const trimmed = lineBuf.toString("utf8").trim();
		if (!trimmed) return;
		let parsed;
		try {
			parsed = JSON.parse(trimmed);
		} catch {
			send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
			return;
		}
		send(handleJsonRpcMessage(parsed, { dataDir }));
	};

	const consume = (piece) => {
		let offset = 0;
		while (offset < piece.length) {
			const nl = piece.indexOf(0x0a, offset);
			if (droppingUntilNewline) {
				if (nl === -1) return;
				droppingUntilNewline = false;
				offset = nl + 1;
				continue;
			}
			if (nl === -1) {
				const rem = piece.subarray(offset);
				if (pendingBytes + rem.length > MAX_LINE_BYTES) {
					chunks = [];
					pendingBytes = 0;
					droppingUntilNewline = true;
					send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Message exceeds 4 MiB line limit" } });
					return;
				}
				chunks.push(rem);
				pendingBytes += rem.length;
				return;
			}
			const part = piece.subarray(offset, nl);
			const totalLen = pendingBytes + part.length;
			if (totalLen > MAX_LINE_BYTES) {
				chunks = [];
				pendingBytes = 0;
				send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Message exceeds 4 MiB line limit" } });
			} else {
				const lineBuf = chunks.length === 0 ? part : Buffer.concat([...chunks, part], totalLen);
				chunks = [];
				pendingBytes = 0;
				processLine(lineBuf);
			}
			offset = nl + 1;
		}
	};

	input.on("error", () => {});
	output.on("error", () => {});

	input.on("data", (chunk) => {
		const piece = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
		consume(piece);
	});

	input.on("end", () => {
		if (!droppingUntilNewline && pendingBytes > 0) {
			const lineBuf = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, pendingBytes);
			chunks = [];
			pendingBytes = 0;
			processLine(lineBuf);
		}
	});
}

if (isInvokedDirectly(import.meta.url)) {
	startStdioServer();
}
