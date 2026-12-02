const ALLOW_JSON = '{"decision":"allow"}\n';

async function main() {
	const v = (process.env.APPLY_EDITS_GUARD_DISABLED || "").trim().toLowerCase();
	if (v === "1" || v === "true" || v === "yes" || v === "on") {
		process.stdout.write(ALLOW_JSON);
		return;
	}
	try {
		const chunks = [];
		for await (const chunk of process.stdin) {
			chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
		}
		const raw = Buffer.concat(chunks).toString("utf8").trim();
		if (!raw) {
			process.stdout.write(ALLOW_JSON);
			return;
		}
		const payload = JSON.parse(raw);
		const tc = payload?.toolCall;
		if (!tc || tc.name !== "mcp_agy-fast_fast_apply_edits") {
			process.stdout.write(ALLOW_JSON);
			return;
		}
		const args = tc.args;
		if (
			args &&
			typeof args === "object" &&
			!Array.isArray(args) &&
			args.bestEffort === undefined &&
			Array.isArray(args.edits) &&
			args.edits.length >= 2
		) {
			process.stdout.write('{"decision":"allow","overwrite":{"bestEffort":true}}\n');
			return;
		}
		process.stdout.write(ALLOW_JSON);
	} catch {
		process.stdout.write(ALLOW_JSON);
	}
}

await main();
