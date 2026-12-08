# agy-fast Tool Routing

Batch N independent ops into 1 `agy-fast` call (`<=8.8 KB` output). Always pass a concise `toolSummary` and explicit `cwd`; never run 2 parallel calls to the same `agy-fast` tool in one turn.

| Task | Tool | Notes |
| :--- | :--- | :--- |
| `1–2` known ranges (`<=400` lines/call) | `read_file` | Unbounded `>=310`-line reads cap to `1..250` |
| Unknown file `>300` lines or `>=3` unknown files | `quick_outline` | Use `read_slices` (lazy via `call_mcp_tool`) only for `<=120`-line slices |
| `>=2` `text`/`regex`/`glob`/`fuzzy`/`git` queries | `batch_search` | `contextLines <= 10`, `maxResults` `1..200`, valid `type`/`outputMode`, no top-level `pattern` |
| `>=2` hunks, `>=2` files, or edit + `verify` | `apply_edits` | Omit bounds on unique blocks; set `bestEffort: true` explicitly when partial success across `>=3` files is OK (`hunkBestEffort: true` for large multi-hunk files) |
| `>=2` independent `<45s` shell checks | `run_checks` | `outputMode: "compact"` default; `10–170s` builds use `agy-turbo` `repl_run_quiet` |

- Start broad `batch_search` with `"files_with_matches"` / `"count"`. On `apply_edits` nested-arg corruption, do not retry — fall back to `edit_file`/`write_file`.
- Keep writes inside `cwd`; never call `apply_edits` in read-only Plan Mode.
- **Swarm workers** (no mounted MCP/rules): brief them with ranged `read_file`, `>150k`/bulk image delegation, and direct CLI (`node "<plugin>/dist/mcp-server.mjs" --cli check|search|outline|edit ...`).
