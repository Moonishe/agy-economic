---
name: pulse-ru
description: Русская локализация (RU ⇄ EN) для Antigravity Pulse и авто-патч распакованного preload.js.
---

# Antigravity Pulse RU Patch

Отдельный плагин-патч для `antigravity-pulse`:
- Переводит интерфейс капсулы и тултипа в `%USERPROFILE%\.gemini\tools\context-capsule-payload.js` на русский язык (`RU ⇄ EN`, по умолчанию `RU`).
- На `SessionStart` автоматически проверяет, что перевод применён и что в распакованном `resources/app/dist/preload.js` присутствует загрузчик `AGY_CONTEXT_CAPSULE_START`.

## Ручной запуск
```powershell
node "$HOME\.gemini\config\plugins\agy-pulse-ru\scripts\apply-ru-patch.mjs"
```

## Откат
```powershell
Copy-Item "$HOME\.gemini\tools\context-capsule-payload.js.orig.bak" "$HOME\.gemini\tools\context-capsule-payload.js" -Force
```
