import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ALLOW_JSON = '{"decision":"allow"}\n';

const EXEMPT_BASENAMES = new Set([
	"skill.md",
	"gemini.md",
	"agents.md",
	"agents.local.md",
	"claude.md",
]);

const EXEMPT_EXTS = new Set([
	".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".ico", ".tif", ".tiff",
	".pdf", ".mp4", ".mov", ".avi", ".mkv", ".webm", ".mp3", ".wav", ".flac", ".ogg",
	".zip", ".tar", ".gz", ".bz2", ".xz", ".7z", ".rar",
	".exe", ".dll", ".so", ".dylib", ".pdb", ".pyc", ".wasm", ".bin", ".dat",
	".sqlite", ".db", ".docx", ".xlsx", ".pptx", ".woff", ".woff2", ".ttf", ".otf",
]);

function envInt(name, fallback, minimum = 1) {
	const raw = process.env[name];
	if (!raw) return fallback;
	const parsed = Number.parseInt(raw.trim(), 10);
	return Number.isFinite(parsed) && parsed >= minimum ? parsed : fallback;
}

function isDisabled() {
	const v = (process.env.READ_GUARD_DISABLED || "").trim().toLowerCase();
	return v === "1" || v === "true" || v === "yes" || v === "on";
}

function isSet(val) {
	if (val === null || val === undefined || val === false) return false;
	if (typeof val === "number") return val > 0;
	if (typeof val === "string") {
		const s = val.trim();
		if (!s) return false;
		const n = Number.parseInt(s, 10);
		return Number.isNaN(n) ? true : n > 0;
	}
	return true;
}

function resolveTargetPath(pathArg, cwd, workspacePaths) {
	if (typeof pathArg !== "string") return null;
	let p = pathArg.trim();
	if (!p) return null;
	if (/^file:\/\//i.test(p)) {
		try {
			p = fileURLToPath(p);
		} catch {
			return null;
		}
	} else if (p === "~" || p.startsWith("~/") || p.startsWith("~\\")) {
		p = path.join(os.homedir(), p.slice(1));
	}
	if (!path.isAbsolute(p)) {
		const base =
			(typeof cwd === "string" && cwd.trim()) ||
			(Array.isArray(workspacePaths) && typeof workspacePaths[0] === "string" && workspacePaths[0].trim()) ||
			"";
		if (base) p = path.join(base, p);
	}
	return path.normalize(p);
}

