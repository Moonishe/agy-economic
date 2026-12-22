import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { dispatchHook, isReadOnlyReplExecute } from "../hooks/dispatch.mjs";
import { setScratchpadEntry } from "../src/scratchpad.mjs";
import { listCheckpoints } from "../src/snapshots.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DISPATCH_PATH = path.join(ROOT, "hooks", "dispatch.mjs");
const CLI_PATH = path.join(ROOT, "src", "cli.mjs");

test("hooks: PreToolUse dedup, Stop idempotent on read-only turn, structured verify detection, bounded 1-shot nudge", () => {
	const ws = fs.mkdtempSync(path.join(os.tmpdir(), "agydietion-hook-ws-"));
	const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "agydietion-hook-data-"));
	const transcript = path.join(dataDir, "transcript.jsonl");
	const prevVerify = process.env.AGYDIETION_VERIFY;
	process.env.AGYDIETION_VERIFY = "1";
	try {
		fs.writeFileSync(path.join(ws, "index.js"), "console.log(1);\n", "utf8");
		// Transcript mentions "run_command" only in prose — must NOT suppress verification!
		fs.writeFileSync(
			transcript,
			JSON.stringify({
				type: "PLANNER_RESPONSE",
				model: "gemini-4-neon",
				input_tokens: 1000,
				cache_read_tokens: 5000,
				text: "I could have used run_command but didn't.",
			}) + "\n",
		);
		const basePayload = {
			conversationId: "conv-hook-1",
			workspacePaths: [ws],
			cwd: ws,
			transcriptPath: transcript,
		};

		const r1 = dispatchHook(
			{ ...basePayload, hookEventName: "PreToolUse", stepIdx: 1, toolCall: { name: "edit_file", args: {} } },
			{ dataDir },
		);
		assert.equal(r1.decision, "allow");
		fs.writeFileSync(path.join(ws, "index.js"), "console.log(2);\n", "utf8");

		// fullyIdle: false must NOT close checkpoint
		const s0 = dispatchHook(
			{ ...basePayload, hookEventName: "Stop", fullyIdle: false, terminationReason: "NO_TOOL_CALL" },
			{ dataDir },
		);
		assert.deepEqual(s0, {});
		assert.equal(listCheckpoints(ws, "conv-hook-1", { dataDir }).entries[0].endCommit, null);

		// fullyIdle: true closes checkpoint AND triggers 1-shot verify because only prose mentioned run_command
		const s1 = dispatchHook(
			{ ...basePayload, hookEventName: "Stop", fullyIdle: true, continuationActive: false, terminationReason: "NO_TOOL_CALL" },
			{ dataDir },
		);
		assert.equal(s1.decision, "continue");
		const closedEnd = listCheckpoints(ws, "conv-hook-1", { dataDir }).entries[0].endCommit;
		assert.ok(closedEnd);

		// Manual user edit + subsequent read-only Stop must NOT overwrite closedEnd or nudge again!
		fs.writeFileSync(path.join(ws, "user_only.js"), "export const x = 1;\n", "utf8");
		const sReadOnly = dispatchHook(
			{ ...basePayload, hookEventName: "Stop", fullyIdle: true, continuationActive: false, terminationReason: "NO_TOOL_CALL" },
			{ dataDir },
		);
		assert.deepEqual(sReadOnly, {});
		assert.equal(listCheckpoints(ws, "conv-hook-1", { dataDir }).entries[0].endCommit, closedEnd);

		// New turn WITH a real structured verify tool_call before final PLANNER_RESPONSE -> must NOT nudge!
		dispatchHook(
			{ ...basePayload, hookEventName: "PreToolUse", stepIdx: 5, toolCall: { name: "edit_file", args: {} } },
			{ dataDir },
		);
		fs.writeFileSync(path.join(ws, "index.js"), "console.log(3);\n", "utf8");
		fs.writeFileSync(
			transcript,
			[
				JSON.stringify({ type: "USER_INPUT", text: "edit and test" }),
				JSON.stringify({ type: "PLANNER_RESPONSE", model: "gemini-4-neon", input_tokens: 1000, cache_read_tokens: 5000, tool_calls: [{ name: "run_command" }] }),
				JSON.stringify({ type: "PLANNER_RESPONSE", model: "gemini-4-neon", input_tokens: 1000, cache_read_tokens: 6000, text: "All tests passed." }),
			].join("\n") + "\n",
		);
		const sVerified = dispatchHook(
			{ ...basePayload, hookEventName: "Stop", fullyIdle: true, continuationActive: false, terminationReason: "NO_TOOL_CALL" },
			{ dataDir },
		);
		assert.deepEqual(sVerified, {});
	} finally {
		if (prevVerify === undefined) delete process.env.AGYDIETION_VERIFY;
		else process.env.AGYDIETION_VERIFY = prevVerify;
		fs.rmSync(ws, { recursive: true, force: true });
		fs.rmSync(dataDir, { recursive: true, force: true });
	}
});

