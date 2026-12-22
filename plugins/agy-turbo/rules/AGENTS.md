# agy-turbo Routing, Context & Lean Coding

## 1. Routing & 3rd-Call Rule
- Use **`mcp_agy-turbo_repl_execute`** (`timeoutMs <= 170000`, pass `toolSummary` + `cwd`) for `>=2` dependent steps, `>=3`-file analysis (stop before a 3rd consecutive `read_file`/`batch_search` turn), AST ops (`astOutline`/`astSearch`/`astRewrite`/`astExtract`), `distill()` on `>2 KB` logs/JSON, UTF-8 `python(...)`, or lazy MCP (`mcp.call`).
- Use **`mcp_agy-turbo_repl_run_quiet`** for `10–170s` builds/tests (`cargo`, `vitest`, `tsc`, `npm run check/build`). Never call 2 `repl_run_quiet` in parallel in one turn (they serialize on stdio MCP; use `Promise.all([runQuiet(...), runQuiet(...)])` inside one `repl_execute` instead). For `>170s` or unpredictable finite builds/tests/audits, use `repl_execute` with `bgStart` + `bgWait` (logs to file; zero async `<SYSTEM_MESSAGE>` cache drops). Use `run_command` only for `<10s` commands (`WaitMsBeforeAsync: 5000–10000`) or persistent `IsDaemon: true` servers. Use `mcp_agy-turbo_repl_search_tools` for lazy MCP schemas.

## 2. Context & KV-Cache Hygiene
- Keep **1 chat = 1 model** (never switch model/effort or toggle Plan Mode mid-session) and avoid backgrounding `<=10s` commands.
- In `>150k` sessions or bulk QA/OCR, delegate image reads to a subagent returning text-only findings.
- Suggest `/compact` around 65–85% context with a 4-line anchor (save it via `agydietion` `scratchpad`).

## 3. Lean Coding Discipline
- Reuse existing helpers/stdlib before adding code; fix shared root causes once; preserve all security, bounds, and validation guards.
- Never overwrite `>80`-line files via `write_file(Overwrite=true)`; copy `3–12` exact lines for edits and pass `bestEffort: true` explicitly only when partial multi-file apply is safe (it is NOT auto-enabled).
- Leave 1 sharp test on new non-trivial logic, verify once, and end code replies with a 1–2 line skipped/risk footer.

**Skills:** `code-mode`, `ast-grep`, `lean-coding-discipline`, `lean-review`, `read-guard-lite`.
