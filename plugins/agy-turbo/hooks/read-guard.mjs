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
		let firstChunk = true;

		while (true) {
			const bytesRead = fs.readSync(fd, buf, 0, buf.length, null);
			if (bytesRead <= 0) break;
			if (firstChunk) {
				firstChunk = false;
				const probeLen = Math.min(bytesRead, 4096);
				if (buf.subarray(0, probeLen).includes(0)) return 0;
			}
			let idx = -1;
			while ((idx = buf.indexOf(10, idx + 1)) !== -1 && idx < bytesRead) {
				newlines += 1;
				if (newlines >= triggerLines) return capLines;
			}
		}

		if (stat.size > denseBytes && newlines >= 4) {
			const scaled = Math.floor((newlines + 1) * (minBytes / stat.size));
			return Math.max(10, Math.min(capLines, scaled));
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
		const tc = payload?.toolCall;
		if (!tc || typeof tc !== "object" || tc.name !== "read_file") {
			process.stdout.write(ALLOW_JSON);
			return;
		}
		const args = tc.args;
		if (!args || typeof args !== "object" || Array.isArray(args)) {
			process.stdout.write(ALLOW_JSON);
			return;
		}
		const filepath = resolveTargetPath(args.Path, payload.cwd, payload.workspacePaths);
		if (!filepath) {
			process.stdout.write(ALLOW_JSON);
			return;
		}

		if (isSet(args.ByteOffset)) {
			process.stdout.write(ALLOW_JSON);
			return;
		}
		if (isSet(args.StartLine) || isSet(args.EndLine)) {
			const s = Math.max(1, Number.parseInt(String(args.StartLine ?? 1), 10) || 1);
			const e = Number.parseInt(String(args.EndLine ?? 0), 10) || 0;
			const maxRange = envInt("READ_GUARD_MAX_RANGE", 450, 100);
			if (e > 0 && e - s >= maxRange) {
				const base = path.basename(filepath).toLowerCase();
				const ext = path.extname(base);
				if (!EXEMPT_BASENAMES.has(base) && !EXEMPT_EXTS.has(ext)) {
					process.stdout.write(
						`${JSON.stringify({ decision: "allow", overwrite: { StartLine: s, EndLine: s + 299 } })}\n`,
					);
					return;
				}
			}
			process.stdout.write(ALLOW_JSON);
			return;
		}

		const capLines = envInt("READ_GUARD_CAP_LINES", 250, 50);
		const triggerLines = envInt("READ_GUARD_TRIGGER_LINES", 310, capLines + 1);
		const minBytes = envInt("READ_GUARD_MIN_BYTES", 12288, 1024);
		const denseBytes = envInt("READ_GUARD_DENSE_BYTES", 32768, minBytes);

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
