import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { withLockSync } from "../src/common.mjs";
import {
	MAX_FILE_BYTES,
	SnapshotConflictError,
	SnapshotError,
	closeTurnCheckpoint,
	countLooseObjects,
	ensureTurnCheckpoint,
	listCheckpoints,
	maybeRunShadowGc,
	undoCheckpoint,
	workspaceStorePaths,
} from "../src/snapshots.mjs";

function makeTempDir(prefix) {
	return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initGitRepo(dir) {
	const run = (args) => {
		const res = spawnSync("git", args, { cwd: dir, encoding: "utf8", windowsHide: true });
		assert.equal(res.status, 0, res.stderr || res.stdout);
		return res.stdout.trim();
	};
	run(["init", "-q"]);
	run(["config", "user.name", "tester"]);
	run(["config", "user.email", "tester@example.com"]);
	return run;
}

test("snapshots: lifecycle, self-contained survival after project git gc, .gitignore, nested repo, ..notes, CRLF/.gitattributes, clean undo", () => {
	const ws = makeTempDir("agydietion-ws-");
	const dataDir = makeTempDir("agydietion-data-");
	try {
		const git = initGitRepo(ws);
		fs.writeFileSync(path.join(ws, ".gitignore"), "ignored.log\n", "utf8");
		fs.writeFileSync(path.join(ws, "app.txt"), "line1\r\nline2\r\nline3\r\n", "utf8");
		fs.writeFileSync(path.join(ws, "keep.txt"), "original\n", "utf8");
		fs.writeFileSync(path.join(ws, "..notes.txt"), "dotdot-prefix\n", "utf8");
		git(["add", "."]);
		git(["commit", "-q", "-m", "initial"]);

		// Tricky .gitattributes (CRLF + LFS filter) added in worktree: must NOT corrupt raw bytes or crash shadow capture
		fs.writeFileSync(path.join(ws, ".gitattributes"), "*.txt text eol=crlf\n*.psd filter=lfs\n", "utf8");
		fs.writeFileSync(path.join(ws, "mock.psd"), "raw-psd-bytes", "utf8");

		// Ignored file, >1 MiB untracked file, nested unborn git repo
		fs.writeFileSync(path.join(ws, "ignored.log"), "secret log\n", "utf8");
		fs.writeFileSync(path.join(ws, "huge.bin"), Buffer.alloc(MAX_FILE_BYTES + 1024, 0x41));
		const nested = path.join(ws, "nested-sub");
		fs.mkdirSync(nested);
		spawnSync("git", ["init", "-q"], { cwd: nested, windowsHide: true });
		fs.writeFileSync(path.join(nested, "inner.txt"), "inner\n", "utf8");

		const cp1 = ensureTurnCheckpoint(ws, "conv-1", { label: "edit_file", dataDir });
		assert.equal(cp1.reused, false);
		const cp1Again = ensureTurnCheckpoint(ws, "conv-1", { label: "write_file", dataDir });
		assert.equal(cp1Again.reused, true);

		// Dry-run while checkpoint is still OPEN must NOT close it or mutate metadata
		fs.writeFileSync(path.join(ws, "app.txt"), "line1\r\nEDITED\r\nline3\r\n", "utf8");
		fs.writeFileSync(path.join(ws, "..notes.txt"), "changed\n", "utf8");
		fs.writeFileSync(path.join(ws, "created.txt"), "new file\n", "utf8");
		fs.unlinkSync(path.join(ws, "keep.txt"));

		const openPreview = undoCheckpoint(ws, "conv-1", { dryRun: true, dataDir });
		assert.equal(openPreview.applied, false);
		assert.equal(listCheckpoints(ws, "conv-1", { dataDir }).entries[0].endCommit, null);

		// Close turn 1
		const closed = closeTurnCheckpoint(ws, "conv-1", { dataDir });
		assert.equal(closed.closed, true);
		assert.equal(closed.changedCount, 4);

		// Repeated closeTurnCheckpoint on already-closed turn MUST be idempotent and NOT absorb user edits!
		fs.writeFileSync(path.join(ws, "manual_user.txt"), "keep me\n", "utf8");
		const closedAgain = closeTurnCheckpoint(ws, "conv-1", { dataDir });
		assert.equal(closedAgain.closed, false);
		assert.equal(closedAgain.reason, "already_closed");

		// Rewrite project history & prune aggressively -> shadow snapshots MUST remain intact (no alternates break)
		fs.writeFileSync(path.join(ws, "unrelated_proj.txt"), "v2\n", "utf8");
		git(["add", "unrelated_proj.txt"]);
		git(["commit", "-q", "--amend", "-m", "amended"]);
		git(["reflog", "expire", "--expire=now", "--all"]);
		git(["gc", "--prune=now", "-q"]);

		// Apply undo
		const applied = undoCheckpoint(ws, "conv-1", { dryRun: false, dataDir });
		assert.equal(applied.applied, true);
		// Exact CRLF bytes preserved!
		assert.equal(fs.readFileSync(path.join(ws, "app.txt"), "utf8"), "line1\r\nline2\r\nline3\r\n");
		assert.equal(fs.readFileSync(path.join(ws, "keep.txt"), "utf8"), "original\n");
		assert.equal(fs.readFileSync(path.join(ws, "..notes.txt"), "utf8"), "dotdot-prefix\n");
		assert.equal(fs.existsSync(path.join(ws, "created.txt")), false);
		// Manual user file, ignored file, and >1 MiB file MUST stay untouched
		assert.equal(fs.readFileSync(path.join(ws, "manual_user.txt"), "utf8"), "keep me\n");
		assert.equal(fs.existsSync(path.join(ws, "ignored.log")), true);
		assert.equal(fs.existsSync(path.join(ws, "huge.bin")), true);

		// Dynamic >1 MiB exclusion: shrink huge.bin below 1 MiB -> next turn captures and undoes edits to it!
		fs.writeFileSync(path.join(ws, "huge.bin"), "now-small\n", "utf8");
		ensureTurnCheckpoint(ws, "conv-shrink", { label: "t", dataDir });
		fs.writeFileSync(path.join(ws, "huge.bin"), "now-small-edited\n", "utf8");
		closeTurnCheckpoint(ws, "conv-shrink", { dataDir });
		const uShrink = undoCheckpoint(ws, "conv-shrink", { dryRun: false, dataDir });
		assert.equal(uShrink.applied, true);
		assert.equal(fs.readFileSync(path.join(ws, "huge.bin"), "utf8"), "now-small\n");
	} finally {
		fs.rmSync(ws, { recursive: true, force: true });
		fs.rmSync(dataDir, { recursive: true, force: true });
	}
});

test("snapshots: 3-way merge, conflict fail-closed, recreated >1MiB conflict, file<->dir swap, read-only, repeated default undo", () => {
	const ws = makeTempDir("agydietion-merge-");
	const dataDir = makeTempDir("agydietion-data-");
	try {
		const initial = ["a1", "a2", "a3", "a4", "a5", "a6", "a7", "a8", "a9", "a10"].join("\n") + "\n";
		fs.writeFileSync(path.join(ws, "doc.txt"), initial, "utf8");
		fs.writeFileSync(path.join(ws, "swap"), "was-a-file\n", "utf8");
		fs.writeFileSync(path.join(ws, "ro.txt"), "ro-before\n", "utf8");

		// Turn 1: edits doc.txt line 1, replaces file `swap` with dir `swap/child.txt`, edits ro.txt
		ensureTurnCheckpoint(ws, "conv-m", { label: "turn1", dataDir });
		fs.writeFileSync(
			path.join(ws, "doc.txt"),
			["AGENT_A1", "a2", "a3", "a4", "a5", "a6", "a7", "a8", "a9", "a10"].join("\n") + "\n",
			"utf8",
		);
		fs.unlinkSync(path.join(ws, "swap"));
		fs.mkdirSync(path.join(ws, "swap"));
		fs.writeFileSync(path.join(ws, "swap", "child.txt"), "inside-dir\n", "utf8");
		fs.writeFileSync(path.join(ws, "ro.txt"), "ro-after\n", "utf8");
		fs.chmodSync(path.join(ws, "ro.txt"), 0o444);
		closeTurnCheckpoint(ws, "conv-m", { dataDir });

		// User independently edits doc.txt line 10
		fs.writeFileSync(
			path.join(ws, "doc.txt"),
			["AGENT_A1", "a2", "a3", "a4", "a5", "a6", "a7", "a8", "a9", "USER_A10"].join("\n") + "\n",
			"utf8",
		);

		const res = undoCheckpoint(ws, "conv-m", { dryRun: false, dataDir });
		assert.equal(res.applied, true);
		const finalDoc = fs.readFileSync(path.join(ws, "doc.txt"), "utf8");
		assert.match(finalDoc, /^a1\n/);
		assert.match(finalDoc, /USER_A10\n$/);
		assert.equal(fs.readFileSync(path.join(ws, "swap"), "utf8"), "was-a-file\n");
		assert.equal(fs.readFileSync(path.join(ws, "ro.txt"), "utf8"), "ro-before\n");

		// Deleted file recreated > 1 MiB afterward must trigger conflict (NOT silent overwrite!)
		fs.writeFileSync(path.join(ws, "reborn.bin"), "small\n", "utf8");
		ensureTurnCheckpoint(ws, "conv-reborn", { label: "del", dataDir });
		fs.unlinkSync(path.join(ws, "reborn.bin"));
		closeTurnCheckpoint(ws, "conv-reborn", { dataDir });
		fs.writeFileSync(path.join(ws, "reborn.bin"), Buffer.alloc(MAX_FILE_BYTES + 2048, 0x42));
		assert.throws(
			() => undoCheckpoint(ws, "conv-reborn", { dryRun: false, dataDir }),
			SnapshotConflictError,
		);
		assert.equal(fs.statSync(path.join(ws, "reborn.bin")).size, MAX_FILE_BYTES + 2048);

		// Repeated default undo advances across turns (turn2 then turn1)
		fs.writeFileSync(path.join(ws, "step.txt"), "v0\n", "utf8");
		ensureTurnCheckpoint(ws, "conv-seq", { label: "t1", dataDir });
		fs.writeFileSync(path.join(ws, "step.txt"), "v1\n", "utf8");
		closeTurnCheckpoint(ws, "conv-seq", { dataDir });

		ensureTurnCheckpoint(ws, "conv-seq", { label: "t2", dataDir });
		fs.writeFileSync(path.join(ws, "step.txt"), "v2\n", "utf8");
		closeTurnCheckpoint(ws, "conv-seq", { dataDir });

		undoCheckpoint(ws, "conv-seq", { dryRun: false, dataDir });
		assert.equal(fs.readFileSync(path.join(ws, "step.txt"), "utf8"), "v1\n");
		undoCheckpoint(ws, "conv-seq", { dryRun: false, dataDir });
		assert.equal(fs.readFileSync(path.join(ws, "step.txt"), "utf8"), "v0\n");
	} finally {
		fs.rmSync(ws, { recursive: true, force: true });
		fs.rmSync(dataDir, { recursive: true, force: true });
	}
});

test("snapshots: leaf symlink cannot overwrite external file; refuses unsafe roots, missing dir, and dataDir inside workspace", () => {
	const ws = makeTempDir("agydietion-sym-");
	const outside = makeTempDir("agydietion-out-");
	const dataDir = makeTempDir("agydietion-data-");
	try {
		assert.throws(() => workspaceStorePaths(os.homedir(), { dataDir }), SnapshotError);
		assert.throws(() => workspaceStorePaths(os.tmpdir(), { dataDir }), SnapshotError);
		assert.throws(() => workspaceStorePaths(path.parse(os.tmpdir()).root, { dataDir }), SnapshotError);
		assert.throws(() => workspaceStorePaths(path.join(ws, "does-not-exist"), { dataDir }), SnapshotError);
		assert.throws(() => workspaceStorePaths(ws, { dataDir: path.join(ws, ".internal") }), SnapshotError);

		// Leaf symlink test (skip only if OS denies symlink creation without privilege)
		const victim = path.join(outside, "victim.txt");
		fs.writeFileSync(victim, "DO_NOT_TOUCH\n", "utf8");
		fs.writeFileSync(path.join(ws, "cfg.txt"), "before\n", "utf8");

		ensureTurnCheckpoint(ws, "conv-sym", { label: "sym", dataDir });
		fs.unlinkSync(path.join(ws, "cfg.txt"));
		let symlinkCreated = false;
		try {
			fs.symlinkSync(victim, path.join(ws, "cfg.txt"));
			symlinkCreated = true;
		} catch {
			// Unprivileged Windows without Developer Mode may disallow file symlinks
		}
		if (symlinkCreated) {
			closeTurnCheckpoint(ws, "conv-sym", { dataDir });
			undoCheckpoint(ws, "conv-sym", { dryRun: false, dataDir });
			assert.equal(fs.readFileSync(victim, "utf8"), "DO_NOT_TOUCH\n");
			assert.equal(fs.readFileSync(path.join(ws, "cfg.txt"), "utf8"), "before\n");
			assert.equal(fs.lstatSync(path.join(ws, "cfg.txt")).isSymbolicLink(), false);
		}
	} finally {
		fs.rmSync(ws, { recursive: true, force: true });
		fs.rmSync(outside, { recursive: true, force: true });
		fs.rmSync(dataDir, { recursive: true, force: true });
	}
});

test("snapshots: nested target/dist/build excluded and oversized untracked dir skipped without hanging", () => {
	const ws = makeTempDir("agydietion-bigdir-");
	const dataDir = makeTempDir("agydietion-bigdir-data-");
	try {
		fs.writeFileSync(path.join(ws, "main.js"), "v1\n", "utf8");
		// Nested build/cache dirs must be excluded even outside root
		for (const relDir of ["app/target/debug", "app/dist", "app/build"]) {
			fs.mkdirSync(path.join(ws, relDir), { recursive: true });
			fs.writeFileSync(path.join(ws, relDir, "artifact.bin"), "build-output\n", "utf8");
		}
		// Small untracked dir (< 500 files) MUST still be captured and undone
		fs.mkdirSync(path.join(ws, "small-dir"), { recursive: true });
		fs.writeFileSync(path.join(ws, "small-dir", "note.txt"), "keep-v1\n", "utf8");
		// Oversized untracked dir (> 500 files) MUST be skipped as a whole
		const bigDir = path.join(ws, "audit-huge");
		fs.mkdirSync(bigDir, { recursive: true });
		for (let i = 0; i < 510; i += 1) {
			fs.writeFileSync(path.join(bigDir, `f-${i}.txt`), "x\n", "utf8");
		}

		const cp = ensureTurnCheckpoint(ws, "conv-big", { label: "edit_file", dataDir });
		assert.ok(cp.entry.skippedLargeCount >= 1);

		fs.writeFileSync(path.join(ws, "main.js"), "v2\n", "utf8");
		fs.writeFileSync(path.join(ws, "small-dir", "note.txt"), "keep-v2\n", "utf8");
		fs.writeFileSync(path.join(ws, "app", "dist", "artifact.bin"), "build-output-v2\n", "utf8");
		fs.writeFileSync(path.join(bigDir, "f-0.txt"), "changed\n", "utf8");

		closeTurnCheckpoint(ws, "conv-big", { dataDir });
		const u = undoCheckpoint(ws, "conv-big", { dryRun: false, dataDir });
		assert.equal(u.applied, true);
		assert.equal(fs.readFileSync(path.join(ws, "main.js"), "utf8"), "v1\n");
		assert.equal(fs.readFileSync(path.join(ws, "small-dir", "note.txt"), "utf8"), "keep-v1\n");
		// Excluded nested build output and oversized audit dir stay untouched
		assert.equal(fs.readFileSync(path.join(ws, "app", "dist", "artifact.bin"), "utf8"), "build-output-v2\n");
		assert.equal(fs.readFileSync(path.join(bigDir, "f-0.txt"), "utf8"), "changed\n");
	} finally {
		fs.rmSync(ws, { recursive: true, force: true });
		fs.rmSync(dataDir, { recursive: true, force: true });
	}
});

test("common: withLockSync preserves live-PID lock even past staleMs", () => {
	const dir = makeTempDir("agydietion-lock-");
	const lockDir = path.join(dir, "test.lock");
	try {
		fs.mkdirSync(lockDir);
		fs.writeFileSync(
			path.join(lockDir, "owner.json"),
			JSON.stringify({ pid: process.pid, token: "live-token", createdAt: Date.now() - 120_000 }),
		);
		const oldTime = new Date(Date.now() - 120_000);
		fs.utimesSync(lockDir, oldTime, oldTime);

		// Must NOT steal lock held by live PID!
		assert.throws(
			() => withLockSync(lockDir, () => "stolen", { timeoutMs: 120, staleMs: 100 }),
			/Timed out acquiring lock/,
		);
		assert.equal(fs.existsSync(lockDir), true);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("snapshots: maybeRunShadowGc skips below threshold, repacks when exceeded, and preserves undo", () => {
	const ws = makeTempDir("agydietion-gc-");
	const dataDir = makeTempDir("agydietion-gc-data-");
	try {
		for (let i = 0; i < 6; i += 1) {
			fs.writeFileSync(path.join(ws, `f-${i}.txt`), `content-${i}\n`, "utf8");
			ensureTurnCheckpoint(ws, "conv-gc", { label: `turn-${i}`, dataDir });
			fs.writeFileSync(path.join(ws, `f-${i}.txt`), `edited-${i}\n`, "utf8");
			closeTurnCheckpoint(ws, "conv-gc", { dataDir });
		}
		const store = workspaceStorePaths(ws, { dataDir });
		const looseBefore = countLooseObjects(store.gitDir, 0);
		assert.ok(looseBefore >= 6, `expected >= 6 loose objects, got ${looseBefore}`);

		const skipRes = maybeRunShadowGc(ws, { dataDir, maxLooseObjects: looseBefore + 100 });
		assert.equal(skipRes.ran, false);
		assert.equal(skipRes.reason, "below_threshold");

		const gcRes = maybeRunShadowGc(ws, { dataDir, maxLooseObjects: 5 });
		assert.equal(gcRes.ran, true);
		assert.ok(gcRes.looseObjectsAfter < gcRes.looseObjectsBefore, `expected fewer loose objects after gc: ${JSON.stringify(gcRes)}`);

		const u = undoCheckpoint(ws, "conv-gc", { dryRun: false, dataDir });
		assert.equal(u.applied, true);
		assert.equal(fs.readFileSync(path.join(ws, "f-5.txt"), "utf8"), "content-5\n");
	} finally {
		fs.rmSync(ws, { recursive: true, force: true });
		fs.rmSync(dataDir, { recursive: true, force: true });
	}
});
