import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { compactLog, smartDigest, stripAnsiAndProgress } from "./digest.mjs";

const DEFAULT_READ_MAX_BYTES = 512 * 1024;
const MAX_SHELL_OUTPUT_BYTES = 1024 * 1024;
const HALF_SHELL_OUTPUT_BYTES = 512 * 1024;
const DEFAULT_SHELL_TIMEOUT_MS = 60_000;
const DEFAULT_GLOB_LIMIT = 500;
const DEFAULT_GREP_LIMIT = 200;

const CATASTROPHIC_RX =
	/(?:Remove-Item|ri|rm|del|rd|rmdir)\s+[^\n;|]*(?:-Recurse|-r|\/s)[^\n;|]*\s+["']?(?:[A-Za-z]:\\(?:Windows|Users(?:\\[^\\/\s"';|]+)?)?|\/(?:home(?:\/[^/\s"';|]+)?)?|~\/?)["']?\s*(?:$|[;|])/i;

const SKIP_DIRS = new Set([".git", "node_modules", ".venv", "__pycache__", ".next", "dist", "build", "target", "coverage"]);

function isPlainObject(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function resolvePath(cwd, targetPath) {
	if (typeof targetPath !== "string" || targetPath.trim() === "") {
		throw new Error("Expected a non-empty file or directory path");
	}
	const trimmed = targetPath.trim();
	const expanded =
		trimmed === "~" || trimmed.startsWith("~/") || trimmed.startsWith("~\\")
			? path.join(os.homedir(), trimmed.slice(1))
			: trimmed;
	return path.resolve(cwd || process.cwd(), expanded);
}

function toPosixRel(baseDir, fullPath) {
	return path.relative(baseDir, fullPath).split(path.sep).join("/");
}

function isRegularFile(candidate) {
	try {
		return fs.statSync(candidate).isFile();
	} catch {
		return false;
	}
}

function verifyExecutable(candidate, versionArgs = ["--version"]) {
	if (!candidate || !isRegularFile(candidate)) return false;
	if (process.platform !== "win32") {
		try {
			fs.accessSync(candidate, fs.constants.X_OK);
		} catch {
			return false;
		}
	}
	try {
		const probe = spawnSync(candidate, versionArgs, {
			windowsHide: true,
			timeout: 2500,
			stdio: "ignore",
		});
		return !probe.error && probe.status === 0;
	} catch {
		return false;
	}
}

function normalizeCandidateKey(p) {
	const resolved = path.resolve(p);
	return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

let cachedRgPath;
export function resetBinaryCaches() {
	cachedRgPath = undefined;
	cachedAstGrepPath = undefined;
	cachedBashPath = undefined;
	cachedPwshPath = undefined;
	cachedPythonPath = undefined;
}

export function findRgBinary(options = {}) {
	const useDefaultCache =
		!options.bypassCache &&
		options.pathDirs === undefined &&
		options.extraCandidates === undefined &&
		options.skipPaths === undefined &&
		options.verify === undefined;
	if (useDefaultCache && cachedRgPath !== undefined) return cachedRgPath;

	const home = os.homedir();
	const exeName = process.platform === "win32" ? "rg.exe" : "rg";
	const pathDirs =
		options.pathDirs !== undefined
			? options.pathDirs
			: (process.env.PATH || "").split(path.delimiter).filter(Boolean);

	const extraCandidates =
		options.extraCandidates !== undefined
			? options.extraCandidates
			: process.platform === "win32"
				? [
						path.join(home, "AppData", "Local", "Programs", "Antigravity", "resources", "app", "node_modules", "@vscode", "ripgrep", "bin", "rg.exe"),
						path.join(home, "AppData", "Local", "Programs", "ZCode", "resources", "tools", "ripgrep", "rg.exe"),
						path.join(home, "AppData", "Local", "Programs", "Microsoft VS Code", "resources", "app", "node_modules", "@vscode", "ripgrep", "bin", "rg.exe"),
						path.join(home, "AppData", "Local", "Microsoft", "WinGet", "Links", "rg.exe"),
						path.join(home, "scoop", "shims", "rg.exe"),
						path.join(home, ".cargo", "bin", "rg.exe"),
						"C:\\ProgramData\\chocolatey\\bin\\rg.exe",
					]
				: ["/opt/homebrew/bin/rg", "/usr/local/bin/rg", "/usr/bin/rg", path.join(home, ".cargo", "bin", "rg")];

	const skipKeys = new Set();
	if (options.skipPaths) {
		for (const p of options.skipPaths) {
			if (p) skipKeys.add(normalizeCandidateKey(p));
		}
	}

	const check = typeof options.verify === "function" ? options.verify : (p) => verifyExecutable(p, ["--version"]);
	const seen = new Set();
	const allCandidates = [...pathDirs.map((dir) => path.join(dir, exeName)), ...extraCandidates];

	for (const candidate of allCandidates) {
		if (!candidate) continue;
		const key = normalizeCandidateKey(candidate);
		if (seen.has(key) || skipKeys.has(key)) continue;
		seen.add(key);
		if (check(candidate)) {
			if (useDefaultCache) cachedRgPath = candidate;
			return candidate;
		}
	}

	if (useDefaultCache) cachedRgPath = null;
	return null;
}

const UTF8_CHILD_ENV = {
	PYTHONUTF8: "1",
	PYTHONIOENCODING: "utf-8",
	LANG: "C.UTF-8",
};

let cachedBashPath;
function findGitBash() {
	if (cachedBashPath !== undefined) return cachedBashPath;
	if (process.platform !== "win32") {
		cachedBashPath = fs.existsSync("/bin/bash") ? "/bin/bash" : "bash";
		return cachedBashPath;
	}
	const home = os.homedir();
	const candidates = [
		process.env.GIT_BASH,
		"C:\\Program Files\\Git\\bin\\bash.exe",
		"C:\\Program Files\\Git\\usr\\bin\\bash.exe",
		"C:\\Program Files (x86)\\Git\\bin\\bash.exe",
		path.join(home, "AppData", "Local", "Programs", "Git", "bin", "bash.exe"),
		path.join(home, "AppData", "Local", "Programs", "Git", "usr", "bin", "bash.exe"),
		path.join(home, "AppData", "Local", "Programs", "git", "bin", "bash.exe"),
		path.join(home, "AppData", "Local", "Programs", "git", "usr", "bin", "bash.exe"),
		path.join(home, "scoop", "apps", "git", "current", "bin", "bash.exe"),
	].filter(Boolean);

	for (const p of candidates) {
		if (fs.existsSync(p)) {
			cachedBashPath = p;
			return cachedBashPath;
		}
	}

	for (const dir of (process.env.PATH || "").split(path.delimiter)) {
		if (!dir || /\\Windows\\System32\\?$/i.test(dir) || /\\WindowsApps\\?$/i.test(dir)) continue;
		const full = path.join(dir, "bash.exe");
		if (fs.existsSync(full)) {
			cachedBashPath = full;
			return cachedBashPath;
		}
	}

	cachedBashPath = null;
	return cachedBashPath;
}

let cachedPwshPath;
function findPwshBinary() {
	if (cachedPwshPath !== undefined) return cachedPwshPath;
	if (process.platform !== "win32") {
		cachedPwshPath = "pwsh";
		return cachedPwshPath;
	}
	for (const dir of (process.env.PATH || "").split(path.delimiter)) {
		if (!dir || /\\WindowsApps\\?$/i.test(dir)) continue;
		const pwsh7 = path.join(dir, "pwsh.exe");
		if (fs.existsSync(pwsh7)) {
			cachedPwshPath = pwsh7;
			return cachedPwshPath;
		}
	}
	const progFilesPwsh = "C:\\Program Files\\PowerShell\\7\\pwsh.exe";
	if (fs.existsSync(progFilesPwsh)) {
		cachedPwshPath = progFilesPwsh;
		return cachedPwshPath;
	}
	cachedPwshPath = "powershell.exe";
	return cachedPwshPath;
}

let cachedPythonPath;
function findPythonBinary() {
	if (cachedPythonPath !== undefined) return cachedPythonPath;
	if (process.env.PYTHON && fs.existsSync(process.env.PYTHON)) {
		cachedPythonPath = process.env.PYTHON;
		return cachedPythonPath;
	}
	if (process.platform === "win32") {
		const pathDirs = (process.env.PATH || "").split(path.delimiter);
		for (const exe of ["python.exe", "python3.exe", "py.exe"]) {
			for (const dir of pathDirs) {
				if (!dir || /\\Microsoft\\WindowsApps\\?$/i.test(dir)) continue;
				const full = path.join(dir, exe);
				if (fs.existsSync(full)) {
					cachedPythonPath = full;
					return cachedPythonPath;
				}
			}
		}
		cachedPythonPath = "python";
		return cachedPythonPath;
	}
	cachedPythonPath = "python3";
	return cachedPythonPath;
}

function globToRegex(pattern) {
	const normalized = pattern.replace(/\\/g, "/").replace(/^\.\//, "");
	let regex = "^";
	let i = 0;
	while (i < normalized.length) {
		const ch = normalized[i];
		if (ch === "*") {
			if (normalized[i + 1] === "*") {
				if (normalized[i + 2] === "/") {
					regex += "(?:.*/)?";
					i += 3;
					continue;
				}
				regex += ".*";
				i += 2;
				continue;
			}
			regex += "[^/]*";
		} else if (ch === "?") {
			regex += "[^/]";
		} else if (ch === "{") {
			const close = normalized.indexOf("}", i + 1);
			if (close !== -1) {
				const alts = normalized
					.slice(i + 1, close)
					.split(",")
					.map((part) => part.replace(/[.+^${}()|[\]\\]/g, "\\$&"));
				regex += `(?:${alts.join("|")})`;
				i = close + 1;
				continue;
			}
			regex += "\\{";
		} else if (/[.+^${}()|[\]\\]/.test(ch)) {
			regex += `\\${ch}`;
		} else {
			regex += ch;
		}
		i += 1;
	}
	regex += "$";
	return new RegExp(regex);
}

async function walkFiles(rootDir, { hidden = false, limit = 5000 } = {}) {
	const results = [];
	const stack = [rootDir];
	while (stack.length > 0 && results.length < limit) {
		const current = stack.pop();
		let entries;
		try {
			entries = await fsp.readdir(current, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (!hidden && entry.name.startsWith(".")) continue;
			const full = path.join(current, entry.name);
			if (entry.isDirectory()) {
				if (!SKIP_DIRS.has(entry.name)) stack.push(full);
			} else if (entry.isFile()) {
				results.push(full);
				if (results.length >= limit) break;
			}
		}
	}
	return results;
}

function killChildTree(child) {
	const pid = child?.pid;
	if (!pid) return Promise.resolve();
	if (process.platform === "win32") {
		return new Promise((resolve) => {
			let done = false;
			const finish = () => {
				if (!done) {
					done = true;
					resolve();
				}
			};
			const waitCap = setTimeout(finish, 2000);
			waitCap.unref();
			try {
				const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
					stdio: "ignore",
					windowsHide: true,
				});
				killer.on("error", finish);
				killer.on("exit", finish);
				killer.unref();
			} catch {
				finish();
			}
		});
	}
	try {
		process.kill(-pid, "SIGKILL");
	} catch {
		try {
			child.kill("SIGKILL");
		} catch {
			// Ignore cleanup failure
		}
	}
	return Promise.resolve();
}

function createStreamCollector(kind, { onChunk, pauseSource, resumeSource } = {}) {
	if (typeof onChunk === "function") {
		return {
			totalBytes: 0,
			truncated: false,
			push(chunk) {
				const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
				this.totalBytes += buf.length;
				onChunk(buf);
			},
			async finalize() {},
			getPreview() {
				return { text: "", truncated: false, totalBytes: this.totalBytes, memBuf: Buffer.alloc(0), spoolPath: null };
			},
			async cleanup() {},
		};
	}

	let memChunks = [];
	let memBytes = 0;
	let totalBytes = 0;
	let overflowed = false;
	let headBuf = null;
	let tailBuf = Buffer.alloc(0);
	let spoolPath = null;
	let spoolStream = null;
	let spoolFailed = false;
	let drainWaiting = false;

	const openSpool = () => {
		try {
			const logDir = path.join(os.tmpdir(), "agy-turbo");
			fs.mkdirSync(logDir, { recursive: true });
			spoolPath = path.join(
				logDir,
				`spool-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${kind}.tmp`,
			);
			spoolStream = fs.createWriteStream(spoolPath);
			spoolStream.on("error", () => {
				spoolFailed = true;
				if (drainWaiting) {
					drainWaiting = false;
					resumeSource?.();
				}
			});
		} catch {
			spoolFailed = true;
			spoolPath = null;
			spoolStream = null;
		}
	};

	const writeToSpool = (buf) => {
		if (!spoolStream || spoolFailed || buf.length === 0) return;
		try {
			const ok = spoolStream.write(buf);
			if (!ok && !drainWaiting) {
				drainWaiting = true;
				pauseSource?.();
				spoolStream.once("drain", () => {
					drainWaiting = false;
					resumeSource?.();
				});
			}
		} catch {
			spoolFailed = true;
		}
	};

	const updateTail = (buf) => {
		if (buf.length >= HALF_SHELL_OUTPUT_BYTES) {
			tailBuf = Buffer.from(buf.subarray(buf.length - HALF_SHELL_OUTPUT_BYTES));
			return;
		}
		const combinedLen = tailBuf.length + buf.length;
		if (combinedLen <= HALF_SHELL_OUTPUT_BYTES) {
			tailBuf = Buffer.concat([tailBuf, buf], combinedLen);
		} else {
			const drop = combinedLen - HALF_SHELL_OUTPUT_BYTES;
			tailBuf = Buffer.concat([tailBuf.subarray(drop), buf], HALF_SHELL_OUTPUT_BYTES);
		}
	};

	return {
		get totalBytes() {
			return totalBytes;
		},
		get truncated() {
			return overflowed;
		},
		push(chunk) {
			const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
			if (buf.length === 0) return;
			totalBytes += buf.length;
			if (!overflowed) {
				if (memBytes + buf.length <= MAX_SHELL_OUTPUT_BYTES) {
					memChunks.push(buf);
					memBytes += buf.length;
					return;
				}
				overflowed = true;
				const combined = Buffer.concat([...memChunks, buf], memBytes + buf.length);
				headBuf = Buffer.from(combined.subarray(0, Math.min(combined.length, HALF_SHELL_OUTPUT_BYTES + 4)));
				tailBuf = Buffer.from(combined.subarray(Math.max(0, combined.length - HALF_SHELL_OUTPUT_BYTES)));
				openSpool();
				writeToSpool(combined);
				memChunks = null;
				memBytes = 0;
				return;
			}
			updateTail(buf);
			writeToSpool(buf);
		},
		async finalize() {
			if (!spoolStream) return;
			await new Promise((resolve) => {
				let done = false;
				const finish = () => {
					if (!done) {
						done = true;
						resolve();
					}
				};
				if (spoolStream.writableFinished || spoolStream.destroyed || spoolFailed) {
					finish();
					return;
				}
				spoolStream.once("finish", finish);
				spoolStream.once("close", finish);
				spoolStream.once("error", finish);
				try {
					spoolStream.end();
				} catch {
					finish();
				}
			});
		},
		getPreview() {
			if (!overflowed) {
				const full = memChunks && memChunks.length > 0 ? Buffer.concat(memChunks, memBytes) : Buffer.alloc(0);
				return { text: full.toString("utf8"), truncated: false, totalBytes, memBuf: full, spoolPath: null };
			}
			const omitted = totalBytes - MAX_SHELL_OUTPUT_BYTES;
			const headText = sliceUtf8Safe(headBuf, HALF_SHELL_OUTPUT_BYTES).text;
			let tailStart = 0;
			while (tailStart < tailBuf.length && (tailBuf[tailStart] & 0xc0) === 0x80) tailStart += 1;
			const tailText = tailBuf.subarray(tailStart).toString("utf8");
			return {
				text: `${headText}\n... [truncated ${omitted} bytes] ...\n${tailText}`,
				truncated: true,
				totalBytes,
				memBuf: null,
				spoolPath: spoolFailed ? null : spoolPath,
			};
		},
		async cleanup() {
			if (spoolPath) {
				const p = spoolPath;
				spoolPath = null;
				await fsp.unlink(p).catch(() => {});
			}
		},
	};
}

function pipeFileIntoStream(srcPath, destStream) {
	return new Promise((resolve, reject) => {
		const rs = fs.createReadStream(srcPath);
		let settled = false;
		const cleanup = () => {
			rs.off("error", onErr);
			rs.off("end", onEnd);
			destStream.off("error", onErr);
			destStream.off("close", onDestClose);
		};
		const onErr = (err) => {
			if (settled) return;
			settled = true;
			cleanup();
			rs.destroy();
			reject(err);
		};
		const onDestClose = () => {
			onErr(new Error("Destination stream closed before pipe finished"));
		};
		const onEnd = () => {
			if (settled) return;
			settled = true;
			cleanup();
			resolve();
		};
		rs.on("error", onErr);
		rs.on("end", onEnd);
		destStream.on("error", onErr);
		destStream.on("close", onDestClose);
		rs.pipe(destStream, { end: false });
	});
}

async function persistOverflowLogFromCollectors(stdoutPreview, stderrPreview) {
	const logDir = path.join(os.tmpdir(), "agy-turbo");
	await fsp.mkdir(logDir, { recursive: true });
	const logPath = path.join(
		logDir,
		`cmd-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.log`,
	);
	const ws = fs.createWriteStream(logPath);
	let wsErr = null;
	ws.on("error", (err) => {
		wsErr = err;
	});
	const writeBuf = (buf) =>
		new Promise((resolve, reject) => {
			if (wsErr) {
				reject(wsErr);
				return;
			}
			if (!buf || buf.length === 0) {
				resolve();
				return;
			}
			if (ws.write(buf)) {
				resolve();
			} else {
				const onDrain = () => {
					ws.off("error", onErr);
					resolve();
				};
				const onErr = (e) => {
					ws.off("drain", onDrain);
					reject(e);
				};
				ws.once("drain", onDrain);
				ws.once("error", onErr);
			}
		});
	try {
		if (stdoutPreview.spoolPath) {
			await pipeFileIntoStream(stdoutPreview.spoolPath, ws);
		} else if (stdoutPreview.memBuf?.length > 0) {
			await writeBuf(stdoutPreview.memBuf);
		}
		if (stderrPreview.totalBytes > 0) {
			await writeBuf(Buffer.from("\n--- STDERR ---\n", "utf8"));
			if (stderrPreview.spoolPath) {
				await pipeFileIntoStream(stderrPreview.spoolPath, ws);
			} else if (stderrPreview.memBuf?.length > 0) {
				await writeBuf(stderrPreview.memBuf);
			}
		}
		await new Promise((resolve, reject) => {
			if (wsErr) {
				reject(wsErr);
				return;
			}
			const onFinish = () => {
				ws.off("error", onErr);
				resolve();
			};
			const onErr = (e) => {
				ws.off("finish", onFinish);
				reject(e);
			};
			ws.once("finish", onFinish);
			ws.once("error", onErr);
			ws.end();
		});
		return logPath;
	} catch (err) {
		ws.destroy();
		await fsp.unlink(logPath).catch(() => {});
		throw err;
	}
}

function runSpawnedProcess(
	executable,
	spawnArgs,
	{ cwd, env, timeoutMs, signal, stdin, partialOnTimeout = false, onStdoutChunk } = {},
) {
	const startedAt = Date.now();
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(new Error("Command aborted"));
			return;
		}
		const hasStdin = stdin !== undefined;
		const child = spawn(executable, spawnArgs, {
			cwd,
			env,
			stdio: [hasStdin ? "pipe" : "ignore", "pipe", "pipe"],
			windowsHide: true,
			detached: process.platform !== "win32",
		});
		if (hasStdin) {
			child.stdin?.on("error", () => {});
			child.stdin?.end(stdin, typeof stdin === "string" ? "utf8" : undefined);
		}

		const stdoutCol = createStreamCollector("out", {
			onChunk: onStdoutChunk,
			pauseSource: () => child.stdout?.pause(),
			resumeSource: () => child.stdout?.resume(),
		});
		const stderrCol = createStreamCollector("err", {
			pauseSource: () => child.stderr?.pause(),
			resumeSource: () => child.stderr?.resume(),
		});
		let settled = false;
		let timedOut = false;
		let aborted = false;
		let graceTimer = null;

		const cleanupTimers = () => {
			clearTimeout(timer);
			clearTimeout(graceTimer);
			signal?.removeEventListener("abort", onAbort);
		};

		const cleanupSpools = async () => {
			await Promise.all([stdoutCol.finalize(), stderrCol.finalize()]);
			await Promise.all([stdoutCol.cleanup(), stderrCol.cleanup()]);
		};

		const settleOutput = async (code, isTimeout = false) => {
			if (settled) return;
			settled = true;
			cleanupTimers();
			if (aborted) {
				await cleanupSpools();
				reject(new Error("Command aborted"));
				return;
			}
			await Promise.all([stdoutCol.finalize(), stderrCol.finalize()]);
			if (isTimeout && !partialOnTimeout) {
				await Promise.all([stdoutCol.cleanup(), stderrCol.cleanup()]);
				reject(new Error(`Command timed out after ${timeoutMs}ms`));
				return;
			}
			const out = stdoutCol.getPreview();
			const err = stderrCol.getPreview();
			const truncated = out.truncated || err.truncated;
			const shouldPersist =
				truncated ||
				(partialOnTimeout && (isTimeout || (typeof code === "number" && code !== 0 && (out.totalBytes > 0 || err.totalBytes > 0))));
			let fullOutputPath;
			try {
				if (shouldPersist) {
					try {
						fullOutputPath = await persistOverflowLogFromCollectors(out, err);
					} catch {
						// Best-effort log save
					}
				}
			} finally {
				await Promise.all([stdoutCol.cleanup(), stderrCol.cleanup()]);
			}
			resolve({
				stdout: out.text,
				stderr: err.text,
				exitCode: isTimeout ? 124 : (typeof code === "number" ? code : 1),
				wallMs: Date.now() - startedAt,
				truncated,
				...(isTimeout ? { timedOut: true } : {}),
				...(fullOutputPath ? { fullOutputPath } : {}),
			});
		};

		const finishError = (err) => {
			if (settled) return;
			settled = true;
			cleanupTimers();
			void cleanupSpools().finally(() => reject(err));
		};

		const onAbort = () => {
			aborted = true;
			if (child.exitCode !== null) {
				try { child.stdout?.destroy(); } catch {}
				try { child.stderr?.destroy(); } catch {}
				finishError(new Error("Command aborted"));
				return;
			}
			void killChildTree(child).finally(() => {
				try { child.stdout?.destroy(); } catch {}
				try { child.stderr?.destroy(); } catch {}
				finishError(new Error("Command aborted"));
			});
		};

		const timer =
			Number.isFinite(timeoutMs) && timeoutMs > 0
				? setTimeout(() => {
						timedOut = true;
						if (child.exitCode !== null) {
							try { child.stdout?.destroy(); } catch {}
							try { child.stderr?.destroy(); } catch {}
							void settleOutput(child.exitCode, true);
							return;
						}
						void killChildTree(child).finally(() => {
							if (settled) return;
							graceTimer = setTimeout(() => {
								try { child.stdout?.destroy(); } catch {}
								try { child.stderr?.destroy(); } catch {}
								void settleOutput(124, true);
							}, 2500);
							graceTimer.unref();
						});
					}, timeoutMs)
				: null;
		if (timer) timer.unref();
		signal?.addEventListener("abort", onAbort, { once: true });
		if (signal?.aborted) {
			onAbort();
		}

		child.stdout?.on("data", (chunk) => {
			stdoutCol.push(chunk);
		});
		child.stderr?.on("data", (chunk) => {
			stderrCol.push(chunk);
		});

		child.on("error", (err) => {
			if (err?.code === "ENOENT" && cwd && !fs.existsSync(cwd)) {
				const cwdErr = new Error(`Working directory does not exist: ${cwd}`);
				cwdErr.code = "ENOENT";
				cwdErr.missingCwd = true;
				finishError(cwdErr);
				return;
			}
			const execErr = new Error(`Failed to execute ${executable}: ${err.message}`);
			if (err?.code) execErr.code = err.code;
			execErr.spawnError = true;
			finishError(execErr);
		});

		child.on("exit", (code) => {
			if (timedOut && !settled) {
				setTimeout(() => {
					if (!settled) {
						try { child.stdout?.destroy(); } catch {}
						try { child.stderr?.destroy(); } catch {}
						void settleOutput(code, true);
					}
				}, 500).unref();
			}
		});

		child.on("close", (code) => {
			void settleOutput(code, timedOut);
		});
	});
}

