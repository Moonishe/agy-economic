import { describe, it } from "node:test";
import assert from "node:assert/strict";
import plugin from "../plugins/subagent-guard.js";

const VALID_SESSION_ID = "ses_1a2b3c4d5e6fAbCdEf01234567"; // 4 + 12 hex + 14 alnum = 30

async function setupHarness() {
	let sdkHook = null;
	let languageHook = null;
	let toolBeforeHook = null;
	const sessionHooks = {};
	await plugin.setup({
		tool: {
			async hook(kind, fn) {
				if (kind === "execute.before") toolBeforeHook = fn;
			},
		},
		session: {
			async hook(kind, fn) {
				sessionHooks[kind] = fn;
			},
		},
		aisdk: {
			async hook(kind, fn) {
				if (kind === "sdk") sdkHook = fn;
				if (kind === "language") languageHook = fn;
			},
		},
	});
	return { sdkHook, languageHook, toolBeforeHook, sessionHooks };
}

function makeSubagentTool(overrides = {}) {
	return {
		type: "function",
		name: "subagent",
		strict: true,
		description: "Delegate a task to a subagent.",
		inputSchema: {
			type: "object",
			required: ["prompt", "sessionID", "model"],
			properties: {
				prompt: { type: "string" },
				sessionID: { type: "string", pattern: "^ses_[0-9a-f]+" },
				session_id: { type: "string", pattern: "^ses_.*" },
				model: { type: "string" },
			},
		},
		...overrides,
	};
}

