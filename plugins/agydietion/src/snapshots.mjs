import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	canonicalPath,
	hashKey,
	isUnsafeSnapshotRoot,
	readJsonSafe,
	resolvePluginDataDir,
	sanitizeId,
	sleepSync,
	withLockSync,
	writeJsonAtomic,
	writeTextAtomic,
} from "./common.mjs";

export const MAX_FILE_BYTES = 1024 * 1024; // 1 MiB cap for new untracked files (mirrors FreeHand)
export const MAX_DIR_SCAN_FILES = 500; // Bound per-dir untracked scan so huge cache/audit dirs never stall hooks
export const GIT_TIMEOUT_MS = 12_000;
const MAX_CHECKPOINTS_PER_CONV = 60;
const ABANDONED_OPEN_MS = 2 * 60 * 60 * 1000; // 2 hours
export const SHADOW_GC_MAX_LOOSE_OBJECTS = 800;
const GC_FAILURE_BACKOFF_MS = 15 * 60 * 1000; // 15 minutes

// Build/cache/VCS directories ignored anywhere inside the snapshot root (supports nested repos/monorepos)
const ALWAYS_EXCLUDED = [
	".git/",
	"node_modules/",
	"target/",
	".venv/",
	"venv/",
	"__pycache__/",
	".pytest_cache/",
	".mypy_cache/",
	".next/",
	".nuxt/",
	".svelte-kit/",
	"dist/",
	"build/",
	"*.pyc",
];

const EXCLUDED_DIR_NAMES = new Set([
	".git",
	"node_modules",
	"target",
	".venv",
	"venv",
	"__pycache__",
	".pytest_cache",
	".mypy_cache",
	".next",
	".nuxt",
	".svelte-kit",
	"dist",
	"build",
]);

// Disable all in-tree .gitattributes transformations so snapshots capture literal working-tree bytes
const RAW_ATTRIBUTES = "* -text !eol !filter !working-tree-encoding -ident\n";

export class SnapshotError extends Error {
	constructor(message) {
		super(message);
		this.name = "SnapshotError";
	}
}

export class SnapshotConflictError extends SnapshotError {
	constructor(conflicts) {
		super(`Undo aborted: ${conflicts.length} conflicting file(s): ${conflicts.join(", ")}`);
		this.name = "SnapshotConflictError";
		this.conflicts = conflicts;
	}
}

function cleanGitEnv(extra = {}) {
	const env = {};
	for (const [k, v] of Object.entries(process.env)) {
		// Case-insensitive filter for Windows (blocks git_dir, Git_Index_File, etc.)
		if (!/^GIT_/i.test(k)) env[k] = v;
	}
	return {
		...env,
		GIT_CONFIG_NOSYSTEM: "1",
		// Git for Windows accepts /dev/null cleanly (unlike \\.\nul which returns EINVAL)
		GIT_CONFIG_GLOBAL: "/dev/null",
		...extra,
	};
}

function gitBaseFlags(emptyHooksDir) {
	return [
		"-c", "core.fsmonitor=false",
		"-c", "core.autocrlf=false",
		"-c", "core.safecrlf=false",
		"-c", "core.longpaths=true",
		"-c", "core.quotepath=false",
		"-c", "core.symlinks=true",
		"-c", "commit.gpgsign=false",
		"-c", "tag.gpgsign=false",
		"-c", `core.hooksPath=${emptyHooksDir}`,
		"-c", "gc.auto=0",
		"-c", "user.name=agydietion",
		"-c", "user.email=agydietion@local",
	];
}

function remainingMs(deadline, floor = 500) {
	const rem = deadline - Date.now();
	if (rem <= 0) throw new SnapshotError("Snapshot operation deadline exceeded");
	return Math.max(floor, rem);
}

function assertInsideWorkspace(workdir, relPath) {
	if (!relPath || relPath.includes("\0")) {
		throw new SnapshotError(`Invalid relative path: ${relPath}`);
	}
	const resolved = path.resolve(workdir, relPath);
	const rel = path.relative(workdir, resolved);
	if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
		throw new SnapshotError(`Path escapes workspace: ${relPath}`);
	}
	const parts = rel.split(path.sep).filter(Boolean);
	let cur = workdir;
	for (let i = 0; i < parts.length - 1; i += 1) {
		cur = path.join(cur, parts[i]);
		try {
			const st = fs.lstatSync(cur);
			if (st.isSymbolicLink()) {
				throw new SnapshotError(`Refusing to restore through symlink parent: ${cur}`);
			}
		} catch (err) {
			if (err instanceof SnapshotError) throw err;
			break;
		}
	}
	return resolved;
}

