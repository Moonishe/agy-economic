import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SidecarApp } from "sidecar_sdk";
import { getModelContextLimit, isShadowModel } from "../../src/model-limits.mjs";

const app = new SidecarApp();
const BRAIN_DIR = path.join(os.homedir(), ".gemini", "antigravity", "brain");
const DEFAULT_MAX_CTX = 256_000;
const ID_RE = /^[0-9a-f-]{8,}$/i;

const parsedCache = new Map();

function listRecentConversations(limit = 15) {
	if (!fs.existsSync(BRAIN_DIR)) return [];
	const entries = [];
	try {
		for (const d of fs.readdirSync(BRAIN_DIR, { withFileTypes: true })) {
			if (!d.isDirectory() || !ID_RE.test(d.name)) continue;
			const tPath = path.join(BRAIN_DIR, d.name, ".system_generated", "logs", "transcript.jsonl");
			try {
				const st = fs.statSync(tPath);
				if (st.isFile() && st.size > 0) {
					entries.push({ id: d.name, path: tPath, mtimeMs: st.mtimeMs, size: st.size });
				}
			} catch {
				// Ignore conversations without transcript
			}
		}
	} catch {
		return [];
	}
	entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
	return entries.slice(0, limit);
}

function createEmptyTranscriptState() {
	return {
		steps: [],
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

function readLinesFromOffset(tPath, fromOffset, size) {
	const toRead = Math.max(0, size - fromOffset);
	if (toRead === 0) return { lines: [], nextOffset: fromOffset };
	const fd = fs.openSync(tPath, "r");
	try {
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
	} finally {
		fs.closeSync(fd);
	}
}

function parseTranscript(tPath, mtimeMs, size) {
	const cached = parsedCache.get(tPath);
	if (cached && cached.mtimeMs === mtimeMs && cached.size === size) {
		return cached.data;
	}

	const canAppend = cached && size >= cached.offset;
	const state = canAppend ? cached.state : createEmptyTranscriptState();
	const startOffset = canAppend ? cached.offset : 0;
	let nextOffset = startOffset;
	let readFailed = false;

	try {
		const { lines, nextOffset: newOff } = readLinesFromOffset(tPath, startOffset, size);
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

					if (out > 5 && createdMs > 0 && state.prevCreatedMs > 0) {
						const durSec = (createdMs - state.prevCreatedMs) / 1000;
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
	} catch {
		readFailed = true;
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

	if (!readFailed) {
		parsedCache.set(tPath, { mtimeMs, size, offset: nextOffset, state, data });
		if (parsedCache.size > 20) {
			const firstKey = parsedCache.keys().next().value;
			parsedCache.delete(firstKey);
		}
	}
	return data;
}

const HTML = `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Монитор</title>
<script src="/preload.js"></script>
<style>
  :root {
    --tm-bg: #101010;
    --tm-card: #17171b;
    --tm-border: #2a2a34;
    --tm-text: #f3f3f5;
    --tm-muted: #c8c8d4;
    --tm-accent: #ffc799;
    --tm-ok: #34d399;
    --tm-warn: #fbbf24;
    --tm-crit: #f87171;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; padding: 0;
    background: var(--tm-bg) !important; color: var(--tm-text) !important;
    font: 13px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  }
  .wrap { padding: 14px 14px 18px; }
  .head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 12px; }
  .title { font-size: 14px; font-weight: 700; display: flex; align-items: center; gap: 7px; letter-spacing: .2px; color: var(--tm-text); }
  .bolt { color: var(--tm-accent); }
  .badge {
    font-size: 11px; font-weight: 600; padding: 3px 8px; border-radius: 999px;
    border: 1px solid var(--tm-border); background: var(--tm-card); color: var(--tm-text); white-space: nowrap;
  }
  .badge.ok { color: var(--tm-ok); border-color: rgba(52,211,153,.35); background: rgba(52,211,153,.09); }
  .badge.warn { color: var(--tm-warn); border-color: rgba(251,191,36,.35); background: rgba(251,191,36,.09); }
  .badge.crit { color: var(--tm-crit); border-color: rgba(248,113,113,.4); background: rgba(248,113,113,.12); }
  select {
    width: 100%; background: var(--tm-card); color: var(--tm-text); border: 1px solid var(--tm-border);
    border-radius: 8px; padding: 6px 8px; font-size: 11px; margin-bottom: 10px; outline: none;
  }
  .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-bottom: 10px; }
  .card {
    background: var(--tm-card); border: 1px solid var(--tm-border); border-radius: 10px; padding: 10px 12px;
  }
  .lbl { font-size: 11px; color: var(--tm-muted); margin-bottom: 4px; font-weight: 500; }
  .val { font-size: 20px; font-weight: 700; font-variant-numeric: tabular-nums; color: var(--tm-text); }
  .sub { font-size: 11px; color: var(--tm-muted); margin-top: 2px; font-variant-numeric: tabular-nums; }
  .bar-wrap { height: 8px; background: #22222a; border-radius: 999px; overflow: hidden; margin: 8px 0 4px; position: relative; }
  .bar-fill { height: 100%; width: 0%; border-radius: 999px; transition: width .3s ease, background .3s ease; background: var(--tm-accent); }
  .markers { display: flex; justify-content: space-between; font-size: 10px; color: var(--tm-muted); }
  .spark { display: flex; align-items: flex-end; gap: 3px; height: 54px; margin-top: 8px; padding-top: 4px; }
  .spk {
    flex: 1; min-width: 6px; border-radius: 3px 3px 1px 1px; background: var(--tm-ok);
    transition: height .25s ease; opacity: .9;
  }
  .spk:hover { opacity: 1; outline: 1px solid var(--tm-text); }
  .advice {
    margin-top: 10px; font-size: 12px; color: var(--tm-text);
    background: rgba(255,199,153,.07); border: 1px solid rgba(255,199,153,.22);
    border-radius: 8px; padding: 8px 10px;
  }
  .actions { display: flex; gap: 8px; margin-top: 10px; }
  .btn {
    flex: 1; cursor: pointer; border: 1px solid rgba(255,199,153,.35);
    background: rgba(255,199,153,.12); color: var(--tm-accent);
    font: 600 12px/1.2 inherit; padding: 8px 10px; border-radius: 8px;
    transition: background .15s ease, transform .08s ease;
  }
  .btn:hover { background: rgba(255,199,153,.22); }
  .btn:active { transform: scale(0.98); }
  .btn:disabled { opacity: .55; cursor: default; }
  .meta { margin-top: 10px; display: flex; justify-content: space-between; font-size: 11px; color: var(--tm-muted); }
</style>
</head>
<body>
<div class="wrap">
  <div class="head">
    <div class="title"><span class="bolt">⚡</span> Монитор</div>
    <div id="badge" class="badge">...</div>
  </div>
  <select id="convSelect" title="Выбор сессии"></select>
  <div class="card" style="margin-bottom:8px;">
    <div style="display:flex;justify-content:space-between;align-items:baseline;">
      <span class="lbl">Контекст окна</span>
      <span id="ctxText" class="sub">0K / 1,000K</span>
    </div>
    <div class="bar-wrap"><div id="ctxBar" class="bar-fill"></div></div>
    <div class="markers"><span>0</span><span>65%</span><span>85%</span><span id="maxMark">512K</span></div>
  </div>
  <div class="grid">
    <div class="card">
      <div class="lbl">KV-кэш (ход)</div>
      <div id="cachePct" class="val">—</div>
      <div id="avgCache" class="sub">средний: —</div>
    </div>
    <div class="card">
      <div class="lbl">Свежий / Кэш</div>
      <div id="freshTok" class="val">—</div>
      <div id="cachedTok" class="sub">кэш: —</div>
    </div>
  </div>
  <div class="card">
    <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
      <span class="lbl">Кэш за последние 20 ходов</span>
      <span id="turnCount" class="sub" style="white-space:nowrap;">0 ходов</span>
    </div>
    <div id="spark" class="spark"></div>
  </div>
  <div id="advice" class="advice">Загрузка телеметрии...</div>
  <div class="actions">
    <button id="compactBtn" class="btn" type="button" title="Отправить /compact в выбранный чат">⚡ Отправить /compact в чат</button>
  </div>
  <div class="meta">
    <span id="modelName">модель: —</span>
    <span id="ttlText" title="Оценка оставшегося TTL KV-кэша (~5 мин от последнего хода)">TTL кэша: —</span>
    <span id="outTok">вывод: —</span>
  </div>
</div>
<script>
  const fmt = (n) => n >= 1e6 ? (n/1e6).toFixed(2)+'M' : n >= 1e3 ? Math.round(n/1e3)+'K' : String(n);
  const urlConvId = new URLSearchParams(window.location.search).get('conversationId') || '';
  let manualConv = '';
  let activeConvId = urlConvId;
  const sel = document.getElementById('convSelect');
  sel.addEventListener('change', () => { manualConv = sel.value; poll(); });

  const compactBtn = document.getElementById('compactBtn');
  compactBtn.addEventListener('click', async () => {
    const conv = manualConv || activeConvId || '';
    compactBtn.disabled = true;
    const orig = compactBtn.textContent;
    compactBtn.textContent = 'Отправляю /compact...';
    try {
      if (window.sidecar?.agent?.sendMessage) {
        await window.sidecar.agent.sendMessage('/compact', conv || undefined);
        compactBtn.textContent = '✓ /compact отправлен!';
      } else {
        compactBtn.textContent = 'Откройте панель внутри Antigravity';
      }
    } catch (err) {
      compactBtn.textContent = 'Ошибка: ' + (err?.message || err);
    } finally {
      setTimeout(() => {
        compactBtn.disabled = false;
        compactBtn.textContent = orig;
        poll();
      }, 1800);
    }
  });

  async function poll() {
    try {
      const latestUrlConv = new URLSearchParams(window.location.search).get('conversationId') || '';
      const target = manualConv || latestUrlConv;
      const q = target ? '?conversationId=' + encodeURIComponent(target) : '';
      const r = await fetch('/api/stats' + q);
      const d = await r.json();
      activeConvId = d.conversationId || target || '';

      if (Array.isArray(d.conversations) && d.conversations.length) {
        const optsHtml = '<option value="">Авто (последний активный / текущий)</option>' +
          d.conversations.map(c => {
            const mark = c.id === activeConvId ? '★ ' : '';
            return '<option value="' + c.id + '">' + mark + c.id.slice(0, 8) + ' (' + Math.round(c.size/1024) + ' KB)</option>';
          }).join('');
        if (sel.dataset.lastHtml !== optsHtml) {
          sel.innerHTML = optsHtml;
          sel.dataset.lastHtml = optsHtml;
        }
        sel.value = manualConv;
      }

      const b = document.getElementById('badge');
      b.className = 'badge ' + (d.health || '');
      b.textContent = d.label || '—';

      document.getElementById('ctxText').textContent = fmt(d.totalCtx) + ' / ' + fmt(d.maxCtx) + ' (' + d.ctxPct + '%)';
      document.getElementById('maxMark').textContent = fmt(d.maxCtx);
      const bar = document.getElementById('ctxBar');
      bar.style.width = Math.max(2, Math.min(100, d.ctxPct)) + '%';
      bar.style.background = d.ctxPct >= 85 ? 'var(--tm-crit)' : d.ctxPct >= 65 ? 'var(--tm-warn)' : 'var(--tm-ok)';

      const cp = document.getElementById('cachePct');
      cp.textContent = d.cachePct + '%';
      cp.style.color = d.cachePct >= 85 ? 'var(--tm-ok)' : d.cachePct >= 50 ? 'var(--tm-warn)' : 'var(--tm-crit)';
      document.getElementById('avgCache').textContent = 'средний: ' + d.avgCachePct + '%';

      document.getElementById('freshTok').textContent = fmt(d.totalFresh);
      document.getElementById('cachedTok').textContent = 'кэш: ' + fmt(d.totalCached);
      document.getElementById('turnCount').textContent = d.turnCount + ' ходов' + (d.modelSwitches ? ' · смен: ' + d.modelSwitches : '');
      const burnParts = [];
      if (d.burn && d.burn.total > 0) {
        if (d.burn.modelSwitch > 0) burnParts.push('модель: ' + fmt(d.burn.modelSwitch));
        if (d.burn.gap5m > 0) burnParts.push('TTL: ' + fmt(d.burn.gap5m));
        if (d.burn.compaction > 0) burnParts.push('сжатие: ' + fmt(d.burn.compaction));
        if (d.burn.other > 0) burnParts.push('прочее: ' + fmt(d.burn.other));
      }
      const burnSuffix = burnParts.length ? ' · потери кэша: ' + fmt(d.burn.total) + ' (' + burnParts.join(', ') + ')' : '';
      document.getElementById('advice').textContent = (d.lastCompaction
        ? d.advice + ' (сжатие: ' + fmt(d.lastCompaction.before) + ' → ' + fmt(d.lastCompaction.after) + ', -' + d.lastCompaction.dropPct + '%)'
        : d.advice) + burnSuffix;
      document.getElementById('modelName').textContent = d.model;
      document.getElementById('outTok').textContent = 'вывод: ' + fmt(d.totalOut) + (d.tokPerSec > 0 ? ' · ' + d.tokPerSec + ' tok/s' : '');
      const ttlEl = document.getElementById('ttlText');
      if (d.lastStepAtMs > 0) {
        const remSec = Math.max(0, Math.round((d.lastStepAtMs + 300000 - Date.now()) / 1000));
        if (remSec <= 0) {
          ttlEl.textContent = 'TTL: истёк';
          ttlEl.style.color = 'var(--tm-crit)';
        } else {
          const mm = String(Math.floor(remSec / 60));
          const ss = String(remSec % 60).padStart(2, '0');
          ttlEl.textContent = 'TTL: ' + mm + ':' + ss;
          ttlEl.style.color = remSec <= 90 ? 'var(--tm-warn)' : 'var(--tm-ok)';
        }
      } else {
        ttlEl.textContent = 'TTL: —';
        ttlEl.style.color = 'var(--tm-muted)';
      }

      const spark = document.getElementById('spark');
      spark.innerHTML = (d.recentSteps || []).map(s => {
        const col = s.pct >= 85 ? 'var(--tm-ok)' : s.pct >= 50 ? 'var(--tm-warn)' : 'var(--tm-crit)';
        const h = Math.max(8, Math.round((s.pct / 100) * 48));
        const safeModel = String(s.model || "").replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
        return '<div class="spk" style="height:' + h + 'px;background:' + col + '" title="Шаг ' + s.step + ': кэш ' + s.pct + '% (' + fmt(s.total) + '), ' + safeModel + '"></div>';
      }).join('');
    } catch {}
  }
  poll();
  setInterval(poll, 2500);
</script>
</body>
</html>`;

app.page("/", () => HTML);

app.api(
	"/api/stats",
	(data) => {
		const conversations = listRecentConversations();
		const requested = typeof data.conversationId === "string" ? data.conversationId.trim() : "";
		const targetId =
			(ID_RE.test(requested) && requested) ||
			conversations[0]?.id ||
			app.config.conversationId ||
			"";

		if (!targetId) {
			return {
				conversationId: "",
				totalCtx: 0,
				maxCtx: DEFAULT_MAX_CTX,
				ctxPct: 0,
				cachePct: 0,
				avgCachePct: 0,
				totalFresh: 0,
				totalCached: 0,
				totalOut: 0,
				turnCount: 0,
				model: "—",
				health: "idle",
				label: "Нет данных",
				advice: "Откройте любой чат, чтобы увидеть статистику.",
				recentSteps: [],
				conversations: [],
			};
		}

		const tPath = path.join(BRAIN_DIR, targetId, ".system_generated", "logs", "transcript.jsonl");
		let st = null;
		try {
			st = fs.statSync(tPath);
		} catch {
			st = null;
		}
		const stats = st ? parseTranscript(tPath, st.mtimeMs, st.size) : parseTranscript(tPath, 0, 0);
		return {
			conversationId: targetId,
			...stats,
			conversations: conversations.map((c) => ({ id: c.id, size: c.size })),
		};
	},
	"GET",
);

app.run();
