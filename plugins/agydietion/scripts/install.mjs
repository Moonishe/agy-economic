import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalPath } from "../src/common.mjs";

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TARGET_DIR = path.join(os.homedir(), ".gemini", "config", "plugins", "agydietion");

const REQUIRED_ITEMS = [
	"plugin.json",
	"package.json",
	"mcp_config.json",
	"hooks.json",
	"rules",
	"skills",
	"hooks",
	"src",
];
const OPTIONAL_ITEMS = ["README.md", "assets"];

function copyRecursive(src, dst) {
	const st = fs.lstatSync(src);
	if (st.isSymbolicLink()) return;
	if (st.isDirectory()) {
		fs.mkdirSync(dst, { recursive: true });
		for (const entry of fs.readdirSync(src)) {
			copyRecursive(path.join(src, entry), path.join(dst, entry));
		}
		return;
	}
	fs.mkdirSync(path.dirname(dst), { recursive: true });
	fs.copyFileSync(src, dst);
}

const dryRun = process.argv.includes("--dry-run");
const srcCanon = canonicalPath(PLUGIN_ROOT);
const dstCanon = canonicalPath(TARGET_DIR);
const norm = (p) => (process.platform === "win32" ? p.toLowerCase() : p);

console.log(`Source: ${srcCanon}`);
console.log(`Target: ${dstCanon}`);

if (norm(srcCanon) === norm(dstCanon)) {
	console.log("Source and target are identical (already installed in place). Nothing to do.");
	process.exit(0);
}

for (const item of REQUIRED_ITEMS) {
	if (!fs.existsSync(path.join(PLUGIN_ROOT, item))) {
		console.error(`Missing required plugin file/dir: ${item}`);
		process.exit(1);
	}
}

const copyItems = [
	...REQUIRED_ITEMS,
	...OPTIONAL_ITEMS.filter((item) => fs.existsSync(path.join(PLUGIN_ROOT, item))),
];

if (dryRun) {
	console.log(`[dry-run] Would stage and atomically install: ${copyItems.join(", ")}`);
	process.exit(0);
}

const parentDir = path.dirname(TARGET_DIR);
fs.mkdirSync(parentDir, { recursive: true });
const nonce = `${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
const stageDir = path.join(parentDir, `.agydietion-stage-${nonce}`);
const backupDir = path.join(parentDir, `.agydietion-backup-${nonce}`);

try {
	fs.mkdirSync(stageDir, { recursive: true });
	for (const item of copyItems) {
		copyRecursive(path.join(PLUGIN_ROOT, item), path.join(stageDir, item));
	}

	const hadExisting = fs.existsSync(TARGET_DIR);
	if (hadExisting) {
		fs.renameSync(TARGET_DIR, backupDir);
	}
	try {
		fs.renameSync(stageDir, TARGET_DIR);
	} catch (swapErr) {
		if (hadExisting && fs.existsSync(backupDir) && !fs.existsSync(TARGET_DIR)) {
			fs.renameSync(backupDir, TARGET_DIR);
		}
		throw swapErr;
	}
	if (hadExisting) {
		fs.rmSync(backupDir, { recursive: true, force: true });
	}
	console.log("Installed agydietion cleanly. Enable/manage it in Antigravity Customizations.");
} catch (err) {
	fs.rmSync(stageDir, { recursive: true, force: true });
	console.error(`Install failed (previous installation preserved): ${err?.message || String(err)}`);
	process.exit(1);
}