export function workspaceStorePaths(workdir, { dataDir } = {}) {
	if (typeof workdir !== "string" || !workdir.trim()) {
		throw new SnapshotError("Workspace path is required");
	}
	let st;
	try {
		st = fs.statSync(workdir);
	} catch {
		throw new SnapshotError(`Workspace directory does not exist: ${workdir}`);
	}
	if (!st.isDirectory()) {
		throw new SnapshotError(`Workspace path is not a directory: ${workdir}`);
	}
	const unsafe = isUnsafeSnapshotRoot(workdir);
	if (unsafe) throw new SnapshotError(unsafe);

	const resolved = canonicalPath(workdir);
	const key = hashKey(process.platform === "win32" ? resolved.toLowerCase() : resolved, 16);
	const root = path.join(resolvePluginDataDir(dataDir), "snapshots", key);

	// Reject placing snapshot store inside the workspace itself
	const relStore = path.relative(resolved, path.resolve(root));
	if (!relStore.startsWith("..") && !path.isAbsolute(relStore)) {
		throw new SnapshotError(`Refusing snapshot dataDir inside workspace: ${root}`);
	}

	return {
		workdir: resolved,
		key,
		root,
		gitDir: path.join(root, "repo.git"),
		emptyHooksDir: path.join(root, "empty-hooks"),
		lockDir: path.join(root, "repo.lock"),
		sessionsDir: path.join(root, "sessions"),
		metaFile: path.join(root, "meta.json"),
	};
}

function runGit(store, args, { check = true, deadline, envExtra = {}, input = undefined, encoding = "utf8" } = {}) {
	const timeoutMs = deadline ? remainingMs(deadline) : GIT_TIMEOUT_MS;
	fs.mkdirSync(store.emptyHooksDir, { recursive: true });
	const fullArgs = [
		...gitBaseFlags(store.emptyHooksDir),
		`--git-dir=${store.gitDir}`,
		`--work-tree=${store.workdir}`,
		...args,
	];
	const res = spawnSync("git", fullArgs, {
		cwd: store.workdir,
		env: cleanGitEnv(envExtra),
		timeout: timeoutMs,
		maxBuffer: 48 * 1024 * 1024,
		encoding,
		input,
		windowsHide: true,
	});
	if (res.error) {
		if (res.error.code === "ENOENT") throw new SnapshotError("git is not installed");
		if (res.error.code === "ETIMEDOUT") throw new SnapshotError(`git snapshot timed out after ${timeoutMs}ms`);
		throw new SnapshotError(`git failed: ${res.error.message}`);
	}
	if (check && res.status !== 0) {
		const errText = Buffer.isBuffer(res.stderr) ? res.stderr.toString("utf8") : (res.stderr || res.stdout || "");
		throw new SnapshotError(errText.trim().slice(0, 500) || `git exited with status ${res.status}`);
	}
	return res;
}

function cleanStaleGitLocks(store) {
	// Safe because caller exclusively holds store.lockDir
	for (const lockName of ["index.lock", "HEAD.lock", "packed-refs.lock", "gc.pid"]) {
		const p = path.join(store.gitDir, lockName);
		if (fs.existsSync(p)) {
			try {
				fs.unlinkSync(p);
			} catch {
				// Best effort
			}
		}
	}
}

function ensureShadowRepo(store, deadline) {
	const sentinel = path.join(store.gitDir, ".agydietion-ready");
	if (fs.existsSync(sentinel) && fs.existsSync(path.join(store.gitDir, "HEAD"))) {
		cleanStaleGitLocks(store);
		return;
	}
	fs.mkdirSync(store.gitDir, { recursive: true });
	fs.mkdirSync(store.emptyHooksDir, { recursive: true });
	cleanStaleGitLocks(store);
	if (!fs.existsSync(path.join(store.gitDir, "HEAD"))) {
		runGit(store, ["init", "-q", "--template="], { deadline });
	}
	const infoDir = path.join(store.gitDir, "info");
	fs.mkdirSync(infoDir, { recursive: true });
	// Re-write clean exclude & raw attributes so a partial previous init is always healed
	writeTextAtomic(path.join(infoDir, "exclude"), `${ALWAYS_EXCLUDED.join("\n")}\n`);
	writeTextAtomic(path.join(infoDir, "attributes"), RAW_ATTRIBUTES);
	writeTextAtomic(path.join(store.root, "workdir.txt"), `${store.workdir}\n`);
	writeTextAtomic(sentinel, "1\n");
}

