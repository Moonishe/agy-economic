# agy-turbo for OpenCode — Agent Instructions

When `agy-turbo` MCP (`turbo_eval`, `turbo_run`) is enabled:

- **Builds, tests, and checks** (`npm test`, `vitest`, `tsc`, `svelte-check`, `cargo check/test/clippy`, `pytest`): use `turbo_run` instead of raw shell calls so output is ANSI-stripped, `\r`-normalized, and condensed to errors/summary.
- **Multi-step inspection or chained checks**: use a single `turbo_eval` call (`read`, `grep`, `glob`, `astOutline`, `astExtract`, `astSearch`, `runQuiet`, `Promise.all`) instead of loops of `Get-Content` / `Select-String` / repeated shell calls.
- **Parallel commands**: batch inside one `turbo_eval` with `Promise.all([runQuiet(...), runQuiet(...)])` rather than issuing multiple `turbo_run` calls in parallel (stdio MCP serializes them).
- **Simple single-file reads / targeted edits**: OpenCode's native `read`, `edit`, and `grep` remain fine.
- **Subagents**: to start a NEW subagent, omit `sessionID` and `model` completely.
