# Lean Coding Discipline: Checklist & Examples

## Avoid vs. Prefer

| Principle | Avoid | Prefer |
| :--- | :--- | :--- |
| **Step 0 Scope Gate** | Adding unrequested options, themes, or speculative config flags on a vague prompt | Shipping the smallest working core that satisfies the actual request |
| **Locate & Read** | Opening 5 full files sequentially to guess where a function lives, then re-reading the same lines before editing | One search for the symbol + callers (`batch_search` / `quick_outline`), followed by parallel ranged reads of exact blocks |
| **Reuse & Shortcuts** | Rewriting a helper that exists in `utils/`, reimplementing a native platform/stdlib feature, or leaving silent hacks | Reusing the codebase helper > stdlib / native platform feature (unless a house wrapper exists) > installed dep; marking deliberate limits with `shortcut: <limit>, <when to upgrade>` |
| **Root-Cause Diff** | Patching a bug at one call site while shared code stays broken, or touching a file across 3 turns | Grepping all callers first, fixing the root cause once in shared code, combining hunks per file (`apply_edits`), and leaving untouched lines alone |
| **Security Guards** | Dropping `isAdmin`, symlink/path-normalization, or rate/size checks during a refactor | Keeping every trust-boundary, escaping, symlink, rate/size, and bounds guard intact (when unsure, keep it) |
| **Tests & Verification** | Watered-down stub tests, streaming 1,000 lines of passing logs, or re-running green suites with no edits | Leaving 1 sharp test or `assert` on new non-trivial logic against real fixtures, running targeted quiet checks (`mcp_agy-turbo_repl_run_quiet` / `distill()`) without losing failure lines, then closing with a 1–2 line skipped/risk footer |

## Quiet Test Command Patterns

- **Python (`pytest`)**: `pytest -q tests/test_target.py` or `pytest -q --tb=short`
- **Node / Vitest / Jest**: `npx vitest run path/to/file.test.ts --reporter=dot` or `npm test -- --silent <pattern>`
- **Go**: `go test ./internal/pkg/...`
- **Rust (`cargo`)**: `cargo test target_name -q`
- **Windows tail (keep failure lines)**: `<cmd> 2>&1 | Select-Object -Last 30` (Unix: `| tail -n 30`)
- **Code Mode / Turbo**: `mcp_agy-turbo_repl_run_quiet` (`10–170s` builds/tests) or `return await distill((await $`pytest`.nothrow()).stdout)`

## Pre-Reply Checklist

1. **Scope gate**: Did you skip unrequested features/flags and mark any deliberate limit with `shortcut: <limit>, <when to upgrade>`?
2. **Root cause & callers**: Did you grep callers and fix shared root causes once, covering every variant and edge case?
3. **Interfaces**: Are exact interface, type, and config names preserved?
4. **Minimal diff**: Did untouched lines and unrelated comments remain unmodified?
5. **Guards intact**: Are all trust-boundary, auth, escaping, path/symlink, rate/size, and bounds checks preserved?
6. **Tests & verification**: Does new non-trivial logic have 1 concise real-fixture test/`assert`, and did the narrowest check pass **after** the last edit?
7. **Observed facts & footer**: Are you reporting only directly observed paths/symbols/results, ending with a 1–2 line footer of anything skipped/unverified and remaining risk?
