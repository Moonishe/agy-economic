---
name: lean-coding-discipline
description: Enforces token-efficient coding discipline for code implementation, bug-fix, and refactor tasks. Use when modifying code to minimize turns, avoid redundant file reads, reuse existing helpers, write minimal complete diffs, preserve security guards, and run single-pass verification.
---

# Lean Coding Discipline

Apply this workflow to code implementation, bug-fix, and refactor tasks so edits stay small, complete, and verified in minimal turns.

## Scope & Precedence

- Applies only to code implementation, bug fixes, and refactors.
- Never overrides explicit user instructions, mandatory UI/accessibility/visual verification steps, copy or localization guidelines, or specialized investigation/security workflows.
- Always keep readable code, typed signatures where the language uses them, and appropriate tests.

## Five-Step Workflow

1. **Locate & Read Once**: Search before reading (`batch_search`, `grep`, or `quick_outline`) to locate exact definitions and callers. Read needed line ranges once; never re-read unchanged context. Batch `>=2` independent ops into a single turn.
2. **Reuse First**: Follow strict precedence: existing codebase helper > language stdlib > installed dependency > new custom code. Avoid speculative wrappers, config flags, or new dependencies.
3. **Minimal Complete Diff**: Consolidate edits per file into one pass (`apply_edits` or `edit_file`) and write new files once. Never reformat untouched lines. Preserve exact interface/symbol names and cover every required caller, variant, and edge case.
4. **Preserve Security Guards**: Keep trust-boundary input validation, auth/ownership checks, parameterized queries/escaping, path-traversal guards, bounds/overflow checks, and data-loss error handling.
5. **Verify Once & Stop**: Run the narrowest real test/typecheck quietly (`-q`, `| tail -n 30`, or `distill()`), then the wider suite once if cross-module impact is possible. Mentally verify all requirements against the final diff, then stop.

See [references/checklist-and-examples.md](./references/checklist-and-examples.md) for quiet test commands and the pre-reply checklist.