function findDynamicExcludes(store, deadline) {
	// --directory keeps Git from enumerating 100k+ files inside untracked audit/artifact/nested-repo dirs
	const out = runGit(store, ["ls-files", "--others", "--exclude-standard", "--directory", "-z"], { deadline }).stdout;
	const excludePaths = new Set();
	let skippedLargeCount = 0;

	const scanUntrackedDir = (dirRel) => {
		const stack = [dirRel];
		const childExcludes = [];
		let visitedFiles = 0;
		let oversized = false;

		while (stack.length > 0) {
			if (deadline && deadline - Date.now() < 1000) {
				oversized = true;
				break;
			}
			const curRel = stack.pop();
			const curAbs = path.join(store.workdir, curRel);
			let entries;
			try {
				entries = fs.readdirSync(curAbs, { withFileTypes: true });
			} catch {
				continue;
			}
			for (const entry of entries) {
				const name = entry.name;
				const relPath = `${curRel}/${name}`;
				const absPath = path.join(curAbs, name);
				if (entry.isSymbolicLink()) {
					try {
						if (fs.statSync(absPath).isDirectory()) childExcludes.push(relPath);
					} catch {
						// Ignore broken symlink
					}
					continue;
				}
				if (entry.isDirectory()) {
					if (EXCLUDED_DIR_NAMES.has(name)) continue;
					if (fs.existsSync(path.join(absPath, ".git"))) {
						childExcludes.push(relPath);
						continue;
					}
					// Double-check NTFS junctions / reparse points via lstatSync on Windows
					try {
						if (fs.lstatSync(absPath).isSymbolicLink()) {
							childExcludes.push(relPath);
							continue;
						}
					} catch {
						continue;
					}
					stack.push(relPath);
					continue;
				}
				if (!entry.isFile()) continue;
				visitedFiles += 1;
				if (visitedFiles > MAX_DIR_SCAN_FILES) {
					oversized = true;
					break;
				}
				try {
					const st = fs.lstatSync(absPath);
					if (st.isFile() && st.size > MAX_FILE_BYTES) {
						childExcludes.push(relPath);
						skippedLargeCount += 1;
					}
				} catch {
					// Skip vanished file
				}
			}
			if (oversized) break;
		}

		if (oversized) {
			excludePaths.add(dirRel);
			skippedLargeCount += 1;
			return;
		}
		for (const p of childExcludes) excludePaths.add(p);
	};

	for (const rawRel of out.split("\0")) {
		if (!rawRel) continue;
		const isDirEntry = rawRel.endsWith("/");
		const rel = rawRel.replace(/\/+$/, "");
		if (!rel) continue;
		const abs = path.join(store.workdir, rel);
		let st;
		try {
			st = fs.lstatSync(abs);
		} catch {
			continue;
		}
		if (st.isSymbolicLink()) {
			if (isDirEntry || st.isDirectory()) excludePaths.add(rel);
			continue;
		}
		if (isDirEntry || st.isDirectory()) {
			if (fs.existsSync(path.join(abs, ".git"))) {
				excludePaths.add(rel);
				continue;
			}
			scanUntrackedDir(rel);
			continue;
		}
		if (st.isFile() && st.size > MAX_FILE_BYTES) {
			excludePaths.add(rel);
			skippedLargeCount += 1;
		}
	}

	return { excludeList: [...excludePaths], skippedLargeCount };
}

function commitWorkspaceState(store, message, deadline) {
	ensureShadowRepo(store, deadline);
	const { excludeList, skippedLargeCount } = findDynamicExcludes(store, deadline);

	// Use --pathspec-from-file=- --pathspec-file-nul so arbitrary filenames & huge lists never hit Windows 32KB CLI cap
	const specs = [".", ...excludeList.map((p) => `:(exclude,literal)${p}`)];
	const specInput = `${specs.join("\0")}\0`;
	runGit(store, ["add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"], {
		deadline,
		input: specInput,
	});
	runGit(store, ["commit", "-q", "--allow-empty", "--no-verify", "--no-gpg-sign", "-m", message], { deadline });
	const commit = runGit(store, ["rev-parse", "HEAD"], { deadline }).stdout.trim();
	return { commit, skippedLargeCount };
}

function sessionFilePath(store, conversationId) {
	return path.join(store.sessionsDir, `${sanitizeId(conversationId, "default")}.json`);
}

function loadSessionEntries(store, conversationId) {
	const p = sessionFilePath(store, conversationId);
	if (!fs.existsSync(p)) return [];
	const raw = fs.readFileSync(p, "utf8").trim();
	if (!raw) return [];
	let parsed;
	try {
		parsed = JSON.parse(raw);
	} catch (err) {
		throw new SnapshotError(`Corrupted snapshot session metadata at ${p}: ${err.message}`);
	}
	if (!Array.isArray(parsed)) {
		throw new SnapshotError(`Invalid snapshot session metadata at ${p}`);
	}
	return parsed;
}

function saveSessionEntries(store, conversationId, entries) {
	const trimmed = entries.length > MAX_CHECKPOINTS_PER_CONV
		? entries.slice(entries.length - MAX_CHECKPOINTS_PER_CONV)
		: entries;
	writeJsonAtomic(sessionFilePath(store, conversationId), trimmed);
}

function nextSequence(store) {
	const meta = readJsonSafe(store.metaFile, { seq: 0 }) || { seq: 0 };
	const seq = (Number(meta.seq) || 0) + 1;
	writeJsonAtomic(store.metaFile, { seq, updatedAt: Date.now() });
	return seq;
}

