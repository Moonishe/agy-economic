---
name: read-guard-lite
description: Context hygiene and targeted file-reading workflow paired with the fast Node PreToolUse read_file guard. Use when handling capped large-file reads, preparing /compact anchors in long sessions, or distilling large JSON/log outputs.
---

# Read Guard (`hooks/read-guard.mjs`)

Paired with the fast Node.js `PreToolUse` hook on `read_file` to keep active context compact (`<150K` tokens) and prevent accidental multi-megabyte or dense minified text dumps.

## 1. How the Guard Works

- Fires only on `read_file` when `StartLine`, `EndLine`, and `ByteOffset` are all omitted.
- Silently merges `StartLine: 1, EndLine: 250` on text files `>12 KiB` with `>=310` lines (including large `.svg` XML files), and scales `EndLine` down proportionally on dense multi-line files `>32 KiB` with `4..309` lines.
- Resolves relative paths against `cwd` or `workspacePaths[0]` and handles `file://` URIs and `~` expansion.
- Exempts `SKILL.md`, `GEMINI.md`, `AGENTS.md`, `AGENTS.local.md`, `CLAUDE.md`, binary/media/archive/office extensions, and files containing NUL bytes (`\x00`) in the first `4 KiB`.
- **100% Fail-Open**: Any error returns `{"decision":"allow"}`.

## 2. Environment Overrides

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `READ_GUARD_CAP_LINES` | `250` | Maximum `EndLine` applied on unbounded large reads (min `50`) |
| `READ_GUARD_TRIGGER_LINES` | `310` | Minimum line count before standard capping (min `cap + 1`) |
| `READ_GUARD_MIN_BYTES` | `12288` | Minimum file size in bytes before inspecting lines (min `1024`) |
| `READ_GUARD_DENSE_BYTES` | `32768` | Byte threshold for proportional capping on dense multi-line files |
| `READ_GUARD_DISABLED` | unset | Set to `1`, `true`, `yes`, or `on` to bypass capping |

## 3. `/compact` 4-Line State Anchor

Before running `/compact` around `~150K–180K` tokens, output:
1. Modified files
2. Last verified command/test and result
3. Open issues or blockers
4. Exact next step
