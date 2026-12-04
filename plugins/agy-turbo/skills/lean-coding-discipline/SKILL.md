---
name: lean-coding-discipline
description: Enforces token-efficient coding discipline for code implementation, bug-fix, and refactor tasks. Use when modifying code to gate scope, minimize turns, reuse existing helpers or native platform features, fix root causes once, write minimal complete diffs, preserve security guards, leave 1 sharp test on non-trivial logic, and run single-pass verification.
---

# Lean Coding Discipline

Apply this workflow to code implementation, bug-fix, and refactor tasks so edits stay small, complete, and verified in minimal turns.

## Scope & Precedence

- Applies only to code implementation, bug fixes, and refactors.
- Never overrides explicit user instructions, mandatory UI/accessibility/visual verification steps, copy or localization guidelines, or specialized investigation/security workflows.
- Always keep readable code, typed signatures where the language uses them, and appropriate tests.

## Workflow (Step 0 + Five Steps)

0. **Does It Need to Exist? (Scope Gate)**: Skip unrequested features, config flags, and speculative flexibility. Reduce vague requests to the smallest working core.
1. **Locate & Read Once**: Search before reading (`batch_search`, `grep`, or `quick_outline`) to locate exact definitions and callers. Read needed line ranges once; never re-read unchanged context. Batch `>=2` independent ops into a single turn.
2. **Reuse First & Mark Shortcuts**: Follow strict precedence: existing codebase helper > language stdlib or native platform feature (unless the codebase already has a house wrapper) > installed dependency > new custom code. Avoid speculative wrappers, config flags, or new dependencies. Mark deliberate simplifications with known limits as `shortcut: <limit>, <when to upgrade>` (tracked by `lean-review`).
3. **Root-Cause Minimal Complete Diff**: For bug fixes, grep all callers of the changed function first and fix the root cause once in shared code rather than patching a single call site. Consolidate edits per file into one pass (`apply_edits` or `edit_file`) and write new files once. Never reformat untouched lines. Preserve exact interface/symbol names and cover every required caller, variant, and edge case.
4. **Preserve Security Guards**: Keep trust-boundary input validation, auth/ownership checks, parameterized queries/escaping, path-traversal and symlink guards, rate/size/bounds/overflow checks, and data-loss error handling. When unsure, keep the guard.
5. **Test, Verify Once & Footer**: For new non-trivial logic (branches, loops, parsers, money, security, new script/app), leave 1 concise test or `assert` self-check against real fixtures (trivial edits need none). Run the narrowest real test/typecheck quietly without dropping failure lines (`-q`, `Select-Object -Last 30` on Windows, `| tail -n 30` on Unix, `distill()`, or `mcp_agy-turbo_repl_run_quiet`), then the wider suite once if cross-module impact is possible. End code replies with a 1–2 line footer noting anything skipped/unverified and any remaining risk.

See [references/checklist-and-examples.md](./references/checklist-and-examples.md) for quiet test commands and the pre-reply checklist.
