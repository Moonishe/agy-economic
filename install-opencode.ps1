<#
agy-economic - OpenCode installer (Windows PowerShell).
Installs:
  1. opencode/plugins/subagent-guard.js & auto-fallback.js -> %USERPROFILE%\.config\opencode\plugins\
  2. (Optional) Copies plugins/agy-turbo into %USERPROFILE%\.local\share\opencode\agy-turbo\
     (or uses -AgyTurboDir to point at an existing install).
  3. Copies opencode/AGENTS.md -> %USERPROFILE%\.config\opencode\AGY-TURBO-AGENTS.md.
  4. Registers `agy-turbo` MCP server (`node .../src/server.mjs --host=opencode`)
     and wires `AGY-TURBO-AGENTS.md` into `"instructions"` in
     %USERPROFILE%\.config\opencode\opencode.jsonc.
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

# 1. Install OpenCode v2 local plugins (subagent-guard.js, auto-fallback.js)
foreach ($pluginName in @('subagent-guard.js', 'auto-fallback.js')) {
    $pluginSrc = Join-Path $RepoRoot "opencode\plugins\$pluginName"
    $pluginDst = Join-Path $PluginsDst $pluginName
    if (-not (Test-Path $pluginSrc)) { throw "Missing plugin file: $pluginSrc" }
    Copy-Item -Path $pluginSrc -Destination $pluginDst -Force
    Write-Host "[OK] Installed $pluginName -> $pluginDst" -ForegroundColor Green
}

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

# 3. Copy OpenCode agent instructions file
$agentsSrc = Join-Path $RepoRoot 'opencode\AGENTS.md'
$agentsDst = Join-Path $OpenCodeConfigDir 'AGY-TURBO-AGENTS.md'
if (Test-Path $agentsSrc) {
    Copy-Item -Path $agentsSrc -Destination $agentsDst -Force
    Write-Host "[OK] Copied agent instructions -> $agentsDst" -ForegroundColor Green
}

# 4. Configure opencode.jsonc (direct under "mcp" + wire AGY-TURBO-AGENTS.md in "instructions")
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
    $updated = $raw
    $changed = $false

    if ($updated -match '"agy-turbo"\s*:') {
        Write-Host "[INFO] opencode.jsonc already contains an 'agy-turbo' MCP entry; leaving it untouched." -ForegroundColor Yellow
    } else {
        $pattern = '(?m)^(\s*)"mcp"\s*:\s*\{(\s*\})?'
        $match = [regex]::Match($updated, $pattern)
        if ($match.Success) {
            $isEmpty = $match.Groups[2].Success
            $comma = if ($isEmpty) { '' } else { ',' }
            $evaluator = [System.Text.RegularExpressions.MatchEvaluator]{
                param($m)
                $indent = $m.Groups[1].Value
                $innerIndent = "$indent  "
                $entryLines = @(
                    "$innerIndent`"agy-turbo`": {",
                    "$innerIndent  `"type`": `"local`",",
                    "$innerIndent  `"command`": [",
                    "$innerIndent    $(ConvertTo-Json $nodeExe),",
                    "$innerIndent    $(ConvertTo-Json $serverPath),",
                    "$innerIndent    `"--host=opencode`"",
                    "$innerIndent  ],",
                    "$innerIndent  `"enabled`": true",
                    "$innerIndent}$comma"
                )
                $entryBlock = ($entryLines -join $eol)
                if ($isEmpty) {
                    return "$indent`"mcp`": {$eol$entryBlock$eol$indent}"
                }
                return "$indent`"mcp`": {$eol$entryBlock"
            }
            $updated = ([regex]$pattern).Replace($updated, $evaluator, 1)
            $changed = $true
            Write-Host "[OK] Added 'agy-turbo' MCP entry to $cfgPath" -ForegroundColor Green
        } else {
            Write-Host "[WARN] Could not locate top-level `"mcp`": { in $cfgPath; please add the snippet manually." -ForegroundColor Yellow
        }
    }

    if (Test-Path $agentsDst) {
        $agentsJson = ConvertTo-Json $agentsDst
        if ($updated -match '(?i)AGY-TURBO-AGENTS\.md') {
            Write-Host "[INFO] opencode.jsonc already references AGY-TURBO-AGENTS.md; leaving `"instructions`" untouched." -ForegroundColor Yellow
        } else {
            $instPattern = '(?m)^(\s*)"instructions"\s*:\s*\[(\s*\])?'
            $instMatch = [regex]::Match($updated, $instPattern)
            if ($instMatch.Success) {
                $isEmptyInst = $instMatch.Groups[2].Success
                $instEval = [System.Text.RegularExpressions.MatchEvaluator]{
                    param($m)
                    $indent = $m.Groups[1].Value
                    if ($isEmptyInst) {
                        return "$indent`"instructions`": [$eol$indent  $agentsJson$eol$indent]"
                    }
                    return "$indent`"instructions`": [$eol$indent  $agentsJson,"
                }
                $updated = ([regex]$instPattern).Replace($updated, $instEval, 1)
                $changed = $true
                Write-Host "[OK] Added AGY-TURBO-AGENTS.md to existing `"instructions`" in $cfgPath" -ForegroundColor Green
            } else {
                $mcpKeyPattern = '(?m)^(\s*)"mcp"\s*:'
                $mcpKeyMatch = [regex]::Match($updated, $mcpKeyPattern)
                if ($mcpKeyMatch.Success) {
                    $mcpKeyEval = [System.Text.RegularExpressions.MatchEvaluator]{
                        param($m)
                        $indent = $m.Groups[1].Value
                        return "$indent`"instructions`": [$eol$indent  $agentsJson$eol$indent],$eol$($m.Value)"
                    }
                    $updated = ([regex]$mcpKeyPattern).Replace($updated, $mcpKeyEval, 1)
                    $changed = $true
                    Write-Host "[OK] Added `"instructions`" with AGY-TURBO-AGENTS.md to $cfgPath" -ForegroundColor Green
                } else {
                    Write-Host "[WARN] Could not locate `"instructions`" or `"mcp`" in $cfgPath; please add `"instructions`": [$agentsJson] manually." -ForegroundColor Yellow
                }
            }
        }
    }

    if ($changed) {
        $bakPath = "$cfgPath.bak-agy-economic"
        if (-not (Test-Path $bakPath)) {
            Copy-Item -Path $cfgPath -Destination $bakPath -Force
        }
        [System.IO.File]::WriteAllText($cfgPath, $updated, (New-Object System.Text.UTF8Encoding($false)))
        Write-Host "[OK] Saved $cfgPath (backup: $bakPath)" -ForegroundColor Green
    }
} elseif (-not $SkipConfigEdit -and -not (Test-Path $cfgPath)) {
    Write-Host "[WARN] $cfgPath not found; skipped automatic MCP & instructions wiring." -ForegroundColor Yellow
}

Write-Host ""
Write-Host "[DONE] Restart OpenCode to load subagent-guard.js, auto-fallback.js, AGY-TURBO-AGENTS.md, and agy-turbo (--host=opencode)." -ForegroundColor Green
