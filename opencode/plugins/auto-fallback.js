/**
 * OpenCode v2 local plugin: auto-fallback
 *
 * Infinite automatic recovery for OpenCode sessions on ANY execution or compaction error:
 * - Transient / overload / rate-limit / network / masked HTTP 200 api_error / invalid-output:
 *   schedules automatic resume with capped exponential backoff (4s -> 60s) + jitter, forever,
 *   until a turn succeeds or the user explicitly interrupts/archives/deletes the session.
 * - Session length cap ("около 100 ответов", HTTP 400) or context-overflow / 413 errors
 *   (or >=3 consecutive HTTP 400 / invalid-request errors):
 *   automatically runs `session.compact()` and resumes execution once compaction finishes
 *   (and retries compaction itself if `session.compaction.failed` fires).
 * - Dynamic provider fallback: after 2 consecutive failures on the current provider, checks
 *   `context.model.list()` for an enabled equivalent model on another provider (matching base
 *   model name, e.g. `sunless/gpt-6.3-astra` <-> `trueadam/trueadam/gpt-6.3-astra`) and rotates
 *   via `session.switchModel()`.
 * - Safety: NEVER fights explicit user Stop (`session.execution.interrupted` with reason "user"),
 *   never wakes archived sessions, verifies session is still idle before firing, and deduplicates
 *   across multi-location plugin instances in the same server process.
 */

const GLOBAL_STORE_KEY = Symbol.for("opencode.autoFallback.store.v1");

const SUBSCRIBED_EVENTS = [
	"session.execution.failed",
	"session.execution.succeeded",
	"session.execution.interrupted",
	"session.execution.started",
	"session.compaction.ended",
	"session.compaction.failed",
	"session.deleted",
	"session.archived",
];

const BACKOFF_MS = [4000, 8000, 15000, 25000, 40000, 60000];
const STREAM_RECONNECT_MS = [2000, 5000, 10000, 20000, 30000];
const SWITCH_PROVIDER_AFTER_FAILURES = 2;
const GENERIC_400_COMPACT_THRESHOLD = 3;
const COMPACT_WATCHDOG_MS = 90_000;
const DEFER_BUSY_MS = 3000;

const COMPACTION_ERROR_RX =
	/100\s*ответов|около\s*100|\/compact|ограничил\s+длину|session\s+length|too\s+many\s+turns|conversation\s+too\s+long|context[\s_-]*length|context[\s_-]*overflow|maximum\s+context|too\s+many\s+tokens|prompt\s+is\s+too\s+long|input\s+is\s+too\s+long|token\s+limit|request\s+too\s+large|payload\s+too\s+large/i;

const RESUME_AFTER_ERROR_TEXT =
	"Previous step failed due to a transient error. Automatically resuming from where you left off without repeating completed work.";

const RESUME_AFTER_COMPACT_TEXT =
	"Session history was automatically compacted after hitting a length/context limit. Continue the task from where you left off.";

