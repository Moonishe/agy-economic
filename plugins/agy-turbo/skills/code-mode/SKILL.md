---
name: code-mode
description: Execute multi-step JavaScript pipelines in a Pi 1.0 QuickJS WASM sandbox with Claude Code $ shell/file helpers, built-in distill(), persistent store/load state, and plugin-aware lazy MCP orchestration via agy-turbo.
---

# Code Mode (`mcp_agy-turbo_repl_execute` & `mcp_agy-turbo_repl_search_tools`)

Combines **Claude Code** `$` / `$.pwsh` shell & positional file ergonomics with **Pi 1.0 QuickJS WASM** isolation, built-in **`distill()`**, and a **plugin-aware lazy MCP gateway**.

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

## 2. Built-in `distill()` for Large JSON, JSONL, and Logs

```js
const raw = await readJson("reports/audit.json");
return await distill(raw, { sampleSize: 3, maxErrors: 50 });
```

## 3. Stateful Pagination Across Calls (`store` / `load`)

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
