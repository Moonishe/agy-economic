import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pluginRoot = path.resolve(__dirname, "..");
const contextGuardPath = path.join(pluginRoot, "hooks", "context-guard.mjs");
const readGuardPath = path.join(pluginRoot, "hooks", "read-guard.mjs");

function runHook(scriptPath, payload, extraEnv = {}) {
	const env = { ...process.env };
	for (const k of [
		"CONTEXT_GUARD_DISABLED",
		"CONTEXT_GUARD_STATE_FILE",
		"CONTEXT_GUARD_MIN_STEPS",
		"CONTEXT_GUARD_WARN_1",
		"CONTEXT_GUARD_WARN_2",
		"READ_GUARD_DISABLED",
		"READ_GUARD_MAX_RANGE",
	]) {
		delete env[k];
	}
	Object.assign(env, extraEnv);
	const res = spawnSync(process.execPath, [scriptPath], {
		input: JSON.stringify(payload),
		encoding: "utf8",
		cwd: pluginRoot,
		env,
		timeout: 5000,
		windowsHide: true,
	});
	assert.equal(res.status, 0, res.stderr || res.stdout);
	return JSON.parse(res.stdout.trim() || "{}");
}

function writeTranscript(filePath, lines) {
	fs.writeFileSync(filePath, lines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf8");
}

test("context-guard: 120s idle gap threshold diagnosed as idle gap (not Plan Mode)", () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-cg-gap-"));
	const transcript = path.join(tmp, "t.jsonl");
	const stateFile = path.join(tmp, "state.json");
	try {
		const t0 = Date.parse("2026-12-22T20:00:00Z");
		const t1 = t0 + 150_000; // 2.5 minutes (>120s, <300s)
		writeTranscript(transcript, [
			{
				type: "PLANNER_RESPONSE",
				step_index: 5,
				model: "gemini-4-neon",
				input_tokens: 10000,
				cache_read_tokens: 140000,
				created_at: new Date(t0).toISOString(),
			},
			{
				type: "PLANNER_RESPONSE",
				step_index: 6,
				model: "gemini-4-neon",
				input_tokens: 145000,
				cache_read_tokens: 5000,
				created_at: new Date(t1).toISOString(),
			},
		]);
		const out = runHook(
			contextGuardPath,
			{ conversationId: "cg-gap", initialNumSteps: 10, transcriptPath: transcript },
			{ CONTEXT_GUARD_STATE_FILE: stateFile },
		);
		const modelNote = out.injectSteps?.[0]?.systemMessage?.systemMessage || "";
		assert.match(modelNote, /possible idle gap ~3m/);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("context-guard: ignores swarm/plugin SYSTEM_MESSAGE records but flags real background notifications", () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-cg-sys-"));
	const transcript = path.join(tmp, "t.jsonl");
	const stateFile = path.join(tmp, "state.json");
	try {
		const t0 = Date.parse("2026-12-22T20:00:00Z");
		const t1 = t0 + 30_000;
		writeTranscript(transcript, [
			{
				type: "PLANNER_RESPONSE",
				step_index: 5,
				model: "gemini-4-neon",
				input_tokens: 10000,
				cache_read_tokens: 140000,
				created_at: new Date(t0).toISOString(),
			},
			{
				type: "SYSTEM_MESSAGE",
				content: "[Message] sender=abc content=[board] the latest message is #6",
			},
			{
				type: "SYSTEM_MESSAGE",
				content: "[swarm] worker finished",
			},
			{
				type: "SYSTEM_MESSAGE",
				content: "[quota] warning",
			},
			{
				type: "SYSTEM_MESSAGE",
				content: "[context-guard] prior reminder",
			},
			{
				type: "SYSTEM_MESSAGE",
				content: "[agy-turbo] hint",
			},
			{
				type: "SYSTEM_MESSAGE",
				content: "[agy-fast] snapshot",
			},
			{
				type: "PLANNER_RESPONSE",
				step_index: 6,
				model: "gemini-4-neon",
				input_tokens: 145000,
				cache_read_tokens: 5000,
				created_at: new Date(t1).toISOString(),
			},
		]);
		const ignoredOut = runHook(
			contextGuardPath,
			{ conversationId: "cg-sys-ign", initialNumSteps: 10, transcriptPath: transcript },
			{ CONTEXT_GUARD_STATE_FILE: stateFile },
		);
		const ignoredNote = ignoredOut.injectSteps?.[0]?.systemMessage?.systemMessage || "";
		assert.doesNotMatch(ignoredNote, /async background <SYSTEM_MESSAGE>/);

		writeTranscript(transcript, [
			{
				type: "PLANNER_RESPONSE",
				step_index: 5,
				model: "gemini-4-neon",
				input_tokens: 10000,
				cache_read_tokens: 140000,
				created_at: new Date(t0).toISOString(),
			},
			{
				type: "SYSTEM_MESSAGE",
				content: "Background command `npm run build` exited with code 0.",
			},
			{
				type: "PLANNER_RESPONSE",
				step_index: 6,
				model: "gemini-4-neon",
				input_tokens: 145000,
				cache_read_tokens: 5000,
				created_at: new Date(t1).toISOString(),
			},
		]);
		const realOut = runHook(
			contextGuardPath,
			{ conversationId: "cg-sys-real", initialNumSteps: 10, transcriptPath: transcript },
			{ CONTEXT_GUARD_STATE_FILE: stateFile },
		);
		const realNote = realOut.injectSteps?.[0]?.systemMessage?.systemMessage || "";
		assert.match(realNote, /async background <SYSTEM_MESSAGE>/);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("context-guard: warn2 (~280K) emits actionable scratchpad anchor modelNote", () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-cg-w2-"));
	const transcript = path.join(tmp, "t.jsonl");
	const stateFile = path.join(tmp, "state.json");
	try {
		writeTranscript(transcript, [
			{
				type: "PLANNER_RESPONSE",
				step_index: 20,
				model: "gemini-4-neon",
				input_tokens: 20000,
				cache_read_tokens: 270000,
				created_at: new Date().toISOString(),
			},
		]);
		const out = runHook(
			contextGuardPath,
			{ conversationId: "cg-w2", initialNumSteps: 25, transcriptPath: transcript },
			{ CONTEXT_GUARD_STATE_FILE: stateFile },
		);
		const modelNote = out.injectSteps?.[0]?.systemMessage?.systemMessage || "";
		assert.match(modelNote, /agydietion scratchpad/);
		assert.match(modelNote, /\/compact/);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("read-guard: caps wide bounded reads at maxRange (400) instead of 300, including spill files", () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-rg-"));
	const spillDir = path.join(tmp, "Temp", "agy-turbo");
	fs.mkdirSync(spillDir, { recursive: true });
	const regularFile = path.join(tmp, "big.js");
	const spillFile = path.join(spillDir, "out-123.txt");
	const content = Array.from({ length: 1000 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
	fs.writeFileSync(regularFile, content, "utf8");
	fs.writeFileSync(spillFile, content, "utf8");
	try {
		// Regular wide bounded read -> capped at 400 (not 300)
		const wideReg = runHook(readGuardPath, {
			toolCall: { name: "read_file", args: { Path: regularFile, StartLine: 1, EndLine: 900 } },
		});
		assert.equal(wideReg.decision, "allow");
		assert.deepEqual(wideReg.overwrite, { StartLine: 1, EndLine: 400 });

		// Spill file explicit bounded read of exactly 400 -> untouched
		const exactSpill = runHook(readGuardPath, {
			toolCall: { name: "read_file", args: { Path: spillFile, StartLine: 1, EndLine: 400 } },
		});
		assert.equal(exactSpill.decision, "allow");
		assert.equal(exactSpill.overwrite, undefined);

		// Spill file wide bounded read -> capped at 400 (not 300)
		const wideSpill = runHook(readGuardPath, {
			toolCall: { name: "read_file", args: { Path: spillFile, StartLine: 51, EndLine: 900 } },
		});
		assert.equal(wideSpill.decision, "allow");
		assert.deepEqual(wideSpill.overwrite, { StartLine: 51, EndLine: 450 });
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});