export function normalizeDir(dir) {
	if (typeof dir !== "string" || !dir.trim()) return "";
	const norm = dir.trim().replace(/\//g, "\\").replace(/\\+$/, "");
	return process.platform === "win32" ? norm.toLowerCase() : norm;
}

export function canonicalModelName(id) {
	if (typeof id !== "string") return "";
	const trimmed = id.trim().toLowerCase();
	const slash = trimmed.lastIndexOf("/");
	return slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
}

export function extractErrorText(error) {
	if (!error) return "";
	if (typeof error === "string") return error;
	const parts = [];
	if (typeof error.type === "string") parts.push(error.type);
	if (typeof error.message === "string") parts.push(error.message);
	if (typeof error.status === "number") parts.push(`status:${error.status}`);
	if (typeof error.response?.body === "string") parts.push(error.response.body);
	if (typeof error.cause?.message === "string") parts.push(error.cause.message);
	return parts.join(" ");
}

export function isCompactionRequiredError(error, consecutive400s = 0) {
	if (!error) return false;
	const type = typeof error.type === "string" ? error.type.toLowerCase() : "";
	const status = typeof error.status === "number" ? error.status : null;
	if (type === "context-overflow" || type === "provider.context-overflow" || status === 413) {
		return true;
	}
	const combined = extractErrorText(error);
	if (COMPACTION_ERROR_RX.test(combined)) {
		return true;
	}
	if ((status === 400 || type === "provider.invalid-request") && consecutive400s >= GENERIC_400_COMPACT_THRESHOLD) {
		return true;
	}
	return false;
}

export function isGenericBadRequestError(error) {
	if (!error || typeof error !== "object") return false;
	const type = typeof error.type === "string" ? error.type.toLowerCase() : "";
	return error.status === 400 || type === "provider.invalid-request";
}

export function computeBackoffMs(attempt, jitterFn = Math.random) {
	const idx = Math.max(0, Math.min(BACKOFF_MS.length - 1, attempt - 1));
	const base = BACKOFF_MS[idx];
	const jitter = 0.85 + jitterFn() * 0.3; // +-15%
	return Math.max(500, Math.round(base * jitter));
}

function supportsVariant(variants, targetVariant) {
	if (!variants) return true;
	if (Array.isArray(variants)) {
		if (variants.length === 0) return true;
		return variants.some((v) => (typeof v === "string" ? v === targetVariant : v && typeof v === "object" && v.id === targetVariant));
	}
	if (typeof variants === "object") {
		return targetVariant in variants;
	}
	return false;
}

export function pickFallbackModel(currentModel, availableModels) {
	if (!currentModel || typeof currentModel !== "object") return null;
	const currentProvider = currentModel.providerID;
	const currentId = currentModel.id ?? currentModel.modelID;
	const targetCanon = canonicalModelName(currentId);
	if (!currentProvider || !targetCanon || !Array.isArray(availableModels)) return null;

	const equivalents = availableModels
		.filter((m) => {
			if (!m || typeof m !== "object") return false;
			if (m.enabled === false) return false;
			if (m.status === "deprecated" || m.status === "disabled") return false;
			const pid = m.providerID ?? m.ref?.providerID;
			const mid = m.id ?? m.modelID ?? m.ref?.id;
			if (!pid || !mid) return false;
			return canonicalModelName(mid) === targetCanon;
		})
		.map((m) => ({
			providerID: m.providerID ?? m.ref?.providerID,
			id: m.id ?? m.modelID ?? m.ref?.id,
			variants: m.variants,
		}))
		.sort((a, b) => `${a.providerID}/${a.id}`.localeCompare(`${b.providerID}/${b.id}`));

	// Deduplicate by providerID so one provider with 2 aliases cannot block rotation.
	const byProvider = [];
	const seenProviders = new Set();
	for (const item of equivalents) {
		if (seenProviders.has(item.providerID)) continue;
		seenProviders.add(item.providerID);
		byProvider.push(item);
	}
	if (byProvider.length < 2) return null;

	const currentIdx = byProvider.findIndex((m) => m.providerID === currentProvider);
	const next = byProvider[(currentIdx + 1) % byProvider.length];
	if (!next || next.providerID === currentProvider) return null;

	const result = { providerID: next.providerID, id: next.id };
	if (typeof currentModel.variant === "string" && currentModel.variant && supportsVariant(next.variants, currentModel.variant)) {
		result.variant = currentModel.variant;
	}
	return result;
}

function getGlobalStore(customStore) {
	if (customStore) {
		if (!customStore.controllers) customStore.controllers = new Map();
		return customStore;
	}
	if (!globalThis[GLOBAL_STORE_KEY]) {
		globalThis[GLOBAL_STORE_KEY] = {
			sessions: new Map(),
			seenEvents: new Set(),
			controllers: new Map(),
		};
	}
	if (!globalThis[GLOBAL_STORE_KEY].controllers) {
		globalThis[GLOBAL_STORE_KEY].controllers = new Map();
	}
	return globalThis[GLOBAL_STORE_KEY];
}

function getSessionState(store, sessionID) {
	let state = store.sessions.get(sessionID);
	if (!state) {
		state = {
			attempts: 0,
			providerFailures: 0,
			consecutive400s: 0,
			userInterrupted: false,
			pendingResumeAfterCompact: false,
			timer: null,
			ownerId: null,
			pendingAction: null,
			inFlight: false,
		};
		store.sessions.set(sessionID, state);
	}
	return state;
}

function isNotFoundError(err) {
	if (!err) return false;
	if (err._tag === "SessionNotFoundError" || err._tag === "NotFoundError") return true;
	if (err.status === 404 || err.statusCode === 404) return true;
	const msg = typeof err.message === "string" ? err.message : String(err);
	return /session\s+not\s+found|404/i.test(msg);
}

function extractSessionID(event) {
	return event?.data?.sessionID ?? event?.sessionID ?? null;
}

function unwrapData(res) {
	if (res && typeof res === "object" && "data" in res && res.data !== undefined) {
		return res.data;
	}
	return res;
}

function isSessionRunning(info) {
	if (info?.outcome === "failed" && typeof info?.time?.idle !== "number") {
		return false;
	}
	const busy = info?.time?.busy;
	const idle = info?.time?.idle;
	if (typeof busy !== "number") return false;
	if (typeof idle !== "number") return true;
	return busy > idle;
}

export function createAutoFallbackController(context, options = {}) {
	const store = getGlobalStore(options.store);
	const instanceId = `af_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
	const myDir = normalizeDir(context?.location?.directory);
	const setTimer = options.setTimeout ?? setTimeout;
	const clearTimerFn = options.clearTimeout ?? clearTimeout;
	const jitterFn = options.jitterFn ?? Math.random;
	const computeDelay = options.computeDelay ?? ((attempt) => computeBackoffMs(attempt, jitterFn));
	const compactWatchdogMs = options.compactWatchdogMs ?? COMPACT_WATCHDOG_MS;
	const deferBusyMs = options.deferBusyMs ?? DEFER_BUSY_MS;
	const logError = options.logError ?? ((...args) => console.error("[auto-fallback]", ...args));
	let disposed = false;

	function clearSessionTimer(state) {
		if (state?.timer) {
			clearTimerFn(state.timer);
			state.timer = null;
			state.ownerId = null;
			state.pendingAction = null;
		}
	}

	function armTimer(sessionID, state, delayMs, action, fn) {
		clearSessionTimer(state);
		state.ownerId = instanceId;
		state.pendingAction = action;
		state.timer = setTimer(() => {
			state.timer = null;
			state.ownerId = null;
			state.pendingAction = null;
			return fn();
		}, delayMs);
	}

	async function maybeSwitchFallbackProvider(sessionID, info, state) {
		if (state.providerFailures < SWITCH_PROVIDER_AFTER_FAILURES) return false;
		if (typeof context?.model?.list !== "function" || typeof context?.session?.switchModel !== "function") {
			return false;
		}
		if (!info?.model) return false;
		try {
			const rawList = await context.model.list();
			const models = Array.isArray(rawList) ? rawList : Array.isArray(rawList?.data) ? rawList.data : [];
			const fallback = pickFallbackModel(info.model, models);
			if (!fallback) return false;
			await context.session.switchModel({ sessionID, model: fallback });
			state.providerFailures = 0;
			return true;
		} catch (err) {
			logError(sessionID, "switchModel failed", err);
			return false;
		}
	}

	async function inspectSession(sessionID) {
		if (typeof context?.session?.get !== "function") return { exists: true, info: null };
		try {
			const info = unwrapData(await context.session.get({ sessionID }));
			return { exists: true, info };
		} catch (err) {
			if (isNotFoundError(err)) {
				store.sessions.delete(sessionID);
				return { exists: false, info: null };
			}
			throw err;
		}
	}

	async function executeRecovery(sessionID, { needsCompact, reasonSummary }) {
		if (disposed) return;
		const state = getSessionState(store, sessionID);
		if (state.userInterrupted) return;
		if (state.inFlight) {
			armTimer(sessionID, state, deferBusyMs, { kind: "recover", needsCompact, reasonSummary }, () =>
				executeRecovery(sessionID, { needsCompact, reasonSummary }),
			);
			return;
		}
		state.inFlight = true;

		try {
			const { exists, info } = await inspectSession(sessionID);
			if (!exists) return;

			if (info?.time?.archived != null) {
				store.sessions.delete(sessionID);
				return;
			}
			if (info?.outcome === "interrupted") {
				state.userInterrupted = true;
				state.pendingResumeAfterCompact = false;
				return;
			}
			if (isSessionRunning(info)) {
				armTimer(sessionID, state, deferBusyMs, { kind: "recover", needsCompact, reasonSummary }, () =>
					executeRecovery(sessionID, { needsCompact, reasonSummary }),
				);
				return;
			}

			if (!needsCompact) {
				await maybeSwitchFallbackProvider(sessionID, info, state);
			}

			if (needsCompact && typeof context?.session?.compact === "function") {
				state.pendingResumeAfterCompact = true;
				state.consecutive400s = 0;
				try {
					await context.session.compact({ sessionID });
				} catch (compactErr) {
					state.pendingResumeAfterCompact = false;
					throw compactErr;
				}
				// Watchdog: if compaction.ended/failed never arrives, verify & resume after compactWatchdogMs.
				armTimer(sessionID, state, compactWatchdogMs, { kind: "post-compact" }, () => resumeAfterCompact(sessionID));
				return;
			}

			state.pendingResumeAfterCompact = false;
			const desc = `Auto-fallback retry #${state.attempts}${reasonSummary ? ` (${reasonSummary})` : ""}`;
			if (typeof context?.session?.synthetic === "function") {
				await context.session.synthetic({
					sessionID,
					text: RESUME_AFTER_ERROR_TEXT,
					description: desc,
					metadata: {
						source: "auto-fallback",
						attempt: state.attempts,
						reason: reasonSummary || "error",
					},
				});
			} else if (typeof context?.session?.prompt === "function") {
				await context.session.prompt({
					sessionID,
					text: RESUME_AFTER_ERROR_TEXT,
				});
			}
		} catch (err) {
			logError(sessionID, "executeRecovery failed, rescheduling", err);
			state.inFlight = false;
			scheduleRecovery(sessionID, { error: err, forceCompact: needsCompact });
			return;
		} finally {
			state.inFlight = false;
		}
	}

	function scheduleRecovery(sessionID, { error, forceCompact = false }) {
		if (disposed || !sessionID) return;
		const state = getSessionState(store, sessionID);
		if (state.userInterrupted) return;

		clearSessionTimer(state);
		state.attempts += 1;
		if (isGenericBadRequestError(error)) {
			state.consecutive400s += 1;
		} else {
			state.consecutive400s = 0;
		}

		const needsCompact = forceCompact || isCompactionRequiredError(error, state.consecutive400s);
		if (!needsCompact) {
			state.providerFailures += 1;
			state.pendingResumeAfterCompact = false;
		}

		const delayMs = computeDelay(state.attempts);
		const reasonSummary = [error?.type, error?.status].filter(Boolean).join(" ").slice(0, 60);

		armTimer(sessionID, state, delayMs, { kind: "recover", needsCompact, reasonSummary }, () =>
			executeRecovery(sessionID, { needsCompact, reasonSummary }),
		);
	}

	async function resumeAfterCompact(sessionID) {
		if (disposed || !sessionID) return;
		const state = getSessionState(store, sessionID);
		if (!state.pendingResumeAfterCompact || state.userInterrupted) return;
		if (state.inFlight) {
			armTimer(sessionID, state, deferBusyMs, { kind: "post-compact" }, () => resumeAfterCompact(sessionID));
			return;
		}
		state.inFlight = true;

		try {
			const { exists, info } = await inspectSession(sessionID);
			if (!exists) return;
			if (info?.time?.archived != null) {
				store.sessions.delete(sessionID);
				return;
			}
			if (info?.outcome === "interrupted") {
				state.userInterrupted = true;
				state.pendingResumeAfterCompact = false;
				return;
			}
			if (isSessionRunning(info)) {
				armTimer(sessionID, state, deferBusyMs, { kind: "post-compact" }, () => resumeAfterCompact(sessionID));
				return;
			}

			state.pendingResumeAfterCompact = false;
			if (typeof context?.session?.synthetic === "function") {
				await context.session.synthetic({
					sessionID,
					text: RESUME_AFTER_COMPACT_TEXT,
					description: "Auto-fallback: continue after compaction",
					metadata: { source: "auto-fallback", phase: "post-compact" },
				});
			} else if (typeof context?.session?.prompt === "function") {
				await context.session.prompt({
					sessionID,
					text: RESUME_AFTER_COMPACT_TEXT,
				});
			}
		} catch (err) {
			logError(sessionID, "resumeAfterCompact failed, rescheduling", err);
			state.inFlight = false;
			scheduleRecovery(sessionID, { error: err, forceCompact: false });
			return;
		} finally {
			state.inFlight = false;
		}
	}

	function dedupKeyForEvent(event, type, sessionID) {
		if (typeof event.id === "string" && event.id) return `id:${event.id}`;
		const stamp = event.created ?? event.data?.time?.created ?? event.data?.assistantMessageID ?? "";
		return stamp !== "" ? `fp:${type}:${sessionID}:${stamp}` : null;
	}

	async function handleEvent(event) {
		if (disposed || !event || typeof event !== "object") return;
		const type = event.type;
		const sessionID = extractSessionID(event);
		if (!type || !sessionID) return;

		// Filter to this plugin instance's location when event specifies one.
		const eventDir = normalizeDir(event.location?.directory);
		if (myDir && eventDir && myDir !== eventDir) return;

		// Process-wide event deduplication across multi-directory instances.
		const dedupKey = dedupKeyForEvent(event, type, sessionID);
		if (dedupKey) {
			if (store.seenEvents.has(dedupKey)) return;
			store.seenEvents.add(dedupKey);
			if (store.seenEvents.size > 2000) {
				const oldest = store.seenEvents.values().next().value;
				if (oldest !== undefined) store.seenEvents.delete(oldest);
			}
		}

		const state = getSessionState(store, sessionID);

		switch (type) {
			case "session.execution.started": {
				clearSessionTimer(state);
				state.userInterrupted = false;
				break;
			}
			case "session.execution.succeeded": {
				clearSessionTimer(state);
				state.userInterrupted = false;
				if (state.pendingResumeAfterCompact) {
					armTimer(sessionID, state, 1200, { kind: "post-compact" }, () => resumeAfterCompact(sessionID));
				} else {
					store.sessions.delete(sessionID);
				}
				break;
			}
			case "session.execution.interrupted": {
				clearSessionTimer(state);
				const reason = event.data?.reason;
				if (reason === "user") {
					state.userInterrupted = true;
					state.pendingResumeAfterCompact = false;
				}
				break;
			}
			case "session.execution.failed": {
				scheduleRecovery(sessionID, { error: event.data?.error, forceCompact: false });
				break;
			}
			case "session.compaction.ended": {
				if (state.pendingResumeAfterCompact && !state.userInterrupted) {
					armTimer(sessionID, state, 1200, { kind: "post-compact" }, () => resumeAfterCompact(sessionID));
				}
				break;
			}
			case "session.compaction.failed": {
				scheduleRecovery(sessionID, {
					error: event.data?.error ?? { type: "compaction.failed", message: "Compaction failed" },
					forceCompact: true,
				});
				break;
			}
			case "session.deleted":
			case "session.archived": {
				clearSessionTimer(state);
				store.sessions.delete(sessionID);
				break;
			}
		}
	}

	function adoptAction(sessionID, action) {
		if (disposed || !action) return;
		const state = store.sessions.get(sessionID);
		if (!state || state.userInterrupted) return;
		if (action.kind === "post-compact") {
			armTimer(sessionID, state, 1200, action, () => resumeAfterCompact(sessionID));
		} else if (action.kind === "recover") {
			armTimer(sessionID, state, computeDelay(Math.max(1, state.attempts)), action, () =>
				executeRecovery(sessionID, { needsCompact: action.needsCompact, reasonSummary: action.reasonSummary }),
			);
		}
	}

	function dispose() {
		disposed = true;
		store.controllers.delete(instanceId);
		const survivor = store.controllers.values().next().value;
		for (const [sessionID, state] of store.sessions.entries()) {
			if (state.ownerId === instanceId) {
				const pending = state.pendingAction;
				clearSessionTimer(state);
				if (survivor && pending) {
					survivor.adoptAction(sessionID, pending);
				}
			}
		}
	}

	const controller = { handleEvent, dispose, adoptAction, store };
	store.controllers.set(instanceId, controller);
	return controller;
}

