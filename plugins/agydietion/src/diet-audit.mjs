import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { estTokens, parseJsonc } from "./common.mjs";

const MAX_SCAN_FILE_BYTES = 256 * 1024;
const LOADER_RULE_MAX_BYTES = 24_000; // Per Antigravity docs/rules.md
const FREEHAND_BASELINE_TOKENS = 350;
const MANIFEST_CANDIDATES = [
	"plugin.json",
	".antigravity-plugin/plugin.json",
	".gemini-plugin/plugin.json",
];

function readTextSafeNoFollow(filePath, maxBytes = MAX_SCAN_FILE_BYTES) {
	try {
		const st = fs.lstatSync(filePath);
		if (st.isSymbolicLink() || !st.isFile()) return null;
		const size = st.size;
		if (size > maxBytes) {
			const fd = fs.openSync(filePath, "r");
			try {
				const buf = Buffer.allocUnsafe(maxBytes);
				const n = fs.readSync(fd, buf, 0, maxBytes, 0);
				return { text: buf.subarray(0, n).toString("utf8"), bytes: size, truncated: true };
			} finally {
				fs.closeSync(fd);
			}
		}
		const text = fs.readFileSync(filePath, "utf8");
		return { text, bytes: Buffer.byteLength(text, "utf8"), truncated: false };
	} catch {
		return null;
	}
}