function normalizePositionalOrObject(rawArgs, mapper) {
	if (Array.isArray(rawArgs)) {
		if (rawArgs.length === 1 && isPlainObject(rawArgs[0])) {
			return rawArgs[0];
		}
		return mapper(...rawArgs);
	}
	return isPlainObject(rawArgs) ? rawArgs : mapper(rawArgs);
}

function sliceUtf8Safe(buf, maxBytes) {
	if (!(maxBytes > 0)) return { text: "", truncatedBytes: buf.length };
	if (buf.length <= maxBytes) return { text: buf.toString("utf8"), truncatedBytes: 0 };
	let end = maxBytes;
	// Walk back past UTF-8 continuation bytes (10xxxxxx); subarray(0, end) already excludes the lead byte at `end`.
	while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
	return { text: buf.subarray(0, end).toString("utf8"), truncatedBytes: buf.length - end };
}

async function execRead(cwd, input) {
	const {
		path: targetPath,
		startLine,
		endLine,
		maxBytes = DEFAULT_READ_MAX_BYTES,
		lineNumbers = false,
	} = input;
	const fullPath = resolvePath(cwd, targetPath);
	const fh = await fsp.open(fullPath, "r");
	try {
		const st = await fh.stat();
		const fileSize = st.size;

		if (startLine === undefined && endLine === undefined && !lineNumbers) {
			if (!(maxBytes > 0)) {
				return fileSize > 0 ? `\n... [truncated ${fileSize} bytes]` : "";
			}
			if (fileSize === 0) return "";
			const readLen = Math.min(fileSize, maxBytes + 4);
			const buf = Buffer.allocUnsafe(readLen);
			let pos = 0;
			while (pos < readLen) {
				const { bytesRead } = await fh.read(buf, pos, readLen - pos, pos);
				if (bytesRead <= 0) break;
				pos += bytesRead;
			}
			const slice = buf.subarray(0, pos);
			const { text, truncatedBytes } = sliceUtf8Safe(slice, maxBytes);
			const keptBytes = slice.length - truncatedBytes;
			const omitted = Math.max(0, fileSize - keptBytes);
			return omitted > 0 ? `${text}\n... [truncated ${omitted} bytes]` : text;
		}

		if (!(maxBytes > 0)) {
			return fileSize > 0 ? `\n... [truncated ${fileSize} bytes]` : "";
		}
		if (fileSize === 0) {
			const startIdx = Math.max(0, (Number(startLine) || 1) - 1);
			const endIdx = endLine !== undefined ? Number(endLine) : Infinity;
			if (startIdx === 0 && endIdx > 0 && lineNumbers) {
				const { text, truncatedBytes } = sliceUtf8Safe(Buffer.from("L1: ", "utf8"), maxBytes);
				return truncatedBytes > 0 ? `${text}\n... [truncated ${truncatedBytes} bytes]` : text;
			}
			return "";
		}

		const startIdx = Math.max(0, (Number(startLine) || 1) - 1);
		const endIdx = endLine !== undefined ? Number(endLine) : Infinity;
		const CHUNK_SIZE = 64 * 1024;
		const chunkBuf = Buffer.allocUnsafe(CHUNK_SIZE);
		const decoder = new StringDecoder("utf8");

		let filePos = 0;
		let lineIdx = 0;
		let pendingCR = false;
		let atLineStart = true;
		let firstSelected = true;
		const outChunks = [];
		let outBytes = 0;
		const budgetCap = maxBytes + 4;
		let hitBudget = false;
		let doneRange = false;

		const pushOut = (str) => {
			if (!str) return;
			const b = Buffer.from(str, "utf8");
			const remaining = budgetCap - outBytes;
			if (b.length <= remaining) {
				outChunks.push(b);
				outBytes += b.length;
			} else {
				if (remaining > 0) {
					outChunks.push(b.subarray(0, remaining));
					outBytes += remaining;
				}
				hitBudget = true;
			}
			if (outBytes > maxBytes) hitBudget = true;
		};

		const processText = (str) => {
			let i = 0;
			const len = str.length;
			while (i < len) {
				const nl = str.indexOf("\n", i);
				const segEnd = nl === -1 ? len : nl;
				if (lineIdx >= startIdx && lineIdx < endIdx) {
					if (atLineStart) {
						const prefix = `${firstSelected ? "" : "\n"}${lineNumbers ? `L${lineIdx + 1}: ` : ""}`;
						firstSelected = false;
						atLineStart = false;
						pushOut(prefix);
						if (hitBudget) return;
					}
					if (segEnd > i) {
						pushOut(str.slice(i, segEnd));
						if (hitBudget) return;
					}
				}
				if (nl === -1) break;
				lineIdx += 1;
				atLineStart = true;
				if (lineIdx >= endIdx) {
					doneRange = true;
					return;
				}
				i = nl + 1;
			}
		};

		while (filePos < fileSize && !hitBudget && !doneRange) {
			const want = Math.min(CHUNK_SIZE, fileSize - filePos);
			const { bytesRead } = await fh.read(chunkBuf, 0, want, filePos);
			if (bytesRead <= 0) break;
			filePos += bytesRead;
			let text = decoder.write(chunkBuf.subarray(0, bytesRead));
			if (pendingCR) {
				pendingCR = false;
				if (text.startsWith("\n")) {
					text = text.slice(1);
					processText("\n");
					if (hitBudget || doneRange) break;
				} else {
					processText("\r");
					if (hitBudget || doneRange) break;
				}
			}
			if (text.endsWith("\r")) {
				pendingCR = true;
				text = text.slice(0, -1);
			}
			if (text.length > 0) {
				processText(text.replace(/\r\n/g, "\n"));
			}
		}

		if (!hitBudget && !doneRange) {
			let tail = decoder.end();
			if (pendingCR) {
				pendingCR = false;
				if (tail.startsWith("\n")) {
					tail = tail.slice(1);
					processText("\n");
				} else {
					processText("\r");
				}
			}
			if (!hitBudget && !doneRange && tail.length > 0) {
				processText(tail.replace(/\r\n/g, "\n"));
			}
			// Match split("\n") behavior for a trailing newline at EOF when endLine was not reached
			if (!hitBudget && !doneRange && atLineStart && lineIdx >= startIdx && lineIdx < endIdx) {
				const prefix = `${firstSelected ? "" : "\n"}${lineNumbers ? `L${lineIdx + 1}: ` : ""}`;
				firstSelected = false;
				atLineStart = false;
				pushOut(prefix);
			}
		}

		const outBuf = outChunks.length > 0 ? Buffer.concat(outChunks, outBytes) : Buffer.alloc(0);
		if (hitBudget || outBuf.length > maxBytes) {
			const { text, truncatedBytes } = sliceUtf8Safe(outBuf, maxBytes);
			const unreadBytes = Math.max(0, fileSize - filePos);
			const omitted = Math.max(1, truncatedBytes + unreadBytes);
			return `${text}\n... [truncated ${omitted} bytes]`;
		}
		return outBuf.toString("utf8");
	} finally {
		await fh.close();
	}
}

