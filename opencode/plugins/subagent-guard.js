/**
 * OpenCode v2 local plugin: subagent-guard
 *
 * Fixes GPT-6.3 Astra / OpenAI-compatible proxy (`sunless`) subagent loops where
 * strict tool schemas or autoregressive history force placeholder `sessionID`
 * values ("ses", "ses_", "ses_new", "ses_000...", hallucinated hex IDs) and
 * empty `model: ""` into `subagent` tool calls.
 *
 * Verified against 1088/1088 real OpenCode session IDs:
 *   ^ses_[0-9a-f]{12}[A-Za-z0-9]{14}$ (length 30, non-zero timestamp prefix)
 */

const REAL_SESSION_ID_RX = /^ses_[0-9a-f]{12}[A-Za-z0-9]{14}$/;
const ZERO_PLACEHOLDER_RX = /^ses_0{8,}/i;
const SUBAGENT_TOOLS = new Set(["subagent", "task"]);
const SDK_MODEL_METHODS = new Set(["languageModel", "chatModel", "chat", "responses"]);
const SCHEMA_HINT =
	"IMPORTANT: To start a NEW subagent, OMIT sessionID and model completely from JSON arguments (never pass empty strings or placeholder 'ses...' values).";

const WRAPPED_MODELS = new WeakMap();
const WRAPPED_SDKS = new WeakMap();

function isLikelyRealSessionId(value) {
	if (typeof value !== "string") return false;
	const trimmed = value.trim();
	if (!REAL_SESSION_ID_RX.test(trimmed)) return false;
	if (ZERO_PLACEHOLDER_RX.test(trimmed)) return false;
	return true;
}

function sanitizeSubagentArgsObj(args) {
	if (!args || typeof args !== "object" || Array.isArray(args)) return false;
	let changed = false;

	if (typeof args.model === "string" && args.model.trim() === "") {
		delete args.model;
		changed = true;
	}

	for (const key of ["sessionID", "session_id"]) {
		if (!(key in args)) continue;
		const val = args[key];
		if (val === undefined || val === null || !isLikelyRealSessionId(val)) {
			delete args[key];
			changed = true;
		} else if (val !== val.trim()) {
			args[key] = val.trim();
			changed = true;
		}
	}

	return changed;
}

function sanitizeToolCallPart(part) {
	if (!part || part.type !== "tool-call" || !SUBAGENT_TOOLS.has(part.toolName)) return part;

	if (typeof part.input === "string") {
		try {
			const parsed = JSON.parse(part.input);
			if (sanitizeSubagentArgsObj(parsed)) {
				return { ...part, input: JSON.stringify(parsed) };
			}
		} catch {
			// Leave malformed JSON untouched so downstream error handling sees it.
		}
		return part;
	}

	if (part.input && typeof part.input === "object") {
		const clone = { ...part.input };
		if (sanitizeSubagentArgsObj(clone)) {
			return { ...part, input: clone };
		}
	}

	return part;
}

function stripPatternDeep(schema) {
	if (!schema || typeof schema !== "object") return { schema, changed: false };
	let changed = false;
	const next = Array.isArray(schema) ? [...schema] : { ...schema };

	if (!Array.isArray(next) && "pattern" in next) {
		delete next.pattern;
		changed = true;
	}
	for (const unionKey of ["anyOf", "oneOf"]) {
		if (!Array.isArray(next[unionKey])) continue;
		const mapped = next[unionKey].map((branch) => {
			const res = stripPatternDeep(branch);
			if (res.changed) changed = true;
			return res.schema;
		});
		if (changed) next[unionKey] = mapped;
	}
	return { schema: changed ? next : schema, changed };
}

