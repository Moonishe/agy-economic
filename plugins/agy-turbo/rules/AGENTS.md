# AGY Turbo Routing, Context Guard & Lean Coding (`agy-turbo`)

## 1. Tool Routing (Complements Built-in & `agy-fast`)

| Task | Preferred Tool | Why |
| :--- | :--- | :--- |
| `1–2` targeted reads **when you already know the exact file+range** (`<=300` lines) or 1 simple edit | Built-in `read_file` / `edit_file` | Direct local read/edit for known targets only (never chain exploratory reads across turns) |
| **Independent** parallel searches (no follow-up `read_file` chain needed), outlines, multi-file edits, or checks | `agy-fast` (`batch_search`, `quick_outline`, `apply_edits`, `run_checks`) | 1 review for N independent parallel ops |
| **`10–170s` builds/tests** (incremental `cargo check/test`, `npm run check/build`, `tsc`, `vitest`, `svelte-check`) | **`mcp_agy-turbo_repl_run_quiet`** (`165s` default / `170s` cap; for `>170s` `cargo test --workspace`, cold `cargo build --release`, `tauri build` use `run_command`) | Synchronous (prevents async `<SYSTEM_MESSAGE>` cache drops; stays under 180s MCP limit) |
| **Multi-step chains** (`find -> parse -> edit -> test`), **code analysis/reads across `>=3` files**, **AST outline/search/scan/extract/codemod** (`astOutline`/`astSearch`/`astScan`/`astExtract`/`astRewrite`), **distilling `>2 KB` logs/JSON** (`distill`), **UTF-8 `python(...)`**, or **lazy MCP calls** | **`mcp_agy-turbo_repl_execute`** (60s default, `timeoutMs` up to `170000`; pass `toolSummary` + `cwd`) | Collapses 3–20 turns into 1; keeps raw dumps out of context |
| **External model multi-turn review / persistent context** | **`external-models`** (`ask_external_model` / `start_external_task` with `session_id`, `manage_external_session`) paired with `agy-fast` + `agy-turbo` | External model keeps its own persistent prefix-cached context (`sessions/<id>.json`), deduplicates `attached_files`, and slashes repeat input tokens |
| Discovering lazy/plugin MCP signatures | **`mcp_agy-turbo_repl_search_tools`** | Zero-spawn BM25 lookup |
| Single `<10s` shell cmd or long-running daemon/server (`IsDaemon: true`) | Built-in `run_command` | Direct execution (never use for 10–170s builds that go async) |

- **3rd-call rule (Stop-the-Loop)**: If you are about to make a **3rd consecutive exploratory call** (`batch_search`/`read_file`/`quick_outline`) for the same question (or read `>=3` files / `>=2` slices of a `>300`-line file), stop and do the rest in **ONE `mcp_agy-turbo_repl_execute`** (`grep` -> pick files -> `read`/`astOutline`/`astExtract` -> return compact summary):
  ```js
  const g = await grep("fn handle_|struct Store", { path: "src-tauri/src", glob: "*.rs", contextLines: 2, limit: 60 });
  const out = {};
  for (const f of g.files.slice(0, 8)) out[f] = await astOutline(f, { view: "signatures" });
  return { hits: g.matches.slice(0, 40), outline: out };
  ```

- **Code Mode Globals** (async — always `await`, raw JS, no fences): `` $`cmd` ``, `$.pwsh`, `read`, `readJson`, `write`, `edit`, `ls`, `glob`, `grep`, `astOutline`, `astSearch`, `astRewrite`, `astScan`, `astExtract`, `runQuiet`, `distill`, `bash`/`sh`, `pwsh`, `python`/`py`, `store`/`load`, `searchTools`, `describeTool`, `mcp.{listServers,connect,call,disconnect,listResources,readResource}`.
- Keep rarely used MCP servers lazy in `~/.gemini/config/codemode-mcp.json` or `plugins/agy-turbo/codemode-mcp.json` (0 prefix tokens).
- **External models (`external-models`) + prefix-cache synergy**:
  - For normal/long queries, call `start_external_task` + `get_external_task({ job_ids, wait_seconds: 120 })` directly (no `schedule` polling). Always pass a reusable `session_id` per topic/review so the external model preserves its own prefix-cached context (`system` stays fixed; `attached_files` auto-deduplicate; use `reset_session: true` only to start fresh; inspect/clear/delete with `manage_external_session`).
  - Combine all 3 plugins to minimize tokens on both sides: locate exact ranges with `agy-fast` (`quick_outline`, `batch_search`) or `agy-turbo` (`astOutline`, `astExtract`), attach compact `path:start-end` slices once into `session_id`, and use `distill()` in `repl_execute` to compress huge logs/JSON before passing summaries to the external-model session (optionally calling `mcp.call("external-models", "ask_external_model", { session_id, prompt })` or `manage_external_session` inside `repl_execute` when piping distilled data without dumping raw text into the main chat).