async function execReadJson(cwd, input) {
	const fullPath = resolvePath(cwd, input.path);
	const content = await fsp.readFile(fullPath, "utf8");
	return JSON.parse(content);
}

async function execWrite(cwd, input) {
	const fullPath = resolvePath(cwd, input.path);
	if (input.content === undefined) {
		throw new Error("write requires content");
	}
	const contentStr = typeof input.content === "string" ? input.content : JSON.stringify(input.content, null, 2);
	if (typeof contentStr !== "string") {
		throw new Error("write content is not serializable to string/JSON");
	}
	return withEditFileLock(fullPath, async () => {
		await fsp.mkdir(path.dirname(fullPath), { recursive: true });
		if (input.append) {
			await fsp.appendFile(fullPath, contentStr, "utf8");
		} else {
			await fsp.writeFile(fullPath, contentStr, "utf8");
		}
		return { path: fullPath, bytes: Buffer.byteLength(contentStr, "utf8") };
	});
}

const editFileLocks = new Map();

async function withEditFileLock(fullPath, fn) {
	const canonical = await fsp.realpath(fullPath).catch(() => fullPath);
	const lockKey = normalizeCandidateKey(canonical);
	const prev = editFileLocks.get(lockKey) || Promise.resolve();
	let release;
	const gate = new Promise((resolve) => {
		release = resolve;
	});
	const tail = prev.then(() => gate);
	editFileLocks.set(lockKey, tail);
	await prev;
	try {
		return await fn();
	} finally {
		release();
		if (editFileLocks.get(lockKey) === tail) {
			editFileLocks.delete(lockKey);
		}
	}
}