test("hooks: PreInvocation rehydrates on same-model compaction, skips on model switch, and CLI/subprocess fallbacks match event schema", () => {
	const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "agydietion-preinv-"));
	const transcript = path.join(dataDir, "transcript.jsonl");
	const prevMeter = process.env.AGYDIETION_METER;
	process.env.AGYDIETION_METER = "1";
	try {
		setScratchpadEntry("conv-c1", "anchor", "Finish snapshots test", { dataDir });

		fs.writeFileSync(
			transcript,
			JSON.stringify({
				type: "PLANNER_RESPONSE",
				model: "gemini-4-neon",
				input_tokens: 20000,
				cache_read_tokens: 100000,
				step_index: 5,
				created_at: new Date().toISOString(),
			}) + "\n",
		);
		const p1 = dispatchHook(
			{ hookEventName: "PreInvocation", conversationId: "conv-c1", invocationNum: 5, transcriptPath: transcript },
			{ dataDir },
		);
		assert.equal(p1.injectSteps[0].systemMessage.systemMessage, "");

		fs.appendFileSync(
			transcript,
			JSON.stringify({
				type: "PLANNER_RESPONSE",
				model: "claude-opus-5-5",
				input_tokens: 30000,
				cache_read_tokens: 0,
				step_index: 6,
				created_at: new Date().toISOString(),
			}) + "\n",
		);
		const pSwitch = dispatchHook(
			{ hookEventName: "PreInvocation", conversationId: "conv-c1", invocationNum: 6, transcriptPath: transcript },
			{ dataDir },
		);
		assert.equal(pSwitch.injectSteps[0].systemMessage.systemMessage, "");

		fs.appendFileSync(
			transcript,
			JSON.stringify({
				type: "PLANNER_RESPONSE",
				model: "claude-opus-5-5",
				input_tokens: 10000,
				cache_read_tokens: 0,
				step_index: 7,
				created_at: new Date().toISOString(),
			}) + "\n",
		);
		const pCompact = dispatchHook(
			{ hookEventName: "PreInvocation", conversationId: "conv-c1", invocationNum: 7, transcriptPath: transcript },
			{ dataDir },
		);
		assert.match(pCompact.injectSteps[0].systemMessage.systemMessage, /Finish snapshots test/);

		// Subprocess event-aware fallbacks: PreInvocation malformed stdin -> {} (NOT decision:allow!)
		const badPreInv = spawnSync(process.execPath, [DISPATCH_PATH, "PreInvocation"], {
			input: "{not-json",
			encoding: "utf8",
			windowsHide: true,
		});
		assert.equal(badPreInv.stdout.trim(), "{}");

		// PreToolUse disabled -> {"decision":"allow"}
		const disPreTool = spawnSync(process.execPath, [DISPATCH_PATH, "PreToolUse"], {
			input: "{}",
			env: { ...process.env, AGYDIETION_DISABLED: "1" },
			encoding: "utf8",
			windowsHide: true,
		});
		assert.equal(disPreTool.stdout.trim(), '{"decision":"allow"}');

		// CLI strict arg validation: missing --workspace value must exit non-zero!
		const badCli = spawnSync(process.execPath, [CLI_PATH, "undo", "--apply", "--workspace"], {
			encoding: "utf8",
			windowsHide: true,
		});
		assert.notEqual(badCli.status, 0);

		// CLI scratchpad with --conv before operands works properly
		const goodCli = spawnSync(
			process.execPath,
			[CLI_PATH, "scratchpad", "set", "--conv", "cli-test", "mykey", "myval"],
			{ env: { ...process.env, PLUGIN_DATA: dataDir }, encoding: "utf8", windowsHide: true },
		);
		assert.equal(goodCli.status, 0, goodCli.stderr);
		assert.match(goodCli.stdout, /"key": "mykey"/);
	} finally {
		if (prevMeter === undefined) delete process.env.AGYDIETION_METER;
		else process.env.AGYDIETION_METER = prevMeter;
		fs.rmSync(dataDir, { recursive: true, force: true });
	}
});

