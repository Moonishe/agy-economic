import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const SERVER_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "mcp-server.mjs");

test("mcp-server: stdio framing, protocol negotiation, >4MiB overflow recovery, validation, and batching", async () => {
	const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "agydietion-mcp-"));
	const child = spawn(process.execPath, [SERVER_PATH], {
		env: { ...process.env, PLUGIN_DATA: dataDir },
		stdio: ["pipe", "pipe", "pipe"],
	});

	const lines = [];
	let stdoutBuf = Buffer.alloc(0);
	child.stdout.on("data", (d) => {
		stdoutBuf = Buffer.concat([stdoutBuf, d]);
		let nl = stdoutBuf.indexOf(0x0a);
		while (nl !== -1) {
			const line = stdoutBuf.subarray(0, nl).toString("utf8").trim();
			stdoutBuf = stdoutBuf.subarray(nl + 1);
			if (line) lines.push(JSON.parse(line));
			nl = stdoutBuf.indexOf(0x0a);
		}
	});

	const waitForCount = (n, timeoutMs = 5000) =>
		new Promise((resolve, reject) => {
			const start = Date.now();
			const tick = () => {
				if (lines.length >= n) return resolve();
				if (Date.now() - start > timeoutMs) return reject(new Error(`Expected ${n} replies, got ${lines.length}`));
				setTimeout(tick, 15);
			};
			tick();
		});

	try {
		// Split initialize with unsupported bogus version -> negotiates down to 2025-03-26
		const initReq = JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: { protocolVersion: "1999-bogus", capabilities: {} },
		}) + "\n";
		child.stdin.write(initReq.slice(0, 18));
		child.stdin.write(initReq.slice(18));
		await waitForCount(1);
		assert.equal(lines[0].result.protocolVersion, "2025-03-26");

		// Notification suppressed; batch request handled cleanly
		child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
		child.stdin.write(
			JSON.stringify([
				{ jsonrpc: "2.0", id: 2, method: "ping" },
				{ jsonrpc: "2.0", method: "notifications/progress" },
				{ jsonrpc: "2.0", id: 3, method: "tools/list" },
			]) + "\n",
		);
		await waitForCount(2);
		assert.equal(Array.isArray(lines[1]), true);
		assert.equal(lines[1].length, 2);
		assert.deepEqual(
			lines[1][1].result.tools.map((t) => t.name).sort(),
			["diet_audit", "scratchpad", "snapshot_list", "snapshot_undo"],
		);

		// Unknown tool with non-object arguments -> -32602; invalid enum -> tool isError:true; invalid id type -> -32600
		child.stdin.write(
			JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "nope", arguments: [] } }) + "\n",
		);
		child.stdin.write(
			JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "diet_audit", arguments: { format: "xml" } } }) + "\n",
		);
		child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: { bad: 1 }, method: "ping" }) + "\n");
		await waitForCount(5);
		assert.equal(lines[2].error.code, -32602);
		assert.equal(lines[3].result.isError, true);
		assert.equal(lines[4].error.code, -32600);
		assert.equal(lines[4].id, null);

		// Oversized >4 MiB line arriving WITH newline AND split across chunks must reject (-32700) and stay synchronized for next ping!
		const huge = `{"jsonrpc":"2.0","id":6,"method":"ping","params":"${"a".repeat(4 * 1024 * 1024 + 100)}"}\n`;
		child.stdin.write(huge);
		child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "ping" }) + "\n");
		await waitForCount(7);
		assert.equal(lines[5].error.code, -32700);
		assert.equal(lines[6].id, 7);
		assert.deepEqual(lines[6].result, {});
	} finally {
		child.stdin.end();
		child.kill();
		fs.rmSync(dataDir, { recursive: true, force: true });
	}
});
