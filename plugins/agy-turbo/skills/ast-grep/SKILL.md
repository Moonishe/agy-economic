---
name: ast-grep
description: >-
  Tree-sitter AST code outline, structural search, and batch codemod rewrites via local `ast-grep` CLI (Windows PowerShell & Bash safe).
  Use to map unfamiliar directories/exports/members before reading full files, run syntax-aware queries without comment/string false positives,
  or apply multi-file mechanical refactors (`--rewrite` / YAML `fix`).
license: MIT
compatibility: Local `ast-grep` CLI >= 0.51 (`npm i -g @ast-grep/cli`), Windows PowerShell & Bash.
metadata:
  author: Tamat21
  version: "1.0.0"
---

# ast-grep — AST Outline, Structural Search & Codemod

Use the local `ast-grep` binary (always invoke `ast-grep`, not `sg`) for Tree-sitter AST navigation, syntax-aware queries, and deterministic multi-file rewrites without permanent MCP schema overhead.

## Preferred: Code Mode Sandbox Helpers (`agy-turbo`)

Inside `mcp_agy-turbo_repl_execute`, prefer the built-in native helpers (spawns `ast-grep` directly with array args — **zero PowerShell quoting issues**, parsed compact JSON, and chains cleanly with `read`/`distill`):
- `await astOutline("src/", { items: "exports", view: "signatures" })`
- `await astSearch("invoke($CMD, $$$ARGS)", { lang: "ts", path: "src/" })`
- `await astRewrite("oldApi($A)", "newApi($A)", { lang: "ts", path: "src/", apply: false })` (preview first, then `apply: true`)

## When to Use (vs `rg` / Batch Outlines / Manual Edits)

- **Use `ast-grep outline`**: map an unfamiliar directory (`--items exports` / `imports`), inspect class/struct members with line numbers before `read_file(StartLine, EndLine)`, cover languages beyond regex outlines (`C/C++/CUDA/C#/Kotlin/Swift/PHP/Ruby`), or audit exports of changed files. Keep fast batch outlines for already-known JS/TS/Py/Go/Rust/MD file lists when available.
- **Use `ast-grep run` / `scan`**: structural queries ("async functions without try/catch", specific call shapes) with zero comment/string false positives, or mechanical multi-file API migrations (`--rewrite` / YAML `fix`). Keep `rg` for plain text, error strings, comments, logs, and config/markdown sweeps.
- **Filter large JSON**: when piping `--json` or `--json=stream` over large repositories, aggregate/filter in a local script or Code Mode sandbox rather than pasting raw JSON into chat.
- **Limits**: single-file syntax only — does not resolve types, cross-file aliases, or re-export chains. Always verify refactors with the project's typechecker/linter/tests.

## Windows PowerShell (`pwsh`) Quoting Rules

In PowerShell, `\` does **not** escape `$`, and `"$VAR"` silently expands to an empty string.
- Always wrap `-p` / `-r` patterns in **single quotes** `'...'`.
- Always wrap multi-line `--inline-rules` YAML in a **single-quoted Here-String** `@' ... '@` and use block-style YAML (avoid `{ ... }` flow mappings when a pattern contains braces).

## 1. Staged Reading with `outline`

Map a directory or file first, then open only the target line range with `read_file`:

```pwsh
ast-grep outline src/ --items exports                                # directory public surface
ast-grep outline src/ --items imports --view signatures              # dependency edges
ast-grep outline src/app.ts                                          # file structure + line numbers
ast-grep outline src/app.ts --match User --type class --view expanded --pub-members
$changed = git diff --name-only HEAD; if ($changed) { ast-grep outline @changed --items exports }
```

Flags:
- `--items`: `structure` (local decls), `exports`, `imports`, `all` (default `auto`: `structure` for file, `exports` for dir).
- `--view`: `names` < `signatures` < `digest` < `expanded` (one line per member with line number).
- `--match <REGEX>` filters top-level items (case-sensitive Rust regex; not members); `--type <class,function,...>` filters top-level symbol kinds; `--pub-members` hides private members; `--json=stream` emits NDJSON for scripting.

## 2. Structural Search & Batch Codemod (`run`)

Always **preview first** (omit `--update-all`), inspect the diff, then apply:

```pwsh
# Structural search (bare JSON array with --json; range.start.line is 0-based)
ast-grep run -p 'console.log($ARG)' -l ts src/
ast-grep run -p 'foo($ARG, $$$REST)' -l ts --json src/

# 1) Dry-run diff preview
ast-grep run -p 'oldApi($A, $B)' -r 'newApi({ first: $A, second: $B })' -l ts src/
# 2) Apply in-place
ast-grep run -p 'oldApi($A, $B)' -r 'newApi({ first: $A, second: $B })' -l ts --update-all src/
```

## 3. Relational & Composite Rules (`scan`)

Use `scan` with YAML rules for `has`, `inside`, `precedes`, `follows`, `all`, `any`, `not`, or conditional `fix:`. Read [references/rule_reference.md](./references/rule_reference.md) before writing non-trivial rules.

```pwsh
# Debug how ast-grep parses a snippet when a pattern returns 0 matches
ast-grep run -p 'async function f() { await x(); }' -l js --debug-query=cst

# Test rule against stdin before scanning the repo
$rule = @'
id: async-no-trycatch
language: typescript
rule:
  all:
    - kind: function_declaration
    - has:
        pattern: await $EXPR
        stopBy: end
    - not:
        has:
          pattern: try { $$$ } catch ($E) { $$$ }
          stopBy: end
'@
'async function f() { await fetch(); }' | ast-grep scan --inline-rules $rule --stdin
ast-grep scan --inline-rules $rule src/
```

## Pitfalls

- **Always set `stopBy: end`** on `has` / `inside` (default `neighbor` stops at immediate parent/child and silently misses nested nodes).
- **Whole-node matching**: patterns match full AST nodes, not substrings (`env::var($X)` will not match `std::env::var("A")`).
- **Metavariables**: `$VAR` (1 named node, UPPERCASE), `$$VAR` (1 unnamed node/operator), `$$$VAR` (0+ nodes), `$_` (non-capturing). A metavariable must occupy an entire AST node (never `obj.on$EVENT` or `"hi $X"`).

## Attribution

Adapted from [ast-grep/agent-skill](https://github.com/ast-grep/agent-skill) (MIT © Herrington Darkholme) and [Chasen-Liao/Chasen-Skills](https://github.com/Chasen-Liao/Chasen-Skills) (MIT).
