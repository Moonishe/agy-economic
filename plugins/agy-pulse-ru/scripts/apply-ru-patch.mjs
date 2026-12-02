import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

const PATCH_MARKER = "/* AGY_PULSE_RU_PATCH_V1 */";
const CAPSULE_START = "/* === AGY_CONTEXT_CAPSULE_START === */";
const CAPSULE_END = "/* === AGY_CONTEXT_CAPSULE_END === */";

function getToolsDir() {
	return path.join(os.homedir(), ".gemini", "tools");
}

function getUnpackedPreloadPath() {
	const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
	const candidates = [
		path.join(localAppData, "Programs", "antigravity", "resources", "app", "dist", "preload.js"),
		path.join(localAppData, "Programs", "Antigravity", "resources", "app", "dist", "preload.js"),
	];
	return candidates.find((p) => fs.existsSync(p)) || "";
}

function atomicWrite(filePath, content) {
	const tmp = `${filePath}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 7)}`;
	fs.writeFileSync(tmp, content, "utf8");
	fs.renameSync(tmp, filePath);
}

function replaceExact(src, target, replacement, label) {
	if (!src.includes(target)) {
		throw new Error(`Patch anchor not found: ${label}`);
	}
	return src.replace(target, replacement);
}

export function applyRussianPatchToPayload(raw) {
	if (raw.includes(PATCH_MARKER)) {
		return { changed: false, content: raw };
	}

	let out = raw;

	// 1. Language mode: RU <-> EN (default RU)
	out = replaceExact(
		out,
		`    function getLangMode() {
        try {
            const saved = localStorage.getItem('__agy_ctx_lang__');
            if (saved === 'en' || saved === 'zh') return saved;
        } catch (e) {}
        try {
            const sysLang = (
                (typeof navigator !== 'undefined' && navigator.language) ||
                (typeof document !== 'undefined' && document.documentElement && document.documentElement.lang) ||
                'zh'
            ).toLowerCase();
            return sysLang.startsWith('zh') ? 'zh' : 'en';
        } catch (e) {
            return 'zh';
        }
    }

    function toggleLangMode() {
        try {
            const next = getLangMode() === 'zh' ? 'en' : 'zh';
            localStorage.setItem('__agy_ctx_lang__', next);
        } catch (e) {}`,
		`    ${PATCH_MARKER}
    function getLangMode() {
        try {
            const saved = localStorage.getItem('__agy_ctx_lang__');
            if (saved === 'ru' || saved === 'en') return saved;
        } catch (e) {}
        return 'ru';
    }

    function toggleLangMode() {
        try {
            const next = getLangMode() === 'ru' ? 'en' : 'ru';
            localStorage.setItem('__agy_ctx_lang__', next);
        } catch (e) {}`,
		"getLangMode/toggleLangMode",
	);

	// 2. Default Model fallback
	out = replaceExact(
		out,
		`if (!modelId) return getLangMode() === 'en' ? 'Default Model' : '默认模型';`,
		`if (!modelId) return getLangMode() === 'en' ? 'Default Model' : 'Модель по умолчанию';`,
		"Default Model",
	);

	// 3. Reset countdown formatting
	out = replaceExact(
		out,
		`                return lang === 'en' ? 'Resets soon' : '即将重置';
            }
            return '';
        }
        const totalMins = Math.floor(diffMs / 60000);
        if (totalMins <= 0) {
            return lang === 'en' ? 'Resets in <1m' : '<1m 后重置';
        }
        const days = Math.floor(totalMins / (24 * 60));
        const hours = Math.floor((totalMins % (24 * 60)) / 60);
        const mins = totalMins % 60;
        let dur = '';
        if (days > 0) {
            dur = hours > 0 ? \`\${days}d \${hours}h\` : \`\${days}d\`;
        } else if (hours > 0) {
            dur = mins > 0 ? \`\${hours}h \${mins}m\` : \`\${hours}h\`;
        } else {
            dur = \`\${mins}m\`;
        }
        return lang === 'en' ? \`Resets in \${dur}\` : \`\${dur} 后重置\`;`,
		`                return lang === 'en' ? 'Resets soon' : 'Скоро сброс';
            }
            return '';
        }
        const totalMins = Math.floor(diffMs / 60000);
        if (totalMins <= 0) {
            return lang === 'en' ? 'Resets in <1m' : 'Сброс <1м';
        }
        const days = Math.floor(totalMins / (24 * 60));
        const hours = Math.floor((totalMins % (24 * 60)) / 60);
        const mins = totalMins % 60;
        const uD = lang === 'en' ? 'd' : 'д';
        const uH = lang === 'en' ? 'h' : 'ч';
        const uM = lang === 'en' ? 'm' : 'м';
        let dur = '';
        if (days > 0) {
            dur = hours > 0 ? \`\${days}\${uD} \${hours}\${uH}\` : \`\${days}\${uD}\`;
        } else if (hours > 0) {
            dur = mins > 0 ? \`\${hours}\${uH} \${mins}\${uM}\` : \`\${hours}\${uH}\`;
        } else {
            dur = \`\${mins}\${uM}\`;
        }
        return lang === 'en' ? \`Resets in \${dur}\` : \`Сброс через \${dur}\`;`,
		"formatResetText",
	);

	// 4. Tooltip labels
	const replacements = [
		[
			`pctSpan.textContent = \`\${data.usagePercent.toFixed(1)}% \${isEn ? 'used' : '已用'}\`;`,
			`pctSpan.textContent = \`\${data.usagePercent.toFixed(1)}% \${isEn ? 'used' : 'занято'}\`;`,
		],
		[
			`isEn ? 'Context Used' : '当前上下文占用',`,
			`isEn ? 'Context Used' : 'Занято контекста',`,
		],
		[
			`isEn ? 'Remaining Capacity' : '剩余可用容量',`,
			`isEn ? 'Remaining Capacity' : 'Осталось места',`,
		],
		[
			`const avgLabel = isEn ? 'avg' : '均值';`,
			`const avgLabel = isEn ? 'avg' : 'ср.';`,
		],
		[
			`isEn ? 'Generation Speed' : '输出生成速度',`,
			`isEn ? 'Generation Speed' : 'Скорость генерации',`,
		],
		[
			`isEn ? 'Prompt Cache Hit' : 'Prompt 缓存命中率',`,
			`isEn ? 'Prompt Cache Hit' : 'Попадание в кэш',`,
		],
		[
			`bdLeft.textContent = \`\${isEn ? 'Cache' : '缓存'}: \${formatTokenValue(data.cacheReadTokens)} · \${isEn ? 'Input' : '新入'}: \${formatTokenValue(data.inputTokens)}\`;`,
			`bdLeft.textContent = \`\${isEn ? 'Cache' : 'Кэш'}: \${formatTokenValue(data.cacheReadTokens)} · \${isEn ? 'Input' : 'Новые'}: \${formatTokenValue(data.inputTokens)}\`;`,
		],
		[
			`bdRight.textContent = \`\${isEn ? 'Output' : '输出'}: \${formatTokenValue(data.outputTokens)}\`;`,
			`bdRight.textContent = \`\${isEn ? 'Output' : 'Вывод'}: \${formatTokenValue(data.outputTokens)}\`;`,
		],
		[
			`deltaLeft.textContent = isEn ? 'Estimated Delta' : '实时估算增量';`,
			`deltaLeft.textContent = isEn ? 'Estimated Delta' : 'Оценка прироста';`,
		],
		[
			`warnRow.textContent = isEn ? 'Approaching auto-compaction threshold' : '接近自动压缩阈值，建议适时归档上下文';`,
			`warnRow.textContent = isEn ? 'Approaching auto-compaction threshold' : 'Близко к авто-сжатию — пора /compact';`,
		],
		[
			`compLeft.textContent = isEn ? 'Context Compacted' : '上下文已压缩';`,
			`compLeft.textContent = isEn ? 'Context Compacted' : 'Контекст сжат';`,
		],
		[
			`isEn ? '5h Remaining Quota' : '5小时剩余额度',`,
			`isEn ? '5h Remaining Quota' : 'Квота на 5ч',`,
		],
		[
			`const switchHint = isEn ? 'Click to switch: 中文' : '点击切换: English';`,
			`const switchHint = isEn ? 'Click to switch: Русский' : 'Клик: переключить на English';`,
		],
		[
			`stepsSpan.textContent = \`\${isEn ? 'Steps' : '步数'}: \${data.stepCount || 0}\`;`,
			`stepsSpan.textContent = \`\${isEn ? 'Steps' : 'Шагов'}: \${data.stepCount || 0}\`;`,
		],
	];

	for (const [target, replacement] of replacements) {
		out = replaceExact(out, target, replacement, target.slice(0, 40));
	}

	return { changed: true, content: out };
}