function countLinesUpTo(filepath, stopAtLines) {
	let stat;
	try {
		stat = fs.statSync(filepath);
	} catch {
		return { totalLines: 0, reachedLimit: false };
	}
	if (!stat.isFile() || stat.size <= 0) return { totalLines: 0, reachedLimit: false };

	let fd;
	try {
		fd = fs.openSync(filepath, "r");
		const buf = Buffer.allocUnsafe(65536);
		let newlines = 0;
		let totalBytes = 0;
		let lastByte = 0;
		let firstChunk = true;
		const maxScanBytes = 2 * 1024 * 1024;

		while (totalBytes < maxScanBytes) {
			const bytesRead = fs.readSync(fd, buf, 0, buf.length, null);
			if (bytesRead <= 0) break;
			if (firstChunk) {
				firstChunk = false;
				const probeLen = Math.min(bytesRead, 4096);
				if (buf.subarray(0, probeLen).includes(0)) return { totalLines: 0, reachedLimit: false };
			}
			totalBytes += bytesRead;
			lastByte = buf[bytesRead - 1];
			const chunkView = buf.subarray(0, bytesRead);
			let idx = -1;
			while ((idx = chunkView.indexOf(10, idx + 1)) !== -1) {
				newlines += 1;
				if (stopAtLines > 0 && newlines >= stopAtLines) {
					return { totalLines: newlines, reachedLimit: true };
				}
			}
		}

		const totalLines = totalBytes === 0 ? 0 : lastByte === 10 ? newlines : newlines + 1;
		return { totalLines, reachedLimit: totalBytes >= maxScanBytes };
	} catch {
		return { totalLines: 0, reachedLimit: false };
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

function isSpillFile(filepath) {
	const norm = filepath.replace(/\\/g, "/").toLowerCase();
	if (/\/agy-turbo\/(?:out-[^/]+\.txt|cmd-[^/]+\.log)$/.test(norm)) return true;
	if (/\/\.system_generated\/steps\/[^/]+\/output\.txt$/.test(norm)) return true;
	return false;
}

function computeSpillEndLine(filepath, spillBytes, capLines = 250) {
	let stat;
	try {
		stat = fs.statSync(filepath);
	} catch {
		return 0;
	}
	if (!stat.isFile() || stat.size <= spillBytes) return 0;
	let fd;
	try {
		fd = fs.openSync(filepath, "r");
		const buf = Buffer.allocUnsafe(Math.min(spillBytes, 65536));
		let totalRead = 0;
		let newlines = 0;
		while (totalRead < spillBytes) {
			const toRead = Math.min(buf.length, spillBytes - totalRead);
			const bytesRead = fs.readSync(fd, buf, 0, toRead, null);
			if (bytesRead <= 0) break;
			const view = buf.subarray(0, bytesRead);
			if (totalRead === 0 && view.subarray(0, Math.min(bytesRead, 4096)).includes(0)) return 0;
			let idx = -1;
			while ((idx = view.indexOf(10, idx + 1)) !== -1) newlines += 1;
			totalRead += bytesRead;
		}
		return Math.min(capLines, Math.max(1, newlines));
	} catch {
		return 0;
	} finally {
		if (fd !== undefined) {
			try { fs.closeSync(fd); } catch {}
		}
	}
}

function computeCapEndLine(filepath, { capLines, triggerLines, minBytes, denseBytes }) {
	let stat;
	try {
		stat = fs.statSync(filepath);
	} catch {
		return 0;
	}
	if (!stat.isFile() || stat.size <= minBytes) return 0;

	const base = path.basename(filepath).toLowerCase();
	if (EXEMPT_BASENAMES.has(base)) return 0;
	const ext = path.extname(base);
	if (EXEMPT_EXTS.has(ext)) return 0;

	let fd;
	try {
		fd = fs.openSync(filepath, "r");
		const buf = Buffer.allocUnsafe(65536);
		let newlines = 0;
		let totalBytes = 0;
		let lastByte = 0;
		let firstChunk = true;
		const maxScanBytes = 2 * 1024 * 1024;

		while (totalBytes < maxScanBytes) {
			const bytesRead = fs.readSync(fd, buf, 0, buf.length, null);
			if (bytesRead <= 0) break;
			if (firstChunk) {
				firstChunk = false;
				const probeLen = Math.min(bytesRead, 4096);
				if (buf.subarray(0, probeLen).includes(0)) return 0;
			}
			totalBytes += bytesRead;
			lastByte = buf[bytesRead - 1];
			const chunkView = buf.subarray(0, bytesRead);
			let idx = -1;
			while ((idx = chunkView.indexOf(10, idx + 1)) !== -1) {
				newlines += 1;
				if (newlines >= triggerLines) return capLines;
			}
		}

		if (totalBytes >= maxScanBytes) return capLines;
		const totalLines = totalBytes === 0 ? 0 : lastByte === 10 ? newlines : newlines + 1;
		if (totalLines >= triggerLines) return capLines;

		if (stat.size > denseBytes) {
			const scaled = Math.floor(totalLines * (minBytes / stat.size));
			return Math.max(1, Math.min(capLines, scaled));
		}
		return 0;
	} catch {
		return 0;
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

async function main() {
	if (isDisabled()) {
		process.stdout.write(ALLOW_JSON);
		return;
	}
	try {
		const chunks = [];
		for await (const chunk of process.stdin) {
			chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
		}
		const raw = Buffer.concat(chunks).toString("utf8").trim();
		if (!raw) {
			process.stdout.write(ALLOW_JSON);
			return;
		}
		const payload = JSON.parse(raw);
		const toolName = payload?.toolCall?.name || payload?.tool_name || "";
		if (toolName !== "read_file") {
			process.stdout.write(ALLOW_JSON);
			return;
		}
		const args = payload?.toolCall?.args || payload?.tool_input;
		if (!args || typeof args !== "object" || Array.isArray(args)) {
			process.stdout.write(ALLOW_JSON);
			return;
		}
		const filepath = resolveTargetPath(args.Path, payload.cwd, payload.workspacePaths);
		if (!filepath) {
			process.stdout.write(ALLOW_JSON);
			return;
		}

		if (isSet(args.StartLine) || isSet(args.EndLine)) {
			const s = Math.max(1, Number.parseInt(String(args.StartLine ?? 1), 10) || 1);
			const e = Number.parseInt(String(args.EndLine ?? 0), 10) || 0;
			const maxRange = envInt("READ_GUARD_MAX_RANGE", 400, 100);
			const base = path.basename(filepath).toLowerCase();
			const ext = path.extname(base);
			const isExempt = EXEMPT_BASENAMES.has(base) || EXEMPT_EXTS.has(ext);
			if (!isExempt) {
				if (e > 0 && e - s + 1 > maxRange) {
					const cappedWideEnd = Math.min(s + 299, s + maxRange - 1);
					process.stdout.write(
						`${JSON.stringify({ decision: "allow", overwrite: { StartLine: s, EndLine: cappedWideEnd } })}\n`,
					);
					return;
				}
				if (e <= 0 && isSet(args.StartLine)) {
					const { totalLines, reachedLimit } = countLinesUpTo(filepath, s + maxRange);
					if (reachedLimit || totalLines - s + 1 >= maxRange) {
						const cappedEnd = reachedLimit ? s + maxRange - 1 : Math.min(totalLines, s + maxRange - 1);
						process.stdout.write(
							`${JSON.stringify({ decision: "allow", overwrite: { StartLine: s, EndLine: cappedEnd } })}\n`,
						);
						return;
					}
				}
			}
			process.stdout.write(ALLOW_JSON);
			return;
		}

		const capLines = envInt("READ_GUARD_CAP_LINES", 250, 50);
		const triggerLines = envInt("READ_GUARD_TRIGGER_LINES", 310, capLines + 1);
		const minBytes = envInt("READ_GUARD_MIN_BYTES", 12288, 1024);
		const denseBytes = envInt("READ_GUARD_DENSE_BYTES", 32768, minBytes);
		const spillBytes = envInt("READ_GUARD_SPILL_BYTES", 12288, 1024);

		if (isSpillFile(filepath)) {
			const spillEnd = computeSpillEndLine(filepath, spillBytes, capLines);
			if (spillEnd > 0) {
				process.stdout.write(
					`${JSON.stringify({ decision: "allow", overwrite: { StartLine: 1, EndLine: spillEnd } })}\n`,
				);
				return;
			}
		}

		const endLine = computeCapEndLine(filepath, { capLines, triggerLines, minBytes, denseBytes });
		if (endLine > 0) {
			process.stdout.write(
				`${JSON.stringify({ decision: "allow", overwrite: { StartLine: 1, EndLine: endLine } })}\n`,
			);
		} else {
			process.stdout.write(ALLOW_JSON);
		}
	} catch {
		process.stdout.write(ALLOW_JSON);
	}
}

await main();