function normalizeLine(line) {
	// Keep underscores so tool identifiers like read_file, apply_edits, batch_search remain intact
	return line
		.replace(/[`*~>#-]/g, " ")
		.replace(/\s+/g, " ")
		.trim()
		.toLowerCase();
}

function extractRuleSignals(text) {
	const normalizedLines = new Set();
	for (const raw of text.split(/\r?\n/)) {
		const norm = normalizeLine(raw);
		const alphaCount = (norm.match(/[a-z]/g) || []).length;
		if (norm.length >= 28 && alphaCount >= 16) normalizedLines.add(norm);
	}
	return normalizedLines;
}

function parseSkillFrontmatter(text) {
	const match = text.replace(/^\uFEFF/, "").match(/^---\r?\n([\s\S]*?)\r?\n---/);
	if (!match) return "";
	return match[1];
}

function scanMcpConfig(mcpPath) {
	const doc = readTextSafeNoFollow(mcpPath);
	if (!doc) return { servers: 0, eagerTools: [], lazyTools: [], implicitEagerServers: [], parseError: false };
	if (doc.truncated) {
		return { servers: 0, eagerTools: [], lazyTools: [], implicitEagerServers: [], parseError: true };
	}
	try {
		const parsed = parseJsonc(doc.text);
		const serversObj = parsed?.mcpServers && typeof parsed.mcpServers === "object" ? parsed.mcpServers : {};
		const eagerTools = [];
		const lazyTools = [];
		const implicitEagerServers = [];
		for (const [srvName, cfg] of Object.entries(serversObj)) {
			if (!cfg || typeof cfg !== "object") continue;
			const toolsObj = cfg.tools && typeof cfg.tools === "object" ? cfg.tools : null;
			if (!toolsObj || Object.keys(toolsObj).length === 0) {
				implicitEagerServers.push(srvName);
				continue;
			}
			for (const [toolName, tCfg] of Object.entries(toolsObj)) {
				const fq = `${srvName}.${toolName}`;
				if (tCfg && tCfg.eager === false) lazyTools.push(fq);
				else eagerTools.push(fq);
			}
		}
		return {
			servers: Object.keys(serversObj).length,
			eagerTools,
			lazyTools,
			implicitEagerServers,
			parseError: false,
		};
	} catch {
		return { servers: 0, eagerTools: [], lazyTools: [], implicitEagerServers: [], parseError: true };
	}
}

function scanSkills(pluginDir) {
	const skillsDir = path.join(pluginDir, "skills");
	const skills = [];
	try {
		const st = fs.lstatSync(skillsDir);
		if (st.isSymbolicLink() || !st.isDirectory()) return skills;
		for (const entry of fs.readdirSync(skillsDir, { withFileTypes: true })) {
			if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
			const skillMd = path.join(skillsDir, entry.name, "SKILL.md");
			const doc = readTextSafeNoFollow(skillMd);
			if (doc) {
				const fm = parseSkillFrontmatter(doc.text.slice(0, 2048));
				const indexBytes = Buffer.byteLength(fm || entry.name, "utf8");
				skills.push({
					name: entry.name,
					bodyBytes: doc.bytes,
					onDemandBodyTokensEst: estTokens(doc.bytes),
					indexTokensEst: estTokens(indexBytes),
				});
			}
		}
	} catch {
		// No skills directory
	}
	return skills;
}

function collectMarkdownFiles(dirPath, out = [], depth = 0) {
	if (depth > 3) return out;
	try {
		const st = fs.lstatSync(dirPath);
		if (st.isSymbolicLink() || !st.isDirectory()) return out;
		for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
			if (entry.isSymbolicLink()) continue;
			const full = path.join(dirPath, entry.name);
			if (entry.isDirectory()) {
				collectMarkdownFiles(full, out, depth + 1);
			} else if (entry.isFile() && entry.name.endsWith(".md")) {
				out.push(full);
			}
		}
	} catch {
		// Ignore missing/unreadable
	}
	return out;
}

function loadGlobalPluginStates(configPath) {
	if (!configPath) return {};
	const doc = readTextSafeNoFollow(configPath);
	if (!doc || doc.truncated) return {};
	try {
		const parsed = parseJsonc(doc.text);
		return parsed?.plugins && typeof parsed.plugins === "object" ? parsed.plugins : {};
	} catch {
		return {};
	}
}

function scanPluginDir(pluginDir, manifestFile, scope, pluginStateMap) {
	const dirName = path.basename(pluginDir);
	const manifestDoc = readTextSafeNoFollow(manifestFile);
	let pluginName = dirName;
	let manifestDisabled = false;
	let manifestParseError = false;
	if (manifestDoc && !manifestDoc.truncated) {
		try {
			const manifest = parseJsonc(manifestDoc.text);
			if (typeof manifest?.name === "string" && manifest.name.trim()) pluginName = manifest.name.trim();
			if (manifest?.disabled === true) manifestDisabled = true;
		} catch {
			manifestParseError = true;
		}
	}

	// Host config.json -> plugins[<dir>].enabled wins over manifest.disabled when present
	const hostEntry = pluginStateMap?.[dirName];
	const disabled = typeof hostEntry?.enabled === "boolean" ? !hostEntry.enabled : manifestDisabled;

	const ruleFiles = [];
	const mdPaths = collectMarkdownFiles(path.join(pluginDir, "rules"));
	for (const full of mdPaths) {
		const doc = readTextSafeNoFollow(full);
		if (!doc) continue;
		const effectiveBytes = Math.min(doc.bytes, LOADER_RULE_MAX_BYTES);
		ruleFiles.push({
			file: path.relative(path.join(pluginDir, "rules"), full),
			path: full,
			bytes: doc.bytes,
			effectiveBytes,
			truncatedByLoader: doc.bytes > LOADER_RULE_MAX_BYTES,
			lines: doc.text.split(/\r?\n/).length,
			estTokens: estTokens(effectiveBytes),
			signals: extractRuleSignals(doc.text),
		});
	}

	const mcp = scanMcpConfig(path.join(pluginDir, "mcp_config.json"));
	const hooksDoc = readTextSafeNoFollow(path.join(pluginDir, "hooks.json"));
	const skills = scanSkills(pluginDir);
	const ruleBytes = ruleFiles.reduce((sum, r) => sum + r.effectiveBytes, 0);
	const ruleTokens = ruleFiles.reduce((sum, r) => sum + r.estTokens, 0);
	const skillIndexTokens = skills.reduce((sum, s) => sum + s.indexTokensEst, 0);

	return {
		dir: dirName,
		name: pluginName,
		scope,
		path: pluginDir,
		disabled,
		manifestParseError,
		ruleBytes,
		ruleTokens,
		ruleFiles: ruleFiles.map(({ signals, ...rest }) => rest),
		_signals: ruleFiles.flatMap((r) => [...r.signals].map((s) => ({ plugin: pluginName, file: r.file, line: s }))),
		mcp,
		hasHooks: Boolean(hooksDoc),
		skillsCount: skills.length,
		skillIndexTokens,
		skills,
	};
}

function detectCrossPluginOverlaps(plugins) {
	const lineMap = new Map();
	const topicPatterns = [
		{ topic: "KV-cache / model switching", rx: /kv[- ]?cache|prefix[- ]?cache|plan mode.*cache|switch(?:ing)? models?/i },
		{ topic: "read_file line caps", rx: /read_file.*(?:250|300|310|400)|startline.*endline/i },
		{ topic: "apply_edits bestEffort / bounds", rx: /apply_edits|besteffort|hunkbesteffort/i },
		{ topic: "batch_search schema hygiene", rx: /batch_search|contextlines\s*<=\s*10/i },
		{ topic: "image >150k TTFT delegation", rx: /150k.*(?:image|ttft|screenshot)|ttft.*cliff/i },
	];
	const topicOwners = new Map(topicPatterns.map((t) => [t.topic, new Set()]));

	for (const p of plugins) {
		if (p.disabled) continue;
		for (const item of p._signals) {
			const prev = lineMap.get(item.line) || new Set();
			prev.add(item.plugin);
			lineMap.set(item.line, prev);

			for (const t of topicPatterns) {
				if (t.rx.test(item.line)) topicOwners.get(t.topic).add(item.plugin);
			}
		}
	}

	const exactDuplicates = [];
	for (const [line, owners] of lineMap.entries()) {
		if (owners.size >= 2) {
			exactDuplicates.push({ plugins: [...owners].sort(), snippet: line.slice(0, 110) });
		}
	}

	const topicOverlaps = [];
	for (const [topic, owners] of topicOwners.entries()) {
		if (owners.size >= 2) {
			topicOverlaps.push({ topic, plugins: [...owners].sort() });
		}
	}

	return {
		exactDuplicates: exactDuplicates.slice(0, 20),
		topicOverlaps,
	};
}

function walkAncestorsToRepoRoot(workspaceDir) {
	const dirs = [];
	let cur = path.resolve(workspaceDir);
	for (let i = 0; i < 12; i += 1) {
		dirs.push(cur);
		if (fs.existsSync(path.join(cur, ".git"))) break;
		const parent = path.dirname(cur);
		if (parent === cur) break;
		cur = parent;
	}
	return dirs;
}

/**
 * Read-only audit of installed plugins & workspace customizations.
 * Never modifies files or executes scanned plugin code.
 */
export function runDietAudit({
	globalPluginsDir = path.join(os.homedir(), ".gemini", "config", "plugins"),
	configPath = path.join(os.homedir(), ".gemini", "config", "config.json"),
	workspaceDir = null,
} = {}) {
	const pluginStateMap = loadGlobalPluginStates(configPath);
	const roots = [];
	if (globalPluginsDir && fs.existsSync(globalPluginsDir)) {
		roots.push({ dir: globalPluginsDir, scope: "global" });
	}

	const workspaceRules = [];
	const seenRulePaths = new Set();

	if (workspaceDir) {
		const ancestors = walkAncestorsToRepoRoot(workspaceDir);
		for (const anc of ancestors) {
			for (const rel of [".agents/plugins", ".agent/plugins", "_agents/plugins", "_agent/plugins"]) {
				const cand = path.join(anc, rel);
				if (fs.existsSync(cand)) roots.push({ dir: cand, scope: "workspace" });
			}
			for (const fname of ["AGENTS.md", "GEMINI.md"]) {
				const full = path.join(anc, fname);
				if (seenRulePaths.has(full)) continue;
				const doc = readTextSafeNoFollow(full);
				if (doc) {
					seenRulePaths.add(full);
					const effectiveBytes = Math.min(doc.bytes, LOADER_RULE_MAX_BYTES);
					workspaceRules.push({
						file: path.relative(anc, full),
						path: full,
						bytes: doc.bytes,
						effectiveBytes,
						truncatedByLoader: doc.bytes > LOADER_RULE_MAX_BYTES,
						estTokens: estTokens(effectiveBytes),
					});
				}
			}
			for (const relRules of [".agents/rules", ".agent/rules", "_agents/rules", "_agent/rules"]) {
				for (const full of collectMarkdownFiles(path.join(anc, relRules))) {
					if (seenRulePaths.has(full)) continue;
					const doc = readTextSafeNoFollow(full);
					if (!doc) continue;
					seenRulePaths.add(full);
					const effectiveBytes = Math.min(doc.bytes, LOADER_RULE_MAX_BYTES);
					workspaceRules.push({
						file: path.relative(anc, full),
						path: full,
						bytes: doc.bytes,
						effectiveBytes,
						truncatedByLoader: doc.bytes > LOADER_RULE_MAX_BYTES,
						estTokens: estTokens(effectiveBytes),
					});
				}
			}
		}
	}

	const scanned = [];
	for (const root of roots) {
		try {
			const st = fs.lstatSync(root.dir);
			if (st.isSymbolicLink() || !st.isDirectory()) continue;
			for (const entry of fs.readdirSync(root.dir, { withFileTypes: true })) {
				if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
				const pDir = path.join(root.dir, entry.name);
				const manifestFile = MANIFEST_CANDIDATES.map((f) => path.join(pDir, f)).find((f) => fs.existsSync(f));
				if (!manifestFile) continue;
				scanned.push(scanPluginDir(pDir, manifestFile, root.scope, root.scope === "global" ? pluginStateMap : {}));
			}
		} catch {
			// Skip unreadable root
		}
	}

	const overlaps = detectCrossPluginOverlaps(scanned);
	const activePlugins = scanned.filter((p) => !p.disabled);
	const totalRuleTokens =
		activePlugins.reduce((s, p) => s + p.ruleTokens, 0) +
		workspaceRules.reduce((s, r) => s + r.estTokens, 0);
	const totalSkillIndexTokens = activePlugins.reduce((s, p) => s + p.skillIndexTokens, 0);
	const totalEagerTools = activePlugins.reduce((s, p) => s + p.mcp.eagerTools.length, 0);
	const totalLazyTools = activePlugins.reduce((s, p) => s + p.mcp.lazyTools.length, 0);
	const implicitEagerServers = activePlugins.flatMap((p) =>
		p.mcp.implicitEagerServers.map((srv) => `${p.name}/${srv}`),
	);
	const mcpParseErrors = activePlugins.filter((p) => p.mcp.parseError).map((p) => p.name);
	const estEagerSchemaTokens = totalEagerTools * 180;
	const estTotalPrefixTokens = totalRuleTokens + totalSkillIndexTokens + estEagerSchemaTokens;
	const isLowerBound = implicitEagerServers.length > 0 || mcpParseErrors.length > 0;

	const recommendations = [];
	for (const p of [...activePlugins].sort((a, b) => b.ruleTokens - a.ruleTokens)) {
		if (p.ruleTokens >= 1200) {
			const target = 350;
			recommendations.push({
				priority: "high",
				plugin: p.name,
				estSavingsTokens: Math.max(0, p.ruleTokens - target),
				action: `Trim always-on rules (~${p.ruleTokens} tok) to <=${target} tok; move detailed manuals/tables into skills/*/SKILL.md (progressive disclosure).`,
			});
		}
		if (p.mcp.implicitEagerServers.length > 0) {
			recommendations.push({
				priority: "medium",
				plugin: p.name,
				estSavingsTokens: p.mcp.implicitEagerServers.length * 360,
				action: `Declare explicit tools map with eager: false on MCP server(s) ${p.mcp.implicitEagerServers.join(", ")} (currently unenumerated).`,
			});
		}
		if (p.mcp.eagerTools.length >= 3) {
			recommendations.push({
				priority: "medium",
				plugin: p.name,
				estSavingsTokens: p.mcp.eagerTools.length * 180,
				action: `Review ${p.mcp.eagerTools.length} eager MCP tools (${p.mcp.eagerTools.join(", ")}); mark non-every-chat tools eager: false.`,
			});
		}
	}
	if (overlaps.topicOverlaps.length > 0) {
		recommendations.push({
			priority: "high",
			plugin: "cross-plugin",
			estSavingsTokens: overlaps.topicOverlaps.length * 180,
			action: `Deduplicate ${overlaps.topicOverlaps.length} overlapping rule topics across plugins: ${overlaps.topicOverlaps.map((o) => `${o.topic} (${o.plugins.join(" + ")})`).join("; ")}.`,
		});
	}

	return {
		summary: {
			activePlugins: activePlugins.length,
			disabledPlugins: scanned.length - activePlugins.length,
			alwaysOnRuleTokensEst: totalRuleTokens,
			skillIndexTokensEst: totalSkillIndexTokens,
			eagerMcpTools: totalEagerTools,
			lazyMcpTools: totalLazyTools,
			implicitEagerServers,
			mcpParseErrors,
			eagerSchemaTokensEst: estEagerSchemaTokens,
			combinedPluginPrefixTokensEst: estTotalPrefixTokens,
			isLowerBound,
			vsFreehandPromptRatio: Number((totalRuleTokens / FREEHAND_BASELINE_TOKENS).toFixed(1)),
			note: "Token counts are byte/3.5 approximations capped at 24 KB per rule file, not exact model tokenizer counts.",
		},
		plugins: scanned
			.map(({ _signals, ...rest }) => rest)
			.sort((a, b) => b.ruleTokens - a.ruleTokens),
		workspaceRules,
		overlaps,
		recommendations,
	};
}

export function formatDietReport(report) {
	const s = report.summary;
	const boundPrefix = s.isLowerBound ? ">=" : "~";
	const implicitNote =
		s.implicitEagerServers.length > 0
			? ` (+${s.implicitEagerServers.length} unenumerated server(s): ${s.implicitEagerServers.join(", ")})`
			: "";
	const lines = [
		`# agydietion Prefix Diet Audit`,
		`- Active plugins: ${s.activePlugins} (disabled: ${s.disabledPlugins})`,
		`- Always-on rules (est): ~${s.alwaysOnRuleTokensEst} tokens (${s.vsFreehandPromptRatio}x FreeHand's ~350-tok prompt)`,
		`- Skill index frontmatter (est): ~${s.skillIndexTokensEst} tokens`,
		`- MCP tools: ${s.eagerMcpTools} eager (${boundPrefix}${s.eagerSchemaTokensEst} tok est) | ${s.lazyMcpTools} lazy${implicitNote}`,
		`- Combined plugin prefix overhead (est): ${boundPrefix}${s.combinedPluginPrefixTokensEst} tokens`,
		"",
		"## Per-Plugin Breakdown",
	];
	for (const p of report.plugins) {
		const status = p.disabled ? " [disabled]" : "";
		const mcpExtra = [
			p.mcp.implicitEagerServers.length > 0 ? `+${p.mcp.implicitEagerServers.length} unenumerated` : "",
			p.mcp.parseError ? "mcp_config parse error" : "",
		]
			.filter(Boolean)
			.join(", ");
		lines.push(
			`- **${p.name}** (${p.scope})${status}: rules ~${p.ruleTokens} tok (${p.ruleBytes} B) | skill index ~${p.skillIndexTokens} tok (${p.skillsCount} skills) | eager MCP: ${p.mcp.eagerTools.length}, lazy: ${p.mcp.lazyTools.length}${mcpExtra ? ` [${mcpExtra}]` : ""}${p.hasHooks ? " | hooks" : ""}`,
		);
	}
	if (report.overlaps.topicOverlaps.length > 0) {
		lines.push("", "## Cross-Plugin Duplicate Topics (Candidates)");
		for (const o of report.overlaps.topicOverlaps) {
			lines.push(`- ${o.topic}: ${o.plugins.join(", ")}`);
		}
	}
	if (report.recommendations.length > 0) {
		lines.push("", "## Recommendations");
		for (const r of report.recommendations) {
			lines.push(`- [${r.priority.toUpperCase()}] **${r.plugin}** (~-${r.estSavingsTokens} tok): ${r.action}`);
		}
	}
	lines.push("", `_${s.note}_`);
	return lines.join("\n");
}