function sleepAbortable(ms, signal) {
	return new Promise((resolve) => {
		if (signal?.aborted) return resolve();
		const onAbort = () => {
			clearTimeout(t);
			resolve();
		};
		const t = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

export default {
	id: "auto-fallback",
	async setup(context) {
		if (typeof context?.event?.subscribe !== "function") return;
		const controller = createAutoFallbackController(context);
		const abortController = new AbortController();

		void (async () => {
			let reconnectAttempt = 0;
			while (!abortController.signal.aborted) {
				try {
					const stream = context.event.subscribe({
						types: SUBSCRIBED_EVENTS,
						signal: abortController.signal,
					});
					reconnectAttempt = 0;
					for await (const event of stream) {
						if (abortController.signal.aborted) break;
						try {
							await controller.handleEvent(event);
						} catch (evtErr) {
							console.error("[auto-fallback] handleEvent error", evtErr);
						}
					}
				} catch (streamErr) {
					if (abortController.signal.aborted) break;
					console.error("[auto-fallback] event stream error, reconnecting", streamErr);
				}
				if (abortController.signal.aborted) break;
				const idx = Math.min(STREAM_RECONNECT_MS.length - 1, reconnectAttempt);
				reconnectAttempt += 1;
				await sleepAbortable(STREAM_RECONNECT_MS[idx], abortController.signal);
			}
		})();

		return () => {
			abortController.abort();
			controller.dispose();
		};
	},
};
