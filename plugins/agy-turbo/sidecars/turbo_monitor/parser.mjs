import crypto from "node:crypto";
import fs from "node:fs";
import { getModelContextLimit, isShadowModel } from "../../src/model-limits.mjs";

const parsedCache = new Map();
const HASH_CHUNK_BYTES = 64 * 1024;

export function clearParsedCache() {
	parsedCache.clear();
}

function createEmptyTranscriptState() {
	return {
		steps: [],
		stepCount: 0,
		totalFresh: 0,
		totalCached: 0,
		totalOut: 0,
		prevModel: "",
		modelSwitches: 0,
		prevStepTotal: 0,
		prevCreatedMs: 0,
		lastPlannerMs: 0,
		lastCompaction: null,
		lastTokPerSec: 0,
		burn: { total: 0, modelSwitch: 0, gap5m: 0, compaction: 0, other: 0 },
	};
}

function cloneState(s) {
	return {
		...s,
		steps: s.steps.slice(),
		lastCompaction: s.lastCompaction ? { ...s.lastCompaction } : null,
		burn: { ...s.burn },
	};
}

function hashPrefix(fd, length) {
	const hash = crypto.createHash("sha256");
	if (length <= 0) return hash.digest("hex");
	const buf = Buffer.allocUnsafe(Math.min(HASH_CHUNK_BYTES, length));
	let pos = 0;
	while (pos < length) {
		const want = Math.min(buf.length, length - pos);
		const n = fs.readSync(fd, buf, 0, want, pos);
		if (n <= 0) return null;
		hash.update(buf.subarray(0, n));
		pos += n;
	}
	return hash.digest("hex");
}

function readLinesFromFd(fd, fromOffset, size) {
	const toRead = Math.max(0, size - fromOffset);
	if (toRead === 0) return { lines: [], nextOffset: fromOffset };
	const buf = Buffer.allocUnsafe(toRead);
	let bytesRead = 0;
	while (bytesRead < toRead) {
		const n = fs.readSync(fd, buf, bytesRead, toRead - bytesRead, fromOffset + bytesRead);
		if (n <= 0) break;
		bytesRead += n;
	}
	const slice = buf.subarray(0, bytesRead);
	const lastNl = slice.lastIndexOf(0x0a);
	if (lastNl < 0) return { lines: [], nextOffset: fromOffset };
	const complete = slice.subarray(0, lastNl + 1).toString("utf8");
	return {
		lines: complete.split(/\r?\n/),
		nextOffset: fromOffset + lastNl + 1,
	};
}