describe("subagent-guard OpenCode v2 plugin", () => {
	it("registers both aisdk.sdk and aisdk.language hooks", async () => {
		const { sdkHook, languageHook } = await setupHarness();
		assert.equal(typeof sdkHook, "function");
		assert.equal(typeof languageHook, "function");
	});

	it("relaxes strict mode, required keys, and sessionID patterns on subagent schema", async () => {
		const { languageHook } = await setupHarness();
		let seenOptions = null;
		const model = {
			async doGenerate(opts) {
				seenOptions = opts;
				return { content: [] };
			},
		};
		const input = { language: model };
		languageHook(input);

		await input.language.doGenerate({ tools: [makeSubagentTool()] });
		const tool = seenOptions.tools[0];
		assert.equal(tool.strict, false);
		assert.deepEqual(tool.inputSchema.required, ["prompt"]);
		assert.equal("pattern" in tool.inputSchema.properties.sessionID, false);
		assert.equal("pattern" in tool.inputSchema.properties.session_id, false);
		assert.match(tool.description, /OMIT sessionID/);

		// Calling again must not duplicate the hint.
		await input.language.doGenerate({ tools: [tool] });
		const matches = seenOptions.tools[0].description.match(/OMIT sessionID/g) || [];
		assert.equal(matches.length, 1);
	});

	it("strips fake sessionID values and empty model in doGenerate (string and object input)", async () => {
		const { languageHook } = await setupHarness();
		const fakeInputs = [
			{ prompt: "a", sessionID: "ses", model: "" },
			{ prompt: "b", sessionID: "ses_", model: "   " },
			{ prompt: "c", sessionID: "ses_new", model: "claude-sonnet-5-6" },
			{ prompt: "d", session_id: "ses_000000000000AbCdEf01234567" },
			{ prompt: "e", sessionID: "ses_short" },
		];

		const model = {
			async doGenerate() {
				return {
					content: [
						{ type: "tool-call", toolName: "subagent", input: JSON.stringify(fakeInputs[0]) },
						{ type: "tool-call", toolName: "subagent", input: JSON.stringify(fakeInputs[1]) },
						{ type: "tool-call", toolName: "task", input: JSON.stringify(fakeInputs[2]) },
						{ type: "tool-call", toolName: "subagent", input: fakeInputs[3] },
						{ type: "tool-call", toolName: "subagent", input: fakeInputs[4] },
						{ type: "tool-call", toolName: "subagent", input: "{not json" },
						{ type: "tool-call", toolName: "shell", input: JSON.stringify({ sessionID: "ses", model: "" }) },
					],
				};
			},
		};
		const input = { language: model };
		languageHook(input);

		const res = await input.language.doGenerate({});
		assert.deepEqual(JSON.parse(res.content[0].input), { prompt: "a" });
		assert.deepEqual(JSON.parse(res.content[1].input), { prompt: "b" });
		assert.deepEqual(JSON.parse(res.content[2].input), { prompt: "c", model: "claude-sonnet-5-6" });
		assert.deepEqual(res.content[3].input, { prompt: "d" });
		assert.deepEqual(res.content[4].input, { prompt: "e" });
		assert.equal(res.content[5].input, "{not json");
		assert.deepEqual(JSON.parse(res.content[6].input), { sessionID: "ses", model: "" });
	});

	it("preserves valid 30-char sessionID and trims surrounding whitespace", async () => {
		const { languageHook } = await setupHarness();
		const model = {
			async doGenerate() {
				return {
					content: [
						{
							type: "tool-call",
							toolName: "subagent",
							input: JSON.stringify({ prompt: "continue", sessionID: `  ${VALID_SESSION_ID}  ` }),
						},
					],
				};
			},
		};
		const input = { language: model };
		languageHook(input);

		const res = await input.language.doGenerate({});
		assert.deepEqual(JSON.parse(res.content[0].input), {
			prompt: "continue",
			sessionID: VALID_SESSION_ID,
		});
	});

	it("sanitizes streamed tool-call chunks in doStream", async () => {
		const { languageHook } = await setupHarness();
		const model = {
			async doStream() {
				const stream = new ReadableStream({
					start(controller) {
						controller.enqueue({ type: "text-delta", text: "hi" });
						controller.enqueue({
							type: "tool-call",
							toolName: "subagent",
							input: JSON.stringify({ prompt: "run", sessionID: "ses_new", model: "" }),
						});
						controller.close();
					},
				});
				return { stream };
			},
		};
		const input = { language: model };
		languageHook(input);

		const res = await input.language.doStream({});
		const reader = res.stream.getReader();
		const chunks = [];
		while (true) {
			const { value, done } = await reader.read();
			if (done) break;
			chunks.push(value);
		}
		assert.equal(chunks.length, 2);
		assert.deepEqual(chunks[0], { type: "text-delta", text: "hi" });
		assert.deepEqual(JSON.parse(chunks[1].input), { prompt: "run" });
	});

	it("wraps callable SDK and languageModel method idempotently", async () => {
		const { sdkHook } = await setupHarness();
		const rawModel = {
			async doGenerate() {
				return {
					content: [
						{
							type: "tool-call",
							toolName: "subagent",
							input: JSON.stringify({ prompt: "x", sessionID: "ses_fake" }),
						},
					],
				};
			},
		};
		const rawSdk = Object.assign(() => rawModel, {
			languageModel: () => rawModel,
		});

		const input = { sdk: rawSdk };
		sdkHook(input);
		const firstWrapped = input.sdk;
		sdkHook(input);
		assert.equal(input.sdk, firstWrapped);

		const m1 = input.sdk("m");
		const m2 = input.sdk.languageModel("m");
		assert.equal(m1, m2);

		const res = await m1.doGenerate({});
		assert.deepEqual(JSON.parse(res.content[0].input), { prompt: "x" });
	});

	it("handles frozen models/SDKs and #private fields without Proxy invariant errors", async () => {
		const { sdkHook, languageHook } = await setupHarness();

		class PrivateFieldModel {
			#label = "private-ok";
			get label() {
				return this.#label;
			}
			async doGenerate() {
				return {
					content: [
						{
							type: "tool-call",
							toolName: "subagent",
							input: JSON.stringify({ prompt: this.#label, sessionID: "ses_new", model: "" }),
						},
					],
				};
			}
		}

		const rawPrivate = new PrivateFieldModel();
		Object.defineProperty(rawPrivate, "doGenerate", {
			value: rawPrivate.doGenerate.bind(rawPrivate),
			writable: false,
			configurable: false,
		});
		const frozenModel = Object.freeze(rawPrivate);
		const langInput = { language: frozenModel };
		languageHook(langInput);
		assert.equal(langInput.language.label, "private-ok");
		const res1 = await langInput.language.doGenerate({});
		assert.deepEqual(JSON.parse(res1.content[0].input), { prompt: "private-ok" });

		const frozenSdk = Object.freeze(
			Object.assign(() => frozenModel, {
				languageModel: () => frozenModel,
			}),
		);
		const sdkInput = { sdk: frozenSdk };
		sdkHook(sdkInput);
		const m = sdkInput.sdk.languageModel("x");
		assert.equal(m.label, "private-ok");
	});

	it("strips pattern inside anyOf/oneOf union branches for sessionID", async () => {
		const { languageHook } = await setupHarness();
		let seenOptions = null;
		const model = {
			async doGenerate(opts) {
				seenOptions = opts;
				return { content: [] };
			},
		};
		const input = { language: model };
		languageHook(input);
		const unionTool = makeSubagentTool({
			inputSchema: {
				type: "object",
				required: ["prompt"],
				properties: {
					prompt: { type: "string" },
					sessionID: {
						anyOf: [{ type: "string", pattern: "^ses_[0-9a-f]+" }, { type: "null" }],
					},
					session_id: {
						oneOf: [{ type: "string", pattern: "^ses_.*" }, { type: "null" }],
					},
				},
			},
		});
		await input.language.doGenerate({ tools: [unionTool] });
		const props = seenOptions.tools[0].inputSchema.properties;
		assert.equal("pattern" in props.sessionID.anyOf[0], false);
		assert.equal("pattern" in props.session_id.oneOf[0], false);
	});

	it("resolves language from sdk.languageModel when OpenCode passes language=undefined", async () => {
		const { languageHook } = await setupHarness();
		let requestedModelId = null;
		const rawModel = {
			async doGenerate() {
				return {
					content: [
						{
							type: "tool-call",
							toolName: "subagent",
							input: JSON.stringify({ prompt: "go", sessionID: "ses", model: "" }),
						},
					],
				};
			},
		};
		const input = {
			model: { id: "gpt-6.3-astra", modelID: "gpt-6.3-astra" },
			sdk: {
				languageModel(id) {
					requestedModelId = id;
					return rawModel;
				},
			},
			language: undefined,
		};
		languageHook(input);
		assert.equal(requestedModelId, "gpt-6.3-astra");
		assert.ok(input.language);
		const res = await input.language.doGenerate({});
		assert.deepEqual(JSON.parse(res.content[0].input), { prompt: "go" });
	});

	it("sanitizes subagent input in provider-agnostic tool.hook('execute.before') and session.hook('context')", async () => {
		const { toolBeforeHook, sessionHooks } = await setupHarness();
		assert.equal(typeof toolBeforeHook, "function");
		assert.equal(typeof sessionHooks.context, "function");

		const badEvent = {
			tool: "subagent",
			input: { agent: "explore", description: "t", prompt: "hi", sessionID: "ses", model: "" },
		};
		toolBeforeHook(badEvent);
		assert.deepEqual(badEvent.input, { agent: "explore", description: "t", prompt: "hi" });

		const goodEvent = {
			tool: "subagent",
			input: { agent: "explore", prompt: "hi", sessionID: ` ${VALID_SESSION_ID} `, model: "gpt-6.3-astra" },
		};
		toolBeforeHook(goodEvent);
		assert.deepEqual(goodEvent.input, {
			agent: "explore",
			prompt: "hi",
			sessionID: VALID_SESSION_ID,
			model: "gpt-6.3-astra",
		});

		const otherTool = { tool: "shell", input: { sessionID: "ses", model: "" } };
		toolBeforeHook(otherTool);
		assert.deepEqual(otherTool.input, { sessionID: "ses", model: "" });

		const ctx = { tools: { subagent: makeSubagentTool() } };
		sessionHooks.context(ctx);
		assert.equal(ctx.tools.subagent.strict, false);
		assert.match(ctx.tools.subagent.description, /OMIT sessionID/);
		assert.equal("pattern" in ctx.tools.subagent.inputSchema.properties.sessionID, false);
	});
});
