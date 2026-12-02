# Lean Coding Discipline: Checklist & Examples

## Avoid vs. Prefer

| Principle | Avoid | Prefer |
| :--- | :--- | :--- |
| **Locate & Read** | Opening 5 full files sequentially to guess where a function lives, then re-reading the same lines before editing | One search for the symbol + callers, followed by parallel ranged reads of the exact blocks needed |
| **Batching & Edits** | Making 4 separate single-file edits across 4 turns, or touching a file twice for two hunks | Combining hunks per file into one pass and dispatching independent file edits in a single turn |
| **Reuse & Scope** | Rewriting a helper that already exists in `utils/`, adding unrequested config flags, or reformatting untouched functions | Reusing the codebase helper (or stdlib), editing only what the requirement needs, and updating every affected caller |
| **Security Guards** | Dropping `isAdmin` / path-normalization checks or switching parameterized SQL to string interpolation during a refactor | Keeping every trust-boundary check intact and delegating to existing repository validation helpers |
| **Verification** | Streaming 1,000 lines of passing test output or re-running the full green suite after formatting comments | Running the targeted test with quiet flags against real fixtures, then the wider suite once if needed |

## Quiet Test Command Patterns

- **Python (`pytest`)**: `pytest -q tests/test_target.py` or `pytest -q --tb=short`
- **Node / Vitest / Jest**: `npx vitest run path/to/file.test.ts --reporter=dot` or `npm test -- --silent <pattern>`
- **Go**: `go test ./internal/pkg/...`
- **Rust (`cargo`)**: `cargo test target_name -q`
- **Code Mode distillation**: `return await distill((await $`pytest`.nothrow()).stdout)`

## Pre-Reply Checklist

1. Did every modified caller, variant, and edge case get updated?
2. Are exact interface, type, and config names preserved?
3. Did untouched lines and unrelated comments remain unmodified?
4. Are all trust-boundary, auth, escaping, path-traversal, and bounds checks intact?
5. Did the narrowest real test/typecheck pass **after** the last edit?
6. Are you reporting only directly observed file paths, symbols, and command results?
