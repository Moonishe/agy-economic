---
name: lean-review
description: >-
  On-demand senior code review, whole-repo quality audit, and `shortcut:` debt ledger (read-only).
  Checks connected callers beyond the diff for bugs, security/data-loss risks, scale issues, missing tests, and bloat.
  Use for code review, PR/commit review, repo audit, finding bloat, or listing `shortcut:` debt.
license: MIT
metadata:
  author: Tamat21
  version: "1.0.0"
---

# Lean Review — Diff Review, Repo Audit & Shortcut Debt

Review code like the senior developer who gets paged when it breaks. Read-only: report findings, change no code until asked.

- **Mode router**:
  - **Diff / PR / commit / files (default)**: follow steps 1–4 below.
  - **Whole-repo / folder audit or `shortcut:` debt ledger**: also read [references/audit-and-debt.md](./references/audit-and-debt.md). To protect main-chat KV cache, delegate large whole-repo audits (`>5` files) to a read-only subagent (`Model: "flash"`) or aggregate via `mcp_agy-turbo_repl_execute` (`astOutline` / `astSearch` / `grep`) instead of reading dozens of files into main context.
- **Tauri / Rust / Svelte checks** (when applicable): verify `#[tauri::command]` ↔ frontend `invoke(...)` ↔ `ts-rs` bindings stay in sync, check for unawaited/leaked `tokio::spawn` tasks, SQLite lock contention, and panicking `.unwrap()` / `.expect()` on untrusted input in production paths.

## 1. Understand Connected Code First

- Scope: review what the user names (`uncommitted`, `staged`, branch, PR, or files); default to uncommitted changes or the latest commit.
- Never review a diff in isolation: read callers of every modified function, callees, tests, and config. When a signature, return shape, or side effect changes, grep every caller (`rg` / `ast-grep`).
- Trace the real data flow (input -> storage -> output) and infer expected load from README/config (single-user script vs multi-user concurrent service); state the assumed load.

## 2. Check in Strict Priority Order

1. **Bug**: wrong output, crash, missed edge case (empty, zero, off-by-one, rounding, time zones), caller broken outside the diff, or bug patched in one caller while shared code stays broken.
2. **Risk**: security holes (injection, auth/ownership bypass, weak randomness, leaked secrets, unvalidated user input) and data loss (swallowed errors, out-of-order writes, missing transaction).
3. **Scale**: breaks at expected load — check-then-write races, unbounded memory/lists, N+1 queries, `O(n^2)` hot paths, per-process state that must be shared.
4. **Missing test**: new non-trivial/risky logic (branch, parser, money, security, data write, bug fix) with no test that fails when it breaks (one sharp test, not coverage padding).
5. **Speed**: major slowdowns (problems); minor hot-loop wins (suggestions).
6. **Lean**: code to cut or simplify:
   - `delete`: dead code, unused flags/options, speculative features;
   - `reuse`: codebase already has a helper (cite exact path);
   - `stdlib / native`: stdlib or platform does it, or a dependency added for a few lines;
   - `yagni`: single-impl abstraction, pass-through wrapper, unused config;
   - `merge` / `split`: near-duplicate logic that must change together, or one function mixing unrelated jobs (split by job, never by line count).

## 3. Verification Gate (Zero Fluff)

- **Concrete failing case required**: state the exact input or condition that triggers the wrong outcome. No concrete case -> drop the finding.
- **Re-verify before reporting**: confirm callers exist, values can actually be empty/null, and "dead" code has no dynamic/test/config references.
- **Respect `shortcut:` comments**: a `shortcut: <limit>, <when to upgrade>` comment is an intentional decision, not a finding — unless expected load already crosses its limit.
- **Smallest fix wins**: prefer deleting code over adding layers/config. Zero style nitpicks, zero vague "consider..." remarks.

## 4. Output Format

Match the user's language; keep sentences short and direct.

1. `What this change does:` 2–3 sentences + assumed load.
2. Ranked findings across up to three non-empty groups (**Must fix**, **Should fix**, **Nice to have**), numbered continuously across groups (`1, 2, 3...`) so the user can reply `"fix 2 and 5"`. Every finding has 4 concise parts:
   - **Title** (`path/file.py:L40-52`)
   - **What this is:** 1 sentence on what the code does.
   - **Problem:** concrete failing input/scenario.
   - **Fix:** smallest complete change (1–2 lines).
   - **If we skip it:** real user/system consequence.
3. Footer:
   - `Verdict: Ship.` or `Verdict: fix <N> first.`
   - `Lean: -<N> lines possible.` (when lean findings exist).
   - `Not checked:` 1 line naming any important path not inspected or run.

If nothing fails the gate: `What this change does:`, then `Looks good. Ship.` + 1 line on what was checked.

## Attribution

Adapted from [DietrichGebert/ponytail](https://github.com/DietrichGebert/ponytail) (`ponytail-review`, `ponytail-audit`, `ponytail-debt`, MIT License).
