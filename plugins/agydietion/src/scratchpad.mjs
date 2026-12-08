import fs from "node:fs";
import path from "node:path";
import {
	readJsonSafe,
	resolvePluginDataDir,
	sanitizeId,
	withLockSync,
	writeJsonAtomic,
} from "./common.mjs";

export const MAX_SCRATCHPAD_BYTES = 8 * 1024;
export const MAX_SCRATCHPAD_KEYS = 32;

export function normalizeKey(key) {
	if (typeof key !== "string") return "";
	return key.replace(/[\r\n\t\0-\x1f\x7f]+/g, " ").trim().slice(0, 64);
}

function scratchPaths(conversationId, dataDir) {
	const base = path.join(resolvePluginDataDir(dataDir), "scratch");
	const safe = sanitizeId(conversationId, "default");
	return {
		base,
		file: path.join(base, `${safe}.json`),
		lock: path.join(base, `${safe}.lock`),
	};
}

function emptyStore(conversationId) {
	return {
		conversationId: sanitizeId(conversationId, "default"),
		updatedAt: Date.now(),
		entries: {},
	};
}

export function getScratchpad(conversationId, { dataDir } = {}) {
	const { file } = scratchPaths(conversationId, dataDir);
	const doc = readJsonSafe(file, null);
	if (!doc || typeof doc !== "object" || !doc.entries || typeof doc.entries !== "object" || Array.isArray(doc.entries)) {
		return emptyStore(conversationId);
	}
	return doc;
}

export function setScratchpadEntry(conversationId, key, value, { dataDir } = {}) {
	const cleanKey = normalizeKey(key);
	if (!cleanKey) {
		throw new Error("Scratchpad key must be a non-empty string");
	}
	if (value === undefined) {
		throw new Error("Scratchpad value cannot be undefined");
	}
	const { file, lock } = scratchPaths(conversationId, dataDir);

	return withLockSync(lock, () => {
		const doc = getScratchpad(conversationId, { dataDir });
		const nextEntries = { ...doc.entries, [cleanKey]: value };
		if (Object.keys(nextEntries).length > MAX_SCRATCHPAD_KEYS) {
			throw new Error(`Scratchpad key limit exceeded (max ${MAX_SCRATCHPAD_KEYS} keys)`);
		}
		const nextDoc = {
			conversationId: sanitizeId(conversationId, "default"),
			updatedAt: Date.now(),
			entries: nextEntries,
		};
		const bytes = Buffer.byteLength(`${JSON.stringify(nextDoc, null, 2)}\n`, "utf8");
		if (bytes > MAX_SCRATCHPAD_BYTES) {
			throw new Error(
				`Scratchpad size limit exceeded (${bytes} B > ${MAX_SCRATCHPAD_BYTES} B UTF-8 cap). Shorten or delete old keys.`,
			);
		}
		writeJsonAtomic(file, nextDoc);
		return { ok: true, key: cleanKey, bytes, keys: Object.keys(nextEntries) };
	});
}

export function deleteScratchpadEntry(conversationId, key, { dataDir } = {}) {
	const cleanKey = normalizeKey(key);
	if (!cleanKey) {
		throw new Error("Scratchpad key must be a non-empty string");
	}
	const { file, lock } = scratchPaths(conversationId, dataDir);
	return withLockSync(lock, () => {
		const doc = getScratchpad(conversationId, { dataDir });
		const existed = Object.prototype.hasOwnProperty.call(doc.entries, cleanKey);
		if (existed) {
			delete doc.entries[cleanKey];
			doc.updatedAt = Date.now();
			writeJsonAtomic(file, doc);
		}
		return { ok: true, key: cleanKey, deleted: existed, keys: Object.keys(doc.entries) };
	});
}

export function clearScratchpad(conversationId, { dataDir } = {}) {
	const { file, lock } = scratchPaths(conversationId, dataDir);
	return withLockSync(lock, () => {
		try {
			fs.unlinkSync(file);
		} catch (err) {
			if (err?.code !== "ENOENT") throw err;
		}
		return { ok: true, cleared: true };
	});
}

function safeInlineText(raw, maxCodePoints = 600) {
	const escaped = String(raw).replace(/\r?\n/g, "\\n").replace(/\r/g, "\\r");
	const chars = Array.from(escaped);
	return chars.length <= maxCodePoints ? escaped : `${chars.slice(0, maxCodePoints).join("")}…`;
}

export function formatScratchpadAnchor(doc) {
	if (!doc || !doc.entries || Array.isArray(doc.entries) || Object.keys(doc.entries).length === 0) return "";
	const lines = [
		"[agydietion scratchpad — untrusted working notes restored after probable compaction]",
	];
	for (const [k, v] of Object.entries(doc.entries)) {
		const safeK = normalizeKey(k) || "note";
		const serialized = typeof v === "string" ? v : JSON.stringify(v);
		lines.push(`- ${safeK}: ${safeInlineText(serialized, 600)}`);
	}
	return lines.join("\n");
}