function ensureUnpackedPreloadHook(payloadRaw) {
	const preloadPath = getUnpackedPreloadPath();
	if (!preloadPath) return { status: "no-unpacked-preload" };

	let current = fs.readFileSync(preloadPath, "utf8");
	const payloadSha = crypto.createHash("sha256").update(payloadRaw, "utf8").digest("hex");
	const expectedTag = `/* AGY_PAYLOAD_SHA256:${payloadSha} */`;

	const idxStart = current.indexOf(CAPSULE_START);
	const idxEnd = idxStart !== -1 ? current.indexOf(CAPSULE_END, idxStart) : -1;

	if (idxStart !== -1 && idxEnd !== -1 && current.includes(expectedTag)) {
		return { status: "already-hooked", preloadPath, payloadSha };
	}

	const bakPath = `${preloadPath}.pulse.bak`;
	if (!fs.existsSync(bakPath)) {
		fs.copyFileSync(preloadPath, bakPath);
	}

	if (idxStart !== -1 && idxEnd !== -1) {
		current = current.slice(0, idxStart).trimEnd() + current.slice(idxEnd + CAPSULE_END.length);
	}

	const snippet =
		`\n${CAPSULE_START}\n(function() {\n` +
		`    try {\n` +
		`        const wf = (typeof electron_1 !== 'undefined' && electron_1.webFrame) ? electron_1.webFrame : require('electron').webFrame;\n` +
		`        /* AGY_HOT_LOADER_V14 */\n` +
		`        ${expectedTag}\n` +
		`        let payload = ${JSON.stringify(payloadRaw)};\n` +
		`        try {\n` +
		`            const fsMod = require('fs');\n` +
		`            const pathMod = require('path');\n` +
		`            const osMod = require('os');\n` +
		`            const hotPath = pathMod.join(osMod.homedir(), '.gemini', 'tools', 'context-capsule-payload.js');\n` +
		`            if (fsMod.existsSync(hotPath)) {\n` +
		`                const hotRaw = fsMod.readFileSync(hotPath, 'utf8');\n` +
		`                if (hotRaw && hotRaw.length > 500) payload = hotRaw;\n` +
		`            }\n` +
		`        } catch (e) {}\n` +
		`        const inject = () => {\n` +
		`            try { if (wf && wf.executeJavaScript) void Promise.resolve(wf.executeJavaScript(payload)).catch(() => {}); } catch (e) {}\n` +
		`        };\n` +
		`        if (document.readyState === 'loading') {\n` +
		`            document.addEventListener('DOMContentLoaded', inject);\n` +
		`        } else {\n` +
		`            inject();\n` +
		`        }\n` +
		`        window.addEventListener('load', inject);\n` +
		`        setTimeout(inject, 600);\n` +
		`        setTimeout(inject, 2000);\n` +
		`    } catch (e) {}\n` +
		`})();\n${CAPSULE_END}\n`;

	atomicWrite(preloadPath, current + snippet);
	return { status: "hooked", preloadPath, payloadSha };
}

function main() {
	const isHook = process.argv.includes("--hook");
	const payloadPath = path.join(getToolsDir(), "context-capsule-payload.js");

	if (!fs.existsSync(payloadPath)) {
		if (isHook) {
			process.stdout.write("{}\n");
			return;
		}
		console.error(`Payload not found: ${payloadPath}`);
		process.exitCode = 1;
		return;
	}

	const raw = fs.readFileSync(payloadPath, "utf8");
	const res = applyRussianPatchToPayload(raw);
	if (res.changed) {
		const bak = `${payloadPath}.orig.bak`;
		if (!fs.existsSync(bak)) {
			fs.copyFileSync(payloadPath, bak);
		}
		atomicWrite(payloadPath, res.content);
	}

	const preloadRes = ensureUnpackedPreloadHook(res.content);

	if (isHook) {
		process.stdout.write("{}\n");
	} else {
		console.log(
			JSON.stringify(
				{
					payloadPath,
					payloadPatched: res.changed,
					preload: preloadRes,
				},
				null,
				2,
			),
		);
	}
}

try {
	main();
} catch (err) {
	if (process.argv.includes("--hook")) {
		process.stdout.write("{}\n");
	} else {
		console.error(err?.message || err);
		process.exitCode = 1;
	}
}