function sanitizeToolDefinition(tool) {
	if (!tool || typeof tool !== "object") return { tool, changed: false };
	const next = { ...tool };
	let toolChanged = false;
	if (next.strict === true) {
		next.strict = false;
		toolChanged = true;
	}
	if (typeof next.description === "string" && !next.description.includes("OMIT sessionID")) {
		next.description = `${next.description.trimEnd()}\n\n${SCHEMA_HINT}`;
		toolChanged = true;
	}
	for (const schemaKey of ["inputSchema", "parameters"]) {
		const rawSchema = next[schemaKey];
		if (!rawSchema || typeof rawSchema !== "object") continue;
		const schema = { ...rawSchema };
		let schemaChanged = false;
		if (Array.isArray(schema.required)) {
			const filtered = schema.required.filter((k) => k !== "sessionID" && k !== "session_id" && k !== "model");
			if (filtered.length !== schema.required.length) {
				schema.required = filtered;
				schemaChanged = true;
			}
		}
		if (schema.properties && typeof schema.properties === "object") {
			const props = { ...schema.properties };
			for (const key of ["sessionID", "session_id"]) {
				if (props[key] && typeof props[key] === "object") {
					const res = stripPatternDeep(props[key]);
					if (res.changed) {
						props[key] = res.schema;
						schemaChanged = true;
					}
				}
			}
			if (schemaChanged) schema.properties = props;
		}
		if (schemaChanged) {
			next[schemaKey] = schema;
			toolChanged = true;
		}
	}
	return { tool: toolChanged ? next : tool, changed: toolChanged };
}

function sanitizeCallOptions(options) {
	if (!options || !Array.isArray(options.tools)) return options;
	let anyChanged = false;
	const nextTools = options.tools.map((tool) => {
		if (!tool || tool.type !== "function" || !SUBAGENT_TOOLS.has(tool.name)) return tool;
		const res = sanitizeToolDefinition(tool);
		if (res.changed) anyChanged = true;
		return res.tool;
	});

	return anyChanged ? { ...options, tools: nextTools } : options;
}

function onToolExecuteBefore(event) {
	if (!event || !SUBAGENT_TOOLS.has(event.tool)) return;
	if (!event.input || typeof event.input !== "object" || Array.isArray(event.input)) return;
	const clone = { ...event.input };
	if (sanitizeSubagentArgsObj(clone)) {
		event.input = clone;
	}
}

function onSessionContext(ctx) {
	if (!ctx || !ctx.tools || typeof ctx.tools !== "object") return;
	for (const name of SUBAGENT_TOOLS) {
		const tool = ctx.tools[name];
		if (!tool || typeof tool !== "object") continue;
		const res = sanitizeToolDefinition(tool);
		if (res.changed) {
			try {
				ctx.tools[name] = res.tool;
			} catch {
				// Ignore if ctx.tools is non-writable/frozen.
			}
		}
	}
}

function isLanguageModel(obj) {
	return Boolean(obj && typeof obj === "object" && (typeof obj.doStream === "function" || typeof obj.doGenerate === "function"));
}

function wrapLanguageModel(model) {
	if (!isLanguageModel(model)) return model;
	const existing = WRAPPED_MODELS.get(model);
	if (existing) return existing;

	// Use a mutable shadow target so frozen / non-configurable models never violate Proxy invariants.
	const shadow = {};
	const proxy = new Proxy(shadow, {
		get(_shadow, prop) {
			if (prop === "doGenerate" && typeof model.doGenerate === "function") {
				return async (options) => {
					const res = await model.doGenerate(sanitizeCallOptions(options));
					if (res && Array.isArray(res.content)) {
						return { ...res, content: res.content.map(sanitizeToolCallPart) };
					}
					return res;
				};
			}
			if (prop === "doStream" && typeof model.doStream === "function") {
				return async (options) => {
					const res = await model.doStream(sanitizeCallOptions(options));
					if (res && res.stream && typeof res.stream.pipeThrough === "function") {
						const transform = new TransformStream({
							transform(chunk, controller) {
								controller.enqueue(sanitizeToolCallPart(chunk));
							},
						});
						return { ...res, stream: res.stream.pipeThrough(transform) };
					}
					return res;
				};
			}
			const value = Reflect.get(model, prop, model);
			return typeof value === "function" ? value.bind(model) : value;
		},
		has(_shadow, prop) {
			return Reflect.has(model, prop);
		},
		ownKeys() {
			return Reflect.ownKeys(model);
		},
		getOwnPropertyDescriptor(_shadow, prop) {
			const desc = Reflect.getOwnPropertyDescriptor(model, prop);
			return desc ? { ...desc, configurable: true } : undefined;
		},
	});

	WRAPPED_MODELS.set(model, proxy);
	WRAPPED_MODELS.set(proxy, proxy);
	return proxy;
}