test("hooks: out-of-workspace Path skips snapshot, nested git repo targeted directly, empty open-roots cleaned up", () => {
	const parent = fs.mkdtempSync(path.join(os.tmpdir(), "agydietion-parent-"));
	const outside = fs.mkdtempSync(path.join(os.tmpdir(), "agydietion-outside-"));
	const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "agydietion-route-data-"));
	try {
		const nested = path.join(parent, "nested-app");
		fs.mkdirSync(nested, { recursive: true });
		spawnSync("git", ["init", "-q"], { cwd: nested, windowsHide: true });
		fs.writeFileSync(path.join(parent, "parent.txt"), "p\n", "utf8");
		fs.writeFileSync(path.join(nested, "app.ts"), "export const v = 1;\n", "utf8");

		// 1. Writing an artifact outside workspacePaths must NOT snapshot parent
		const outRes = dispatchHook(
			{
				hookEventName: "PreToolUse",
				conversationId: "conv-route",
				workspacePaths: [parent],
				stepIdx: 1,
				toolCall: { name: "write_file", args: { Path: path.join(outside, "plan.md") } },
			},
			{ dataDir },
		);
		assert.equal(outRes.decision, "allow");
		assert.equal(listCheckpoints(parent, "conv-route", { dataDir }).entries.length, 0);

		// 2. Editing a file inside nested git repo snapshots nested-app, NOT parent
		dispatchHook(
			{
				hookEventName: "PreToolUse",
				conversationId: "conv-route",
				workspacePaths: [parent],
				stepIdx: 2,
				toolCall: { name: "edit_file", args: { Path: path.join(nested, "app.ts") } },
			},
			{ dataDir },
		);
		fs.writeFileSync(path.join(nested, "app.ts"), "export const v = 2;\n", "utf8");
		dispatchHook(
			{
				hookEventName: "Stop",
				conversationId: "conv-route",
				workspacePaths: [parent],
				fullyIdle: true,
				terminationReason: "NO_TOOL_CALL",
			},
			{ dataDir },
		);
		assert.equal(listCheckpoints(parent, "conv-route", { dataDir }).entries.length, 0);
		assert.equal(listCheckpoints(nested, "conv-route", { dataDir }).entries.length, 1);

		// 3. Empty open-roots tracking file must be removed on Stop
		const trackedFile = path.join(dataDir, "open-roots", "conv-route.json");
		assert.equal(fs.existsSync(trackedFile), false);
	} finally {
		fs.rmSync(parent, { recursive: true, force: true });
		fs.rmSync(outside, { recursive: true, force: true });
		fs.rmSync(dataDir, { recursive: true, force: true });
	}
});

test("hooks: cross-repo toolCall.args.cwd creates and closes snapshot in B, and verify stops at user boundary", () => {
	const wsA = fs.mkdtempSync(path.join(os.tmpdir(), "agydietion-wsA-"));
	const wsB = fs.mkdtempSync(path.join(os.tmpdir(), "agydietion-wsB-"));
	const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "agydietion-cross-data-"));
	const transcript = path.join(dataDir, "transcript.jsonl");
	const prevVerify = process.env.AGYDIETION_VERIFY;
	process.env.AGYDIETION_VERIFY = "1";
	try {
		fs.writeFileSync(path.join(wsA, "a.txt"), "a\n", "utf8");
		fs.writeFileSync(path.join(wsB, "b.ts"), "export const b = 1;\n", "utf8");
		dispatchHook(
			{
				hookEventName: "PreToolUse",
				conversationId: "conv-cross",
				workspacePaths: [wsA],
				cwd: wsA,
				stepIdx: 1,
				toolCall: { name: "mcp_agy-fast_fast_apply_edits", args: { cwd: wsB } },
			},
			{ dataDir },
		);
		fs.writeFileSync(path.join(wsB, "b.ts"), "export const b = 2;\n", "utf8");
		// Verify tool appeared BEFORE USER_INPUT, and no PLANNER_RESPONSE after USER_INPUT -> must NOT leak verify!
		fs.writeFileSync(
			transcript,
			[
				JSON.stringify({ type: "PLANNER_RESPONSE", model: "gemini-4-neon", input_tokens: 1000, cache_read_tokens: 1000, tool_calls: [{ name: "run_command" }] }),
				JSON.stringify({ type: "USER_INPUT", text: "now edit b.ts" }),
			].join("\n") + "\n",
		);
		const stopOut = dispatchHook(
			{
				hookEventName: "Stop",
				conversationId: "conv-cross",
				workspacePaths: [wsA],
				cwd: wsA,
				transcriptPath: transcript,
				fullyIdle: true,
				continuationActive: false,
				terminationReason: "NO_TOOL_CALL",
			},
			{ dataDir },
		);
		assert.equal(stopOut.decision, "continue");
		const snapsA = listCheckpoints(wsA, "conv-cross", { dataDir }).entries;
		const snapsB = listCheckpoints(wsB, "conv-cross", { dataDir }).entries;
		assert.equal(snapsA.length, 0);
		assert.equal(snapsB.length, 1);
		assert.ok(snapsB[0].endCommit);
	} finally {
		if (prevVerify === undefined) delete process.env.AGYDIETION_VERIFY;
		else process.env.AGYDIETION_VERIFY = prevVerify;
		fs.rmSync(wsA, { recursive: true, force: true });
		fs.rmSync(wsB, { recursive: true, force: true });
		fs.rmSync(dataDir, { recursive: true, force: true });
	}
});

