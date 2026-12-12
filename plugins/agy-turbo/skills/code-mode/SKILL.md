---
name: code-mode
description: Execute multi-step JavaScript pipelines in a Pi 1.0 QuickJS WASM sandbox with Claude Code $ shell/file helpers, built-in distill(), persistent store/load state, and plugin-aware lazy MCP orchestration via agy-turbo.
---

# Code Mode (`mcp_agy-turbo_repl_execute` & `mcp_agy-turbo_repl_search_tools`)

Combines **Claude Code** `$` / `$.pwsh` shell & positional file ergonomics with **Pi 1.0 QuickJS WASM** isolation, built-in **`distill()`**, and a **plugin-aware lazy MCP gateway**.

## 0. Read-Only Multi-File Investigation (3rd-Call Rule)

Before making a **3rd consecutive exploratory call** (`batch_search` / `read_file` / `quick_outline`) for the same question, collapse the remaining `grep` + `read`/`astOutline`/`astExtract` chain into **one `repl_execute` call** and return only the compact findings:

```js
// @options: {"max_output_tokens": 3000, "timeout_ms": 60000}
const g = await grep("fn handle_|struct Store", { path: "src-tauri/src", glob: "*.rs", contextLines: 2, limit: 60 });
const out = {};
for (const f of g.files.slice(0, 8)) {
	out[f] = await astOutline(f, { view: "signatures" });
}
const extracted = g.files[0] ? await astExtract(g.files[0], ["handle_event", "Store"]) : null;
return { hits: g.matches.slice(0, 40), outline: out, extracted };
```

## 1. Search -> Edit -> Verify in One Turn

```js
// @options: {"max_output_tokens": 2000, "timeout_ms": 60000}
const files = await grep("function retryPolicy", { path: "src", filesOnly: true });
if (files.length === 0) return { edited: null };
const target = files[0];
await edit(target, "maxAttempts: 3", "maxAttempts: 5");
const testRun = await $`npm test -- retryPolicy`.nothrow();
return { edited: target, exitCode: testRun.exitCode, summary: await distill(testRun.stdout) };
```

## 2. Direct Python (`lang: "python"`) & `digest()` / `compact()` / `distill()`

For pure Python (no JS `${}` or backtick escaping needed), pass `lang: "python"` (and optional `args: [...]`) directly to `repl_execute`:

```python
import json, sys
print("raw ${literal} `backtick`", sys.argv[1:])
```

Inside JS `repl_execute`, use `digest(data, { maxChars, query?, section?, lines? })` (JSON/HTML-to-MD/Markdown/diff/log distiller), `compact(logText, { maxChars? })`, or `distill(data, { sampleSize: 3, maxErrors: 50 })` (best for JSON/JSONL error arrays):

```js
const raw = await readJson("reports/audit.json");
return await distill(raw, { sampleSize: 3, maxErrors: 50 });
```

## 3. Long Builds (`>170s`) Without Cache-Breaking `<SYSTEM_MESSAGE>` (`bgStart` / `bgWait`)

For `>170s` builds (`cargo test --workspace`, `tauri build`) that exceed `repl_run_quiet`'s 170s cap, start them via `bgStart()` and poll synchronously with `bgWait()` inside `repl_execute` (keeps host `<SYSTEM_MESSAGE>` at zero):

```js
// @options: {"timeout_ms": 170000}
const { jobId } = await bgStart("cargo test --workspace");
return await bgWait(jobId, { timeoutMs: 145000 }); // if running: true, call bgWait(jobId) next turn
```

## 4. Stateful Pagination Across Calls (`store` / `load`)

`store()` commits in session memory only when the script exits without error:

```js
const cursor = (await load("scan_cursor")) ?? 0;
const all = await glob("src/**/*.ts");
const batch = all.slice(cursor, cursor + 20);
await store("scan_cursor", cursor + batch.length);
return { processed: batch.length, remaining: Math.max(0, all.length - cursor - batch.length) };
```

## 4. Plugin-Aware Lazy MCP Gateway

`McpBridge` auto-discovers `~/.gemini/config/mcp_config.json`, enabled `plugins/*/mcp_config.json` (expanding `${PLUGIN_ROOT}` / `${PLUGIN_DATA}` and supporting short aliases like `"context7"`), and `codemode-mcp.json`:

```js
const servers = await mcp.listServers();
const sig = await describeTool("context7.resolve-library-id");
return { servers: servers.map((s) => ({ name: s.name, aliases: s.aliases, tools: s.cachedToolCount })), sig: sig?.signature };
```

## 5. Embedded UTF-8 Python (Zero Quoting Bugs)

Always `await` globals and pass Python code via `String.raw\`...\`` (sent directly over UTF-8 `stdin` with `-X utf8`):

```js
const res = await python(String.raw`
import json, sys
print(json.dumps({"arg": sys.argv[1], "ok": True}, ensure_ascii=False))
`, { args: ["Привет — №1"] });
return JSON.parse(res.stdout);
```
