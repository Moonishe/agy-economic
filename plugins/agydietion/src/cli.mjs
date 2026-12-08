import { parseArgs } from "node:util";
import { formatDietReport, runDietAudit } from "./diet-audit.mjs";
import { clearScratchpad, deleteScratchpadEntry, getScratchpad, setScratchpadEntry } from "./scratchpad.mjs";
import { listCheckpoints, undoCheckpoint } from "./snapshots.mjs";

const USAGE = [
	"Usage: node src/cli.mjs <command> [options]",
	"  diet [--workspace <dir>] [--plugins-dir <dir>] [--config <path>] [--json]",
	"  snapshots [--workspace <dir>] [--conv <id>]",
	"  undo [--workspace <dir>] [--conv <id>] [--id <snap>] [--apply] [--force]",
	"  scratchpad <get|set <k> <v>|delete <k>|clear> [--conv <id>]",
].join("\n");

const [, , cmd, ...rest] = process.argv;

function requireNonEmpty(values, name) {
	if (Object.prototype.hasOwnProperty.call(values, name)) {
		const v = String(values[name] || "").trim();
		if (!v || v.startsWith("--")) {
			throw new Error(`Option --${name} requires a non-empty value`);
		}
		return v;
	}
	return null;
}

try {
	if (!cmd || cmd === "-h" || cmd === "--help") {
		console.log(USAGE);
		process.exit(0);
	}

	switch (cmd) {
		case "diet": {
			const { values } = parseArgs({
				args: rest,
				options: {
					workspace: { type: "string" },
					"plugins-dir": { type: "string" },
					config: { type: "string" },
					json: { type: "boolean", default: false },
				},
				strict: true,
				allowPositionals: false,
			});
			const ws = requireNonEmpty(values, "workspace") || process.cwd();
			const pluginsDir = requireNonEmpty(values, "plugins-dir");
			const cfg = requireNonEmpty(values, "config");
			const report = runDietAudit({
				workspaceDir: ws,
				...(pluginsDir ? { globalPluginsDir: pluginsDir } : {}),
				...(cfg ? { configPath: cfg } : {}),
			});
			console.log(values.json ? JSON.stringify(report, null, 2) : formatDietReport(report));
			break;
		}
		case "snapshots": {
			const { values } = parseArgs({
				args: rest,
				options: {
					workspace: { type: "string" },
					conv: { type: "string" },
				},
				strict: true,
				allowPositionals: false,
			});
			const ws = requireNonEmpty(values, "workspace") || process.cwd();
			const conv = requireNonEmpty(values, "conv") || "default";
			console.log(JSON.stringify(listCheckpoints(ws, conv), null, 2));
			break;
		}
		case "undo": {
			const { values } = parseArgs({
				args: rest,
				options: {
					workspace: { type: "string" },
					conv: { type: "string" },
					id: { type: "string" },
					apply: { type: "boolean", default: false },
					force: { type: "boolean", default: false },
				},
				strict: true,
				allowPositionals: false,
			});
			const ws = requireNonEmpty(values, "workspace") || process.cwd();
			const conv = requireNonEmpty(values, "conv") || "default";
			const id = requireNonEmpty(values, "id");
			const res = undoCheckpoint(ws, conv, {
				checkpointId: id,
				dryRun: !values.apply,
				force: Boolean(values.force),
			});
			console.log(JSON.stringify(res, null, 2));
			break;
		}
		case "scratchpad": {
			const { values, positionals } = parseArgs({
				args: rest,
				options: {
					conv: { type: "string" },
				},
				strict: true,
				allowPositionals: true,
			});
			const conv = requireNonEmpty(values, "conv") || "default";
			const [action, key, val] = positionals;
			if (!action || action === "get") {
				console.log(JSON.stringify(getScratchpad(conv), null, 2));
			} else if (action === "set") {
				if (!key || val === undefined) {
					throw new Error("scratchpad set requires <key> and <value>");
				}
				console.log(JSON.stringify(setScratchpadEntry(conv, key, val), null, 2));
			} else if (action === "delete") {
				if (!key) throw new Error("scratchpad delete requires <key>");
				console.log(JSON.stringify(deleteScratchpadEntry(conv, key), null, 2));
			} else if (action === "clear") {
				console.log(JSON.stringify(clearScratchpad(conv), null, 2));
			} else {
				throw new Error(`Unknown scratchpad action: ${action}`);
			}
			break;
		}
		default:
			console.error(`Unknown command: ${cmd}\n${USAGE}`);
			process.exitCode = 2;
	}
} catch (err) {
	console.error(`Error: ${err?.message || String(err)}`);
	process.exitCode = 2;
}
