const SHADOW_MODEL_RE = /(?:imagen|image[-_]?gen|whisper|tts|embedding|summarizer)/i;

export function isShadowModel(model) {
	if (typeof model !== "string") return false;
	const m = model.trim();
	return Boolean(m && SHADOW_MODEL_RE.test(m));
}

export function getModelContextLimit(model) {
	const m = typeof model === "string" ? model.toLowerCase() : "";
	if (!m) return 256_000;
	if (/gpt[-_]?oss|120b/.test(m)) return 80_000;
	if (/\b1m\b|1048576|1000000/.test(m)) return 1_000_000;
	if (/gemini[-_\s]?4|hydrogen|neon|carbon/.test(m)) return 512_000;
	return 256_000;
}
