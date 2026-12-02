# agy-economic

Комплект плагинов, хуков, скиллов и мониторинга для **Google Antigravity**, собранный и доработанный под реальную экономию свежих токенов, удержание KV-кэша и ускорение работы с большими кодовыми базами (Rust / TypeScript / Svelte / Python).

---

## Что внутри

### 1. [`plugins/agy-turbo`](./plugins/agy-turbo) — Code Mode, тихие сборки, AST и защита контекста
- **MCP-сервер (`agy-turbo_repl`, 3 лёгких тула):**
  - **`run_quiet`** — прямой синхронный запуск сборок и тестов (`cargo check/test/clippy`, `npm run check/build`, `tsc`, `vitest`, `svelte-check`) с дефолтным таймаутом **`175s`**, автовыбором **`pwsh` / `bash`** и вырезанием шума компиляции. Убирает фоновые `run_command` (>10s) и реактивные `<SYSTEM_MESSAGE>`, которые сбрасывают KV-кэш всей истории.
  - **`execute`** — QuickJS WASM песочница (`$` / `$.pwsh`, `read` с UTF-8 безопасной обрезкой и `lineNumbers`, `grep` на `rg --json` с `contextLines`, `glob`, `edit`, `python`/`py`, `distill`, `store`/`load`, ленивый MCP-шлюз `mcp.*`) + нативные AST-хелперы поверх `ast-grep` (без PowerShell-кавычек):
    - `astOutline(path, opts)`
    - `astSearch(pattern, opts)`
    - `astRewrite(pattern, rewrite, opts)`
    - `astScan(ruleYaml, opts)` (реляционные YAML-правила `has`/`inside`/`not`)
    - `astExtract(path, names, opts)` (`--view expanded`, захват атрибутов `#[...]` и `///` вверх от объявления, поддержка `Type::method`, и обход для **`.svelte`** через `<script>` → `--lang ts --stdin`).
  - **`search_tools`** — zero-spawn BM25 поиск по локальным хелперам и ленивым MCP-тулам.
- **Хуки (`hooks.json`):**
  - `hooks/read-guard.mjs` (`PreToolUse` на `read_file`) — тихо ограничивает слепое чтение больших файлов `>310` строк до `1..250` и широкие явные диапазоны `>=450` строк до `+300` (fail-open).
  - `hooks/apply-edits-guard.mjs` (`PreToolUse` на `mcp_agy-fast_fast_apply_edits`) — автоматически подставляет `bestEffort: true` для батчей `>=2` файлов (убирает полные откаты `Atomic edit aborted`).
  - `hooks/context-guard.mjs` (`SessionStart` + `PreInvocation`) — модельно-зависимые пороги (`80K` / `256K` / `512K` / `1M`, `65%` / `85%`), сброс уровней после `/compact`, детектор сброса KV-кэша и смены модели.
- **Сайдкар-монитор (`sidecars/turbo_monitor`):**
  - Живая панель KV-кэша по последним 20 ходам, реальный потолок модели, `tok/s`, детектор сжатия и **обратный таймер TTL кэша (`5:00 → 0:00`)** + кнопка `/compact`.
- **Встроенные скиллы (без лишних `AGENTS.md`):**
  - `code-mode`, `ast-grep`, `lean-coding-discipline`, `lean-review` (с чеками под Tauri/Rust/Svelte), `read-guard-lite`.

### 2. [`plugins/agy-fast`](./plugins/agy-fast) — пакетный поиск, outline и multi-edit
- Доработанная конфигурация правил (`rules/AGENTS.md`):
  - Поднят рекомендуемый диапазон `read_file` до `<=400` строк (убирает лишнюю нарезку одного файла в одном ходе).
  - Обязательный `quick_outline` для незнакомых файлов `>500` строк (особенно `.svelte` и `.rs`).
  - Маршрутизация сборок `10–300s` в синхронный `runQuiet` / `run_checks`.
  - Удалён дубликат `Quick Schemas` из правил (`−1,4K` символов с каждого префикса).

### 3. [`plugins/agy-pulse-ru`](./plugins/agy-pulse-ru) — русификатор (`RU ⇄ EN`) для Antigravity Pulse
- Отдельный лёгкий плагин-патчер (не содержит проприетарного кода самого `antigravity-pulse`, патчит только уже установленную пользователем локальную копию в `~/.gemini/tools/context-capsule-payload.js` и распакованный `preload.js`).

---

## Быстрая установка (Windows)

Требуется **Node.js 22+**. Для AST-хелперов рекомендуется **`@ast-grep/cli >= 0.51`**.

```powershell
git clone https://github.com/Moonishe/agy-economic.git
cd agy-economic
powershell -ExecutionPolicy Bypass -File .\install.ps1 -WithAstGrep
```

После установки перезапусти **Google Antigravity**.

### Проверка тестов `agy-turbo`
```powershell
cd "$HOME\.gemini\config\plugins\agy-turbo"
npm test
```

---

## Рекомендации по настройке Antigravity (максимальный эффект)

- **Не держи лишние плагины включёнными** в `~/.gemini/config/config.json` (`"enabled": false` для неиспользуемых пачек скиллов — экономит тысячи токенов на системном префиксе).
- **1 чат = 1 модель:** переключение моделей или Plan/Execute между разными моделями сбрасывает KV-кэш.
- **Сборки `10–175s`** гоняй через `mcp_agy-turbo_repl_run_quiet`, а не через `run_command` (который уходит в фон через `10s`).

---

## Лицензия и благодарности

Распространяется под лицензией **MIT** ([LICENSE](./LICENSE)).  
Основано и развито на базе MIT-проектов [agy-fast](https://github.com/agy-fast) и инструментов [Tamat21](https://github.com/Tamat21) (`antigravity-codemode`, `antigravity-read-guard-lite`, `antigravity-lean-coding`, `antigravity-ast-grep`, `antigravity-lean-review`).
