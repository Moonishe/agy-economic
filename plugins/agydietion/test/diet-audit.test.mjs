import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { formatDietReport, runDietAudit } from "../src/diet-audit.mjs";

test("diet-audit: JSONC/BOM manifests, config.json override, alt manifest, 24KB cap, skill index, read_file overlap, no table-sep false positive", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "agydietion-diet-"));
	const cfgPath = path.join(root, "config.json");
	try {
		const p1 = path.join(root, "alpha");
		const p2 = path.join(root, "beta");
		const p3 = path.join(root, "gamma-disabled");
		fs.mkdirSync(path.join(p1, "rules"), { recursive: true });
		fs.mkdirSync(path.join(p1, "skills", "demo"), { recursive: true });
		fs.mkdirSync(path.join(p2, ".antigravity-plugin"), { recursive: true });
		fs.mkdirSync(path.join(p2, "rules"), { recursive: true });
		fs.mkdirSync(path.join(p3, "rules"), { recursive: true });

		// BOM + JSONC comments + trailing comma
		fs.writeFileSync(
			path.join(p1, "plugin.json"),
			'\uFEFF{\n  // JSONC comment\n  "name": "alpha",\n}\n',
		);
		fs.writeFileSync(
			path.join(p1, "rules", "AGENTS.md"),
			[
				"# Alpha Rules",
				"| :--- | :--- | :--- | :--- | :--- | :--- | :--- |",
				"Keep 1 chat = 1 model: never switch models or toggle Plan Mode mid-session because KV-cache resets.",
				"Unbounded read_file calls >=310 lines cap to 1..250 lines automatically.",
				"x".repeat(26000), // exceeds 24,000-byte loader cap
			].join("\n"),
		);
		fs.writeFileSync(
			path.join(p1, "skills", "demo", "SKILL.md"),
			"---\nname: demo\ndescription: Short always-indexed skill description.\n---\n" + "body\n".repeat(500),
		);
		fs.writeFileSync(
			path.join(p1, "mcp_config.json"),
			'\uFEFF{\n  "mcpServers": {\n    "a": {\n      "command": "node",\n      "tools": { "t1": { "eager": true }, "t2": { "eager": false }, }\n    },\n    "unlisted": { "command": "node" },\n  }\n}\n',
		);

		// Alternate manifest location (.antigravity-plugin/plugin.json)
		fs.writeFileSync(path.join(p2, ".antigravity-plugin", "plugin.json"), JSON.stringify({ name: "beta" }));
		fs.writeFileSync(
			path.join(p2, "rules", "AGENTS.md"),
			[
				"# Beta Rules",
				"| :--- | :--- | :--- | :--- | :--- | :--- | :--- |",
				"Keep 1 chat = 1 model: never switch models or toggle Plan Mode mid-session because KV-cache resets.",
				"Avoid unbounded read_file calls >=310 lines; always read targeted line ranges.",
			].join("\n"),
		);

		// Disabled via host config.json override even though plugin.json says enabled
		fs.writeFileSync(path.join(p3, "plugin.json"), JSON.stringify({ name: "gamma" }));
		fs.writeFileSync(path.join(p3, "rules", "AGENTS.md"), "# Should be ignored because disabled in config.json\n");
		fs.writeFileSync(cfgPath, JSON.stringify({ plugins: { "gamma-disabled": { enabled: false } } }));

		const report = runDietAudit({ globalPluginsDir: root, configPath: cfgPath });
		assert.equal(report.summary.activePlugins, 2);
		assert.equal(report.summary.disabledPlugins, 1);
		assert.equal(report.summary.eagerMcpTools, 1);
		assert.equal(report.summary.lazyMcpTools, 1);
		assert.deepEqual(report.summary.implicitEagerServers, ["alpha/unlisted"]);
		assert.equal(report.summary.isLowerBound, true);
		assert.ok(report.summary.skillIndexTokensEst > 0);

		const alpha = report.plugins.find((p) => p.name === "alpha");
		assert.equal(alpha.ruleFiles[0].truncatedByLoader, true);
		assert.equal(alpha.ruleFiles[0].effectiveBytes, 24000);

		// read_file overlap MUST match (underscores preserved!), and table separator must NOT be in exactDuplicates
		assert.ok(report.overlaps.topicOverlaps.some((o) => o.topic === "read_file line caps"));
		assert.ok(report.overlaps.exactDuplicates.every((d) => !d.snippet.includes(":---")));

		const md = formatDietReport(report);
		assert.match(md, /agydietion Prefix Diet Audit/);
		assert.match(md, /unenumerated/);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});