function parseNameStatusZ(raw) {
	const tokens = raw.split("\0").filter((t) => t.length > 0);
	const pairs = [];
	for (let i = 0; i + 1 < tokens.length; i += 2) {
		pairs.push({ status: tokens[i], path: tokens[i + 1] });
	}
	return pairs;
}

function readTreeMap(store, commit, paths, deadline) {
	const map = new Map();
	if (!paths.length) return map;
	const wanted = new Set(paths);
	// ls-tree -r avoids Windows 32KB arg limits and pathspec injection on filenames like :(literal)foo
	const out = runGit(store, ["ls-tree", "-r", "-z", commit], { deadline }).stdout;
	for (const rec of out.split("\0")) {
		if (!rec) continue;
		const tab = rec.indexOf("\t");
		if (tab < 0) continue;
		const relPath = rec.slice(tab + 1);
		if (!wanted.has(relPath)) continue;
		const meta = rec.slice(0, tab).split(" ");
		map.set(relPath, { mode: meta[0], type: meta[1], oid: meta[2] });
	}
	return map;
}

function readBlobBytes(store, oid, deadline) {
	return runGit(store, ["cat-file", "blob", oid], { deadline, encoding: null }).stdout;
}

function readLiveEntry(workdir, relPath) {
	const abs = assertInsideWorkspace(workdir, relPath);
	let st;
	try {
		st = fs.lstatSync(abs);
	} catch (err) {
		if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return null;
		throw err;
	}
	if (st.isSymbolicLink()) {
		const target = fs.readlinkSync(abs);
		const bytes = Buffer.from(target, "utf8");
		return { kind: "symlink", mode: "120000", bytes };
	}
	if (st.isDirectory()) {
		return { kind: "dir", mode: "040000", bytes: null };
	}
	if (st.isFile()) {
		const bytes = fs.readFileSync(abs);
		const mode = process.platform !== "win32" && (st.mode & 0o111) ? "100755" : "100644";
		return { kind: "file", mode, bytes };
	}
	return { kind: "other", mode: "000000", bytes: null };
}

function gitBlobHash(bytes) {
	return crypto.createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}

function isBinary(buf) {
	const len = Math.min(buf.length, 8192);
	for (let i = 0; i < len; i += 1) {
		if (buf[i] === 0) return true;
	}
	return false;
}

