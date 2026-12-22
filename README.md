# agy-economic

Комплект плагинов, хуков, скиллов и мониторинга для **Google Antigravity**, собранный и доработанный под реальную экономию свежих токенов, удержание KV-кэша и ускорение работы с большими кодовыми базами (Rust / TypeScript / Svelte / Python).

---

## Ожидаемая экономия по нашим замерам

Оценки сняты по реальной длинной сессии разработки (`1 063` шагов ответа модели, `3 828` шагов истории, `27,04M` свежих input-токенов, `250,07M` cache-read, `1 570` `read_file`, `131` `apply_edits`, `112` сборочных `run_command`):

| Что оптимизировано | Проблема в базовом сетапе | Оценка эффекта |
| :--- | :--- | :--- |
| **Синхронные сборки (`run_quiet`, до `165–170s`, авто `pwsh`/`bash`)** | `104` сборки уходили в фон `run_command` (>10s) → `25` реактивных `<SYSTEM_MESSAGE>` сожгли **`5,70M` свежих токенов (`21,1%`)** + `41` ход `manage_task` | **−15–21% свежих токенов** и убирает фоновый поллинг |
| **Авто-`bestEffort: true` (`apply-edits-guard`)** | `25` из `131` (`19,1%`) батчей `apply_edits` откатывались целиком (`Atomic edit aborted`), перегенерируя по `4–6K` output-токенов | **−15–20% повторных output-токенов** и лишних ходов на правках |
| **Отключение лишних плагинов + сжатие `AGENTS.md`** | Системный префикс раздувался с `14,4K` до `25,7K` токенов (`+11,3K` на каждом шаге) | **−4,5–5,5K токенов префикса** (`~4,5–5,5M` cache-read на 1 000 ходов) |
| **`read_file <=400` + `quick_outline` + `astOutline`/`astExtract`/`astScan`** | `336` лишних дроблений одного файла в одном ходе (`<=200` строк) + слепые чтения гигантов | **−15–25% лишних ходов**, окно медленнее пухнет до `/compact` |
| **Единая модель для Plan и Execute *(опционально в `config.json`)*** | Разные `orchestratorModel` / `orchestratorExecutorModel` дали `81` смену модели и **`10,54M` свежих токенов (`39,0%`)** | До **−39% свежих токенов** дополнительно при выравнивании моделей |

**Итого на реальной разработке:**
- **Только за счёт комплекта плагинов (`agy-turbo` + `agy-fast`):** примерно **−20–35% свежих токенов**, **−15–25% лишних ходов** и заметно дольше жизнь контекста до `/compact`.
- **В паре с единой моделью (без смены модели на Plan ↔ Execute):** суммарно **до −55–65% свежих токенов** (~в 2–2.5× меньше сжигаемых свежих токенов на длинных сессиях).

---

## Что внутри

### 1. [`plugins/agy-turbo`](./plugins/agy-turbo) — Code Mode, тихие сборки, AST и защита контекста
- **MCP-сервер (`agy-turbo_repl`, 3 лёгких тула):**
  - **`run_quiet`** — прямой синхронный запуск сборок и тестов (`cargo check/test/clippy`, `npm run check/build`, `tsc`, `vitest`, `svelte-check`) с дефолтным таймаутом **`165s`** (потолок `170s`), автовыбором **`pwsh` / `bash`** и вырезанием шума компиляции. Убирает фоновые `run_command` (>10s) и реактивные `<SYSTEM_MESSAGE>`, которые сбрасывают KV-кэш всей истории.
  - **`execute`** — QuickJS WASM песочница (`$` / `$.pwsh`, `read` с UTF-8 безопасной обрезкой и `lineNumbers`, `grep` на `rg --json` с `contextLines`, `glob`, `edit`, `python`/`py`, `distill`, `store`/`load`, ленивый MCP-шлюз `mcp.*`) + нативные AST-хелперы поверх `ast-grep` (без PowerShell-кавычек):
    - `astOutline(path, opts)`
    - `astSearch(pattern, opts)`
    - `astRewrite(pattern, rewrite, opts)`
    - `astScan(ruleYaml, opts)` (реляционные YAML-правила `has`/`inside`/`not`)
    - `astExtract(path, names, opts)` (`--view expanded`, захват атрибутов `#[...]` и `///` вверх от объявления, поддержка `Type::method`, и обход для **`.svelte`** через `<script>` → `--lang ts --stdin`).
  - **`search_tools`** — zero-spawn BM25 поиск по локальным хелперам и ленивым MCP-тулам.