export function parseTranscript(tPath, mtimeMs = 0, size = 0) {
	const cached = parsedCache.get(tPath);
	let state = createEmptyTranscriptState();
	let startOffset = 0;
	let nextOffset = 0;
	let liveSize = size;
	let liveMtimeMs = mtimeMs;
	let prefixHash = null;
	let readFailed = false;

	let fd;
	try {
		fd = fs.openSync(tPath, "r");
		const st = fs.fstatSync(fd);
		liveSize = st.size;
		liveMtimeMs = st.mtimeMs;

		let canAppend = false;
		if (cached && liveSize >= cached.offset) {
			if (cached.offset === 0) {
				canAppend = true;
			} else if (cached.prefixHash) {
				const currentPrefixHash = hashPrefix(fd, cached.offset);
				if (currentPrefixHash === cached.prefixHash) {
					canAppend = true;
				}
			}
		}

		state = canAppend ? cloneState(cached.state) : createEmptyTranscriptState();
		startOffset = canAppend ? cached.offset : 0;
		nextOffset = startOffset;

		const { lines, nextOffset: newOff } = readLinesFromFd(fd, startOffset, liveSize);
		nextOffset = newOff;
		for (const line of lines) {
			if (!line || line[0] !== "{") continue;
			try {
				const obj = JSON.parse(line);
				const createdMs = obj?.created_at ? Date.parse(obj.created_at) : 0;
				if (
					obj?.type === "PLANNER_RESPONSE" &&
					typeof obj.input_tokens === "number" &&
					typeof obj.cache_read_tokens === "number"
				) {
					const model = typeof obj.model === "string" ? obj.model : "unknown";
					if (isShadowModel(model)) continue;

					const fresh = Math.max(0, obj.input_tokens);
					const cachedTok = Math.max(0, obj.cache_read_tokens);
					const out = Math.max(0, Number(obj.output_tokens) || 0);
					const total = fresh + cachedTok;
					const pct = total > 0 ? Math.round((cachedTok * 100) / total) : 0;

					let switchedModel = false;
					if (state.prevModel && model !== "unknown" && model !== state.prevModel) {
						state.modelSwitches += 1;
						switchedModel = true;
					}
					if (model !== "unknown") state.prevModel = model;

					let compacted = false;
					if (
						state.prevStepTotal > 0 &&
						state.prevStepTotal - total > 5000 &&
						(state.prevStepTotal - total) / state.prevStepTotal >= 0.25
					) {
						compacted = true;
						state.lastCompaction = {
							before: state.prevStepTotal,
							after: total,
							dropPct: Math.round(((state.prevStepTotal - total) * 100) / state.prevStepTotal),
						};
					}
					state.prevStepTotal = total;

					const prevPlannerMs = state.lastPlannerMs;
					if (total >= 50_000 && pct < 50) {
						state.burn.total += fresh;
						if (switchedModel) state.burn.modelSwitch += fresh;
						else if (compacted) state.burn.compaction += fresh;
						else if (prevPlannerMs > 0 && createdMs > 0 && createdMs - prevPlannerMs >= 300_000) {
							state.burn.gap5m += fresh;
						} else {
							state.burn.other += fresh;
						}
					}

					if (out > 5 && createdMs > 0 && prevPlannerMs > 0) {
						const durSec = (createdMs - prevPlannerMs) / 1000;
						if (durSec >= 0.2 && durSec < 600) {
							state.lastTokPerSec = Math.round(out / durSec);
						}
					}
					if (createdMs > 0) state.lastPlannerMs = createdMs;

					state.totalFresh += fresh;
					state.totalCached += cachedTok;
					state.totalOut += out;
					state.stepCount = (state.stepCount || 0) + 1;
					state.steps.push({
						step: Number(obj.step_index) || state.stepCount,
						model,
						fresh,
						cached: cachedTok,
						total,
						pct,
						out,
					});
					if (state.steps.length > 200) state.steps.shift();
				}
				if (createdMs > 0) state.prevCreatedMs = createdMs;
			} catch {
				// Ignore malformed line
			}
		}

		prefixHash = nextOffset === startOffset && canAppend && cached?.prefixHash
			? cached.prefixHash
			: hashPrefix(fd, nextOffset);
	} catch {
		readFailed = true;
	} finally {
		if (fd !== undefined) {
			try {
				fs.closeSync(fd);
			} catch {
				// Ignore close error
			}
		}
	}

	const { steps, totalFresh, totalCached, totalOut, modelSwitches, lastCompaction, lastTokPerSec, lastPlannerMs, burn } = state;

	const latest = steps[steps.length - 1] || null;
	const sumIn = totalFresh + totalCached;
	const avgCachePct = sumIn > 0 ? Math.round((totalCached * 100) / sumIn) : 0;
	const totalCtx = latest ? latest.total : 0;
	const cachePct = latest ? latest.pct : 0;
	const maxCtx = getModelContextLimit(latest?.model || "");
	const ctxPct = Math.min(100, Math.round((totalCtx * 1000) / maxCtx) / 10);

	let health = "ok";
	let label = "Кэш в норме";
	let advice = "Префикс стабилен. Работайте на одной модели.";

	if (!latest) {
		health = "idle";
		label = "Ожидание хода";
		advice = "Отправьте сообщение, чтобы увидеть телеметрию.";
	} else if (totalCtx >= 50_000 && cachePct < 30) {
		health = "crit";
		label = "Сброс KV-кэша";
		advice = "Пауза >5 мин, смена модели или Plan-режим. Лучше сделать /compact.";
	} else if (ctxPct >= 85) {
		health = "crit";
		label = "Порог ≥85%";
		advice = "Близко к авто-сжатию. Сделайте /compact перед следующим шагом.";
	} else if (ctxPct >= 65 || (steps.length > 2 && cachePct < 75)) {
		health = "warn";
		label = ctxPct >= 65 ? "Пора /compact" : "Просадка кэша";
		advice =
			ctxPct >= 65
				? "Контекст ≥65%: перед перерывом >5 мин выполните /compact."
				: "Кэш ниже 75% — избегайте переключения моделей и пауз.";
	} else if (modelSwitches > 0) {
		advice = `В сессии была смена модели (${modelSwitches}×) — это ломает KV-кэш.`;
	}

	const data = {
		totalCtx,
		maxCtx,
		ctxPct,
		cachePct,
		avgCachePct,
		totalFresh,
		totalCached,
		totalOut,
		tokPerSec: lastTokPerSec,
		lastStepAtMs: lastPlannerMs,
		modelSwitches,
		lastCompaction,
		burn,
		turnCount: state.stepCount || steps.length,
		model: latest?.model || "—",
		health,
		label,
		advice,
		recentSteps: steps.slice(-20),
	};

	if (!readFailed && prefixHash !== null) {
		parsedCache.delete(tPath);
		parsedCache.set(tPath, { mtimeMs: liveMtimeMs, size: liveSize, offset: nextOffset, prefixHash, state, data });
		if (parsedCache.size > 20) {
			const firstKey = parsedCache.keys().next().value;
			parsedCache.delete(firstKey);
		}
	}
	return data;
}
