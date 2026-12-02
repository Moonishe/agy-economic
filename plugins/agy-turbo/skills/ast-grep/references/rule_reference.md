# ast-grep Rule Reference

Comprehensive reference for declarative `ast-grep scan` YAML rules, relational operators, metavariables, and `fix:` rewrites.

> Adapted from [ast-grep/agent-skill](https://github.com/ast-grep/agent-skill) (MIT License © Herrington Darkholme).

## Rule Object Properties

Every field is optional, but at least one positive rule (`pattern`, `kind`) is required. Fields in the same rule object combine with implicit logical AND; use explicit `all:` when metavariable capture order matters.

| Property | Type | Category | Purpose | Example |
| :--- | :--- | :--- | :--- | :--- |
| `pattern` | String \| Object | Atomic | Match AST node by code pattern | `pattern: console.log($ARG)` |
| `kind` | String | Atomic | Match Tree-sitter node kind | `kind: call_expression` |
| `regex` | String | Atomic | Match node text by Rust regex (non-positive) | `regex: ^[a-z]+$` |
| `nthChild` | int \| str \| Object | Atomic | Match 1-based named child index (`2n+1`, `{ position, reverse, ofRule }`) | `nthChild: 1` |
| `range` | RangeObject | Atomic | Match 0-based `start`/`end` `{ line, column }` | `range: { start: { line: 0, column: 0 }, end: { line: 0, column: 10 } }` |
| `inside` | Object | Relational | Target must be inside matching ancestor | `inside: { pattern: 'class $C { $$$ }', stopBy: end }` |
| `has` | Object | Relational | Target must contain matching descendant | `has: { pattern: await $EXPR, stopBy: end }` |
| `precedes` | Object | Relational | Target must appear before sibling matching sub-rule | `precedes: { pattern: return $VAL }` |
| `follows` | Object | Relational | Target must appear after sibling matching sub-rule | `follows: { pattern: import $M from '$P' }` |
| `all` | Array<Rule> | Composite | Logical AND (preserves order for metavariables) | `all: [{ kind: call_expression }, { pattern: foo($A) }]` |
| `any` | Array<Rule> | Composite | Logical OR | `any: [{ pattern: foo() }, { pattern: bar() }]` |
| `not` | Object | Composite | Logical NOT | `not: { pattern: console.log($ARG) }` |
| `matches` | String | Composite | Reuse a utility rule by id | `matches: my-utility-rule-id` |

## Object Pattern (`selector`, `context`, `strictness`)

Use when a snippet is ambiguous or invalid as a standalone expression:

```yaml
pattern:
  selector: field_definition
  context: class { $F }
  strictness: relaxed   # cst | smart | ast | relaxed | signature
```

## Relational Options (`stopBy`, `field`)

- `stopBy`:
  - `"neighbor"` (default): stops at immediate parent/child — **frequently misses nested nodes**.
  - `"end"`: walks to root (`inside`) or leaves (`has`). **Default to `stopBy: end` when unsure.**
  - `{ ... }` rule object: stops inclusively when a surrounding node matches the stop rule.
- `field`: restricts `inside` or `has` to a named Tree-sitter field (e.g. `field: operator`, `field: body`).

## Metavariables

- `$VAR`: captures one named AST node (`$A`, `$META_VAR`). Reusing `$A` enforces equality (`$A == $A`). Must be uppercase; invalid: `$lower`, `$123`, `$A-B`.
- `$$VAR`: captures one unnamed node (operators, punctuation):
  ```yaml
  rule:
    kind: binary_expression
    has:
      field: operator
      pattern: $$OP
  ```
- `$$$VAR`: captures zero or more nodes non-greedily (args, statements, imports): `function $F($$$ARGS) { $$$ }`.
- `$_` / `$_NAME`: non-capturing (can match different nodes even with the same name).
- Metavariables must occupy an **entire AST node** (invalid: `obj.on$EVENT`, `"hello $X"`, `a $OP b`).

## Auto-Fix (`fix`) in YAML Rules

Add top-level `fix:` to preview with `ast-grep scan --inline-rules $rule src/` and apply with `--update-all`:

```yaml
id: migrate-old-api
language: typescript
rule:
  pattern: oldApi($A, $B)
fix: newApi({ a: $A, b: $B })
```

## Troubleshooting

1. Zero matches: inspect parsed tree via `ast-grep run -p '<snippet>' -l <lang> --debug-query=cst` (or `ast` / `pattern`).
2. Missing nested matches: add `stopBy: end` to `has` / `inside`.
3. PowerShell swallowed `$VAR`: verify single quotes `'...'` or `@' ... '@` Here-String.
4. Complex pattern fails to parse: split into `all:` with `kind` + `has`/`inside` (prefer block-style YAML over `{ ... }` flow mappings).
5. Online index if still stuck: `https://ast-grep.github.io/llms.txt`.