- **Хуки (`hooks.json`):**
  - `hooks/read-guard.mjs` (`PreToolUse` на `read_file`) — тихо ограничивает слепое чтение больших файлов `>310` строк до `1..250` и широкие явные диапазоны `>400` строк до `400` (fail-open).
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
  - Маршрутизация сборок `10–170s` в синхронный `runQuiet` / `run_checks`.
  - Удалён дубликат `Quick Schemas` из правил (`−1,4K` символов с каждого префикса).

### 3. [`plugins/agy-pulse-ru`](./plugins/agy-pulse-ru) + интеграция с [Antigravity Pulse](https://github.com/akelabs/antigravity-pulse)
- **[Antigravity Pulse](https://github.com/akelabs/antigravity-pulse)** — нативная капсула телеметрии прямо в нижней строке композера рядом с `Turbo` (`⚡ tok/s`, заполнение контекста от реального потолка модели, процент попадания в KV-кэш, 5-часовая квота и предупреждение при `≥85%`).
- **`plugins/agy-pulse-ru`** — отдельный плагин-русификатор (`RU ⇄ EN`, по умолчанию `RU`), который автоматически переводит локально установленный `Antigravity Pulse` и поддерживает распакованный `resources/app/dist/preload.js` (например, поверх `Rudex`).
- *Примечание по лицензии:* сам код `Antigravity Pulse` распространяется авторами под `All rights reserved` без права рехостинга, поэтому он **не хранится в этом репозитории**, а скачивается напрямую из официального релиза `akelabs/antigravity-pulse` при запуске `install.ps1 -WithPulse`.

### 4. [`opencode/`](./opencode) — поддержка OpenCode v2
- **`opencode/plugins/subagent-guard.js`** — плагин для OpenCode v2 (`context.aisdk.sdk` и `context.aisdk.language`), который снимает `strict: true` / жёсткий `pattern` со схемы `subagent` и вырезает фиктивные `sessionID` (`ses`, `ses_new`, `ses_000...`) и пустой `model: ""`, предотвращая зацикливание вызовов субагентов на прокси-моделях. Покрыт модульными тестами (`node --test opencode/test/subagent-guard.test.mjs`).
- **`agy-turbo --host=opencode`** — чистый режим без зависимостей от Antigravity: экспонирует только 2 неконфликтующих тула (`turbo_eval` и `turbo_run`), пропускает `mcp-bridge` и делает `toolSummary` необязательным.
- **`opencode/AGENTS.md`** — короткая памятка для агентов OpenCode (использовать `turbo_run` / `turbo_eval` и `Promise.all` вместо циклов PowerShell `Get-Content`).

```powershell
# Установка в OpenCode (Windows)
powershell -ExecutionPolicy Bypass -File .\install-opencode.ps1 -CopyTurbo
```

---

## Быстрая установка (Windows)

Требуется **Node.js 22+**. Для AST-хелперов рекомендуется **`@ast-grep/cli >= 0.51`**.

```powershell
git clone https://github.com/Moonishe/agy-economic.git
cd agy-economic

# Полная установка: agy-turbo + agy-fast + ast-grep CLI + официальный Antigravity Pulse + русификатор agy-pulse-ru
powershell -ExecutionPolicy Bypass -File .\install.ps1 -WithAstGrep -WithPulse
```

*(Без установки Antigravity Pulse: `.\install.ps1 -WithAstGrep`.)*

После установки **полностью перезапусти Google Antigravity**.

### Проверка тестов `agy-turbo`
```powershell
cd "$HOME\.gemini\config\plugins\agy-turbo"
npm test
```

---

## Рекомендации по настройке Antigravity (максимальный эффект)

- **Не держи лишние плагины включёнными** в `~/.gemini/config/config.json` (`"enabled": false` для неиспользуемых пачек скиллов — экономит тысячи токенов на системном префиксе).
- **1 чат = 1 модель:** переключение моделей или Plan/Execute между разными моделями сбрасывает KV-кэш.
- **Сборки `10–170s`** гоняй через `mcp_agy-turbo_repl_run_quiet`, а не через `run_command` (который уходит в фон через `10s`).

---

## Лицензия

Распространяется под лицензией **MIT** ([LICENSE](./LICENSE)).
