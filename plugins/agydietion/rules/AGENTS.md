# AGY Dietion (Ultra-Lean Companion)

- Shadow-Git checkpoints run automatically around mutating turns (stored outside project `.git`). Preview before restoring via lazy MCP `agydietion` (`snapshot_list`, `snapshot_undo` with `dryRun: true`).
- Before `/compact` on long sessions, save a tiny working anchor in lazy MCP `scratchpad` (auto-rehydrated as untrusted notes after probable compaction).
- Run lazy MCP `diet_audit` (or load skill `agydietion`) to inspect plugin rule/MCP prefix overhead and duplicate rules.
