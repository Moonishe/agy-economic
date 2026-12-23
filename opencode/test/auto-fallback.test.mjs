import { describe, it } from "node:test";
import assert from "node:assert/strict";
import plugin, {
	canonicalModelName,
	computeBackoffMs,
	createAutoFallbackController,
	isCompactionRequiredError,
	pickFallbackModel,
} from "../plugins/auto-fallback.js";

function makeFakeTimers() {
	const scheduled = [];
	const setTimer = (fn, ms) => {
		const entry = { fn, ms, cleared: false };
		scheduled.push(entry);
		return entry;
	};
	const clearTimer = (entry) => {
		if (entry) entry.cleared = true;
	};
	const flushAll = async () => {
		while (true) {
			const next = scheduled.find((e) => !e.cleared);
			if (!next) break;
			next.cleared = true;
			await next.fn();
		}
	};
	return { scheduled, setTimer, clearTimer, flushAll };
}

function makeFreshStore() {
	return { sessions: new Map(), seenEvents: new Set() };
}

describe("auto-fallback OpenCode v2 plugin", () => {
	it("detects compaction-required errors (100-reply cap, context-overflow, 413, 3x generic 400)", () => {
		assert.equal(
			isCompactionRequiredError({
				type: "provider.invalid-request",
				status: 400,
				message: "Провайдер ограничил длину этой сессии (около 100 ответов). Выполните /compact",
			}),
			true,
		);
		assert.equal(isCompactionRequiredError({ type: "context-overflow", message: "too big" }), true);
		assert.equal(isCompactionRequiredError({ type: "provider.internal", status: 413 }), true);
		assert.equal(isCompactionRequiredError({ type: "provider.internal", status: 502 }), false);
		assert.equal(isCompactionRequiredError({ type: "provider.invalid-request", status: 400, message: "generic" }, 2), false);
		assert.equal(isCompactionRequiredError({ type: "provider.invalid-request", status: 400, message: "generic" }, 3), true);
	});

	it("picks equivalent fallback model across providers and preserves valid variant", () => {
		assert.equal(canonicalModelName("trueadam/gpt-6.3-astra"), "gpt-6.3-astra");
		assert.equal(canonicalModelName("gpt-6.3-astra"), "gpt-6.3-astra");

		const models = [
			{ providerID: "sunless", id: "gpt-6.3-astra" },
			{ providerID: "trueadam", id: "trueadam/gpt-6.3-astra" },
			{ providerID: "sunless", id: "gpt-6.2-sol" },
		];
		const f1 = pickFallbackModel({ providerID: "sunless", id: "gpt-6.3-astra", variant: "high" }, models);
		assert.deepEqual(f1, { providerID: "trueadam", id: "trueadam/gpt-6.3-astra", variant: "high" });

		const f2 = pickFallbackModel({ providerID: "trueadam", id: "trueadam/gpt-6.3-astra", variant: "high" }, models);
		assert.deepEqual(f2, { providerID: "sunless", id: "gpt-6.3-astra", variant: "high" });

		const none = pickFallbackModel({ providerID: "sunless", id: "gpt-6.2-sol" }, models);
		assert.equal(none, null);
	});

	it("retries infinitely on 502/200-api_error with capped backoff and switches fallback provider after 2 failures", async () => {
		const timers = makeFakeTimers();
		const syntheticCalls = [];
		const switchCalls = [];
		let currentModel = { providerID: "sunless", id: "gpt-6.3-astra", variant: "high" };

		const ctx = {
			location: { directory: "C:\\Users\\Me\\Desktop\\tgforrast" },
			model: {
				async list() {
					return [
						{ providerID: "sunless", id: "gpt-6.3-astra" },
						{ providerID: "trueadam", id: "trueadam/gpt-6.3-astra" },
					];
				},
			},
			session: {
				async get({ sessionID }) {
					return { id: sessionID, outcome: "failed", model: currentModel, time: { busy: 100, idle: 200 } };
				},
				async switchModel({ model }) {
					switchCalls.push(model);
					currentModel = model;
				},
				async synthetic(payload) {
					syntheticCalls.push(payload);
				},
			},
		};

		const ctrl = createAutoFallbackController(ctx, {
			store: makeFreshStore(),
			setTimeout: timers.setTimer,
			clearTimeout: timers.clearTimer,
			jitterFn: () => 0.5,
		});

		// Failure #1 -> retries on same provider
		await ctrl.handleEvent({
			id: "evt_1",
			type: "session.execution.failed",
			data: { sessionID: "ses_1", error: { type: "provider.internal", status: 502, message: "overloaded" } },
		});
		await timers.flushAll();
		assert.equal(switchCalls.length, 0);
		assert.equal(syntheticCalls.length, 1);

		// Failure #2 -> rotates to trueadam fallback and resumes
		await ctrl.handleEvent({
			id: "evt_2",
			type: "session.execution.failed",
			data: { sessionID: "ses_1", error: { type: "provider.internal", status: 200, message: "api_error" } },
		});
		await timers.flushAll();
		assert.equal(switchCalls.length, 1);
		assert.equal(switchCalls[0].providerID, "trueadam");
		assert.equal(syntheticCalls.length, 2);

		// Failure #3 & #4 -> rotates back to sunless and never gives up
		for (let i = 3; i <= 8; i++) {
			await ctrl.handleEvent({
				id: `evt_${i}`,
				type: "session.execution.failed",
				data: { sessionID: "ses_1", error: { type: "provider.internal", status: 502 } },
			});
			await timers.flushAll();
		}
		assert.equal(syntheticCalls.length, 8);
		assert.equal(switchCalls.length, 4);
		assert.ok(computeBackoffMs(99, () => 0.5) === 60000);

		// Clean success resets attempt counter
		await ctrl.handleEvent({ id: "evt_ok", type: "session.execution.succeeded", data: { sessionID: "ses_1" } });
		assert.equal(ctrl.store.sessions.get("ses_1").attempts, 0);
	});

	it("auto-compacts on 400 100-reply cap and automatically resumes after compaction ends", async () => {
		const timers = makeFakeTimers();
		const compacts = [];
		const synthetics = [];

		const ctx = {
			session: {
				async get({ sessionID }) {
					return { id: sessionID, outcome: "failed", time: { busy: 10, idle: 20 } };
				},
				async compact(p) {
					compacts.push(p);
				},
				async synthetic(p) {
					synthetics.push(p);
				},
			},
		};

		const ctrl = createAutoFallbackController(ctx, {
			store: makeFreshStore(),
			setTimeout: timers.setTimer,
			clearTimeout: timers.clearTimer,
			jitterFn: () => 0.5,
		});

		await ctrl.handleEvent({
			id: "evt_cap",
			type: "session.execution.failed",
			data: {
				sessionID: "ses_cap",
				error: {
					type: "provider.invalid-request",
					status: 400,
					message: "Провайдер ограничил длину этой сессии (около 100 ответов). Выполните /compact",
				},
			},
		});
		await timers.flushAll();
		assert.equal(compacts.length, 1);
		assert.equal(synthetics.length, 0);

		// Compaction fails once -> retries compaction
		await ctrl.handleEvent({
			id: "evt_cfail",
			type: "session.compaction.failed",
			data: { sessionID: "ses_cap", error: { type: "provider.internal", status: 502 } },
		});
		await timers.flushAll();
		assert.equal(compacts.length, 2);

		// Compaction ends -> resumes execution via synthetic
		await ctrl.handleEvent({
			id: "evt_cend",
			type: "session.compaction.ended",
			data: { sessionID: "ses_cap" },
		});
		await timers.flushAll();
		assert.equal(synthetics.length, 1);
		assert.match(synthetics[0].description, /continue after compaction/i);
	});

	it("respects user interrupt, ignores archived sessions, and deduplicates across instances", async () => {
		const timers = makeFakeTimers();
		const synthetics = [];
		const sharedStore = makeFreshStore();

		const makeCtx = (dir, archived = false) => ({
			location: { directory: dir },
			session: {
				async get({ sessionID }) {
					return {
						id: sessionID,
						outcome: "failed",
						time: { busy: 10, idle: 20, ...(archived ? { archived: 30 } : {}) },
					};
				},
				async synthetic(p) {
					synthetics.push(p);
				},
			},
		});

		const c1 = createAutoFallbackController(makeCtx("C:\\proj"), {
			store: sharedStore,
			setTimeout: timers.setTimer,
			clearTimeout: timers.clearTimer,
		});
		const c2 = createAutoFallbackController(makeCtx("C:\\proj"), {
			store: sharedStore,
			setTimeout: timers.setTimer,
			clearTimeout: timers.clearTimer,
		});

		// Same event.id seen by 2 instances -> fires once
		const evt = { id: "evt_dup", type: "session.execution.failed", data: { sessionID: "ses_a", error: { status: 502 } } };
		await c1.handleEvent(evt);
		await c2.handleEvent(evt);
		await timers.flushAll();
		assert.equal(synthetics.length, 1);

		// User interrupt cancels pending timer and suppresses auto-resume
		await c1.handleEvent({ id: "evt_fail2", type: "session.execution.failed", data: { sessionID: "ses_a", error: { status: 502 } } });
		await c1.handleEvent({ id: "evt_stop", type: "session.execution.interrupted", data: { sessionID: "ses_a", reason: "user" } });
		await timers.flushAll();
		assert.equal(synthetics.length, 1);

		// Archived session is skipped
		const cArch = createAutoFallbackController(makeCtx("C:\\proj", true), {
			store: makeFreshStore(),
			setTimeout: timers.setTimer,
			clearTimeout: timers.clearTimer,
		});
		await cArch.handleEvent({ id: "evt_arch", type: "session.execution.failed", data: { sessionID: "ses_arch", error: { status: 502 } } });
		await timers.flushAll();
		assert.equal(synthetics.length, 1);
	});

	it("subscribes to event stream in setup() and cleans up on dispose()", async () => {
		let subscribedTypes = null;
		let aborted = false;
		const dispose = await plugin.setup({
			event: {
				subscribe({ types, signal }) {
					subscribedTypes = types;
					signal.addEventListener("abort", () => {
						aborted = true;
					});
					return {
						[Symbol.asyncIterator]() {
							return {
								next() {
									return new Promise((resolve) => {
										signal.addEventListener("abort", () => resolve({ done: true, value: undefined }), { once: true });
									});
								},
							};
						},
					};
				},
			},
		});
		assert.ok(Array.isArray(subscribedTypes) && subscribedTypes.includes("session.execution.failed"));
		assert.equal(typeof dispose, "function");
		dispose();
		assert.equal(aborted, true);
	});
});