## 2. Context Hygiene & KV-Cache Retention

- **Silent `read_file` guard**: unbounded reads `>=310` lines cap to `1..250`; explicit ranges `<=400` lines/call (`>400` cap to `+300`; `StartLine`-only reads cap to `+400`). For unknown `>300`-line files, use `astOutline` / `quick_outline` + targeted ranges instead of paging sequentially.
- **KV-Cache discipline**: keep **1 chat = 1 model** (never switch models/effort or bounce `enter_plan_mode`/`exit_plan_mode` mid-session — each switch at `>=80K` burns ~180K fresh tokens; write follow-up plans as text); avoid toggling plugins mid-chat; avoid backgrounding `<=10s` commands (`manage_task`) whose `<SYSTEM_MESSAGE>` breaks prefix cache; delegate heavy exploration (`>15K` raw tokens) or `>150K`-context image audits to a subagent (`Model: "flash"`, `<500`-word text report).
- **Compaction anchor**: keep chats under ~65–85% of model ceiling; before `/compact`, leave a 4-line state anchor (modified files, last check, blockers, next step).

## 3. Lean Coding Discipline (Implementation, Bug-Fix & Refactor)

- **Step 0 & Reuse first**: skip unrequested features/flags (smallest working core); existing helper > stdlib / native platform feature (unless house wrapper exists) > installed dep > new code; mark deliberate limits with `shortcut: <limit>, <when to upgrade>`.
- **Root-cause minimal diff**: for bug fixes, grep all callers first and fix shared root cause once; preserve all security/validation/symlink/rate/bounds guards (when unsure, keep the guard). Never overwrite an existing `>80`-line file wholesale via `write_file(Overwrite=true)` — patch with targeted edits.
- **Safe multi-edits**: `apply-edits-guard` preserves atomicity (no implicit override) and pre-flight rejects duplicate (`>=2` matches) or overlapping hunk targets in one `deny`; pass `bestEffort: true` explicitly for `>=3` files (per-file) and `hunkBestEffort: true` for large multi-hunk files (per-hunk). Copy `3–12` exact lines from the latest read (never bare 1-line targets without `startLine`/`endLine` in `>300`-line files, nor `20–50`-line targets from memory), re-read modified files before re-editing, and use `astRewrite` (dry-run first, then `apply: true`) or `repl_execute` instead of `>15`-hunk `apply_edits` batches.
- **Test, verify once & footer**: leave 1 sharp test/`assert` on new non-trivial logic (real fixtures; none for trivial edits); fix all errors before re-running via `mcp_agy-turbo_repl_run_quiet` (`10–170s`) or targeted quiet checks; end code replies with a 1–2 line skipped/risk footer.

## 4. Auto-Skill Triggers

- **`code-mode`**: `>=2` dependent steps, loops, multi-file analysis (`>=3` files), `runQuiet`, `distill()`, or lazy MCP calls.
- **`ast-grep`**: unfamiliar directory mapping (`astOutline`), structural AST queries (`astSearch`), or multi-file mechanical codemods (`astRewrite`).
- **`lean-coding-discipline`**: code implementation, bug-fix, and refactor tasks.
- **`lean-review`**: on-demand diff/PR review, whole-repo audit, or `shortcut:` debt ledger (read-only).
- **`read-guard-lite`**: after capped `read_file` or when preparing `/compact`.
