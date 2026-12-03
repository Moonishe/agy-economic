# AGY Turbo Routing, Context Guard & Lean Coding (`agy-turbo`)

## 1. Tool Routing (Complements Built-in & `agy-fast`)

| Task | Preferred Tool | Why |
| :--- | :--- | :--- |
| `1–2` small reads (`<=300` lines / targeted range) or 1 simple edit | Built-in `read_file` / `edit_file` | ~7ms local, 0 MCP overhead (pack `>=3` reads in 1 turn or `repl_execute`) |
| Independent parallel searches, outlines, multi-file edits, or checks | `agy-fast` (`batch_search`, `quick_outline`, `apply_edits`, `run_checks`) | 1 review for N parallel ops |
| **`10–170s` builds/tests** (incremental `cargo check/test`, `npm run check/build`, `tsc`, `vitest`, `svelte-check`) | **`mcp_agy-turbo_repl_run_quiet`** (`165s` default / `170s` cap; for `>170s` `cargo test --workspace`, cold `cargo build --release`, `tauri build` use `run_command`) | Synchronous (prevents async `<SYSTEM_MESSAGE>` cache drops; stays under 180s MCP limit) |
| **Multi-step chains** (`find -> parse -> edit -> test`), **code analysis/reads across `>=3` files**, **AST outline/search/scan/extract/codemod** (`astOutline`/`astSearch`/`astScan`/`astExtract`/`astRewrite`), **distilling `>2 KB` logs/JSON** (`distill`), **UTF-8 `python(...)`**, or **lazy MCP calls** | **`mcp_agy-turbo_repl_execute`** (60s default, `timeoutMs` up to `170000`; pass `toolSummary` + `cwd`) | Collapses 3–20 turns into 1; keeps raw dumps out of context |
| Discovering lazy/plugin MCP signatures | **`mcp_agy-turbo_repl_search_tools`** | Zero-spawn BM25 lookup |
| Single `<10s` shell cmd or long-running daemon/server (`IsDaemon: true`) | Built-in `run_command` | Direct execution (never use for 10–170s builds that go async) |

- **Code Mode Globals** (async — always `await`, raw JS, no fences): `` $`cmd` ``, `$.pwsh`, `read`, `readJson`, `write`, `edit`, `ls`, `glob`, `grep`, `astOutline`, `astSearch`, `astRewrite`, `astScan`, `astExtract`, `runQuiet`, `distill`, `bash`/`sh`, `pwsh`, `python`/`py`, `store`/`load`, `searchTools`, `describeTool`, `mcp.{listServers,connect,call,disconnect,listResources,readResource}`.
- Keep rarely used MCP servers lazy in `~/.gemini/config/codemode-mcp.json` or `plugins/agy-turbo/codemode-mcp.json` (0 prefix tokens).
- **External models (`external-models`)**: `mcp.call("external-models", "start_external_task" / "get_external_task", ...)` runs heavy `subq-savant-1.4` jobs async inside `repl_execute` without hitting the `180s` `ask_external_model` timeout.

## 2. Context Hygiene & KV-Cache Retention

- **Silent `read_file` guard**: unbounded reads `>310` lines cap to `1..250`; wide explicit ranges `>=450` lines cap to `+300`. Use `astOutline` / `quick_outline` + targeted ranges instead of paging sequentially.
- **KV-Cache discipline**: keep **1 chat = 1 model** (never switch models/effort or bounce `enter_plan_mode`/`exit_plan_mode` mid-session — each switch at `>=80K` burns ~180K fresh tokens; write follow-up plans as text); avoid toggling plugins mid-chat; avoid backgrounding `<=10s` commands (`manage_task`) whose `<SYSTEM_MESSAGE>` breaks prefix cache; delegate heavy exploration (`>15K` raw tokens) or `>150K`-context image audits to a subagent (`Model: "flash"`, `<500`-word text report).
- **Compaction anchor**: keep chats under ~65–85% of model ceiling; before `/compact`, leave a 4-line state anchor (modified files, last check, blockers, next step).

## 3. Lean Coding Discipline (Implementation, Bug-Fix & Refactor)

- **Reuse first**: existing helper > stdlib > installed dep > new code. Minimal complete diff covering all callers/edge cases; never weaken security/validation/error-handling guards.
- **Safe multi-edits**: `apply_edits` (`>=2` files) auto-enables `bestEffort: true` via `apply-edits-guard`; keep targets unique, re-read modified files before re-editing; use `astRewrite` (dry-run first, then `apply: true`) or `repl_execute` for mechanical multi-file refactors.
- **Verify once quietly**: fix all errors before re-running; use `mcp_agy-turbo_repl_run_quiet` (`10–170s` builds/tests) or targeted checks; never re-run green tests without edits.

## 4. Auto-Skill Triggers

- **`code-mode`**: `>=2` dependent steps, loops, multi-file analysis (`>=3` files), `runQuiet`, `distill()`, or lazy MCP calls.
- **`ast-grep`**: unfamiliar directory mapping (`astOutline`), structural AST queries (`astSearch`), or multi-file mechanical codemods (`astRewrite`).
- **`lean-coding-discipline`**: code implementation, bug-fix, and refactor tasks.
- **`lean-review`**: on-demand diff/PR review, whole-repo audit, or `shortcut:` debt ledger (read-only).
- **`read-guard-lite`**: after capped `read_file` or when preparing `/compact`.
