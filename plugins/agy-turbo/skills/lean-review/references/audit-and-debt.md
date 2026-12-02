# Whole-Repo Audit & Shortcut Debt Ledger

Load this reference when running a full repository/folder audit or collecting `shortcut:` / `ponytail:` debt comments.

## Whole-Repo / Subtree Audit

1. **Map before deep-reading**:
   - Read `README`, build/deploy config, dependency manifest, entry points (main, routes, handlers, jobs, CLI commands), and test layout.
   - Use `ast-grep outline <dir> --items exports` (or batch outlines) to map the public surface cheaply instead of reading every file.
   - Infer expected load and state it explicitly in the opening summary.
2. **Trace high-consequence flows end to end**:
   - Prioritize user input, auth/permissions, money/billing, data writes, background jobs, and cross-process shared state.
   - On large repos, go deep where failure costs the most rather than skimming file by file, and list skipped areas under `Not checked:`.
3. **Apply the same priority & verification gates** from `SKILL.md` (`Bug -> Risk -> Scale -> Missing test -> Speed -> Lean`), with two extra rules:
   - Before marking code unused, search the entire tree including tests, fixtures, configs, and string/dynamic references.
   - Cap output at **20 highest-impact findings** (note how many minor ones were omitted).
4. **Audit footer**:
   - Start with `What this repo does:` (2–3 sentences + assumed load).
   - End with `Verdict:`, `Lean: -<N> lines, -<M> dependencies possible.` (if applicable), and `Not checked:`. If clean: `Healthy. Nothing to fix.` + 1 line on what was checked.

## Shortcut Debt Ledger (`shortcut:` / `ponytail:`)

Collect deliberate simplifications marked `shortcut: <limit>, <when to upgrade>` (or legacy `ponytail:`) so temporary ceilings do not silently rot.

1. **Scan** (skips `.git` and `.gitignore` paths):
   ```powershell
   git grep --no-index --exclude-standard -nE '(#|//|/[*]) ?(shortcut|ponytail):'
   ```
   *(If the user specifies another marker word such as `TODO` or `FIXME`, scan for that marker instead. Skip unrelated hits like "keyboard shortcut".)*
2. **Report** one row per marker grouped by file:
   `<file>:<line> — <what was simplified>. ceiling: <limit>. upgrade: <trigger>.`
   - Flag any marker missing an upgrade trigger with `[no-trigger]` (highest rot risk).
   - End with `<N> markers, <M> with no trigger.` (or `No shortcut debt. Clean ledger.` if none).
3. **Read-only by default**: write a ledger file (e.g. `SHORTCUT-DEBT.md`) only if the user asks to persist it.
