---
trigger: always_on
---

# Local `agy-fast` Overrides (Preserved Across Auto-Updates)

- **Iterative chains -> `agy-turbo` `repl_execute`**: Use `batch_search` for `>=2` independent same-turn queries. For iterative `search -> read -> search` chains across `>=3` files, switch to `mcp_agy-turbo_repl_execute` (`grep`/`read`) instead of chaining `batch_search` calls.
- **`batch_search` schema hygiene**: Keep `contextLines <= 10`, `maxResults` in `1..200`, `maxChars <= 8800`, `type` in `text|regex|glob|fuzzy|git`, `outputMode` in `content|files_with_matches|count`, and never pass extra query keys (e.g. `path2`) or a top-level `pattern` outside `queries`.
- **`apply_edits` anti-failure discipline**:
  - **No bare 1-line / brace-only targets without bounds**: in files `>300` lines, include `3–5` unique surrounding lines OR pass `startLine`/`endLine` (or `replaceAll: true` if every match should change) to avoid `target matched N times`.
  - **No giant memory-recalled targets**: copy `3–12` exact lines from the latest `read_file` instead of `20–50`-line blocks from memory, and re-read any file before sending a second `apply_edits` batch to it.
  - **Cap hunk count**: for `>15` mechanical hunks in one file or bulk refactors, use `mcp_agy-turbo_repl_execute` (`astRewrite` or script) instead of `30–70`-hunk `apply_edits` payloads (prevents overlaps and typos).
- **Prefix-cache synergy with `external-models` MCP sessions**:
  - Before calling `ask_external_model` / `start_external_task`, use `quick_outline` or `batch_search` to pinpoint exact symbol/function line ranges, then pass compact `path:start-end` slices into `file_paths` with a reusable `session_id` (instead of attaching whole files or broad directories).
  - Reuse the same `session_id` for follow-up questions on that topic: `external-models` locks the `system` prompt, deduplicates unchanged `attached_files` (including sub-ranges), and automatically re-sends a file if it changed on disk—so only pass newly discovered or edited ranges from `batch_search` / `quick_outline`.
  - Use `manage_external_session` (`list`, `get_history`, `clear`, `delete`) to inspect or clean up sessions rather than re-sending context from scratch.
