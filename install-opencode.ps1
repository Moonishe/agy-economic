<#
agy-economic - OpenCode installer (Windows PowerShell).
Installs:
  1. opencode/plugins/subagent-guard.js -> %USERPROFILE%\.config\opencode\plugins\
  2. (Optional) Copies plugins/agy-turbo into %USERPROFILE%\.local\share\opencode\agy-turbo\
     (or uses -AgyTurboDir to point at an existing install).
  3. Registers `agy-turbo` MCP server (`node .../src/server.mjs --host=opencode`)
     in %USERPROFILE%\.config\opencode\opencode.jsonc (or prints the snippet if JSONC comments prevent safe rewrite).
  4. Prints short agent instructions from opencode/AGENTS.md to add to your OpenCode AGENTS.md.
#>
param(
    [string]$AgyTurboDir,
    [string]$OpenCodeConfigDir = (Join-Path $HOME '.config\opencode'),
    [switch]$CopyTurbo,
    [switch]$SkipConfigEdit
)

$ErrorActionPreference = 'Stop'

$RepoRoot = $PSScriptRoot
$PluginsDst = Join-Path $OpenCodeConfigDir 'plugins'
New-Item -ItemType Directory -Force -Path $PluginsDst | Out-Null

# 1. Install subagent-guard.js plugin
$guardSrc = Join-Path $RepoRoot 'opencode\plugins\subagent-guard.js'
$guardDst = Join-Path $PluginsDst 'subagent-guard.js'
if (-not (Test-Path $guardSrc)) { throw "Missing plugin file: $guardSrc" }
Copy-Item -Path $guardSrc -Destination $guardDst -Force
Write-Host "[OK] Installed subagent-guard.js -> $guardDst" -ForegroundColor Green

# 2. Resolve agy-turbo directory
if (-not $AgyTurboDir) {
    if ($CopyTurbo) {
        $AgyTurboDir = Join-Path $HOME '.local\share\opencode\agy-turbo'
    } else {
        $AgyTurboDir = Join-Path $RepoRoot 'plugins\agy-turbo'
    }
}

if ($CopyTurbo) {
    $turboSrc = Join-Path $RepoRoot 'plugins\agy-turbo'
    $resolvedSrc = [System.IO.Path]::GetFullPath($turboSrc).TrimEnd('\')
    $resolvedDst = [System.IO.Path]::GetFullPath($AgyTurboDir).TrimEnd('\')
    if ($resolvedSrc -ieq $resolvedDst) {
        throw "Refusing to copy agy-turbo onto itself ($resolvedDst)."
    }
    Write-Host "[*] Copying agy-turbo -> $AgyTurboDir" -ForegroundColor Cyan
    if (Test-Path $AgyTurboDir) {
        $existingItems = Get-ChildItem -Path $AgyTurboDir -Force
        if ($existingItems.Count -gt 0 -and -not (Test-Path (Join-Path $AgyTurboDir 'src\server.mjs'))) {
            throw "Refusing to wipe non-empty directory without src\server.mjs marker: $AgyTurboDir"
        }
        $existingItems | Where-Object { $_.Name -ne 'node_modules' } | Remove-Item -Recurse -Force
    } else {
        New-Item -ItemType Directory -Force -Path $AgyTurboDir | Out-Null
    }
    Get-ChildItem -Path $turboSrc -Force | Where-Object { $_.Name -ne 'node_modules' } | Copy-Item -Destination $AgyTurboDir -Recurse -Force
    Write-Host "[*] Installing agy-turbo npm dependencies..." -ForegroundColor Cyan
    npm --prefix $AgyTurboDir install --omit=dev
    if ($LASTEXITCODE -ne 0) {
        throw "npm install failed with exit code $LASTEXITCODE"
    }
}

$serverPath = Join-Path $AgyTurboDir 'src\server.mjs'
if (-not (Test-Path $serverPath)) {
    throw "agy-turbo server not found at $serverPath"
}

$nodeExe = (Get-Command node -ErrorAction Stop).Source

# 3. Configure opencode.jsonc (direct under "mcp" — matches OpenCode v2.6.7 local MCP format)
$cfgPath = Join-Path $OpenCodeConfigDir 'opencode.jsonc'
$snippet = [ordered]@{
    type    = 'local'
    command = @($nodeExe, $serverPath, '--host=opencode')
    enabled = $true
} | ConvertTo-Json -Depth 4

Write-Host ""
Write-Host "Recommended opencode.jsonc entry under `"mcp`":" -ForegroundColor Cyan
Write-Host "`"agy-turbo`": $snippet"

if (-not $SkipConfigEdit -and (Test-Path $cfgPath)) {
    $raw = Get-Content -Path $cfgPath -Raw -Encoding UTF8
    if ($raw.Length -gt 0 -and [int]$raw[0] -eq 0xFEFF) { $raw = $raw.Substring(1) }
    $eol = if ($raw.Contains("`r`n")) { "`r`n" } else { "`n" }
    if ($raw -match '"agy-turbo"\s*:') {
        Write-Host "[INFO] opencode.jsonc already contains an 'agy-turbo' MCP entry; leaving it untouched." -ForegroundColor Yellow
    } else {
        $pattern = '(?m)^(\s*)"mcp"\s*:\s*\{(\s*\})?'
        $match = [regex]::Match($raw, $pattern)
        if ($match.Success) {
            $isEmpty = $match.Groups[2].Success
            $comma = if ($isEmpty) { '' } else { ',' }
            $entryLines = @(
                '    "agy-turbo": {',
                '      "type": "local",',
                '      "command": [',
                "        $(ConvertTo-Json $nodeExe),",
                "        $(ConvertTo-Json $serverPath),",
                '        "--host=opencode"',
                '      ],',
                '      "enabled": true',
                "    }$comma"
            )
            $entryBlock = ($entryLines -join $eol)
            $evaluator = [System.Text.RegularExpressions.MatchEvaluator]{
                param($m)
                $indent = $m.Groups[1].Value
                if ($isEmpty) {
                    return "$indent`"mcp`": {$eol$entryBlock$eol$indent}"
                }
                return "$indent`"mcp`": {$eol$entryBlock"
            }
            $updated = ([regex]$pattern).Replace($raw, $evaluator, 1)
            Copy-Item -Path $cfgPath -Destination "$cfgPath.bak-agy-economic" -Force
            [System.IO.File]::WriteAllText($cfgPath, $updated, (New-Object System.Text.UTF8Encoding($false)))
            Write-Host "[OK] Added 'agy-turbo' to $cfgPath (backup: $cfgPath.bak-agy-economic)" -ForegroundColor Green
        } else {
            Write-Host "[WARN] Could not locate top-level `"mcp`": { in $cfgPath; please add the snippet manually." -ForegroundColor Yellow
        }
    }
}

# 4. Copy OpenCode agent instructions reference
$agentsSrc = Join-Path $RepoRoot 'opencode\AGENTS.md'
if (Test-Path $agentsSrc) {
    $agentsDst = Join-Path $OpenCodeConfigDir 'AGY-TURBO-AGENTS.md'
    Copy-Item -Path $agentsSrc -Destination $agentsDst -Force
    Write-Host "[OK] Copied agent instructions reference -> $agentsDst" -ForegroundColor Green
    Write-Host "     Include or merge its rules into your project/global AGENTS.md so models prefer turbo_eval / turbo_run."
}

Write-Host ""
Write-Host "[DONE] Restart OpenCode to load subagent-guard.js and agy-turbo (--host=opencode)." -ForegroundColor Green