function mergeThreeWay(oursBuf, baseBuf, theirsBuf, deadline) {
	if (isBinary(oursBuf) || isBinary(baseBuf) || isBinary(theirsBuf)) {
		return { ok: false, merged: null };
	}
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agydietion-merge-"));
	try {
		const fOurs = path.join(tmpDir, "ours");
		const fBase = path.join(tmpDir, "base");
		const fTheirs = path.join(tmpDir, "theirs");
		fs.writeFileSync(fOurs, oursBuf);
		fs.writeFileSync(fBase, baseBuf);
		fs.writeFileSync(fTheirs, theirsBuf);
		const res = spawnSync("git", ["merge-file", "-p", fOurs, fBase, fTheirs], {
			env: cleanGitEnv(),
			timeout: deadline ? Math.min(5_000, remainingMs(deadline)) : 5_000,
			maxBuffer: 32 * 1024 * 1024,
			encoding: null,
			windowsHide: true,
		});
		if (res.error) {
			throw new SnapshotError(`git merge-file failed: ${res.error.message}`);
		}
		if (res.status === 0) {
			return { ok: true, merged: res.stdout };
		}
		return { ok: false, merged: null };
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
}

function mergeModes(nowMode, endMode, beforeMode) {
	if (nowMode === endMode) return beforeMode;
	if (beforeMode === endMode) return nowMode;
	return nowMode;
}

function hasActiveForeignOverlap(store, conversationId, start, end) {
	if (!fs.existsSync(store.sessionsDir)) return null;
	const ownFile = `${sanitizeId(conversationId, "default")}.json`;
	const nowMs = Date.now();

	for (const name of fs.readdirSync(store.sessionsDir)) {
		if (!name.endsWith(".json") || name === ownFile) continue;
		const others = readJsonSafe(path.join(store.sessionsDir, name), []);
		if (!Array.isArray(others)) continue;
		for (const o of others) {
			const oStart = Number(o.beforeTime) || 0;
			let oEnd = o.endTime ? Number(o.endTime) : null;
			if (!oEnd) {
				// Treat unclosed checkpoints older than ABANDONED_OPEN_MS as abandoned at oStart + ABANDONED_OPEN_MS
				if (nowMs - oStart > ABANDONED_OPEN_MS) {
					oEnd = oStart + ABANDONED_OPEN_MS;
				} else {
					oEnd = Infinity;
				}
			}
			if (oStart < end && oEnd > start) {
				return o.conversationId || name;
			}
		}
	}
	return null;
}

function atomicWriteBytes(absPath, bytes, mode) {
	const dir = path.dirname(absPath);
	fs.mkdirSync(dir, { recursive: true });
	// Remove existing symlink leaf so we NEVER follow a symlink outside the workspace
	try {
		const st = fs.lstatSync(absPath);
		if (st.isSymbolicLink()) {
			fs.unlinkSync(absPath);
		} else if (st.isFile() && process.platform === "win32") {
			// Clear read-only bit if set
			try {
				fs.chmodSync(absPath, 0o666);
			} catch {
				// Best effort
			}
		}
	} catch {
		// Path does not exist yet
	}

	const tmp = `${absPath}.agydietion-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
	try {
		fs.writeFileSync(tmp, bytes);
		if (process.platform !== "win32" && (mode === "100755" || mode === "100644")) {
			try {
				fs.chmodSync(tmp, mode === "100755" ? 0o755 : 0o644);
			} catch {
				// Best effort
			}
		}
		let lastErr = null;
		for (let i = 0; i < 6; i += 1) {
			try {
				fs.renameSync(tmp, absPath);
				return;
			} catch (err) {
				lastErr = err;
				if (!["EPERM", "EBUSY", "EACCES"].includes(err?.code)) throw err;
				sleepSync(15 * (i + 1));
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

function safeUnlinkPath(absPath, { allowDir = false } = {}) {
	let st;
	try {
		st = fs.lstatSync(absPath);
	} catch (err) {
		if (err?.code === "ENOENT") return;
		throw err;
	}
	if (st.isDirectory()) {
		if (!allowDir) throw new SnapshotError(`Refusing to delete non-file directory: ${absPath}`);
		fs.rmSync(absPath, { recursive: true, force: true });
		return;
	}
	if (process.platform === "win32" && st.isFile()) {
		try {
			fs.chmodSync(absPath, 0o666);
		} catch {
			// Best effort
		}
	}
	fs.unlinkSync(absPath);
}

function pruneEmptyDirsUpward(workdir, startDir) {
	let cur = startDir;
	const normRoot = process.platform === "win32" ? workdir.toLowerCase() : workdir;
	while (true) {
		const normCur = process.platform === "win32" ? cur.toLowerCase() : cur;
		if (normCur === normRoot || !normCur.startsWith(normRoot)) break;
		try {
			const entries = fs.readdirSync(cur);
			if (entries.length > 0) break;
			fs.rmdirSync(cur);
			cur = path.dirname(cur);
		} catch {
			break;
		}
	}
}

/**
 * Counts loose object files under repo.git/objects/XX without spawning git.
 * Stops early once `limit` is reached (pass limit <= 0 for full count).
 */
export function countLooseObjects(gitDir, limit = 0) {
	const objectsDir = path.join(gitDir, "objects");
	let dirs;
	try {
		dirs = fs.readdirSync(objectsDir, { withFileTypes: true });
	} catch {
		return 0;
	}
	let total = 0;
	for (const d of dirs) {
		if (!d.isDirectory() || !/^[0-9a-f]{2}$/i.test(d.name)) continue;
		try {
			const files = fs.readdirSync(path.join(objectsDir, d.name));
			total += files.length;
			if (limit > 0 && total >= limit) return total;
		} catch {
			// Skip unreadable shard
		}
	}
	return total;
}

/**
 * Runs periodic bounded `git repack -adq` + `git prune --expire=1.hour.ago` on a shadow repo
 * when loose objects reach `maxLooseObjects` (or when `force` is true).
 * Keeps `gc.auto=0` on hot commits and applies a failure backoff stamp so a timed-out GC
 * does not stall every subsequent Stop hook.
 */
export function maybeRunShadowGc(
	workdir,
	{ dataDir, maxLooseObjects = SHADOW_GC_MAX_LOOSE_OBJECTS, timeoutMs = 5_000, force = false } = {},
) {
	const store = workspaceStorePaths(workdir, { dataDir });
	if (!fs.existsSync(path.join(store.gitDir, "HEAD"))) {
		return { ran: false, looseObjects: 0, reason: "no_repo" };
	}
	const backoffFile = path.join(store.root, "gc-backoff.json");
	if (!force) {
		const backoff = readJsonSafe(backoffFile, null);
		if (backoff && Number(backoff.retryAfter) > Date.now()) {
			return { ran: false, looseObjects: 0, reason: "backoff" };
		}
	}
	const threshold = Math.max(1, Number(maxLooseObjects) || SHADOW_GC_MAX_LOOSE_OBJECTS);
	const looseBefore = countLooseObjects(store.gitDir, force ? 0 : threshold);
	if (!force && looseBefore < threshold) {
		return { ran: false, looseObjects: looseBefore, reason: "below_threshold" };
	}
	const deadline = Date.now() + timeoutMs;
	return withLockSync(store.lockDir, () => {
		cleanStaleGitLocks(store);
		const currentLoose = countLooseObjects(store.gitDir, force ? 0 : threshold);
		if (!force && currentLoose < threshold) {
			return { ran: false, looseObjects: currentLoose, reason: "below_threshold" };
		}
		try {
			runGit(store, ["repack", "-adq"], { deadline });
			runGit(store, ["prune", "--expire=1.hour.ago"], { deadline });
			try {
				if (fs.existsSync(backoffFile)) fs.unlinkSync(backoffFile);
			} catch {
				// Best effort cleanup
			}
			const looseAfter = countLooseObjects(store.gitDir, 0);
			return { ran: true, looseObjectsBefore: currentLoose, looseObjectsAfter: looseAfter };
		} catch (err) {
			try {
				writeJsonAtomic(backoffFile, {
					failedAt: Date.now(),
					retryAfter: Date.now() + GC_FAILURE_BACKOFF_MS,
					error: String(err?.message || err).slice(0, 200),
				});
			} catch {
				// Best effort backoff stamp
			}
			throw err;
		}
	}, { timeoutMs: Math.min(timeoutMs, remainingMs(deadline)) });
}

/**
 * Ensures there is an open before-turn checkpoint for this conversation.
 * Deduplicated: if a checkpoint is already open for this conversation, returns immediately.
 */
export function ensureTurnCheckpoint(workdir, conversationId, { label = "turn", dataDir, timeoutMs = GIT_TIMEOUT_MS } = {}) {
	const store = workspaceStorePaths(workdir, { dataDir });
	const deadline = Date.now() + timeoutMs;
	return withLockSync(store.lockDir, () => {
		const entries = loadSessionEntries(store, conversationId);
		const last = entries[entries.length - 1];
		if (last && !last.endCommit) {
			return { reused: true, entry: last };
		}
		const { commit, skippedLargeCount } = commitWorkspaceState(store, `before: ${String(label).slice(0, 120)}`, deadline);
		const seq = nextSequence(store);
		const entry = {
			id: `snap_${seq}_${commit.slice(0, 8)}`,
			conversationId: sanitizeId(conversationId, "default"),
			label: String(label).slice(0, 120),
			beforeCommit: commit,
			beforeTime: Date.now(),
			endCommit: null,
			endTime: null,
			changedFiles: [],
			skippedLargeCount,
			overlappedWith: null,
			undoneAt: null,
		};
		entries.push(entry);
		saveSessionEntries(store, conversationId, entries);
		return { reused: false, entry };
	}, { timeoutMs: Math.min(timeoutMs, remainingMs(deadline)) });
}

/**
 * Closes an open checkpoint with an after-turn commit.
 * Idempotent: returns early if no open checkpoint exists (never re-closes an already-closed turn!).
 */
export function closeTurnCheckpoint(workdir, conversationId, { dataDir, timeoutMs = GIT_TIMEOUT_MS } = {}) {
	const store = workspaceStorePaths(workdir, { dataDir });
	const deadline = Date.now() + timeoutMs;
	return withLockSync(store.lockDir, () => {
		const entries = loadSessionEntries(store, conversationId);
		const last = entries[entries.length - 1];
		if (!last) return { closed: false, reason: "no_checkpoint" };
		if (last.endCommit) return { closed: false, reason: "already_closed" };

		const { commit } = commitWorkspaceState(store, `after: ${last.label}`, deadline);
		const diffRaw = runGit(store, [
			"diff", "--name-status", "--no-renames", "-z", last.beforeCommit, commit,
		], { deadline }).stdout;
		const changed = parseNameStatusZ(diffRaw);
		const endTime = Date.now();
		last.endCommit = commit;
		last.endTime = endTime;
		last.changedFiles = changed;
		// Record overlap taint at close time so history trimming of other sessions cannot erase ambiguity
		last.overlappedWith = hasActiveForeignOverlap(store, conversationId, last.beforeTime, endTime);
		saveSessionEntries(store, conversationId, entries);
		return { closed: true, entry: last, changedCount: changed.length };
	}, { timeoutMs: Math.min(timeoutMs, remainingMs(deadline)) });
}

export function listCheckpoints(workdir, conversationId, { dataDir } = {}) {
	const store = workspaceStorePaths(workdir, { dataDir });
	return withLockSync(store.lockDir, () => {
		const entries = loadSessionEntries(store, conversationId);
		return { workdir: store.workdir, count: entries.length, entries };
	});
}

/**
 * Preview or apply a conflict-aware 3-way undo for the target checkpoint.
 * dryRun defaults to true and NEVER mutates session metadata or shadow Git HEAD!
 */
export function undoCheckpoint(
	workdir,
	conversationId,
	{ checkpointId = null, dryRun = true, force = false, allowOverlap = false, dataDir, timeoutMs = GIT_TIMEOUT_MS } = {},
) {
	const store = workspaceStorePaths(workdir, { dataDir });
	const deadline = Date.now() + timeoutMs;
	return withLockSync(store.lockDir, () => {
		const entries = loadSessionEntries(store, conversationId);
		if (entries.length === 0) throw new SnapshotError("No checkpoints found for this conversation");

		let target = null;
		if (checkpointId) {
			target = entries.find(
				(e) => e.id === checkpointId || (checkpointId.length >= 6 && e.beforeCommit.startsWith(checkpointId)),
			);
		} else {
			// Default: newest checkpoint that has not already been undone
			for (let i = entries.length - 1; i >= 0; i -= 1) {
				if (!entries[i].undoneAt) {
					target = entries[i];
					break;
				}
			}
			if (!target) target = entries[entries.length - 1];
		}
		if (!target) throw new SnapshotError(`Checkpoint not found: ${checkpointId}`);

		// Check overlap before mutating anything
		if (!force && !allowOverlap) {
			const foreign =
				target.overlappedWith ||
				hasActiveForeignOverlap(store, conversationId, target.beforeTime, target.endTime || Date.now());
			if (foreign) {
				throw new SnapshotError(
					`Another session (${foreign}) overlapped this turn in ${store.workdir}. Authorship is ambiguous; inspect diff manually or pass allowOverlap: true.`,
				);
			}
		}

		// Determine owned paths. If checkpoint is still open, only close on apply; on dryRun compute diff against live worktree without mutating repo!
		let endCommit = target.endCommit;
		let owned = [];
		if (endCommit) {
			const diffRaw = runGit(store, [
				"diff", "--name-status", "--no-renames", "-z", target.beforeCommit, endCommit,
			], { deadline }).stdout;
			owned = parseNameStatusZ(diffRaw).map((p) => p.path);
		} else if (!dryRun) {
			const { commit } = commitWorkspaceState(store, `after: ${target.label}`, deadline);
			const diffRaw = runGit(store, [
				"diff", "--name-status", "--no-renames", "-z", target.beforeCommit, commit,
			], { deadline }).stdout;
			const changed = parseNameStatusZ(diffRaw);
			target.endCommit = commit;
			target.endTime = Date.now();
			target.changedFiles = changed;
			saveSessionEntries(store, conversationId, entries);
			endCommit = commit;
			owned = changed.map((p) => p.path);
		} else {
			// Dry-run on open checkpoint: inspect diff against working tree without writing commits or metadata
			const trackedDiff = runGit(store, ["diff", "--name-status", "--no-renames", "-z", target.beforeCommit], { deadline }).stdout;
			const untracked = runGit(store, ["ls-files", "--others", "--exclude-standard", "-z"], { deadline }).stdout
				.split("\0")
				.filter((p) => p && !p.endsWith("/"));
			owned = [...new Set([...parseNameStatusZ(trackedDiff).map((p) => p.path), ...untracked])];
		}

		if (owned.length === 0) {
			return { dryRun, checkpointId: target.id, plan: [], conflicts: [], applied: false };
		}

		const beforeMap = readTreeMap(store, target.beforeCommit, owned, deadline);
		const endMap = endCommit ? readTreeMap(store, endCommit, owned, deadline) : null;

		const plan = [];
		const conflicts = [];

		for (const relPath of owned) {
			assertInsideWorkspace(store.workdir, relPath);
			const before = beforeMap.get(relPath) || null;
			const end = endMap ? (endMap.get(relPath) || null) : null;
			// Inspect LIVE filesystem directly — catches recreated >1MiB or ignored files, symlinks, and file<->dir swaps!
			const live = readLiveEntry(store.workdir, relPath);

			if (before?.mode === "160000" || end?.mode === "160000") {
				conflicts.push(relPath);
				plan.push({ path: relPath, action: "conflict", detail: "gitlink/submodule entry cannot be auto-undone" });
				continue;
			}

			const liveOid = live?.bytes ? gitBlobHash(live.bytes) : null;
			const matchesTree = (treeEntry) => {
				if (!treeEntry && !live) return true;
				if (!treeEntry || !live) return false;
				if (live.kind === "dir" || live.kind === "other") return false;
				if (treeEntry.mode === "120000" && live.kind !== "symlink") return false;
				if (treeEntry.mode !== "120000" && live.kind === "symlink") return false;
				if (treeEntry.mode === "120000" && live.kind === "symlink") {
					if (treeEntry.oid === liveOid) return true;
					// Git for Windows normalizes symlink target separators to '/'
					const blobTarget = readBlobBytes(store, treeEntry.oid, deadline).toString("utf8");
					const liveTarget = live.bytes.toString("utf8");
					return blobTarget.replace(/\\/g, "/") === liveTarget.replace(/\\/g, "/");
				}
				const modeMatches = process.platform === "win32" || treeEntry.mode === live.mode;
				return modeMatches && treeEntry.oid === liveOid;
			};

			if (matchesTree(before)) {
				plan.push({ path: relPath, action: "noop", detail: "already matches pre-turn state" });
				continue;
			}

			// File replaced by a directory containing owned turn-created files (e.g. swap -> swap/child.txt)
			const isExpectedTurnDirSwap =
				!end &&
				live?.kind === "dir" &&
				owned.some((p) => p.startsWith(`${relPath}/`));

			// If checkpoint is open (dryRun preview) or live matches endCommit cleanly -> clean revert
			if (!endMap || matchesTree(end) || isExpectedTurnDirSwap) {
				const restoreBytes = before && !dryRun ? readBlobBytes(store, before.oid, deadline) : null;
				plan.push({
					path: relPath,
					action: before ? (before.mode === "120000" ? "restore_symlink" : "restore") : "delete",
					mode: before?.mode || null,
					bytes: restoreBytes,
				});
				continue;
			}

			// Live differs from endCommit (later edits, recreated >1MiB/ignored file, or file<->dir swap)
			// Only attempt 3-way merge when all 3 states are regular files
			if (live && live.kind === "file" && end && end.mode !== "120000" && before && before.mode !== "120000") {
				const endBytes = readBlobBytes(store, end.oid, deadline);
				const beforeBytes = readBlobBytes(store, before.oid, deadline);
				const merged = mergeThreeWay(live.bytes, endBytes, beforeBytes, deadline);
				if (merged.ok) {
					plan.push({
						path: relPath,
						action: "merge_keep_later",
						mode: mergeModes(live.mode, end.mode, before.mode),
						bytes: dryRun ? null : merged.merged,
						detail: "reverted turn changes while keeping later independent edits",
					});
					continue;
				}
			}

			conflicts.push(relPath);
			plan.push({
				path: relPath,
				action: force ? (before ? (before.mode === "120000" ? "force_restore_symlink" : "force_restore") : "force_delete") : "conflict",
				mode: before?.mode || null,
				bytes: force && before && !dryRun ? readBlobBytes(store, before.oid, deadline) : null,
				detail: "overlaps with edits or type changes made after this turn",
			});
		}

		if (conflicts.length > 0 && !force) {
			if (dryRun) {
				return {
					dryRun: true,
					checkpointId: target.id,
					conflicts,
					applied: false,
					plan: plan.map(({ bytes, ...rest }) => rest),
				};
			}
			throw new SnapshotConflictError(conflicts);
		}

		if (dryRun) {
			return {
				dryRun: true,
				checkpointId: target.id,
				conflicts: [],
				applied: false,
				plan: plan.map(({ bytes, ...rest }) => rest),
			};
		}

		// Phase 1: Deletes deepest-first so file<->dir replacements clear children before restoring parent file
		const deleteSteps = plan
			.filter((s) => s.action === "delete" || s.action === "force_delete")
			.sort((a, b) => b.path.split("/").length - a.path.split("/").length);

		for (const step of deleteSteps) {
			const abs = assertInsideWorkspace(store.workdir, step.path);
			safeUnlinkPath(abs, { allowDir: step.action === "force_delete" });
			pruneEmptyDirsUpward(store.workdir, path.dirname(abs));
		}

		// Phase 2: Restores shallowest-first; clear now-empty blocking dir if file was replaced by dir during turn
		const restoreSteps = plan
			.filter((s) => ["restore", "force_restore", "restore_symlink", "force_restore_symlink", "merge_keep_later"].includes(s.action))
			.sort((a, b) => a.path.split("/").length - b.path.split("/").length);

		for (const step of restoreSteps) {
			const abs = assertInsideWorkspace(store.workdir, step.path);
			// Handle blocking directory left over from file->dir replacement
			try {
				const st = fs.lstatSync(abs);
				if (st.isDirectory()) {
					const remaining = fs.readdirSync(abs);
					if (remaining.length === 0) {
						fs.rmdirSync(abs);
					} else if (force) {
						fs.rmSync(abs, { recursive: true, force: true });
					} else {
						throw new SnapshotConflictError([step.path]);
					}
				}
			} catch (err) {
				if (err instanceof SnapshotConflictError) throw err;
				if (err?.code !== "ENOENT") throw err;
			}

			if (step.action === "restore_symlink" || step.action === "force_restore_symlink") {
				safeUnlinkPath(abs, { allowDir: force });
				fs.mkdirSync(path.dirname(abs), { recursive: true });
				fs.symlinkSync(step.bytes.toString("utf8"), abs);
			} else if (step.bytes !== null) {
				atomicWriteBytes(abs, step.bytes, step.mode);
			}
		}

		target.undoneAt = Date.now();
		saveSessionEntries(store, conversationId, entries);
		commitWorkspaceState(store, `after undo ${target.id}`, deadline);

		return {
			dryRun: false,
			checkpointId: target.id,
			conflicts,
			applied: true,
			plan: plan.map(({ bytes, ...rest }) => rest),
		};
	}, { timeoutMs: Math.min(timeoutMs, remainingMs(deadline)) });
}
