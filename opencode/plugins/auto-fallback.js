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
const SWITCH_PROVIDER_AFTER_FAILURES = 2;
const GENERIC_400_COMPACT_THRESHOLD = 3;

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

export function pickFallbackModel(currentModel, availableModels) {
	if (!currentModel || typeof currentModel !== "object") return null;
	const currentProvider = currentModel.providerID;
	const currentId = currentModel.id ?? currentModel.modelID;
	const targetCanon = canonicalModelName(currentId);
	if (!currentProvider || !targetCanon || !Array.isArray(availableModels)) return null;

	const equivalents = availableModels
		.filter((m) => {
			if (!m || typeof m !== "object") return false;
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

	// Deduplicate by providerID/id
	const unique = [];
	const seen = new Set();
	for (const item of equivalents) {
		const key = `${item.providerID}/${item.id}`;
		if (seen.has(key)) continue;
		seen.add(key);
		unique.push(item);
	}
	if (unique.length < 2) return null;

	const currentIdx = unique.findIndex((m) => m.providerID === currentProvider);
	const next = unique[(currentIdx + 1) % unique.length];
	if (!next || next.providerID === currentProvider) return null;

	const result = { providerID: next.providerID, id: next.id };
	if (typeof currentModel.variant === "string" && currentModel.variant) {
		if (!next.variants || (Array.isArray(next.variants) ? next.variants.includes(currentModel.variant) : currentModel.variant in next.variants)) {
			result.variant = currentModel.variant;
		}
	}
	return result;
}

function getGlobalStore(customStore) {
	if (customStore) return customStore;
	if (!globalThis[GLOBAL_STORE_KEY]) {
		globalThis[GLOBAL_STORE_KEY] = {
			sessions: new Map(),
			seenEvents: new Set(),
		};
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
			inFlight: false,
		};
		store.sessions.set(sessionID, state);
	}
	return state;
}

function cancelTimer(state) {
	if (state && state.timer) {
		clearTimeout(state.timer);
		state.timer = null;
		state.ownerId = null;
	}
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
	let disposed = false;

	function clearSessionTimer(state) {
		if (state?.timer) {
			clearTimerFn(state.timer);
			state.timer = null;
			state.ownerId = null;
		}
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
		} catch {
			return false;
		}
	}

	async function executeRecovery(sessionID, { needsCompact, reasonSummary }) {
		if (disposed) return;
		const state = getSessionState(store, sessionID);
		if (state.userInterrupted || state.inFlight) return;
		state.inFlight = true;

		try {
			let info = null;
			if (typeof context?.session?.get === "function") {
				try {
					info = unwrapData(await context.session.get({ sessionID }));
				} catch {
					// Session deleted or not found -> stop recovering it.
					store.sessions.delete(sessionID);
					return;
				}
			}

			if (info?.time?.archived != null) {
				store.sessions.delete(sessionID);
				return;
			}
			if (info?.outcome === "interrupted") {
				state.userInterrupted = true;
				return;
			}
			if (isSessionRunning(info)) {
				return;
			}

			await maybeSwitchFallbackProvider(sessionID, info, state);

			if (needsCompact && typeof context?.session?.compact === "function") {
				state.pendingResumeAfterCompact = true;
				state.consecutive400s = 0;
				await context.session.compact({ sessionID });
				return;
			}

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
			// If the recovery API call itself failed (e.g. transient server error), keep retrying forever!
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
		state.providerFailures += 1;
		if (isGenericBadRequestError(error)) {
			state.consecutive400s += 1;
		} else {
			state.consecutive400s = 0;
		}

		const needsCompact = forceCompact || isCompactionRequiredError(error, state.consecutive400s);
		const delayMs = computeDelay(state.attempts);
		const reasonSummary = [error?.type, error?.status].filter(Boolean).join(" ").slice(0, 60);

		state.ownerId = instanceId;
		state.timer = setTimer(() => {
			state.timer = null;
			state.ownerId = null;
			return executeRecovery(sessionID, { needsCompact, reasonSummary });
		}, delayMs);
	}

	async function resumeAfterCompact(sessionID) {
		if (disposed || !sessionID) return;
		const state = getSessionState(store, sessionID);
		if (!state.pendingResumeAfterCompact || state.userInterrupted) return;
		state.pendingResumeAfterCompact = false;

		try {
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
			scheduleRecovery(sessionID, { error: err, forceCompact: false });
		}
	}

	async function handleEvent(event) {
		if (disposed || !event || typeof event !== "object") return;
		const type = event.type;
		const sessionID = extractSessionID(event);
		if (!type || !sessionID) return;

		// Filter to this plugin instance's location when event specifies one.
		const eventDir = normalizeDir(event.location?.directory);
		if (myDir && eventDir && myDir !== eventDir) return;

		// Process-wide event deduplication when event.id is present.
		if (typeof event.id === "string" && event.id) {
			if (store.seenEvents.has(event.id)) return;
			store.seenEvents.add(event.id);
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
					await resumeAfterCompact(sessionID);
				} else {
					state.attempts = 0;
					state.providerFailures = 0;
					state.consecutive400s = 0;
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
				const error = event.data?.error;
				if (error?.type === "aborted") {
					clearSessionTimer(state);
					state.userInterrupted = true;
					return;
				}
				scheduleRecovery(sessionID, { error, forceCompact: false });
				break;
			}
			case "session.compaction.ended": {
				if (state.pendingResumeAfterCompact && !state.userInterrupted) {
					// Short grace delay to let OpenCode finish settling after compaction before resuming.
					clearSessionTimer(state);
					state.ownerId = instanceId;
					state.timer = setTimer(() => {
						state.timer = null;
						state.ownerId = null;
						return resumeAfterCompact(sessionID);
					}, 1200);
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

	function dispose() {
		disposed = true;
		for (const state of store.sessions.values()) {
			if (state.ownerId === instanceId) {
				clearSessionTimer(state);
			}
		}
	}

	return { handleEvent, dispose, store };
}

export default {
	id: "auto-fallback",
	async setup(context) {
		if (typeof context?.event?.subscribe !== "function") return;
		const controller = createAutoFallbackController(context);
		const abortController = new AbortController();

		const stream = context.event.subscribe({
			types: SUBSCRIBED_EVENTS,
			signal: abortController.signal,
		});

		void (async () => {
			try {
				for await (const event of stream) {
					if (abortController.signal.aborted) break;
					await controller.handleEvent(event);
				}
			} catch {
				// Ignore abort/shutdown errors.
			}
		})();

		return () => {
			abortController.abort();
			controller.dispose();
		};
	},
};
