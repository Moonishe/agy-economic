import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getModelContextLimit, isShadowModel } from "../src/model-limits.mjs";

const EMPTY_JSON = "{}\n";
const TAIL_BYTES = 131072;
const MAX_STATE_ENTRIES = 60;
const PLAN_MODE_RX = /\b(?:enter_plan_mode|exit_plan_mode)\b/i;
const MANAGE_TASK_RX = /\bmanage_task\b/i;
const IGNORED_SYSTEM_MSG_RX = /(?:^|\n|content=)\s*\[(?:board|swarm|quota|context-guard|agy-turbo|agy-fast|agydietion)\b/i;
const READ_FILE_RX = /^read_file$/i;
const BATCH_SEARCH_RX = /(?:^|_)fast_batch_search$|^batch_search$/i;
const QUICK_OUTLINE_RX = /(?:^|_)quick_outline$/i;
const REPL_EXECUTE_RX = /(?:^|_)repl_execute$/i;
const DRIP_WINDOW_TURNS = 10;
const DRIP_MIN_CALLS = 5;
const DRIP_MIN_TURNS = 4;
const DRIP_COOLDOWN_STEPS = 30;
const DRIP_MAX_PER_CHAT = 2;

function envInt(name, fallback, minimum = 1) {
	const raw = process.env[name];
	if (!raw) return fallback;
	const parsed = Number.parseInt(raw.trim(), 10);
	return Number.isFinite(parsed) && parsed >= minimum ? parsed : fallback;
}

function envFloat(name, fallback, minimum = 0.01, maximum = 0.95) {
	const raw = process.env[name];
	if (!raw) return fallback;
	const parsed = Number.parseFloat(raw.trim());
	return Number.isFinite(parsed) && parsed >= minimum && parsed <= maximum ? parsed : fallback;
}

function isDisabled() {
	const v = (process.env.CONTEXT_GUARD_DISABLED || "").trim().toLowerCase();
	return v === "1" || v === "true" || v === "yes" || v === "on";
}

function readTailText(filePath, maxBytes) {
	let fd;
	try {
		const stat = fs.statSync(filePath);
		if (!stat.isFile() || stat.size <= 0) return "";
		const readLen = Math.min(stat.size, maxBytes);
		const startPos = Math.max(0, stat.size - readLen);
		const buf = Buffer.allocUnsafe(readLen);
		fd = fs.openSync(filePath, "r");
		const bytesRead = fs.readSync(fd, buf, 0, readLen, startPos);
		return bytesRead > 0 ? buf.subarray(0, bytesRead).toString("utf8") : "";
	} catch {
		return "";
	} finally {
		if (fd !== undefined) {
			try {
				fs.closeSync(fd);
			} catch {
				// Ignore close error
			}
		}
	}
}

function parsePlannerEntry(obj) {
	if (
		!obj ||
		obj.type !== "PLANNER_RESPONSE" ||
		typeof obj.input_tokens !== "number" ||
		typeof obj.cache_read_tokens !== "number"
	) {
		return null;
	}
	const model = typeof obj.model === "string" ? obj.model : "";
	if (isShadowModel(model)) return null;
	const inputTokens = Math.max(0, obj.input_tokens);
	const cacheReadTokens = Math.max(0, obj.cache_read_tokens);
	const totalCtx = inputTokens + cacheReadTokens;
	const cachePct = totalCtx > 0 ? Math.round((cacheReadTokens * 100) / totalCtx) : 0;
	const createdMs = typeof obj.created_at === "string" ? Date.parse(obj.created_at) || 0 : 0;
	const stepIdx = obj.step_index ?? "";
	const key = `${stepIdx}|${createdMs}|${inputTokens}|${cacheReadTokens}`;
	return { inputTokens, cacheReadTokens, totalCtx, cachePct, model, createdMs, key };
}

function extractToolCallNames(obj) {
	const names = [];
	if (!obj || typeof obj !== "object") return names;
	const pushName = (raw) => {
		if (typeof raw === "string" && raw) names.push(raw);
	};
	if (Array.isArray(obj.tool_calls)) {
		for (const tc of obj.tool_calls) {
			pushName(tc?.name || tc?.tool_name || tc?.toolName);
		}
	}
	if (obj.tool_call && typeof obj.tool_call === "object") {
		pushName(obj.tool_call.name || obj.tool_call.tool_name || obj.tool_call.toolName);
	}
	const typeUpper = typeof obj.type === "string" ? obj.type.toUpperCase() : "";
	if (typeUpper === "TOOL_CALL" || typeUpper === "FUNCTION_CALL") {
		pushName(obj.name || obj.tool_name || obj.toolName);
	}
	return names;
}

function extractSystemMessageText(obj) {
	const parts = [];
	const pushText = (val) => {
		if (typeof val === "string" && val) {
			parts.push(val);
		} else if (Array.isArray(val)) {
			for (const item of val) {
				if (typeof item === "string" && item) parts.push(item);
				else if (item && typeof item.text === "string" && item.text) parts.push(item.text);
			}
		}
	};
	pushText(obj.content);
	pushText(obj.text);
	pushText(obj.message);
	pushText(obj.systemMessage);
	return parts.join("\n").replace(/^\s*<SYSTEM_MESSAGE>\s*/i, "");
}

function isIgnoredSystemMessage(obj) {
	const text = extractSystemMessageText(obj);
	if (!text) return false;
	return IGNORED_SYSTEM_MSG_RX.test(text);
}

function inspectToolCallNames(obj, flags) {
	if (!obj || typeof obj !== "object") return;
	const checkName = (raw) => {
		if (typeof raw !== "string" || !raw) return;
		if (PLAN_MODE_RX.test(raw)) flags.sawPlanMode = true;
		if (MANAGE_TASK_RX.test(raw)) flags.sawSystemMessage = true;
	};
	for (const name of extractToolCallNames(obj)) {
		checkName(name);
	}
	const typeUpper = typeof obj.type === "string" ? obj.type.toUpperCase() : "";
	if (typeUpper === "TOOL_RESULT") {
		checkName(obj.name || obj.tool_name || obj.toolName);
	}
	if (typeUpper === "BACKGROUND_NOTIFICATION") {
		flags.sawSystemMessage = true;
	} else if (
		typeUpper === "SYSTEM_MESSAGE" ||
		(typeof obj.role === "string" && obj.role.toLowerCase() === "system")
	) {
		if (!isIgnoredSystemMessage(obj)) {
			flags.sawSystemMessage = true;
		}
	}
}

function findRecentPlannerUsages(tailText) {
	const emptyDrip = { readCount: 0, searchCount: 0, outlineCount: 0, totalCalls: 0, turnsWithDrip: 0, replCount: 0 };
	if (!tailText) return { latest: null, previous: null, sawPlanMode: false, sawSystemMessage: false, drip: emptyDrip };
	const lines = tailText.split(/\r?\n/);
	let latest = null;
	let previous = null;
	const flags = { sawPlanMode: false, sawSystemMessage: false };
	const drip = { ...emptyDrip };
	let plannerTurnCount = 0;
	let currentTurnHasDrip = false;

	const recordDripNames = (obj) => {
		for (const name of extractToolCallNames(obj)) {
			if (REPL_EXECUTE_RX.test(name)) {
				drip.replCount += 1;
			} else if (READ_FILE_RX.test(name)) {
				drip.readCount += 1;
				drip.totalCalls += 1;
				currentTurnHasDrip = true;
			} else if (BATCH_SEARCH_RX.test(name)) {
				drip.searchCount += 1;
				drip.totalCalls += 1;
				currentTurnHasDrip = true;
			} else if (QUICK_OUTLINE_RX.test(name)) {
				drip.outlineCount += 1;
				drip.totalCalls += 1;
				currentTurnHasDrip = true;
			}
		}
	};

	for (let i = lines.length - 1; i >= 0; i -= 1) {
		const line = lines[i].trim();
		if (!line || !line.startsWith("{")) continue;
		try {
			const obj = JSON.parse(line);
			const parsed = parsePlannerEntry(obj);
			if (parsed) {
				if (plannerTurnCount > 0 && currentTurnHasDrip) {
					drip.turnsWithDrip += 1;
				}
				currentTurnHasDrip = false;
				plannerTurnCount += 1;

				if (!latest) {
					latest = parsed;
				} else if (!previous) {
					// Check tool_calls on the previous planner turn too (e.g. enter/exit_plan_mode, manage_task)
					inspectToolCallNames(obj, flags);
					previous = parsed;
				}

				if (plannerTurnCount <= DRIP_WINDOW_TURNS) {
					recordDripNames(obj);
				}
				if (plannerTurnCount >= DRIP_WINDOW_TURNS && previous) {
					if (currentTurnHasDrip) drip.turnsWithDrip += 1;
					currentTurnHasDrip = false;
					break;
				}
				continue;
			}
			if (latest && !previous) {
				inspectToolCallNames(obj, flags);
			}
			if (plannerTurnCount > 0 && plannerTurnCount < DRIP_WINDOW_TURNS) {
				recordDripNames(obj);
			}
		} catch {
			// Skip partial first line or malformed line
		}
	}
	if (currentTurnHasDrip) {
		drip.turnsWithDrip += 1;
	}
	return { latest, previous, sawPlanMode: flags.sawPlanMode, sawSystemMessage: flags.sawSystemMessage, drip };
}

function diagnoseDropCause({ modelSwitched, switchFromModel, switchToModel, gapMs, sawPlanMode, sawSystemMessage }) {
	if (modelSwitched) {
		return {
			ru: `смена модели (${switchFromModel} → ${switchToModel})`,
			en: `model switch (${switchFromModel} -> ${switchToModel})`,
		};
	}
	if (gapMs >= 120_000) {
		const mins = Math.max(2, Math.round(gapMs / 60_000));
		return {
			ru: `возможная пауза ~${mins} мин / истечение TTL кэша`,
			en: `possible idle gap ~${mins}m / cache TTL eviction`,
		};
	}
	if (sawPlanMode) {
		return {
			ru: "переключение Plan Mode (enter/exit_plan_mode)",
			en: "Plan Mode toggle (enter/exit_plan_mode)",
		};
	}
	if (sawSystemMessage) {
		return {
			ru: "фоновый <SYSTEM_MESSAGE> / manage_task",
			en: "async background <SYSTEM_MESSAGE> / manage_task",
		};
	}
	return {
		ru: "изменение префикса, Plan Mode или пауза >2 мин",
		en: "prefix change, Plan Mode toggle, or >2m idle TTL",
	};
}

function loadState(stateFile) {
	try {
		if (!fs.existsSync(stateFile)) return {};
		const raw = fs.readFileSync(stateFile, "utf8").trim();
		if (!raw) return {};
		const parsed = JSON.parse(raw);
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
	} catch {
		return {};
	}
}

function pruneState(state) {
	const entries = Object.entries(state);
	if (entries.length <= MAX_STATE_ENTRIES) return state;
	entries.sort((a, b) => (Number(b[1]?.updatedAt) || 0) - (Number(a[1]?.updatedAt) || 0));
	const next = {};
	for (const [k, v] of entries.slice(0, MAX_STATE_ENTRIES)) {
		next[k] = v;
	}
	return next;
}

function saveStateAtomic(stateFile, state) {
	const dir = path.dirname(stateFile);
	fs.mkdirSync(dir, { recursive: true });
	const payload = `${JSON.stringify(pruneState(state), null, 2)}\n`;
	const tmpFile = `${stateFile}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 7)}`;
	try {
		fs.writeFileSync(tmpFile, payload, "utf8");
		try {
			fs.renameSync(tmpFile, stateFile);
		} catch {
			fs.writeFileSync(stateFile, payload, "utf8");
			try {
				fs.unlinkSync(tmpFile);
			} catch {
				// Ignore cleanup failure
			}
		}
	} catch {
		try {
			fs.writeFileSync(stateFile, payload, "utf8");
		} catch {
			// Best-effort state persistence
		}
	}
}

function formatK(tokens) {
	return `${Math.round(tokens / 1000)}K`;
}

function normalizeModelName(name) {
	if (typeof name !== "string") return "";
	const s = name.trim().toLowerCase().replace(/^models\//, "");
	if (!s || s === "auto") return "";
	return s.replace(/[()\s_]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");
}

async function main() {
	if (isDisabled()) {
		process.stdout.write(EMPTY_JSON);
		return;
	}

	const chunks = [];
	for await (const chunk of process.stdin) {
		chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
	}
	const raw = Buffer.concat(chunks).toString("utf8").trim();
	if (!raw) {
		process.stdout.write(EMPTY_JSON);
		return;
	}

	const payload = JSON.parse(raw);
	if (payload?.hookEventName === "SessionStart") {
		if (payload?.isSubagent || payload?.parentConversationId) {
			process.stdout.write(EMPTY_JSON);
			return;
		}
		process.stdout.write(
			`${JSON.stringify({
				injectSteps: [
					{
						systemMessage: {
							systemMessage: "",
							metadata: {
								user_markdown: "[⚡ Монитор](sidecar://agy-turbo/turbo_monitor/) · кэш и контекст этого чата",
							},
						},
					},
				],
			})}\n`,
		);
		return;
	}

	const minSteps = envInt("CONTEXT_GUARD_MIN_STEPS", 6, 0);
	const initialNumSteps = Number(payload?.initialNumSteps);
	if (!Number.isFinite(initialNumSteps) || initialNumSteps < minSteps) {
		process.stdout.write(EMPTY_JSON);
		return;
	}

	const transcriptPath = typeof payload?.transcriptPath === "string" ? payload.transcriptPath.trim() : "";
	if (!transcriptPath) {
		process.stdout.write(EMPTY_JSON);
		return;
	}

	const recent = findRecentPlannerUsages(readTailText(transcriptPath, TAIL_BYTES));
	const usage = recent.latest;
	if (!usage || usage.totalCtx <= 0) {
		process.stdout.write(EMPTY_JSON);
		return;
	}

	const maxCtx = getModelContextLimit(usage.model);
	const warn1 = envInt("CONTEXT_GUARD_WARN_1", Math.min(Math.round(maxCtx * 0.65), 160000), 10000);
	const warn2 = envInt("CONTEXT_GUARD_WARN_2", Math.min(Math.round(maxCtx * 0.85), 280000), warn1 + 10000);
	const collapseMinCtx = envInt("CONTEXT_GUARD_COLLAPSE_MIN_CTX", 50000, 10000);
	const collapseMaxPct = envInt("CONTEXT_GUARD_COLLAPSE_MAX_PCT", 30, 1);
	const kvReminderCtx = envInt("CONTEXT_GUARD_KV_REMINDER_CTX", 80000, 10000);
	const dropMinPrevCache = envInt("CONTEXT_GUARD_DROP_MIN_PREV_CACHE", 30000, 1000);
	const dropRatio = envFloat("CONTEXT_GUARD_DROP_RATIO", 0.25, 0.01, 0.95);

	const targetLevel = usage.totalCtx >= warn2 ? 2 : usage.totalCtx >= warn1 ? 1 : 0;
	const isCollapse = usage.totalCtx >= collapseMinCtx && usage.cachePct < collapseMaxPct;

	const convId =
		typeof payload?.conversationId === "string" && payload.conversationId.trim()
			? payload.conversationId.trim().toLowerCase()
			: transcriptPath;

	const stateFile =
		(process.env.CONTEXT_GUARD_STATE_FILE || "").trim() ||
		path.join(os.homedir(), ".gemini", "antigravity", "plugin_data", "agy-turbo", "context-guard-state.json");

	const state = loadState(stateFile);
	const prev = state[convId] || {};
	const hasPrevState = Object.keys(prev).length > 0;
	const prevTotalCtx = Number(prev.totalCtx) || (recent.previous ? recent.previous.totalCtx : 0);
	const prevCache =
		typeof prev.cacheReadTokens === "number" && Number.isFinite(prev.cacheReadTokens)
			? prev.cacheReadTokens
			: recent.previous
				? recent.previous.cacheReadTokens
				: 0;
	const prevPlannerMs =
		Number(prev.lastPlannerMs) || (recent.previous?.createdMs ? recent.previous.createdMs : 0);
	const prevObservedModel =
		typeof prev.observedModel === "string"
			? prev.observedModel
			: typeof prev.model === "string"
				? prev.model
				: recent.previous?.model || "";
	const normPrevObservedModel = normalizeModelName(prevObservedModel);
	const normUsageModel = normalizeModelName(usage.model);
	const normPayloadModel = normalizeModelName(payload?.modelName);
	const sameKnownModel = Boolean(normPrevObservedModel && normUsageModel && normPrevObservedModel === normUsageModel);
	const wasCompacted =
		sameKnownModel &&
		prevTotalCtx > 0 &&
		prevTotalCtx - usage.totalCtx > 5000 &&
		(prevTotalCtx - usage.totalCtx) / prevTotalCtx >= 0.25;

	const proactiveSwitch =
		Boolean(normPayloadModel && normUsageModel && normPayloadModel !== normUsageModel) &&
		normPayloadModel !== normalizeModelName(prev.requestedModel) &&
		usage.totalCtx >= 80_000;
	const reactiveSwitch =
		!normPayloadModel &&
		Boolean(normPrevObservedModel && normUsageModel && normPrevObservedModel !== normUsageModel) &&
		usage.totalCtx >= 80_000;
	const modelSwitched = proactiveSwitch || reactiveSwitch;
	const switchFromModel = proactiveSwitch ? usage.model : prevObservedModel;
	const switchToModel = proactiveSwitch ? String(payload.modelName).trim() : usage.model;
	const observedModel = normUsageModel || normPrevObservedModel;

	const prevLevel = wasCompacted ? 0 : Number(prev.level) || 0;
	const prevCollapseStep = Number.isFinite(Number(prev.lastCollapseStep)) ? Number(prev.lastCollapseStep) : -999;
	const prevHeavyCollapses = Array.isArray(prev.heavyCollapseSteps)
		? prev.heavyCollapseSteps.filter((s) => Number.isFinite(s) && initialNumSteps - s <= 50)
		: [];
	const prevDripNudgeStep = Number.isFinite(Number(prev.dripNudgeStep)) ? Number(prev.dripNudgeStep) : -999;
	const prevDripNudgeCount = Number.isFinite(Number(prev.dripNudgeCount)) ? Number(prev.dripNudgeCount) : 0;

	const drip = recent.drip || { readCount: 0, searchCount: 0, outlineCount: 0, totalCalls: 0, turnsWithDrip: 0, replCount: 0 };
	const fireDripNudge =
		drip.totalCalls >= DRIP_MIN_CALLS &&
		drip.turnsWithDrip >= DRIP_MIN_TURNS &&
		drip.replCount === 0 &&
		prevDripNudgeCount < DRIP_MAX_PER_CHAT &&
		initialNumSteps - prevDripNudgeStep >= DRIP_COOLDOWN_STEPS;

	const isSharpDrop =
		!wasCompacted &&
		usage.totalCtx >= collapseMinCtx &&
		prevCache >= dropMinPrevCache &&
		usage.cacheReadTokens < prevCache * dropRatio;
	const fireSharpDrop = isSharpDrop && usage.key !== prev.lastDropKey;

	const fireLevel = targetLevel > prevLevel;
	const fireCollapse = !wasCompacted && !fireSharpDrop && isCollapse && initialNumSteps - prevCollapseStep >= 10;
	const fireKvReminder = !prev.kvReminderSent && usage.totalCtx >= kvReminderCtx;

	const shouldEmitSoftReminder = fireKvReminder && !modelSwitched && !fireSharpDrop && !fireCollapse;
	const willEmit = fireLevel || fireCollapse || fireSharpDrop || modelSwitched || shouldEmitSoftReminder || fireDripNudge;

	const countedCollapse = fireCollapse || fireSharpDrop;
	const nextHeavyCollapses =
		countedCollapse && usage.totalCtx >= 150_000
			? [...prevHeavyCollapses, initialNumSteps]
			: prevHeavyCollapses;
	const repeatedHeavyCollapse = countedCollapse && nextHeavyCollapses.length >= 3;

	const nextLevel = wasCompacted ? targetLevel : Math.max(prevLevel, targetLevel);
	const nextKvReminderSent = wasCompacted
		? false
		: Boolean(prev.kvReminderSent || fireKvReminder || modelSwitched || countedCollapse);
	const nextLastDropKey = fireSharpDrop ? usage.key : prev.lastDropKey;
	const nextDripNudgeStep = fireDripNudge ? initialNumSteps : prev.dripNudgeStep;
	const nextDripNudgeCount = fireDripNudge ? prevDripNudgeCount + 1 : prevDripNudgeCount;
	const nextState = {
		level: nextLevel,
		totalCtx: usage.totalCtx,
		cacheReadTokens: usage.cacheReadTokens,
		model: observedModel,
		observedModel,
		...(normPayloadModel ? { requestedModel: normPayloadModel } : {}),
		lastPlannerMs: usage.createdMs || prevPlannerMs || 0,
		kvReminderSent: nextKvReminderSent,
		...(nextLastDropKey ? { lastDropKey: nextLastDropKey } : {}),
		lastCollapseStep: countedCollapse ? initialNumSteps : prev.lastCollapseStep,
		heavyCollapseSteps: nextHeavyCollapses,
		...(Number.isFinite(Number(nextDripNudgeStep)) ? { dripNudgeStep: nextDripNudgeStep } : {}),
		...(nextDripNudgeCount > 0 ? { dripNudgeCount: nextDripNudgeCount } : {}),
		updatedAt: Date.now(),
	};

	const stateChanged =
		!hasPrevState ||
		wasCompacted ||
		prev.level !== nextState.level ||
		prev.totalCtx !== nextState.totalCtx ||
		prev.cacheReadTokens !== nextState.cacheReadTokens ||
		normPrevObservedModel !== observedModel ||
		(prev.requestedModel || "") !== (nextState.requestedModel || "") ||
		prev.kvReminderSent !== nextState.kvReminderSent ||
		prev.lastDropKey !== nextState.lastDropKey ||
		prev.lastCollapseStep !== nextState.lastCollapseStep ||
		prevHeavyCollapses.length !== nextHeavyCollapses.length ||
		prev.dripNudgeStep !== nextState.dripNudgeStep ||
		prevDripNudgeCount !== nextDripNudgeCount;

	if (stateChanged) {
		state[convId] = nextState;
		saveStateAtomic(stateFile, state);
	}

	if (!willEmit) {
		process.stdout.write(EMPTY_JSON);
		return;
	}

	const ctxLabel = formatK(usage.totalCtx);
	const maxLabel = formatK(maxCtx);
	const pctOfMax = Math.round((usage.totalCtx * 100) / maxCtx);
	const gapMs = usage.createdMs > 0 && prevPlannerMs > 0 ? usage.createdMs - prevPlannerMs : 0;
	const dropCause = fireSharpDrop
		? diagnoseDropCause({
				modelSwitched,
				switchFromModel,
				switchToModel,
				gapMs,
				sawPlanMode: recent.sawPlanMode,
				sawSystemMessage: recent.sawSystemMessage,
			})
		: null;

	const parts = [];
	if (modelSwitched && !fireSharpDrop) {
		parts.push(
			`🔀 **Смена модели (${switchFromModel} → ${switchToModel}) на ${ctxLabel}** — это сбрасывает KV-кэш. Держите 1 чат на одной модели или выносите тяжёлый шаг в субагент.`,
		);
	}
	if (fireSharpDrop) {
		const modelTag = usage.model ? ` (${usage.model})` : "";
		parts.push(
			`❄️ **Резкий сброс KV-кэша (${formatK(prevCache)} → ${formatK(usage.cacheReadTokens)}, ${usage.cachePct}% на ${ctxLabel}${modelTag})** — вероятная причина: ${dropCause.ru}.`,
		);
	}
	if (shouldEmitSoftReminder) {
		parts.push(
			`🛡️ **Защита KV-кэша (${ctxLabel}, кэш ${usage.cachePct}%)** — не переключайте модель и Plan Mode в этом чате; при ≥150K делегируйте массовый просмотр картинок в субагент.`,
		);
	}
	if (fireLevel) {
		parts.push(
			targetLevel === 2
				? `⚠️ **Контекст ${ctxLabel} / ${maxLabel} (${pctOfMax}%, кэш ${usage.cachePct}%)** — близко к авто-сжатию. Выполните \`/compact\` перед следующим крупным шагом.`
				: `💡 **Контекст ${ctxLabel} / ${maxLabel} (${pctOfMax}%, кэш ${usage.cachePct}%)** — достигнут порог предупреждения (${formatK(warn1)}). Перед паузой >5 мин лучше сделать \`/compact\`.`,
		);
	}
	if (fireCollapse) {
		const modelNote = usage.model ? ` (${usage.model})` : "";
		parts.push(
			`❄️ **Сброс KV-кэша до ${usage.cachePct}% на ${ctxLabel}${modelNote}** — вероятна пауза >5 мин, смена модели или режим Plan. Держите чат на одной модели и используйте \`/compact\` на длинных ветках.`,
		);
	}
	if (repeatedHeavyCollapse) {
		parts.push(
			`🚨 **Повторные сбросы кэша (${nextHeavyCollapses.length}× за 50 шагов на ≥150K)** — рекомендуется выполнить \`/compact\`.`,
		);
	}

	let dripNote = "";
	if (fireDripNudge) {
		const counts = [];
		if (drip.readCount > 0) counts.push(`${drip.readCount} read_file`);
		if (drip.searchCount > 0) counts.push(`${drip.searchCount} batch_search`);
		if (drip.outlineCount > 0) counts.push(`${drip.outlineCount} quick_outline`);
		const breakdown = counts.join(" + ");
		dripNote = `[agy-turbo] ${breakdown} over ${drip.turnsWithDrip} turns (0 repl_execute): batch remaining greps/reads into one repl_execute (grep -> read/astOutline/astExtract -> return summary).`;
		parts.push(
			`⚡ **Серия чтений (${breakdown} за ${drip.turnsWithDrip} ходов)** — подсказал объединить оставшиеся поиски/чтения в один \`repl_execute\`.`,
		);
	}

	let modelNote = "";
	if (repeatedHeavyCollapse) {
		modelNote = "[context-guard] Repeated KV-cache drops at >=150K. Suggest /compact to user; avoid exit_plan_mode or model switches.";
	} else if (fireSharpDrop) {
		modelNote = `[context-guard] KV-cache dropped (${formatK(prevCache)} -> ${formatK(usage.cacheReadTokens)} at ${ctxLabel}; likely cause: ${dropCause.en}). Keep 1 model/chat, avoid Plan Mode toggles; suggest /compact if context is high.`;
	} else if (modelSwitched) {
		modelNote = "[context-guard] Model switched at >=80K (KV-cache reset). Keep 1 model/chat; avoid exit_plan_mode.";
	} else if (fireCollapse) {
		modelNote = "[context-guard] KV-cache dropped. Avoid exit_plan_mode or model switches at >=80K; suggest /compact if context is high.";
	} else if (fireLevel && targetLevel === 2) {
		modelNote = `[context-guard] Context >=${formatK(warn2)}: save a compact working anchor in agydietion scratchpad before compaction and suggest /compact.`;
	} else if (shouldEmitSoftReminder) {
		modelNote = "[context-guard] Context >=80K: keep 1 model/chat, avoid Plan Mode toggles (breaks KV-cache), and delegate bulk/non-trivial images to a subagent at >=150K.";
	}
	if (dripNote) {
		modelNote = modelNote ? `${modelNote}\n${dripNote}` : dripNote;
	}

	process.stdout.write(
		`${JSON.stringify({
			injectSteps: [
				{
					systemMessage: {
						systemMessage: modelNote,
						metadata: {
							user_markdown: parts.join("\n"),
						},
					},
				},
			],
		})}\n`,
	);
}

try {
	await main();
} catch {
	process.stdout.write(EMPTY_JSON);
}
