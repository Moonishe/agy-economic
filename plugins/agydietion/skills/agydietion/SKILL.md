---
name: agydietion
description: FreeHand-inspired efficiency toolkit for Antigravity — audit plugin prefix/rule bloat (`diet_audit`), manage shadow-Git per-turn snapshots & 3-way conflict-aware undo (`snapshot_list`, `snapshot_undo`), and keep a compaction-resilient scratchpad (`scratchpad`).
---

# AGY Dietion Runbook

All `agydietion` MCP tools are configured **lazy (`eager: false`)** so they add minimal prefix overhead until needed.

## 1. Prefix Diet Audit (`diet_audit`)
Use `call_mcp_tool` on `ServerName: "agydietion"`, `ToolName: "diet_audit"`, or run via CLI:
- Windows PowerShell: `node "$env:USERPROFILE\.gemini\config\plugins\agydietion\src\cli.mjs" diet`
- macOS / Linux: `node "$HOME/.gemini/config/plugins/agydietion/src/cli.mjs" diet`

Reports:
- Always-on `AGENTS.md` bytes and estimated tokens (capped at Antigravity's 24 KB per-file loader limit) vs FreeHand's ~350-token prompt baseline.
- Skill frontmatter index token cost vs on-demand body size.
- `eager: true` vs `eager: false` MCP tools, plus unenumerated MCP servers (`isLowerBound`).
- Exact duplicate lines and overlapping topics across active plugins (respecting `~/.gemini/config/config.json` enabled state).

## 2. Shadow-Git Per-Turn Snapshots & 3-Way Undo
- **Automatic capture**: `PreToolUse` takes one self-contained shadow-Git checkpoint per turn before the first mutating tool; `Stop` closes the turn boundary once `fullyIdle !== false` (idempotent on read-only turns).
- **Zero project pollution**: Snapshots live in `<PLUGIN_DATA>/snapshots/<hash>/repo.git`, never touch project `.git`, disable `.gitattributes` filters/EOL transforms and global Git hooks/GPG signing, dynamically skip untracked files > 1 MiB, nested Git repos, and NTFS junctions/symlink directories.
- **Safe restore workflow**:
  1. Call `snapshot_list` with `{ workspaceDir, conversationId }`.
  2. Call `snapshot_undo` with `{ workspaceDir, conversationId, checkpointId?, dryRun: true }` (read-only preview — never modifies files or metadata).
  3. Apply only after reviewing the preview (`dryRun: false`). Overlapping edits or session overlaps fail closed unless `force: true` / `allowOverlap: true` is explicitly passed.

## 3. Compaction-Resilient Scratchpad (`scratchpad`)
- Stores up to **8 KiB UTF-8** (max 32 keys) atomically in `<PLUGIN_DATA>/scratch/<conversationId>.json`.
- **Important**: Always pass the active `conversationId` when saving notes before `/compact`, so `PreInvocation` matches the exact same conversation after compaction.
- On probable compaction (context drops >=25% and >=5K tokens on the same model), `PreInvocation` automatically rehydrates the notes once as untrusted working data (available starting on the invocation after the first compacted planner response).

## 4. Environment Toggles
- `AGYDIETION_SNAPSHOTS=0`: disable automatic checkpoints.
- `AGYDIETION_SNAPSHOT_STRICT=1`: prompt (`ask`) if a checkpoint cannot be captured instead of logging and allowing.
- `AGYDIETION_METER=1`: enable quantized user-only status line (`user_markdown` with empty model text; off by default to avoid overlapping with `agy-turbo`'s monitor).
- `AGYDIETION_VERIFY=1`: enable bounded 1-shot `Stop` verification nudge when code files changed without a recent structured check tool call.
- `AGYDIETION_REHYDRATE=0`: disable automatic post-compaction scratchpad injection.
- `AGYDIETION_DISABLED=1`: disable all hooks globally.