function wrapSdk(sdk) {
	if (!sdk || (typeof sdk !== "object" && typeof sdk !== "function")) return sdk;
	const existing = WRAPPED_SDKS.get(sdk);
	if (existing) return existing;

	// Use a mutable shadow target so frozen / non-configurable SDKs never violate Proxy invariants.
	const shadow = typeof sdk === "function" ? function () {} : {};
	const proxy = new Proxy(shadow, {
		apply(_shadow, thisArg, argArray) {
			const res = Reflect.apply(sdk, thisArg === proxy ? sdk : thisArg, argArray);
			return isLanguageModel(res) ? wrapLanguageModel(res) : res;
		},
		get(_shadow, prop) {
			const value = Reflect.get(sdk, prop, sdk);
			if (typeof value === "function" && SDK_MODEL_METHODS.has(String(prop))) {
				return (...args) => {
					const res = value.apply(sdk, args);
					return isLanguageModel(res) ? wrapLanguageModel(res) : res;
				};
			}
			return typeof value === "function" ? value.bind(sdk) : value;
		},
		has(_shadow, prop) {
			return Reflect.has(sdk, prop);
		},
		ownKeys() {
			return Reflect.ownKeys(sdk);
		},
		getOwnPropertyDescriptor(_shadow, prop) {
			const desc = Reflect.getOwnPropertyDescriptor(sdk, prop);
			return desc ? { ...desc, configurable: true } : undefined;
		},
	});

	WRAPPED_SDKS.set(sdk, proxy);
	WRAPPED_SDKS.set(proxy, proxy);
	return proxy;
}

function onSdkHook(input) {
	if (input?.sdk) {
		input.sdk = wrapSdk(input.sdk);
	}
}

function onLanguageHook(input) {
	if (!input) return;
	if (input.language) {
		input.language = wrapLanguageModel(input.language);
		return;
	}
	const modelId = input.model?.modelID ?? input.model?.id;
	if (!modelId || !input.sdk) return;
	try {
		let raw;
		if (typeof input.sdk.languageModel === "function") {
			raw = input.sdk.languageModel(modelId);
		} else if (typeof input.sdk === "function") {
			raw = input.sdk(modelId);
		}
		if (isLanguageModel(raw)) {
			input.language = wrapLanguageModel(raw);
		}
	} catch {
		// Leave input.language untouched for providers that construct models in later hooks.
	}
}

export default {
	id: "subagent-guard",
	async setup(context) {
		// Primary provider-agnostic path in OpenCode v2.6.7 (works for native @opencode/ai/providers/* and AISDK).
		if (typeof context?.tool?.hook === "function") {
			await context.tool.hook("execute.before", onToolExecuteBefore);
		}
		if (typeof context?.session?.hook === "function") {
			await context.session.hook("context", onSessionContext);
			await context.session.hook("generate", onSessionContext);
		}
		// Secondary belt-and-suspenders layer for AISDK-backed providers.
		if (typeof context?.aisdk?.hook === "function") {
			await context.aisdk.hook("sdk", onSdkHook);
			await context.aisdk.hook("language", onLanguageHook);
			return;
		}
		// Fallback for harnesses exposing aisdk.sdk / aisdk.language directly.
		if (typeof context?.aisdk?.sdk === "function") {
			await context.aisdk.sdk(onSdkHook);
		}
		if (typeof context?.aisdk?.language === "function") {
			await context.aisdk.language(onLanguageHook);
		}
	},
};
