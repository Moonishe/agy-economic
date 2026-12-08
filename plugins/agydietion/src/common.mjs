import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export function resolvePluginDataDir(overrideDir) {
	const raw = (overrideDir || process.env.PLUGIN_DATA || process.env.AGYDIETION_DATA_DIR || "").trim();
	if (raw) return path.resolve(raw);
	return path.join(os.homedir(), ".gemini", "antigravity", "plugin_data", "agydietion");
}

export function sanitizeId(raw, fallback = "default") {
	if (typeof raw !== "string") return fallback;
	const trimmed = raw.trim();
	if (!trimmed) return fallback;
	const cleaned = trimmed.toLowerCase().replace(/[^a-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "");
	if (!cleaned) {
		return `${fallback}_${crypto.createHash("sha256").update(raw).digest("hex").slice(0, 10)}`;
	}
	// Preserve already-canonical IDs directly; append short hash whenever normalization changed the input or length > 80
	if (cleaned === trimmed && cleaned.length <= 80) return cleaned;
	const hash = crypto.createHash("sha256").update(raw).digest("hex").slice(0, 10);
	return `${cleaned.slice(0, 64)}_${hash}`;
}

export function canonicalPath(dirPath) {
	if (typeof dirPath !== "string" || !dirPath.trim()) {
		throw new Error("Path is required");
	}
	const resolved = path.resolve(dirPath);
	try {
		return typeof fs.realpathSync.native === "function"
			? fs.realpathSync.native(resolved)
			: fs.realpathSync(resolved);
	} catch {
		return resolved;
	}
}

export function isInvokedDirectly(metaUrl) {
	if (!process.argv[1]) return false;
	const a = canonicalPath(fileURLToPath(metaUrl));
	const b = canonicalPath(process.argv[1]);
	return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

export function isUnsafeSnapshotRoot(dirPath) {
	const target = canonicalPath(dirPath);
	const parsed = path.parse(target);
	if (target === parsed.root) return `refusing filesystem root: ${target}`;

	const norm = (p) => (process.platform === "win32" ? p.toLowerCase().replace(/[\\\/]+$/, "") : p.replace(/\/+$/, ""));
	const normTarget = norm(target);

	const blocked = new Set();
	for (const cand of [os.homedir(), os.tmpdir()]) {
		try {
			blocked.add(norm(canonicalPath(cand)));
		} catch {
			blocked.add(norm(path.resolve(cand)));
		}
	}
	if (process.platform === "win32") {
		const sysDrive = process.env.SystemDrive || "C:";
		for (const sysDir of [
			process.env.SystemRoot || `${sysDrive}\\Windows`,
			`${sysDrive}\\Users`,
			process.env.ProgramFiles || `${sysDrive}\\Program Files`,
			process.env["ProgramFiles(x86)"] || `${sysDrive}\\Program Files (x86)`,
		]) {
			if (sysDir) blocked.add(norm(path.resolve(sysDir)));
		}
	}

	if (blocked.has(normTarget)) {
		return `refusing protected root directory: ${target}`;
	}
	return null;
}

export function hashKey(text, length = 16) {
	return crypto.createHash("sha256").update(String(text)).digest("hex").slice(0, length);
}

/**
 * String-aware JSONC parser (strips UTF-8 BOM, // and /* *\/ comments outside strings, and trailing commas).
 */
export function parseJsonc(rawText) {
	const text = String(rawText).replace(/^\uFEFF/, "");
	let out = "";
	let inStr = false;
	let escaped = false;
	for (let i = 0; i < text.length; i += 1) {
		const ch = text[i];
		const next = text[i + 1];
		if (inStr) {
			out += ch;
			if (escaped) {
				escaped = false;
			} else if (ch === "\\") {
				escaped = true;
			} else if (ch === '"') {
				inStr = false;
			}
			continue;
		}
		if (ch === '"') {
			inStr = true;
			out += ch;
			continue;
		}
		if (ch === "/" && next === "/") {
			i += 1;
			while (i + 1 < text.length && text[i + 1] !== "\n") i += 1;
			continue;
		}
		if (ch === "/" && next === "*") {
			i += 1;
			while (i + 1 < text.length && !(text[i + 1] === "*" && text[i + 2] === "/")) i += 1;
			i += 2;
			continue;
		}
		out += ch;
	}
	// Strip trailing commas outside strings
	let clean = "";
	inStr = false;
	escaped = false;
	for (let i = 0; i < out.length; i += 1) {
		const ch = out[i];
		if (inStr) {
			clean += ch;
			if (escaped) escaped = false;
			else if (ch === "\\") escaped = true;
			else if (ch === '"') inStr = false;
			continue;
		}
		if (ch === '"') {
			inStr = true;
			clean += ch;
			continue;
		}
		if (ch === ",") {
			let j = i + 1;
			while (j < out.length && /\s/.test(out[j])) j += 1;
			if (out[j] === "}" || out[j] === "]") continue;
		}
		clean += ch;
	}
	return JSON.parse(clean);
}

export function readJsonSafe(filePath, fallback = null) {
	try {
		if (!fs.existsSync(filePath)) return fallback;
		const raw = fs.readFileSync(filePath, "utf8").trim();
		if (!raw) return fallback;
		return JSON.parse(raw);
	} catch {
		return fallback;
	}
}

export function sleepSync(ms) {
	const clamped = Math.max(1, Math.min(250, ms));
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, clamped);
}

export function writeTextAtomic(filePath, text) {
	const dir = path.dirname(filePath);
	fs.mkdirSync(dir, { recursive: true });
	const tmp = `${filePath}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
	try {
		fs.writeFileSync(tmp, text, "utf8");
		let lastErr = null;
		for (let attempt = 0; attempt < 6; attempt += 1) {
			try {
				fs.renameSync(tmp, filePath);
				return;
			} catch (err) {
				lastErr = err;
				if (!["EPERM", "EBUSY", "EACCES"].includes(err?.code)) throw err;
				sleepSync(15 * (attempt + 1));
			}
		}
		throw lastErr;
	} catch (err) {
		try {
			fs.unlinkSync(tmp);
		} catch {
			// Ignore cleanup failure
		}
		throw err;
	}
}

export function writeJsonAtomic(filePath, data) {
	writeTextAtomic(filePath, `${JSON.stringify(data, null, 2)}\n`);
}

function isPidAlive(pid) {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return err?.code === "EPERM";
	}
}

/**
 * Cross-process lock using atomic mkdirSync, ownership token, live-PID preservation,
 * and TOCTOU-free atomic rename for stale-lock reclamation.
 */
export function withLockSync(lockDir, fn, { timeoutMs = 10_000, staleMs = 60_000 } = {}) {
	fs.mkdirSync(path.dirname(lockDir), { recursive: true });
	const ownerFile = path.join(lockDir, "owner.json");
	const token = crypto.randomBytes(8).toString("hex");
	const deadline = Date.now() + Math.max(50, timeoutMs);
	let acquired = false;

	while (!acquired) {
		try {
			fs.mkdirSync(lockDir);
			acquired = true;
			try {
				fs.writeFileSync(
					ownerFile,
					JSON.stringify({ pid: process.pid, token, createdAt: Date.now() }),
					"utf8",
				);
			} catch {
				// Best-effort owner metadata
			}
		} catch (err) {
			if (err?.code !== "EEXIST") throw err;
			let shouldSleep = true;
			try {
				const stat = fs.statSync(lockDir);
				const age = Date.now() - stat.mtimeMs;
				const owner = readJsonSafe(ownerFile, null);
				const ownerAlive = owner && isPidAlive(owner.pid);
				const deadOwner = owner && age > 3_000 && !ownerAlive;
				const expiredAbandoned = !ownerAlive && age > staleMs;
				if (deadOwner || expiredAbandoned) {
					// Atomically claim the stale directory before deleting so concurrent waiters cannot delete a new live lock
					const staleTmp = `${lockDir}.stale-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
					try {
						fs.renameSync(lockDir, staleTmp);
						fs.rmSync(staleTmp, { recursive: true, force: true });
						shouldSleep = false;
					} catch {
						// Another waiter claimed it or directory is locked; fall through to deadline + sleep
					}
				}
			} catch (statErr) {
				if (statErr?.code === "ENOENT") shouldSleep = false;
			}
			if (Date.now() >= deadline) {
				throw new Error(`Timed out acquiring lock: ${lockDir}`);
			}
			if (shouldSleep) {
				sleepSync(20 + Math.floor(Math.random() * 25));
			}
		}
	}

	try {
		return fn();
	} finally {
		try {
			const current = readJsonSafe(ownerFile, null);
			if (!current || current.token === token) {
				fs.rmSync(lockDir, { recursive: true, force: true });
			}
		} catch {
			// Best-effort cleanup
		}
	}
}

export function readTailText(filePath, maxBytes = 131072) {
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

export function estTokens(bytes) {
	return Math.ceil(Math.max(0, bytes) / 3.5);
}