test("hooks: PreToolUse skips snapshot for read-only repl_execute and still snapshots mutating/uncertain code", () => {
	assert.equal(isReadOnlyReplExecute('const files = await glob("src/**/*.ts"); return files.slice(0, 10);'), true);
	assert.equal(isReadOnlyReplExecute('const [a, b] = await Promise.all([read("a.txt"), grep("foo", "src")]); return { a, b };'), true);
	assert.equal(isReadOnlyReplExecute('return await astOutline("src/index.mjs");'), true);
	assert.equal(isReadOnlyReplExecute('const h = (x) => x.trim(); return h(await read("a.txt"));'), true);

	// Mutating / shell / unknown / empty -> MUST return false (fail-safe: take snapshot)
	assert.equal(isReadOnlyReplExecute(""), false);
	assert.equal(isReadOnlyReplExecute("return 1 + 1;"), false);
	assert.equal(isReadOnlyReplExecute('await write("a.txt", "hi");'), false);
	assert.equal(isReadOnlyReplExecute('await edit("a.txt", "a", "b");'), false);
	assert.equal(isReadOnlyReplExecute('await astRewrite("a.txt", "x", "y");'), false);
	assert.equal(isReadOnlyReplExecute('await bash("ls");'), false);
	assert.equal(isReadOnlyReplExecute('await pwsh("Get-ChildItem");'), false);
	assert.equal(isReadOnlyReplExecute('await $`ls`;'), false);
	assert.equal(isReadOnlyReplExecute('await runQuiet("npm test");'), false);
	assert.equal(isReadOnlyReplExecute('await python("open(\'a\', \'w\').write(\'x\')");'), false);
	assert.equal(isReadOnlyReplExecute('await bgStart("npm run dev");'), false);
	assert.equal(isReadOnlyReplExecute('await bgKill("j1");'), false);
	assert.equal(isReadOnlyReplExecute('await mcp.call("srv", "tool", {});'), false);
	assert.equal(isReadOnlyReplExecute('await tools.foo();'), false);
	assert.equal(isReadOnlyReplExecute('await tools["ed"+"it"]("a.js", "x", "y");'), false);
	assert.equal(isReadOnlyReplExecute('await mcp["ca"+"ll"]("srv", "tool", {});'), false);
	assert.equal(isReadOnlyReplExecute('await glob("src/*.mjs"); await write(f, t); await glob("docs/**/*.md");'), false);
	assert.equal(isReadOnlyReplExecute('await grep("// TODO", { path: "src" }); await edit("a.js", "x", "y");'), false);
	assert.equal(isReadOnlyReplExecute('await read("src//a.js"); await write("b.js", t);'), false);
	assert.equal(isReadOnlyReplExecute('return await read(`${"a"}.txt`);'), false);
	assert.equal(isReadOnlyReplExecute('return read("a.txt")', "python"), false);
	assert.equal(isReadOnlyReplExecute('open("a.txt", "w").write("x")', "python"), false);
	assert.equal(isReadOnlyReplExecute('return await read("a.txt");', "js"), true);
	assert.equal(isReadOnlyReplExecute('fs.writeFileSync("x", "y");'), false);
	assert.equal(isReadOnlyReplExecute('await unknownHelper("x");'), false);

	const ws = fs.mkdtempSync(path.join(os.tmpdir(), "agydietion-ro-ws-"));
	const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "agydietion-ro-data-"));
	try {
		fs.writeFileSync(path.join(ws, "a.txt"), "hello\n", "utf8");
		const ro = dispatchHook(
			{
				hookEventName: "PreToolUse",
				conversationId: "conv-ro",
				workspacePaths: [ws],
				stepIdx: 1,
				toolCall: {
					name: "mcp_agy-turbo_repl_execute",
					args: { code: 'return await read("a.txt");' },
				},
			},
			{ dataDir },
		);
		assert.equal(ro.decision, "allow");
		assert.equal(listCheckpoints(ws, "conv-ro", { dataDir }).entries.length, 0);

		const rw = dispatchHook(
			{
				hookEventName: "PreToolUse",
				conversationId: "conv-ro",
				workspacePaths: [ws],
				stepIdx: 2,
				toolCall: {
					name: "mcp_agy-turbo_repl_execute",
					args: { code: 'await write("a.txt", "changed\\n");' },
				},
			},
			{ dataDir },
		);
		assert.equal(rw.decision, "allow");
		assert.equal(listCheckpoints(ws, "conv-ro", { dataDir }).entries.length, 1);
	} finally {
		fs.rmSync(ws, { recursive: true, force: true });
		fs.rmSync(dataDir, { recursive: true, force: true });
	}
});
