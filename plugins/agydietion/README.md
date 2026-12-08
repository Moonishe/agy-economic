# AGY Dietion (`agydietion`)

Zero-dependency, FreeHand-inspired efficiency companion plugin for Google Antigravity.

## What it brings from Microsoft FreeHand — without losing Antigravity's platform or safety
1. **Zero-bloat footprint**: `rules/AGENTS.md` is ~100 tokens (vs multi-thousand-token rules), and all 4 MCP tools are `eager: false` (0 eager schema bloat) on a zero-dependency Node.js JSON-RPC 2.0 stdio server.
2. **Prefix Diet Auditor (`diet_audit`)**: Read-only audit of all installed plugins' always-on `AGENTS.md` token cost, eager vs lazy MCP tools, and cross-plugin duplicate rules.
3. **Shadow-Git Per-Turn Snapshots & 3-Way Undo (`snapshot_list`, `snapshot_undo`)**: Private Git shadow repo in `PLUGIN_DATA` (borrowing project objects via `objects/info/alternates`, never touching `.git`), 1 MiB untracked file skip, nested-repo safety, and `git merge-file` 3-way restore that keeps later independent edits and fails closed on conflicts.
4. **Compaction-Resilient Scratchpad (`scratchpad`)**: Atomic 8 KiB per-conversation working memory auto-rehydrated after probable `/compact`.
5. **Opt-in Quantized User Meter & Bounded Stop Verification**: `AGYDIETION_METER=1` (user-only `user_markdown`, 0 model tokens) and `AGYDIETION_VERIFY=1` (max 1 bounded `Stop` nudge when code changed without checks).

## Commands
```bash
npm test                 # Run full node:test suite
npm run diet             # Audit installed Antigravity plugins
npm run install:plugin   # Install into ~/.gemini/config/plugins/agydietion
```