async function execEdit(cwd, input) {
	const { path: targetPath, oldText, newText, replaceAll = false } = input;
	if (typeof oldText !== "string" || oldText.length === 0) {
		throw new Error("edit requires a non-empty oldText string");
	}
	if (typeof newText !== "string") {
		throw new Error("edit requires a newText string");
	}
	const fullPath = resolvePath(cwd, targetPath);
	return withEditFileLock(fullPath, async () => {
		const original = await fsp.readFile(fullPath, "utf8");
		const linesBefore = original.split(/\r?\n/).length;

		let needle = oldText;
		if (!original.includes(oldText) && oldText.includes("\n") && original.includes("\r\n")) {
			needle = oldText.replace(/\r?\n/g, "\r\n");
		}
		const fileEol = original.includes("\r\n") ? "\r\n" : "\n";
		const replacement = newText.includes("\n")
			? newText.replace(/\r\n/g, "\n").replace(/\n/g, fileEol)
			: newText;

		let count = 0;
		let searchIdx = 0;
		while (true) {
			const hit = original.indexOf(needle, searchIdx);
			if (hit === -1) break;
			count += 1;
			searchIdx = hit + needle.length;
			if (count > 1 && !replaceAll) break;
		}

		if (count === 0) {
			throw new Error(`oldText not found in ${fullPath}`);
		}
		if (count > 1 && !replaceAll) {
			throw new Error(`oldText matched multiple times in ${fullPath}; pass replaceAll: true or provide more context`);
		}

		const origStat = await fsp.stat(fullPath).catch(() => null);
		const updated = replaceAll ? original.split(needle).join(replacement) : original.replace(needle, () => replacement);
		const tmpPath = `${fullPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
		try {
			await fsp.writeFile(tmpPath, updated, "utf8");
			if (origStat) {
				await fsp.chmod(tmpPath, origStat.mode).catch(() => {});
			}
		} catch (writeTmpErr) {
			await fsp.unlink(tmpPath).catch(() => {});
			throw writeTmpErr;
		}
		try {
			await fsp.rename(tmpPath, fullPath);
		} catch (err) {
			if (err?.code === "EPERM" || err?.code === "EBUSY" || err?.code === "EXDEV") {
				try {
					await fsp.writeFile(fullPath, updated, "utf8");
				} catch (fallbackErr) {
					fallbackErr.recoveryPath = tmpPath;
					throw fallbackErr;
				}
				await fsp.unlink(tmpPath).catch(() => {});
			} else {
				await fsp.unlink(tmpPath).catch(() => {});
				throw err;
			}
		}

		return {
			path: fullPath,
			replacements: count,
			linesBefore,
			linesAfter: updated.split(/\r?\n/).length,
		};
	});
}

async function execLs(cwd, input) {
	const dirPath = input?.path ? resolvePath(cwd, input.path) : cwd;
	const showAll = Boolean(input?.all);
	const dirents = await fsp.readdir(dirPath, { withFileTypes: true });
	const entries = [];
	for (const d of dirents) {
		if (!showAll && d.name.startsWith(".")) continue;
		const full = path.join(dirPath, d.name);
		let type = "other";
		if (d.isFile()) type = "file";
		else if (d.isDirectory()) type = "dir";
		else if (d.isSymbolicLink()) type = "symlink";
		let size = 0;
		if (type === "file") {
			try {
				size = (await fsp.stat(full)).size;
			} catch {
				size = 0;
			}
		}
		entries.push({ name: d.name, type, size });
	}
	entries.sort((a, b) => a.name.localeCompare(b.name));
	return entries;
}

const SPAWN_FALLBACK_CODES = new Set(["ENOENT", "EACCES", "EPERM", "UNKNOWN"]);

async function runRgWithFallback(args, opts) {
	const rg = findRgBinary();
	if (!rg) return null;
	try {
		return await runSpawnedProcess(rg, args, opts);
	} catch (err) {
		if (!err?.spawnError || err.missingCwd || !SPAWN_FALLBACK_CODES.has(err.code)) {
			throw err;
		}
		cachedRgPath = undefined;
		const fallbackRg = findRgBinary({ bypassCache: true, skipPaths: new Set([rg]) });
		if (!fallbackRg) {
			cachedRgPath = null;
			return null;
		}
		cachedRgPath = fallbackRg;
		opts?.onRetry?.();
		try {
			return await runSpawnedProcess(fallbackRg, args, opts);
		} catch (retryErr) {
			if (retryErr?.spawnError && !retryErr.missingCwd && SPAWN_FALLBACK_CODES.has(retryErr.code)) {
				cachedRgPath = null;
				return null;
			}
			throw retryErr;
		}
	}
}

export async function execGlob(defaultCwd, input, signal) {
	const pattern = input?.pattern;
	if (typeof pattern !== "string" || pattern.trim() === "") {
		throw new Error("glob requires a non-empty pattern string");
	}
	const baseDir = input.cwd ? resolvePath(defaultCwd, input.cwd) : defaultCwd;
	let baseStat;
	try {
		baseStat = fs.statSync(baseDir);
	} catch (err) {
		if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
			throw new Error(`glob directory does not exist: ${baseDir}`);
		}
		throw err;
	}
	if (!baseStat.isDirectory()) {
		throw new Error(`glob cwd is not a directory: ${baseDir}`);
	}

	const limit = Math.max(1, Number(input.limit) || DEFAULT_GLOB_LIMIT);
	const hidden = Boolean(input.hidden);

	const rgArgs = ["--files", "--path-separator=/", "--glob", pattern];
	if (hidden) rgArgs.push("--hidden");
	const res = await runRgWithFallback(rgArgs, {
		cwd: baseDir,
		env: process.env,
		timeoutMs: 30_000,
		signal,
	});
	if (res) {
		if (res.exitCode !== 0 && res.exitCode !== 1) {
			throw new Error(res.stderr.trim() || `rg --files failed with exit ${res.exitCode}`);
		}
		return res.stdout
			.replace(/\r\n/g, "\n")
			.split("\n")
			.map((line) => line.replace(/^\.\//, "").trim())
			.filter(Boolean)
			.sort()
			.slice(0, limit);
	}

	const rx = globToRegex(pattern);
	const files = await walkFiles(baseDir, { hidden, limit: limit * 10 });
	return files
		.map((f) => toPosixRel(baseDir, f))
		.filter((rel) => rx.test(rel))
		.sort()
		.slice(0, limit);
}

export async function execGrep(defaultCwd, input, signal) {
	const pattern = input?.pattern;
	if (typeof pattern !== "string" || pattern.length === 0) {
		throw new Error("grep requires a non-empty pattern string");
	}
	const rawTarget = input.path ? resolvePath(defaultCwd, input.path) : defaultCwd;
	let targetStat;
	try {
		targetStat = fs.statSync(rawTarget);
	} catch (err) {
		if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
			throw new Error(`grep path does not exist: ${rawTarget}`);
		}
		throw err;
	}
	const isTargetFile = targetStat.isFile();
	const targetDir = isTargetFile ? path.dirname(rawTarget) : rawTarget;
	const rgTarget = isTargetFile ? path.basename(rawTarget) : ".";
	const limit = Math.max(1, Number(input.limit ?? input.maxResults) || DEFAULT_GREP_LIMIT);
	const filesOnly = Boolean(input.filesOnly);
	const ignoreCase = Boolean(input.ignoreCase);
	const fixedStrings = Boolean(input.fixedStrings);
	const globPattern = input.glob;
	const contextLines = Math.max(0, Math.min(Number(input.contextLines) || 0, 10));

	const formatFile = (rawFile) => {
		const cleaned = rawFile.replace(/^\.\//, "").replace(/^\.\\/, "");
		const abs = path.resolve(targetDir, cleaned);
		const relToDefault = toPosixRel(defaultCwd, abs);
		return relToDefault.startsWith("..") ? abs.split(path.sep).join("/") : relToDefault;
	};

	const rgArgs = filesOnly
		? ["--files-with-matches", "--path-separator=/", "--color=never"]
		: ["--json", "--path-separator=/", "--color=never"];
	if (!filesOnly && contextLines > 0) rgArgs.push("-C", String(contextLines));
	if (ignoreCase) rgArgs.push("-i");
	if (fixedStrings) rgArgs.push("-F");
	if (globPattern) rgArgs.push("--glob", globPattern);
	rgArgs.push("--", pattern, rgTarget);

	let decoder = new StringDecoder("utf8");
	let lineRemainder = "";
	let filesOnlyList = [];
	let rgMatches = [];
	let rgFilesSet = new Set();
	let rgTotalMatches = 0;
	let recentByFile = new Map();
	let openMatchesByFile = new Map();

	const resetRgState = () => {
		decoder = new StringDecoder("utf8");
		lineRemainder = "";
		filesOnlyList = [];
		rgMatches = [];
		rgFilesSet = new Set();
		rgTotalMatches = 0;
		recentByFile = new Map();
		openMatchesByFile = new Map();
	};

	const processRgLine = (rawLine) => {
		const trimmed = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
		if (!trimmed) return;
		if (filesOnly) {
			filesOnlyList.push(formatFile(trimmed));
			return;
		}
		let ev;
		try {
			ev = JSON.parse(trimmed);
		} catch {
			return;
		}
		const evType = ev?.type;
		if (evType === "end" || evType === "begin") {
			const fp = ev?.data?.path?.text;
			if (fp) {
				const f = formatFile(fp);
				recentByFile.delete(f);
				openMatchesByFile.delete(f);
			}
			return;
		}
		if (evType !== "match" && evType !== "context") return;
		const fp = ev?.data?.path?.text;
		const lineNum = Number(ev?.data?.line_number) || 0;
		const lineText = String(ev?.data?.lines?.text ?? "").replace(/\r?\n$/, "");
		if (!fp || !lineNum) return;
		const file = formatFile(fp);
		const formattedLine = `${lineNum}: ${lineText}`;

		if (contextLines > 0) {
			const open = openMatchesByFile.get(file);
			if (open && open.length > 0) {
				let keepFrom = 0;
				for (let i = 0; i < open.length; i++) {
					const m = open[i];
					if (lineNum > m.line && lineNum <= m.line + contextLines) {
						m.after.push(formattedLine);
					}
					if (lineNum >= m.line + contextLines && i === keepFrom) {
						keepFrom = i + 1;
					}
				}
				if (keepFrom > 0) open.splice(0, keepFrom);
			}
		}

		if (evType === "match") {
			rgTotalMatches += 1;
			rgFilesSet.add(file);
			if (rgMatches.length < limit) {
				const entry = { file, line: lineNum, text: lineText };
				if (contextLines > 0) {
					const recent = recentByFile.get(file) || [];
					entry.before = recent
						.filter((r) => r.line < lineNum && r.line >= lineNum - contextLines)
						.map((r) => r.text);
					entry.after = [];
					let open = openMatchesByFile.get(file);
					if (!open) {
						open = [];
						openMatchesByFile.set(file, open);
					}
					open.push(entry);
				}
				rgMatches.push(entry);
			}
		}

		if (contextLines > 0) {
			let recent = recentByFile.get(file);
			if (!recent) {
				recent = [];
				recentByFile.set(file, recent);
			}
			recent.push({ line: lineNum, text: formattedLine });
			const minKeep = lineNum - contextLines;
			while (recent.length > 0 && recent[0].line < minKeep) {
				recent.shift();
			}
		}
	};

	const onStdoutChunk = (chunk) => {
		const text = lineRemainder + decoder.write(chunk);
		let start = 0;
		while (true) {
			const nl = text.indexOf("\n", start);
			if (nl === -1) break;
			processRgLine(text.slice(start, nl));
			start = nl + 1;
		}
		lineRemainder = text.slice(start);
	};

	const res = await runRgWithFallback(rgArgs, {
		cwd: targetDir,
		env: process.env,
		timeoutMs: 30_000,
		signal,
		onStdoutChunk,
		onRetry: resetRgState,
	});
	if (res) {
		const tail = lineRemainder + decoder.end();
		if (tail) {
			for (const part of tail.split("\n")) {
				processRgLine(part);
			}
		}
		if (res.exitCode !== 0 && res.exitCode !== 1) {
			throw new Error(res.stderr.trim() || `rg failed with exit ${res.exitCode}`);
		}
		if (filesOnly) {
			return filesOnlyList.slice(0, limit);
		}
		return {
			matches: rgMatches,
			files: [...rgFilesSet],
			totalMatches: rgTotalMatches,
			truncated: rgTotalMatches > limit,
		};
	}

	const flags = ignoreCase ? "i" : "";
	const needle = fixedStrings ? null : new RegExp(pattern, flags);
	const globRx = globPattern ? globToRegex(globPattern) : null;
	const files = isTargetFile ? [rawTarget] : await walkFiles(targetDir, { limit: 2000 });
	const matches = [];
	const filesSet = new Set();
	let totalMatches = 0;

	for (const full of files) {
		const rel = toPosixRel(targetDir, full);
		if (globRx && !globRx.test(rel)) continue;
		const displayPath = formatFile(rel);
		let content;
		try {
			content = await fsp.readFile(full, "utf8");
		} catch {
			continue;
		}
		const lines = content.split(/\r?\n/);
		for (let i = 0; i < lines.length; i++) {
			const text = lines[i];
			const hit = fixedStrings
				? ignoreCase
					? text.toLowerCase().includes(pattern.toLowerCase())
					: text.includes(pattern)
				: needle.test(text);
			if (!hit) continue;
			totalMatches += 1;
			filesSet.add(displayPath);
			if (matches.length < limit) {
				const entry = { file: displayPath, line: i + 1, text };
				if (contextLines > 0) {
					entry.before = [];
					for (let b = Math.max(0, i - contextLines); b < i; b++) {
						entry.before.push(`${b + 1}: ${lines[b]}`);
					}
					entry.after = [];
					for (let a = i + 1; a <= Math.min(lines.length - 1, i + contextLines); a++) {
						entry.after.push(`${a + 1}: ${lines[a]}`);
					}
				}
				matches.push(entry);
			}
		}
	}

	if (filesOnly) {
		return [...filesSet].slice(0, limit);
	}
	return {
		matches,
		files: [...filesSet],
		totalMatches,
		truncated: totalMatches > limit,
	};
}

function assertSafeCommand(command) {
	if (typeof command !== "string" || command.trim() === "") {
		throw new Error("Command must be a non-empty string");
	}
	if (CATASTROPHIC_RX.test(command)) {
		throw new Error("Blocked catastrophic recursive root deletion command");
	}
}

async function execBash(defaultCwd, input, signal) {
	const command = input?.command;
	assertSafeCommand(command);
	const cwd = input.cwd ? resolvePath(defaultCwd, input.cwd) : defaultCwd;
	const timeoutMs = Number(input.timeoutMs) > 0 ? Number(input.timeoutMs) : DEFAULT_SHELL_TIMEOUT_MS;
	const env = {
		...process.env,
		...UTF8_CHILD_ENV,
		...(isPlainObject(input.env) ? input.env : {}),
		MSYS_NO_PATHCONV: "1",
		MSYS2_ARG_CONV_EXCL: "*",
	};

	const bashExe = findGitBash();
	if (bashExe) {
		return runSpawnedProcess(bashExe, ["-lc", command], {
			cwd,
			env,
			timeoutMs,
			signal,
			partialOnTimeout: Boolean(input.partialOnTimeout),
		});
	}
	return execPwsh(defaultCwd, input, signal);
}

async function execPwsh(defaultCwd, input, signal) {
	const command = input?.command;
	assertSafeCommand(command);
	const cwd = input.cwd ? resolvePath(defaultCwd, input.cwd) : defaultCwd;
	const timeoutMs = Number(input.timeoutMs) > 0 ? Number(input.timeoutMs) : DEFAULT_SHELL_TIMEOUT_MS;
	const env = {
		...process.env,
		...UTF8_CHILD_ENV,
		...(isPlainObject(input.env) ? input.env : {}),
	};
	const wrapped = `$ProgressPreference = 'SilentlyContinue'; $__u8 = New-Object System.Text.UTF8Encoding($false); [Console]::OutputEncoding = $__u8; [Console]::InputEncoding = $__u8; $OutputEncoding = $__u8;\n${command}`;
	const res = await runSpawnedProcess(
		findPwshBinary(),
		["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", wrapped],
		{ cwd, env, timeoutMs, signal, partialOnTimeout: Boolean(input.partialOnTimeout) },
	);
	return {
		...res,
		stdout: stripAnsi(res.stdout),
		stderr: stripAnsi(res.stderr),
	};
}

async function execPython(defaultCwd, input, signal) {
	const code = input?.code ?? input?.script;
	if (typeof code !== "string" || code.trim() === "") {
		throw new Error("python requires a non-empty code string");
	}
	const cwd = input.cwd ? resolvePath(defaultCwd, input.cwd) : defaultCwd;
	const timeoutMs = Number(input.timeoutMs) > 0 ? Number(input.timeoutMs) : DEFAULT_SHELL_TIMEOUT_MS;
	const env = {
		...process.env,
		...UTF8_CHILD_ENV,
		...(isPlainObject(input.env) ? input.env : {}),
	};
	const extraArgs = Array.isArray(input.args) ? input.args.map(String) : [];
	return runSpawnedProcess(
		findPythonBinary(),
		["-X", "utf8", "-", ...extraArgs],
		{ cwd, env, timeoutMs, signal, stdin: code },
	);
}

function inferValueSchema(val, depth = 0) {
	if (val === null) return "null";
	if (val === undefined) return "undefined";
	if (Array.isArray(val)) {
		if (val.length === 0 || depth >= 2) return `Array(${val.length})`;
		return `Array<${inferValueSchema(val[0], depth + 1)}>(${val.length})`;
	}
	if (typeof val === "object") {
		if (depth >= 2) return "object";
		const out = {};
		for (const k of Object.keys(val).slice(0, 25)) {
			out[k] = inferValueSchema(val[k], depth + 1);
		}
		return out;
	}
	return typeof val;
}

function truncateDeepStrings(val, maxStr = 180, depth = 0) {
	if (typeof val === "string") {
		return val.length > maxStr ? `${val.slice(0, maxStr)}...` : val;
	}
	if (Array.isArray(val)) {
		return depth >= 2 ? `[${val.length} items]` : val.slice(0, 5).map((v) => truncateDeepStrings(v, maxStr, depth + 1));
	}
	if (isPlainObject(val)) {
		if (depth >= 3) return "{...}";
		const out = {};
		for (const k of Object.keys(val).slice(0, 20)) {
			out[k] = truncateDeepStrings(val[k], maxStr, depth + 1);
		}
		return out;
	}
	return val;
}

const ANSI_ESCAPE_RX = /\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\)|[@-Z\\-_])/g;
function stripAnsi(text) {
	return String(text || "").replace(ANSI_ESCAPE_RX, "");
}

const ERROR_LINE_RX = /(?:\b(?:error|exception|traceback|fatal|panic|err!|syntaxerror|typeerror|referenceerror)\b|(?<!\b0\s+)\bfail(?:ed|ure)?\b)/i;
const PASSING_TEST_LINE_RX = /^\s*(?:[✓✔√]|PASS\b|ok\s+\d+\b|ℹ\s+pass\b)/;

const DISTILL_WRAPPER_KEYS = new Set(["data", "sampleSize", "maxErrors"]);

function execDistill(inputObj) {
	const isWrapper =
		inputObj !== null &&
		typeof inputObj === "object" &&
		!Array.isArray(inputObj) &&
		inputObj.data !== undefined &&
		Object.keys(inputObj).every((k) => DISTILL_WRAPPER_KEYS.has(k));
	let target = isWrapper ? inputObj.data : inputObj;
	const sampleSize = Math.max(1, Math.min(Number(inputObj?.sampleSize) || 3, 10));
	const maxErrors = Math.max(1, Math.min(Number(inputObj?.maxErrors) || 50, 200));

	if (typeof target === "string") {
		const trimmed = target.trim();
		if (
			(trimmed.startsWith("[") && trimmed.endsWith("]")) ||
			(trimmed.startsWith("{") && trimmed.endsWith("}"))
		) {
			try {
				target = JSON.parse(trimmed);
			} catch {
				// Fall through to JSONL or plain text/log
			}
		}
		if (typeof target === "string" && trimmed.includes("\n")) {
			const rawLines = trimmed.replace(/\r\n/g, "\n").split("\n");
			const firstLine = rawLines[0]?.trim() || "";
			if (firstLine.startsWith("{") && firstLine.endsWith("}")) {
				const parsedJsonl = [];
				let jsonlOk = true;
				for (const line of rawLines) {
					if (!line.trim()) continue;
					try {
						parsedJsonl.push(JSON.parse(line));
					} catch {
						jsonlOk = false;
						break;
					}
				}
				if (jsonlOk && parsedJsonl.length > 0) target = parsedJsonl;
			}
		}
	}

	if (Array.isArray(target)) {
		const errors = [];
		for (let i = 0; i < target.length && errors.length < maxErrors; i++) {
			const item = target[i];
			const serialized = typeof item === "string" ? item : JSON.stringify(item);
			if (
				(isPlainObject(item) && (item.error || item.err || item.status === "failed" || item.ok === false)) ||
				ERROR_LINE_RX.test(serialized || "")
			) {
				errors.push({ index: i, item: truncateDeepStrings(item) });
			}
		}
		return {
			kind: "array",
			totalCount: target.length,
			itemSchema: target.length > 0 ? inferValueSchema(target[0]) : "empty",
			sample: target.slice(0, sampleSize).map((x) => truncateDeepStrings(x)),
			errorCount: errors.length,
			errors,
		};
	}

	if (isPlainObject(target)) {
		const keys = Object.keys(target);
		const summary = {};
		for (const k of keys.slice(0, 30)) {
			summary[k] = inferValueSchema(target[k]);
		}
		return {
			kind: "object",
			keyCount: keys.length,
			schema: summary,
			sample: truncateDeepStrings(target),
		};
	}

	const text = String(target ?? "");
	const lines = text.replace(/\r\n/g, "\n").split("\n");
	const errorLines = [];
	for (let i = 0; i < lines.length; i++) {
		if (ERROR_LINE_RX.test(lines[i])) {
			errorLines.push(`${i + 1}: ${lines[i].slice(0, 300)}`);
		}
	}
	return {
		kind: "log",
		totalLines: lines.length,
		totalChars: text.length,
		errorCount: errorLines.length,
		errors: errorLines.slice(0, maxErrors),
		head: lines.slice(0, Math.min(5, lines.length)),
		tail: lines.length > 5 ? lines.slice(-Math.min(5, lines.length)) : [],
	};
}

let cachedAstGrepPath;
function findAstGrepBinary({ bypassCache = false, skipPaths } = {}) {
	const useDefaultCache = !bypassCache && !skipPaths;
	if (useDefaultCache && cachedAstGrepPath !== undefined) return cachedAstGrepPath;
	const home = os.homedir();
	const exeName = process.platform === "win32" ? "ast-grep.exe" : "ast-grep";
	const pathDirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
	const candidates = [];

	for (const dir of pathDirs) {
		candidates.push(path.join(dir, exeName));
		if (process.platform === "win32") {
			candidates.push(path.join(dir, "node_modules", "@ast-grep", "cli", "ast-grep.exe"));
		}
	}

	const extra =
		process.platform === "win32"
			? [
					path.join(path.dirname(process.execPath), "node_modules", "@ast-grep", "cli", "ast-grep.exe"),
					path.join(process.env.APPDATA || path.join(home, "AppData", "Roaming"), "npm", "node_modules", "@ast-grep", "cli", "ast-grep.exe"),
					path.join(home, ".cargo", "bin", "ast-grep.exe"),
					path.join(home, "scoop", "shims", "ast-grep.exe"),
				]
			: ["/opt/homebrew/bin/ast-grep", "/usr/local/bin/ast-grep", "/usr/bin/ast-grep", path.join(home, ".cargo", "bin", "ast-grep")];
	candidates.push(...extra);

	const skipKeys = new Set();
	if (skipPaths) {
		for (const p of skipPaths) {
			if (p) skipKeys.add(normalizeCandidateKey(p));
		}
	}
	const seen = new Set();
	for (const candidate of candidates) {
		if (!candidate) continue;
		const key = normalizeCandidateKey(candidate);
		if (seen.has(key) || skipKeys.has(key)) continue;
		seen.add(key);
		if (verifyExecutable(candidate, ["--version"])) {
			if (useDefaultCache) cachedAstGrepPath = candidate;
			return candidate;
		}
	}

	if (useDefaultCache) cachedAstGrepPath = null;
	return null;
}

async function runAstGrep(args, opts) {
	const bin = findAstGrepBinary();
	if (!bin) throw new Error("ast-grep CLI not found. Install with: npm i -g @ast-grep/cli");
	try {
		return await runSpawnedProcess(bin, args, opts);
	} catch (err) {
		if (!err?.spawnError || err.missingCwd || !SPAWN_FALLBACK_CODES.has(err.code)) {
			throw err;
		}
		cachedAstGrepPath = undefined;
		const nextBin = findAstGrepBinary({ bypassCache: true, skipPaths: new Set([bin]) });
		if (!nextBin) {
			cachedAstGrepPath = null;
			throw new Error("ast-grep CLI not found or not executable. Install with: npm i -g @ast-grep/cli");
		}
		cachedAstGrepPath = nextBin;
		return runSpawnedProcess(nextBin, args, opts);
	}
}

async function execAstOutline(cwd, { path: targetPath = ".", items, view, match, type, pubMembers, timeoutMs = 30_000 } = {}, signal) {
	const absTarget = resolvePath(cwd, targetPath);
	const args = ["outline", absTarget];
	if (items) args.push("--items", String(items));
	if (view) args.push("--view", String(view));
	if (match) args.push("--match", String(match));
	if (type) args.push("--type", String(type));
	if (pubMembers) args.push("--pub-members");

	const res = await runAstGrep(args, {
		cwd,
		env: { ...process.env, ...UTF8_CHILD_ENV },
		timeoutMs,
		signal,
	});
	if (res.exitCode !== 0 && !res.stdout.trim()) {
		throw new Error(`ast-grep outline failed (exit ${res.exitCode}): ${(res.stderr || "").trim().slice(0, 300)}`);
	}
	return res.stdout.trim();
}

async function execAstSearch(cwd, { pattern, lang, path: targetPath = ".", limit = 100, timeoutMs = 30_000 } = {}, signal) {
	if (typeof pattern !== "string" || !pattern.trim()) {
		throw new Error("astSearch requires a non-empty pattern");
	}
	const absTarget = resolvePath(cwd, targetPath);
	const args = ["run", "-p", pattern, "--json=compact"];
	if (lang) args.push("-l", String(lang));
	args.push(absTarget);

	const res = await runAstGrep(args, {
		cwd,
		env: { ...process.env, ...UTF8_CHILD_ENV },
		timeoutMs,
		signal,
	});
	if (res.exitCode !== 0 && res.exitCode !== 1 && !res.stdout.trim()) {
		throw new Error(`ast-grep run failed (exit ${res.exitCode}): ${(res.stderr || "").trim().slice(0, 300)}`);
	}
	const rawOut = res.stdout.trim();
	if (!rawOut || rawOut === "[]") {
		return { matches: [], files: [], totalMatches: 0, truncated: false };
	}
	let parsed;
	try {
		parsed = JSON.parse(rawOut);
	} catch (err) {
		throw new Error(`ast-grep run returned non-JSON output: ${rawOut.slice(0, 200)} (${err.message})`);
	}
	const maxItems = Math.max(1, Math.min(Number(limit) || 100, 500));
	const filesSet = new Set();
	const matches = [];
	for (const item of parsed) {
		const absItem = item.file ? path.resolve(cwd, item.file) : "";
		const rel = absItem ? toPosixRel(cwd, absItem) : "";
		filesSet.add(rel);
		if (matches.length < maxItems) {
			matches.push({
				file: rel,
				line: (item.range?.start?.line ?? 0) + 1,
				endLine: (item.range?.end?.line ?? 0) + 1,
				text: String(item.text || "").replace(/\s+/g, " ").trim().slice(0, 200),
			});
		}
	}
	return {
		matches,
		files: Array.from(filesSet),
		totalMatches: parsed.length,
		truncated: parsed.length > maxItems,
	};
}

async function execAstRewrite(cwd, { pattern, rewrite, lang, path: targetPath = ".", apply = false, timeoutMs = 45_000 } = {}, signal) {
	if (typeof pattern !== "string" || !pattern.trim()) {
		throw new Error("astRewrite requires a non-empty pattern");
	}
	if (typeof rewrite !== "string") {
		throw new Error("astRewrite requires a rewrite string");
	}
	const absTarget = resolvePath(cwd, targetPath);
	const args = ["run", "-p", pattern, "-r", rewrite];
	if (lang) args.push("-l", String(lang));
	if (apply) args.push("--update-all");
	args.push(absTarget);

	const res = await runAstGrep(args, {
		cwd,
		env: { ...process.env, ...UTF8_CHILD_ENV },
		timeoutMs,
		signal,
	});
	return {
		applied: Boolean(apply) && res.exitCode === 0 && !res.timedOut,
		exitCode: res.exitCode,
		...(res.timedOut ? { timedOut: true } : {}),
		wallMs: res.wallMs,
		output: (res.stdout || res.stderr || "").trim().slice(0, 6000),
	};
}

async function execAstScan(cwd, { ruleYaml, path: targetPath = ".", limit = 100, timeoutMs = 45_000 } = {}, signal) {
	if (typeof ruleYaml !== "string" || !ruleYaml.trim()) {
		throw new Error("astScan requires a non-empty YAML rule string (ruleYaml)");
	}
	const absTarget = resolvePath(cwd, targetPath);
	const args = ["scan", "--inline-rules", ruleYaml, "--json=compact", absTarget];

	const res = await runAstGrep(args, {
		cwd,
		env: { ...process.env, ...UTF8_CHILD_ENV },
		timeoutMs,
		signal,
	});
	if (res.exitCode !== 0 && res.exitCode !== 1 && !res.stdout.trim()) {
		throw new Error(`ast-grep scan failed (exit ${res.exitCode}): ${(res.stderr || "").trim().slice(0, 300)}`);
	}
	const rawOut = res.stdout.trim();
	if (!rawOut || rawOut === "[]") {
		return { matches: [], files: [], totalMatches: 0, truncated: false };
	}
	let parsed;
	try {
		parsed = JSON.parse(rawOut);
	} catch (err) {
		throw new Error(`ast-grep scan returned non-JSON output: ${rawOut.slice(0, 200)} (${err.message})`);
	}
	const maxItems = Math.max(1, Math.min(Number(limit) || 100, 500));
	const filesSet = new Set();
	const matches = [];
	for (const item of parsed) {
		const absItem = item.file ? path.resolve(cwd, item.file) : "";
		const rel = absItem ? toPosixRel(cwd, absItem) : "";
		filesSet.add(rel);
		if (matches.length < maxItems) {
			matches.push({
				ruleId: item.ruleId || "",
				file: rel,
				line: (item.range?.start?.line ?? 0) + 1,
				endLine: (item.range?.end?.line ?? 0) + 1,
				text: String(item.text || "").replace(/\s+/g, " ").trim().slice(0, 200),
			});
		}
	}
	return {
		matches,
		files: Array.from(filesSet),
		totalMatches: parsed.length,
		truncated: parsed.length > maxItems,
	};
}

const NOISE_BUILD_LINE_RX = /^\s*(?:Compiling|Downloading|Downloaded|Fetching|Updating|Fresh|Checking|Locking|Adding|Removing)\b|^\s*[.i]+(?:\s+\d+\/\d+)?\s*$/;
const PWSH_SYNTAX_RX = /(?:\$env:|\$LASTEXITCODE|\bSet-Location\b|\bGet-ChildItem\b|\bSelect-Object\b|\bSelect-String\b|\bRemove-Item\b|\bWrite-Host\b|\bJoin-Path\b|\bTest-Path\b|@\s*['"])/i;
const POSIX_ONLY_SYNTAX_RX =
	/(?:^|\n)\s*(?:#!\/|set\s+-[a-zA-Z]*[euo]|export\s+[A-Za-z_][A-Za-z0-9_]*=|unset\s+|source\s+)|(?:^|\n|;)\s*(?:rm|ls|cp|mv)\s+-[a-zA-Z]|(?:^|\n|;)\s*[A-Za-z_]\w*=\S*\s+\S|<<-?\s*['"]?[A-Za-z_][A-Za-z0-9_]*['"]?|\/dev\/null|\|\s*(?:head|tail|grep|wc|sed|awk|xargs|sort|cut)\b|&&|\|\||(?<![&>])\s&\s*(?:$|[\n;]|echo\b|wait\b)/;
const HEAVY_SHELL_CMD_RX = /\b(?:cargo|tauri|vitest|svelte-check|npm\s+(?:run|test)|pnpm|yarn|tsc|bun|pytest|go\s+test)\b/i;
const DOC_OR_ATTR_LINE_RX = /^(?:#\[|\/\/\/|\/\/!|\/\*\*|\*\/|\*(?:\s|$)|@(?!import\b|media\b|keyframes\b|layer\b)[A-Za-z_])/;

export function selectUsePwsh(shellMode, command, hasGitBash = Boolean(findGitBash()), platform = process.platform) {
	const mode = String(shellMode || "auto").toLowerCase();
	if (mode === "pwsh") return true;
	if (!hasGitBash) return true;
	if (mode === "bash") return false;
	if (platform === "win32") {
		const cmd = String(command || "");
		if (PWSH_SYNTAX_RX.test(cmd)) return true;
		if (POSIX_ONLY_SYNTAX_RX.test(cmd)) return false;
		return true;
	}
	return false;
}

function extractTraitFromImplSignature(sig) {
	if (typeof sig !== "string") return "";
	const m = sig.match(/\bimpl(?:<[^>]*>)?\s+([A-Za-z0-9_:]+)(?:<[^>]*>)?\s+for\s+([A-Za-z0-9_:]+)/);
	return m ? m[1] : "";
}

function expandStartUpwardForDocs(lines, startLine0) {
	let idx = startLine0;
	let inBlockComment = false;
	while (idx > 0) {
		const prev = lines[idx - 1].trim();
		if (!prev) break;
		if (prev.endsWith("*/")) {
			inBlockComment = true;
			idx -= 1;
			if (prev.startsWith("/*")) inBlockComment = false;
			continue;
		}
		if (inBlockComment) {
			idx -= 1;
			if (prev.startsWith("/*")) inBlockComment = false;
			continue;
		}
		if (DOC_OR_ATTR_LINE_RX.test(prev)) {
			idx -= 1;
			continue;
		}
		break;
	}
	return idx;
}

function parseOutlineJsonStream(stdout) {
	const items = [];
	for (const line of String(stdout || "").split(/\r?\n/)) {
		const t = line.trim();
		if (!t || !t.startsWith("{")) continue;
		try {
			const obj = JSON.parse(t);
			if (Array.isArray(obj.items)) items.push(...obj.items);
		} catch {
			// Skip non-JSON line
		}
	}
	return items;
}

async function outlineFileSymbols(absTarget, rawText, cwd, timeoutMs, signal) {
	if (/\.svelte$/i.test(absTarget)) {
		const scriptRx = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
		const collected = [];
		let m;
		while ((m = scriptRx.exec(rawText)) !== null) {
			const bodyOffset = m.index + m[0].indexOf(">") + 1;
			const lineOffset = rawText.slice(0, bodyOffset).split("\n").length - 1;
			const scriptBody = m[1];
			if (!scriptBody.trim()) continue;
			const res = await runAstGrep(
				["outline", "--lang", "ts", "--view", "expanded", "--json=stream", "--stdin"],
				{
					cwd,
					env: { ...process.env, ...UTF8_CHILD_ENV },
					timeoutMs,
					signal,
					stdin: scriptBody,
				},
			);
			const parsed = parseOutlineJsonStream(res.stdout);
			const shift = (it) => {
				if (it?.range?.start) it.range.start.line = (it.range.start.line ?? 0) + lineOffset;
				if (it?.range?.end) it.range.end.line = (it.range.end.line ?? 0) + lineOffset;
				if (Array.isArray(it?.members)) it.members.forEach(shift);
			};
			parsed.forEach(shift);
			collected.push(...parsed);
		}
		return collected;
	}

	const res = await runAstGrep(
		["outline", "--view", "expanded", "--json=stream", absTarget],
		{
			cwd,
			env: { ...process.env, ...UTF8_CHILD_ENV },
			timeoutMs,
			signal,
		},
	);
	if (res.exitCode !== 0 && !res.stdout.trim()) {
		throw new Error(`ast-grep outline failed (exit ${res.exitCode}): ${(res.stderr || "").trim().slice(0, 300)}`);
	}
	return parseOutlineJsonStream(res.stdout);
}

async function execAstExtract(
	cwd,
	{ path: targetPath, names, maxLinesPerSymbol = 300, includeDocs = true, includeFields = false, timeoutMs = 30_000 } = {},
	signal,
) {
	if (typeof targetPath !== "string" || !targetPath.trim()) {
		throw new Error("astExtract requires a file path");
	}
	const reqNames = (Array.isArray(names) ? names : typeof names === "string" ? [names] : [])
		.map((s) => String(s).trim())
		.filter(Boolean);
	if (reqNames.length === 0) {
		throw new Error("astExtract requires at least one symbol name in `names`");
	}

	const absTarget = resolvePath(cwd, targetPath);
	const rawText = (await fsp.readFile(absTarget, "utf8")).replace(/\r\n/g, "\n");
	const lines = rawText.split("\n");
	const items = await outlineFileSymbols(absTarget, rawText, cwd, timeoutMs, signal);

	const flat = [];
	for (const item of items) {
		const symType = String(item.symbolType || item.astKind || "");
		const itemName = String(item.name || "");
		const sig = String(item.signature || "");
		const traitName = extractTraitFromImplSignature(sig);
		const start0 = item?.range?.start?.line;
		const end0 = item?.range?.end?.line;
		if (typeof start0 === "number" && typeof end0 === "number") {
			flat.push({
				name: itemName,
				qualifiedName: traitName ? `impl ${traitName} for ${itemName}` : itemName,
				aliases: [itemName, sig].filter(Boolean),
				symbolType: symType,
				start0,
				end0,
			});
		}
		if (Array.isArray(item.members)) {
			for (const mem of item.members) {
				const memType = String(mem.symbolType || mem.astKind || "");
				if (!includeFields && memType === "field") continue;
				const mStart = mem?.range?.start?.line;
				const mEnd = mem?.range?.end?.line;
				if (typeof mStart !== "number" || typeof mEnd !== "number") continue;
				const memName = String(mem.name || "");
				const qName = itemName ? `${itemName}::${memName}` : memName;
				const aliases = [memName, qName];
				if (traitName && memName) aliases.push(`${traitName}::${memName}`);
				flat.push({
					name: memName,
					qualifiedName: qName,
					aliases,
					symbolType: memType || "member",
					start0: mStart,
					end0: mEnd,
				});
			}
		}
	}

	const maxLines = Math.max(20, Math.min(Number(maxLinesPerSymbol) || 300, 800));
	const seenKey = new Set();
	const matches = [];
	const notFound = [];

	for (const query of reqNames) {
		const hits = flat.filter(
			(s) =>
				s.qualifiedName === query ||
				s.name === query ||
				s.aliases.some((a) => a === query || (query.includes("impl ") && a.includes(query))),
		);
		if (hits.length === 0) {
			notFound.push(query);
			continue;
		}
		for (const hit of hits) {
			const key = `${hit.start0}:${hit.end0}`;
			if (seenKey.has(key)) continue;
			seenKey.add(key);
			const effStart0 = includeDocs ? expandStartUpwardForDocs(lines, hit.start0) : hit.start0;
			const effEnd0 = Math.min(lines.length - 1, hit.end0);
			const cappedEnd0 = Math.min(effEnd0, effStart0 + maxLines - 1);
			const bodyLines = lines
				.slice(effStart0, cappedEnd0 + 1)
				.map((l, idx) => `L${effStart0 + idx + 1}: ${l}`);
			if (cappedEnd0 < effEnd0) {
				bodyLines.push(`... [truncated ${effEnd0 - cappedEnd0} lines; total L${effStart0 + 1}-L${effEnd0 + 1}]`);
			}
			matches.push({
				name: hit.name,
				qualifiedName: hit.qualifiedName,
				symbolType: hit.symbolType,
				startLine: effStart0 + 1,
				endLine: effEnd0 + 1,
				code: bodyLines.join("\n"),
			});
		}
	}

	return {
		file: toPosixRel(cwd, absTarget),
		matches,
		notFound,
	};
}

function isNarrowCargoTest(cmd) {
	const m = /\bcargo\s+(?:\+\S+\s+)?test\b([^\n;&|]*)/i.exec(cmd);
	if (!m) return false;
	const rest = m[1] || "";
	if (/(?:^|\s)(?:--workspace|--all)(?:\s|$)/i.test(rest)) return false;
	const tokens = rest.trim().split(/\s+/).filter(Boolean);
	const VALUE_FLAGS = new Set([
		"-p", "--package", "--test", "--bin", "--example", "--bench",
		"--manifest-path", "--target", "--target-dir", "--features", "-F",
		"--profile", "--color", "--jobs", "-j", "--message-format", "--config", "-Z", "--exclude",
	]);
	const TEST_BIN_VALUE_FLAGS = new Set(["--skip", "--format", "--color", "--test-threads", "--logfile"]);
	let hasScopedPkgOrTarget = false;
	let hasTestFilter = false;
	let afterDoubleDash = false;
	for (let i = 0; i < tokens.length; i++) {
		const tok = tokens[i];
		// Stop before shell redirections (e.g. 2>&1, > out.log, *>&1) so they are never treated as test filters.
		if (/^(?:(?:\d+|\*)[<>]|&>|[<>])/.test(tok)) break;
		if (!afterDoubleDash && tok === "--") {
			afterDoubleDash = true;
			continue;
		}
		if (afterDoubleDash) {
			if (tok.startsWith("-")) {
				if (!tok.includes("=") && TEST_BIN_VALUE_FLAGS.has(tok)) i += 1;
				continue;
			}
			hasTestFilter = true;
			continue;
		}
		if (tok === "-p" || tok === "--package" || tok === "--test" || tok === "--example") {
			hasScopedPkgOrTarget = true;
			i += 1;
			continue;
		}
		if (/^(?:-p.+|(?:--package|--test|--example)=.+)/.test(tok)) {
			hasScopedPkgOrTarget = true;
			continue;
		}
		if (tok.startsWith("-")) {
			if (!tok.includes("=") && VALUE_FLAGS.has(tok)) i += 1;
			continue;
		}
		hasTestFilter = true;
	}
	return hasScopedPkgOrTarget || hasTestFilter;
}

const bgJobs = new Map();
const BG_MAX_JOBS = 30;

export function getActiveBgLogPaths() {
	const active = new Set();
	for (const job of bgJobs.values()) {
		if (!job.done && job.logPath) {
			active.add(normalizeCandidateKey(job.logPath));
			active.add(path.basename(job.logPath).toLowerCase());
		}
	}
	return active;
}

function readBgLogTail(logPath, maxTailBytes = 256 * 1024) {
	try {
		const st = fs.statSync(logPath);
		if (!st.isFile() || st.size <= 0) return "";
		const readLen = Math.min(st.size, maxTailBytes);
		const offset = Math.max(0, st.size - readLen);
		const buf = Buffer.allocUnsafe(readLen);
		const fd = fs.openSync(logPath, "r");
		try {
			fs.readSync(fd, buf, 0, readLen, offset);
		} finally {
			fs.closeSync(fd);
		}
		let start = 0;
		if (offset > 0) {
			while (start < buf.length && (buf[start] & 0xc0) === 0x80) start += 1;
		}
		return stripAnsi(buf.subarray(start).toString("utf8")).replace(/\r\n/g, "\n");
	} catch {
		return "";
	}
}

function pruneBgJobs() {
	if (bgJobs.size <= BG_MAX_JOBS) return;
	for (const [id, job] of bgJobs.entries()) {
		if (job.done) {
			bgJobs.delete(id);
			if (bgJobs.size <= BG_MAX_JOBS) break;
		}
	}
}

export async function execBgStart(cwd, { command, cwd: subCwd, env, shell = "auto" } = {}) {
	if (typeof command !== "string" || !command.trim()) {
		throw new Error("bgStart requires a non-empty command string");
	}
	const activeCwd = subCwd ? resolvePath(cwd, subCwd) : cwd;
	if (!fs.existsSync(activeCwd) || !fs.statSync(activeCwd).isDirectory()) {
		throw new Error(`Working directory does not exist: ${activeCwd}`);
	}
	const shellMode = String(shell || "auto").toLowerCase();
	const gitBash = findGitBash();
	const usePwsh = selectUsePwsh(shellMode, command, Boolean(gitBash));
	const executable = usePwsh ? findPwshBinary() : gitBash;
	const shellArgs = usePwsh
		? ["-NoProfile", "-NonInteractive", "-Command", command]
		: ["-c", command];

	const logDir = path.join(os.tmpdir(), "agy-turbo");
	fs.mkdirSync(logDir, { recursive: true });
	const jobId = `bg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
	const logPath = path.join(logDir, `${jobId}.log`);
	const ws = fs.createWriteStream(logPath, { flags: "a" });

	const child = spawn(executable, shellArgs, {
		cwd: activeCwd,
		env: { ...process.env, ...(isPlainObject(env) ? env : {}) },
		stdio: ["ignore", "pipe", "pipe"],
		windowsHide: true,
		detached: process.platform !== "win32",
	});

	let resolveDone;
	const donePromise = new Promise((r) => {
		resolveDone = r;
	});
	const job = {
		id: jobId,
		command,
		cwd: activeCwd,
		pid: child.pid ?? null,
		shellUsed: usePwsh ? "pwsh" : "bash",
		logPath,
		startedAt: Date.now(),
		exitCode: null,
		done: false,
		killed: false,
		child,
		donePromise,
	};
	bgJobs.set(jobId, job);
	pruneBgJobs();

	let pausedForDrain = false;
	let logFailed = false;
	const resumePipes = () => {
		if (!pausedForDrain) return;
		pausedForDrain = false;
		try { child.stdout?.resume(); } catch {}
		try { child.stderr?.resume(); } catch {}
	};
	ws.on("drain", resumePipes);
	ws.on("error", (err) => {
		logFailed = true;
		job.logError = err?.message || String(err);
		resumePipes();
	});
	const writeChunk = (chunk) => {
		if (!logFailed && !ws.destroyed && !ws.writableEnded) {
			try {
				if (ws.write(chunk) === false && !pausedForDrain) {
					pausedForDrain = true;
					try { child.stdout?.pause(); } catch {}
					try { child.stderr?.pause(); } catch {}
				}
			} catch {}
		}
	};
	child.stdout?.on("data", writeChunk);
	child.stderr?.on("data", writeChunk);

	const finalize = (code) => {
		if (job.done) return;
		job.done = true;
		job.exitCode = typeof code === "number" ? code : job.killed ? 143 : 1;
		try {
			if (!ws.destroyed && !ws.writableEnded) ws.end();
		} catch {}
		resolveDone(job);
	};

	child.on("error", (err) => {
		writeChunk(`\n[bgStart spawn error] ${err?.message || String(err)}\n`);
		finalize(1);
	});
	child.on("close", (code) => finalize(code));

	return {
		jobId,
		pid: job.pid,
		shellUsed: job.shellUsed,
		logPath,
		running: true,
	};
}

export async function execBgWait(jobId, { timeoutMs = 140_000, maxLines = 35 } = {}, signal) {
	const job = bgJobs.get(String(jobId || "").trim());
	if (!job) {
		throw new Error(`Unknown background job '${jobId}'`);
	}
	const waitMs = Math.max(200, Math.min(Number(timeoutMs) || 140_000, 155_000));
	if (!job.done) {
		if (signal?.aborted) {
			throw new Error("bgWait aborted");
		}
		await new Promise((resolve, reject) => {
			let timer = null;
			const cleanup = () => {
				if (timer) clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
			};
			const onAbort = () => {
				cleanup();
				reject(new Error("bgWait aborted"));
			};
			timer = setTimeout(() => {
				cleanup();
				resolve();
			}, waitMs);
			timer.unref?.();
			signal?.addEventListener("abort", onAbort, { once: true });
			void job.donePromise.then(() => {
				cleanup();
				resolve();
			});
		});
	}

	const rawTail = readBgLogTail(job.logPath);
	const cap = Math.max(5, Math.min(Number(maxLines) || 35, 120));
	const allLines = rawTail.split("\n").filter((l) => l.trim() !== "");
	const clean = allLines.filter((l) => !NOISE_BUILD_LINE_RX.test(l));
	const compactTail = rawTail ? compactLog(clean.length > 0 ? clean.join("\n") : rawTail, { maxChars: cap * 140 }) : "";
	return {
		jobId: job.id,
		running: !job.done,
		ok: job.done && job.exitCode === 0,
		exitCode: job.exitCode,
		timedOut: !job.done,
		wallMs: Date.now() - job.startedAt,
		tail: compactTail.split("\n").slice(-cap),
		logPath: job.logPath,
		...(job.logError ? { logError: job.logError } : {}),
	};
}

export function execBgStatus(jobId) {
	if (jobId !== undefined && jobId !== null && String(jobId).trim() !== "") {
		const job = bgJobs.get(String(jobId).trim());
		if (!job) throw new Error(`Unknown background job '${jobId}'`);
		return {
			jobId: job.id,
			pid: job.pid,
			running: !job.done,
			exitCode: job.exitCode,
			wallMs: Date.now() - job.startedAt,
			logPath: job.logPath,
			...(job.logError ? { logError: job.logError } : {}),
		};
	}
	return [...bgJobs.values()].map((job) => ({
		jobId: job.id,
		pid: job.pid,
		running: !job.done,
		exitCode: job.exitCode,
		wallMs: Date.now() - job.startedAt,
		logPath: job.logPath,
	}));
}

export async function execBgKill(jobId) {
	const job = bgJobs.get(String(jobId || "").trim());
	if (!job) throw new Error(`Unknown background job '${jobId}'`);
	if (job.done) return { jobId: job.id, killed: false, alreadyDone: true, exitCode: job.exitCode };
	job.killed = true;
	await killChildTree(job.child);
	return { jobId: job.id, killed: true };
}

function buildRunQuietTimeoutHint(command, effTimeout, totalLines, cleanLines) {
	const secs = Math.round(effTimeout / 1000);
	const cmd = String(command || "");
	const isCargoTest = /\bcargo\s+(?:\+\S+\s+)?test\b/i.test(cmd);
	if (isCargoTest && !isNarrowCargoTest(cmd)) {
		return `Timed out at ${secs}s on full/unfiltered cargo test — narrow scope (e.g. cargo test -p <crate> <test_filter>) or use bgStart/bgWait in repl_execute for >170s runs`;
	}
	if (/\bcargo\s+build\b[^\n]*--release\b|\btauri\s+build\b/i.test(cmd)) {
		return `Timed out at ${secs}s on release/cold build — use bgStart/bgWait in repl_execute for >170s builds or cargo check -p <crate>`;
	}
	if (totalLines > 0 && cleanLines === 0) {
		return `Timed out at ${secs}s while compiling/fetching dependencies — rerun via bgStart/bgWait in repl_execute for cold builds or narrow scope (e.g. cargo test -p <crate>)`;
	}
	return `Timed out at ${secs}s — rerun via bgStart/bgWait in repl_execute or narrow scope (e.g. cargo test -p <crate>)`;
}

export async function execRunQuiet(
	cwd,
	{ command, cwd: subCwd, timeoutMs = 165_000, env, maxLines = 35, shell = "auto", maxTimeoutMs = 170_000 } = {},
	signal,
) {
	const hardCap = Math.max(1000, Number(maxTimeoutMs) || 170_000);
	const effTimeout = Math.max(1000, Math.min(Number(timeoutMs) || Math.min(165_000, hardCap), hardCap));
	const shellMode = String(shell || "auto").toLowerCase();
	const usePwsh = selectUsePwsh(shellMode, command, Boolean(findGitBash()));
	const runner = usePwsh ? execPwsh : execBash;
	const res = await runner(cwd, { command, cwd: subCwd, timeoutMs: effTimeout, env, partialOnTimeout: true }, signal);
	const combined = stripAnsiAndProgress([res.stdout, res.stderr].filter(Boolean).join("\n"));
	const allLines = combined.split("\n").filter((l) => l.trim() !== "");
	const clean = allLines.filter((l) => !NOISE_BUILD_LINE_RX.test(l));
	const cap = Math.max(5, Math.min(Number(maxLines) || 35, 120));

	if (res.exitCode === 0 && !res.timedOut) {
		const summarySource = clean.length > 0 ? clean : allLines;
		return {
			ok: true,
			exitCode: 0,
			shellUsed: usePwsh ? "pwsh" : "bash",
			wallMs: res.wallMs,
			totalLines: allLines.length,
			summary: summarySource.slice(-Math.min(10, cap)).map((l) => l.slice(0, 260)),
			...(res.fullOutputPath ? { fullOutputPath: res.fullOutputPath } : {}),
		};
	}

	const picked = [];
	const seen = new Set();
	for (let i = 0; i < clean.length && picked.length < cap; i++) {
		if (PASSING_TEST_LINE_RX.test(clean[i])) continue;
		if (ERROR_LINE_RX.test(clean[i]) || /^\s*(?:error\[E\d+\]|warning\[|-->|FAIL\b|✗|×|Blocking waiting for file lock)/.test(clean[i])) {
			const start = Math.max(0, i - 1);
			const end = Math.min(clean.length - 1, i + 3);
			for (let j = start; j <= end && picked.length < cap; j++) {
				if (!seen.has(j) && (j === i || !PASSING_TEST_LINE_RX.test(clean[j]))) {
					seen.add(j);
					picked.push(clean[j].slice(0, 260));
				}
			}
		}
	}
	const tailSource = clean.length > 0 ? clean : allLines;
	const tail = tailSource.slice(-Math.min(15, cap)).map((l) => l.slice(0, 260));
	return {
		ok: false,
		...(res.timedOut ? { timedOut: true, hint: buildRunQuietTimeoutHint(command, effTimeout, allLines.length, clean.length) } : {}),
		exitCode: res.exitCode,
		shellUsed: usePwsh ? "pwsh" : "bash",
		wallMs: res.wallMs,
		totalLines: allLines.length,
		errors: picked.length > 0 ? picked : tail,
		tail: picked.length > 0 ? tail.slice(-8) : [],
		...(res.fullOutputPath ? { fullOutputPath: res.fullOutputPath } : {}),
	};
}

export function buildLocalTools(getCwd, { getRemainingMs, getAbortSignal, maxTimeoutMs = 170_000 } = {}) {
	const currentCwd = () => (typeof getCwd === "function" ? getCwd() : getCwd) || process.cwd();
	const clampTimeout = (requested, fallback = 60_000) => {
		const base = Math.max(1000, Math.min(Number(requested) || fallback, maxTimeoutMs));
		if (typeof getRemainingMs !== "function") return base;
		const rem = getRemainingMs();
		if (!Number.isFinite(rem)) return base;
		const margin = rem > 15_000 ? 6000 : Math.floor(rem * 0.2);
		return Math.max(1000, Math.min(base, rem - margin));
	};
	const effSignal = (ctxSignal) => {
		const ext = typeof getAbortSignal === "function" ? getAbortSignal() : undefined;
		if (!ext) return ctxSignal;
		if (!ctxSignal) return ext;
		return AbortSignal.any([ctxSignal, ext]);
	};

	const toolSpecs = [
		{
			name: "read",
			namespace: "fs",
			description: "Read a UTF-8 text file (optional 1-based inclusive startLine/endLine and lineNumbers).",
			signature: "(pathOrArgs: string | { path: string; startLine?: number; endLine?: number; maxBytes?: number; lineNumbers?: boolean }, opts?: { startLine?: number; endLine?: number; maxBytes?: number; lineNumbers?: boolean }): Promise<string>",
			inputSchema: {
				type: "object",
				properties: {
					path: { type: "string", description: "File path (relative to cwd or absolute)" },
					startLine: { type: "integer", minimum: 1 },
					endLine: { type: "integer", minimum: 1 },
					maxBytes: { type: "integer", minimum: 1 },
					lineNumbers: { type: "boolean" },
				},
				required: ["path"],
			},
			outputSchema: { type: "string" },
			run: (args) => execRead(currentCwd(), args),
			mapPositional: (p, opts) => ({ path: p, ...(isPlainObject(opts) ? opts : {}) }),
		},
		{
			name: "readJson",
			namespace: "fs",
			description: "Read and parse a JSON file.",
			signature: "(pathOrArgs: string | { path: string }): Promise<unknown>",
			inputSchema: {
				type: "object",
				properties: { path: { type: "string" } },
				required: ["path"],
			},
			run: (args) => execReadJson(currentCwd(), args),
			mapPositional: (p) => ({ path: p }),
		},
		{
			name: "write",
			namespace: "fs",
			description: "Write or append UTF-8 content to a file, auto-creating parent directories.",
			signature: "(pathOrArgs: string | { path: string; content: string; append?: boolean }, content?: string, opts?: { append?: boolean }): Promise<{ path: string; bytes: number }>",
			inputSchema: {
				type: "object",
				properties: {
					path: { type: "string" },
					content: { type: "string" },
					append: { type: "boolean" },
				},
				required: ["path", "content"],
			},
			outputSchema: {
				type: "object",
				properties: { path: { type: "string" }, bytes: { type: "integer" } },
				required: ["path", "bytes"],
			},
			run: (args) => execWrite(currentCwd(), args),
			mapPositional: (p, content, opts) => ({ path: p, content, ...(isPlainObject(opts) ? opts : {}) }),
		},
		{
			name: "edit",
			namespace: "fs",
			description: "Replace exact text in a file (supports positional edit(path, oldText, newText, opts?) or object args).",
			signature: "(pathOrArgs: string | { path: string; oldText: string; newText: string; replaceAll?: boolean }, oldText?: string, newText?: string, opts?: { replaceAll?: boolean }): Promise<{ path: string; replacements: number; linesBefore: number; linesAfter: number }>",
			inputSchema: {
				type: "object",
				properties: {
					path: { type: "string" },
					oldText: { type: "string" },
					newText: { type: "string" },
					replaceAll: { type: "boolean" },
				},
				required: ["path", "oldText", "newText"],
			},
			outputSchema: {
				type: "object",
				properties: {
					path: { type: "string" },
					replacements: { type: "integer" },
					linesBefore: { type: "integer" },
					linesAfter: { type: "integer" },
				},
				required: ["path", "replacements", "linesBefore", "linesAfter"],
			},
			run: (args) => execEdit(currentCwd(), args),
			mapPositional: (p, oldText, newText, opts) => ({
				path: p,
				oldText,
				newText,
				...(isPlainObject(opts) ? opts : {}),
			}),
		},
		{
			name: "ls",
			namespace: "fs",
			description: "List directory entries sorted by name.",
			signature: "(dirOrArgs?: string | { path?: string; all?: boolean }, opts?: { all?: boolean }): Promise<Array<{ name: string; type: 'file' | 'dir' | 'symlink' | 'other'; size: number }>>",
			inputSchema: {
				type: "object",
				properties: {
					path: { type: "string" },
					all: { type: "boolean" },
				},
			},
			outputSchema: {
				type: "array",
				items: {
					type: "object",
					properties: {
						name: { type: "string" },
						type: { type: "string" },
						size: { type: "integer" },
					},
				},
			},
			run: (args) => execLs(currentCwd(), args),
			mapPositional: (p, opts) => ({ path: p, ...(isPlainObject(opts) ? opts : {}) }),
		},
		{
			name: "glob",
			namespace: "fs",
			description: "Find file paths matching a glob pattern using ripgrep when available.",
			signature: "(patternOrArgs: string | { pattern: string; cwd?: string; limit?: number; hidden?: boolean }, opts?: { cwd?: string; limit?: number; hidden?: boolean }): Promise<string[]>",
			inputSchema: {
				type: "object",
				properties: {
					pattern: { type: "string" },
					cwd: { type: "string" },
					limit: { type: "integer", minimum: 1 },
					hidden: { type: "boolean" },
				},
				required: ["pattern"],
			},
			outputSchema: { type: "array", items: { type: "string" } },
			run: (args, ctx) => execGlob(currentCwd(), args, ctx.signal),
			mapPositional: (pattern, opts) => ({ pattern, ...(isPlainObject(opts) ? opts : {}) }),
		},
		{
			name: "grep",
			namespace: "fs",
			description: "Search file contents with ripgrep (--json); supports optional contextLines (0..10) and filesOnly=true.",
			signature: "(patternOrArgs: string | { pattern: string; path?: string; glob?: string; fixedStrings?: boolean; ignoreCase?: boolean; limit?: number; filesOnly?: boolean; contextLines?: number }, opts?: { path?: string; glob?: string; fixedStrings?: boolean; ignoreCase?: boolean; limit?: number; filesOnly?: boolean; contextLines?: number }): Promise<string[] | { matches: Array<{ file: string; line: number; text: string; before?: string[]; after?: string[] }>; files: string[]; totalMatches: number; truncated: boolean }>",
			inputSchema: {
				type: "object",
				properties: {
					pattern: { type: "string" },
					path: { type: "string" },
					glob: { type: "string" },
					fixedStrings: { type: "boolean" },
					ignoreCase: { type: "boolean" },
					limit: { type: "integer", minimum: 1 },
					filesOnly: { type: "boolean" },
					contextLines: { type: "integer", minimum: 0, maximum: 10 },
				},
				required: ["pattern"],
			},
			run: (args, ctx) => execGrep(currentCwd(), args, ctx.signal),
			mapPositional: (pattern, opts) => ({ pattern, ...(isPlainObject(opts) ? opts : {}) }),
		},
		{
			name: "distill",
			namespace: "codemode",
			description: "Summarize large JSON arrays/objects, JSONL, or multi-line logs into schema, counts, 2-3 samples, and all error lines.",
			signature: "(dataOrArgs: unknown, opts?: { sampleSize?: number; maxErrors?: number }): Promise<Record<string, unknown>>",
			inputSchema: {
				type: "object",
				properties: {
					data: { description: "Array, object, JSON/JSONL string, or raw log text" },
					sampleSize: { type: "integer", minimum: 1, maximum: 10 },
					maxErrors: { type: "integer", minimum: 1, maximum: 200 },
				},
				required: ["data"],
			},
			run: (args) => Promise.resolve(execDistill(args)),
			mapPositional: (data, opts) => ({ data, ...(isPlainObject(opts) ? opts : {}) }),
		},
		{
			name: "bash",
			namespace: "shell",
			description: "Run a shell command in Git Bash (or PowerShell fallback) with 1 MiB output cap and timeout protection.",
			signature: "(commandOrArgs: string | { command: string; cwd?: string; timeoutMs?: number; env?: Record<string, string> }, opts?: { cwd?: string; timeoutMs?: number; env?: Record<string, string> }): Promise<{ stdout: string; stderr: string; exitCode: number; wallMs: number; truncated: boolean; fullOutputPath?: string }>",
			inputSchema: {
				type: "object",
				properties: {
					command: { type: "string" },
					cwd: { type: "string" },
					timeoutMs: { type: "integer", minimum: 1 },
					env: { type: "object" },
				},
				required: ["command"],
			},
			outputSchema: {
				type: "object",
				properties: {
					stdout: { type: "string" },
					stderr: { type: "string" },
					exitCode: { type: "integer" },
					wallMs: { type: "integer" },
					truncated: { type: "boolean" },
					fullOutputPath: { type: "string" },
				},
				required: ["stdout", "stderr", "exitCode", "wallMs", "truncated"],
			},
			run: (args, ctx) =>
				execBash(currentCwd(), { ...args, timeoutMs: clampTimeout(args?.timeoutMs) }, effSignal(ctx.signal)),
			mapPositional: (command, opts) => ({ command, ...(isPlainObject(opts) ? opts : {}) }),
		},
		{
			name: "pwsh",
			namespace: "shell",
			description: "Run a PowerShell command (prefers pwsh 7, falls back to Windows PowerShell) with UTF-8 no-BOM and 1 MiB output cap.",
			signature: "(commandOrArgs: string | { command: string; cwd?: string; timeoutMs?: number; env?: Record<string, string> }, opts?: { cwd?: string; timeoutMs?: number; env?: Record<string, string> }): Promise<{ stdout: string; stderr: string; exitCode: number; wallMs: number; truncated: boolean; fullOutputPath?: string }>",
			inputSchema: {
				type: "object",
				properties: {
					command: { type: "string" },
					cwd: { type: "string" },
					timeoutMs: { type: "integer", minimum: 1 },
					env: { type: "object" },
				},
				required: ["command"],
			},
			outputSchema: {
				type: "object",
				properties: {
					stdout: { type: "string" },
					stderr: { type: "string" },
					exitCode: { type: "integer" },
					wallMs: { type: "integer" },
					truncated: { type: "boolean" },
					fullOutputPath: { type: "string" },
				},
				required: ["stdout", "stderr", "exitCode", "wallMs", "truncated"],
			},
			run: (args, ctx) => {
				const fallback = HEAVY_SHELL_CMD_RX.test(String(args?.command || "")) ? maxTimeoutMs : 60_000;
				return execPwsh(currentCwd(), { ...args, timeoutMs: clampTimeout(args?.timeoutMs, fallback) }, effSignal(ctx?.signal));
			},
			mapPositional: (command, opts) => ({ command, ...(isPlainObject(opts) ? opts : {}) }),
		},
		{
			name: "python",
			namespace: "shell",
			description: "Run Python code directly via UTF-8 stdin with no shell quoting or BOM.",
			signature: "(codeOrArgs: string | { code: string; args?: string[]; cwd?: string; timeoutMs?: number; env?: Record<string, string> }, opts?: { args?: string[]; cwd?: string; timeoutMs?: number; env?: Record<string, string> }): Promise<{ stdout: string; stderr: string; exitCode: number; wallMs: number; truncated: boolean; fullOutputPath?: string }>",
			inputSchema: {
				type: "object",
				properties: {
					code: { type: "string" },
					args: { type: "array", items: { type: "string" } },
					cwd: { type: "string" },
					timeoutMs: { type: "integer", minimum: 1 },
					env: { type: "object" },
				},
				required: ["code"],
			},
			outputSchema: {
				type: "object",
				properties: {
					stdout: { type: "string" },
					stderr: { type: "string" },
					exitCode: { type: "integer" },
					wallMs: { type: "integer" },
					truncated: { type: "boolean" },
					fullOutputPath: { type: "string" },
				},
				required: ["stdout", "stderr", "exitCode", "wallMs", "truncated"],
			},
			run: (args, ctx) =>
				execPython(currentCwd(), { ...args, timeoutMs: clampTimeout(args?.timeoutMs) }, effSignal(ctx.signal)),
			mapPositional: (code, opts) => ({ code, ...(isPlainObject(opts) ? opts : {}) }),
		},
		{
			name: "astOutline",
			namespace: "ast",
			description: "Tree-sitter AST outline of a file or directory via native ast-grep CLI (no PowerShell quoting).",
			signature: "(pathOrArgs?: string | { path?: string; items?: 'structure'|'exports'|'imports'|'all'; view?: 'names'|'signatures'|'digest'|'expanded'; match?: string; type?: string; pubMembers?: boolean }, opts?: object): Promise<string>",
			inputSchema: {
				type: "object",
				properties: {
					path: { type: "string" },
					items: { type: "string" },
					view: { type: "string" },
					match: { type: "string" },
					type: { type: "string" },
					pubMembers: { type: "boolean" },
				},
			},
			run: (args, ctx) => execAstOutline(currentCwd(), args, ctx.signal),
			mapPositional: (p, opts) => ({ path: p || ".", ...(isPlainObject(opts) ? opts : {}) }),
		},
		{
			name: "astSearch",
			namespace: "ast",
			description: "Structural AST search via native ast-grep CLI returning compact file:line matches (zero comment/string noise).",
			signature: "(patternOrArgs: string | { pattern: string; lang?: string; path?: string; limit?: number }, opts?: { lang?: string; path?: string; limit?: number }): Promise<{ matches: Array<{ file: string; line: number; endLine: number; text: string }>; files: string[]; totalMatches: number; truncated: boolean }>",
			inputSchema: {
				type: "object",
				properties: {
					pattern: { type: "string" },
					lang: { type: "string" },
					path: { type: "string" },
					limit: { type: "integer", minimum: 1 },
				},
				required: ["pattern"],
			},
			run: (args, ctx) => execAstSearch(currentCwd(), args, ctx.signal),
			mapPositional: (pattern, opts) => ({ pattern, ...(isPlainObject(opts) ? opts : {}) }),
		},
		{
			name: "astRewrite",
			namespace: "ast",
			description: "Structural AST codemod via native ast-grep CLI (dry-run preview by default; pass apply: true to write in-place).",
			signature: "(patternOrArgs: string | { pattern: string; rewrite: string; lang?: string; path?: string; apply?: boolean }, rewrite?: string, opts?: { lang?: string; path?: string; apply?: boolean }): Promise<{ applied: boolean; exitCode: number; wallMs: number; output: string }>",
			inputSchema: {
				type: "object",
				properties: {
					pattern: { type: "string" },
					rewrite: { type: "string" },
					lang: { type: "string" },
					path: { type: "string" },
					apply: { type: "boolean" },
				},
				required: ["pattern", "rewrite"],
			},
			run: (args, ctx) => execAstRewrite(currentCwd(), args, ctx.signal),
			mapPositional: (pattern, rewrite, opts) => ({ pattern, rewrite, ...(isPlainObject(opts) ? opts : {}) }),
		},
		{
			name: "astScan",
			namespace: "ast",
			description: "Run relational YAML ast-grep rules (has/inside/not + stopBy: end) via native ast-grep scan --inline-rules.",
			signature: "(ruleYamlOrArgs: string | { ruleYaml: string; path?: string; limit?: number }, opts?: { path?: string; limit?: number }): Promise<{ matches: Array<{ ruleId: string; file: string; line: number; endLine: number; text: string }>; files: string[]; totalMatches: number; truncated: boolean }>",
			inputSchema: {
				type: "object",
				properties: {
					ruleYaml: { type: "string" },
					path: { type: "string" },
					limit: { type: "integer", minimum: 1 },
				},
				required: ["ruleYaml"],
			},
			run: (args, ctx) => execAstScan(currentCwd(), args, ctx.signal),
			mapPositional: (ruleYaml, opts) => ({ ruleYaml, ...(isPlainObject(opts) ? opts : {}) }),
		},
		{
			name: "astExtract",
			namespace: "ast",
			description: "Extract exact symbol/method bodies (with #[...] attributes/doc-comments, Type::method support, and .svelte <script> support) with L-line numbers.",
			signature: "(pathOrArgs: string | { path: string; names: string | string[]; maxLinesPerSymbol?: number; includeDocs?: boolean; includeFields?: boolean }, names?: string | string[], opts?: { maxLinesPerSymbol?: number; includeDocs?: boolean; includeFields?: boolean }): Promise<{ file: string; matches: Array<{ name: string; qualifiedName: string; symbolType: string; startLine: number; endLine: number; code: string }>; notFound: string[] }>",
			inputSchema: {
				type: "object",
				properties: {
					path: { type: "string" },
					names: { description: "Symbol name or array of names (e.g. 'Accounts::new', 'send_message')" },
					maxLinesPerSymbol: { type: "integer", minimum: 20, maximum: 800 },
					includeDocs: { type: "boolean" },
					includeFields: { type: "boolean" },
				},
				required: ["path", "names"],
			},
			run: (args, ctx) => execAstExtract(currentCwd(), args, ctx.signal),
			mapPositional: (p, names, opts) => ({ path: p, names, ...(isPlainObject(opts) ? opts : {}) }),
		},
		{
			name: "runQuiet",
			namespace: "shell",
			description: "Run a 10-165s build/test command (cargo, vitest, tsc, svelte-check) synchronously with auto pwsh/bash selection, stripping compile noise.",
			signature: "(commandOrArgs: string | { command: string; cwd?: string; timeoutMs?: number; maxLines?: number; shell?: 'auto'|'pwsh'|'bash' }, opts?: { cwd?: string; timeoutMs?: number; maxLines?: number; shell?: 'auto'|'pwsh'|'bash' }): Promise<{ ok: boolean; timedOut?: boolean; hint?: string; exitCode: number; shellUsed: string; wallMs: number; totalLines: number; summary?: string[]; errors?: string[]; tail?: string[]; fullOutputPath?: string }>",
			inputSchema: {
				type: "object",
				properties: {
					command: { type: "string" },
					cwd: { type: "string" },
					timeoutMs: { type: "integer", minimum: 1000, maximum: 170000 },
					maxLines: { type: "integer", minimum: 5 },
					shell: { type: "string", enum: ["auto", "pwsh", "bash"] },
				},
				required: ["command"],
			},
			run: (args, ctx) =>
				execRunQuiet(
					currentCwd(),
					{ ...args, timeoutMs: clampTimeout(args?.timeoutMs, Math.min(165_000, maxTimeoutMs)), maxTimeoutMs },
					effSignal(ctx.signal),
				),
			mapPositional: (command, opts) => ({ command, ...(isPlainObject(opts) ? opts : {}) }),
		},
		{
			name: "digest",
			namespace: "codemode",
			eager: false,
			description: "Structurally digest JSON, HTML (into Markdown), Markdown, diff, or log text within a char budget.",
			signature:
				"digest(data: unknown, opts?: { maxChars?: number; kind?: string; query?: string; section?: string; lines?: string }): { kind: string; text: string; totalLines: number; ratio: number }",
			inputSchema: {
				type: "object",
				properties: {
					data: {},
					maxChars: { type: "integer", minimum: 120, maximum: 24000 },
					kind: { type: "string" },
					query: { type: "string" },
					section: { type: "string" },
					lines: { type: "string" },
				},
				required: ["data"],
			},
			run: (args) => {
				const raw = typeof args.data === "string" ? args.data : JSON.stringify(args.data ?? "");
				return smartDigest(raw, args);
			},
			mapPositional: (data, opts) => ({ data, ...(isPlainObject(opts) ? opts : {}) }),
		},
		{
			name: "compact",
			namespace: "codemode",
			eager: false,
			description: "Compact noisy build/test logs by folding repeated lines/passed suites while prioritizing errors.",
			signature: "compact(text: string, opts?: { maxChars?: number }): string",
			inputSchema: {
				type: "object",
				properties: {
					text: { type: "string" },
					maxChars: { type: "integer", minimum: 120, maximum: 24000 },
				},
				required: ["text"],
			},
			run: (args) => compactLog(typeof args.text === "string" ? args.text : String(args.text ?? ""), args),
			mapPositional: (text, opts) => ({ text, ...(isPlainObject(opts) ? opts : {}) }),
		},
		{
			name: "bgStart",
			namespace: "shell",
			eager: false,
			description: "Start a >170s build/test command in the background (logs to file; zero async host <SYSTEM_MESSAGE>s). Poll with bgWait().",
			signature: "bgStart(command: string, opts?: { cwd?: string; env?: Record<string, string>; shell?: 'auto'|'pwsh'|'bash' }): Promise<{ jobId: string; pid: number|null; shellUsed: string; logPath: string; running: boolean }>",
			inputSchema: {
				type: "object",
				properties: {
					command: { type: "string" },
					cwd: { type: "string" },
					env: { type: "object" },
					shell: { type: "string", enum: ["auto", "pwsh", "bash"] },
				},
				required: ["command"],
			},
			run: (args) => execBgStart(currentCwd(), args),
			mapPositional: (command, opts) => ({ command, ...(isPlainObject(opts) ? opts : {}) }),
		},
		{
			name: "bgWait",
			namespace: "shell",
			eager: false,
			description: "Synchronously wait up to 155s for a bgStart() job without triggering host async <SYSTEM_MESSAGE> cache drops.",
			signature: "bgWait(jobId: string, opts?: { timeoutMs?: number; maxLines?: number }): Promise<{ jobId: string; running: boolean; ok: boolean; exitCode: number|null; timedOut: boolean; wallMs: number; tail: string[]; logPath: string }>",
			inputSchema: {
				type: "object",
				properties: {
					jobId: { type: "string" },
					timeoutMs: { type: "integer", minimum: 200, maximum: 155000 },
					maxLines: { type: "integer", minimum: 5, maximum: 120 },
				},
				required: ["jobId"],
			},
			run: (args, ctx) =>
				execBgWait(
					args.jobId,
					{ ...args, timeoutMs: Math.min(Number(args?.timeoutMs) || 140_000, getRemainingMs ? Math.max(500, getRemainingMs() - 4000) : 140_000) },
					effSignal(ctx.signal),
				),
			mapPositional: (jobId, opts) => ({ jobId, ...(isPlainObject(opts) ? opts : {}) }),
		},
		{
			name: "bgStatus",
			namespace: "shell",
			eager: false,
			description: "Check status of one or all bgStart() jobs.",
			signature: "bgStatus(jobId?: string): object | object[]",
			inputSchema: {
				type: "object",
				properties: { jobId: { type: "string" } },
			},
			run: (args) => execBgStatus(args?.jobId),
			mapPositional: (jobId) => ({ jobId }),
		},
		{
			name: "bgKill",
			namespace: "shell",
			eager: false,
			description: "Terminate a running bgStart() job tree.",
			signature: "bgKill(jobId: string): Promise<{ jobId: string; killed: boolean }>",
			inputSchema: {
				type: "object",
				properties: { jobId: { type: "string" } },
				required: ["jobId"],
			},
			run: (args) => execBgKill(args?.jobId),
			mapPositional: (jobId) => ({ jobId }),
		},
	];

	const tools = toolSpecs
		.filter((spec) => spec.eager !== false)
		.map((spec) => ({
			name: spec.name,
			namespace: spec.namespace,
			description: spec.description,
			inputSchema: spec.inputSchema,
			...(spec.outputSchema ? { outputSchema: spec.outputSchema } : {}),
			execute: (args, ctx) => spec.run(isPlainObject(args) ? args : spec.mapPositional(args), ctx),
		}));

	const globals = toolSpecs.map((spec) => ({
		name: spec.name,
		description: spec.description,
		signature: spec.signature,
		spread: true,
		execute: (rawArgs, ctx) => spec.run(normalizePositionalOrObject(rawArgs, spec.mapPositional), ctx),
	}));

	const bashSpec = toolSpecs.find((s) => s.name === "bash");
	globals.push({
		name: "sh",
		description: "Alias for bash().",
		signature: bashSpec.signature,
		spread: true,
		execute: (rawArgs, ctx) => bashSpec.run(normalizePositionalOrObject(rawArgs, bashSpec.mapPositional), ctx),
	});

	const pythonSpec = toolSpecs.find((s) => s.name === "python");
	globals.push({
		name: "py",
		description: "Alias for python().",
		signature: pythonSpec.signature,
		spread: true,
		execute: (rawArgs, ctx) => pythonSpec.run(normalizePositionalOrObject(rawArgs, pythonSpec.mapPositional), ctx),
	});

	return { tools, globals, specs: toolSpecs };
}
