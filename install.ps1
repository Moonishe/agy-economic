<#
agy-economic - installer for Google Antigravity (Windows PowerShell).
Installs agy-turbo, agy-fast, and agy-pulse-ru into %USERPROFILE%\.gemini\config\plugins\
and installs npm dependencies for agy-turbo.
#>
param(
    [switch]$WithAstGrep,
    [switch]$WithPulse,
    [switch]$SkipPulseRu
)

$ErrorActionPreference = 'Stop'
$PluginsDst = Join-Path $HOME '.gemini\config\plugins'
$RepoPlugins = Join-Path $PSScriptRoot 'plugins'

New-Item -ItemType Directory -Force -Path $PluginsDst | Out-Null

$list = @('agy-turbo', 'agy-fast', 'agydietion')
if (-not $SkipPulseRu) { $list += 'agy-pulse-ru' }

foreach ($name in $list) {
    $src = Join-Path $RepoPlugins $name
    $dst = Join-Path $PluginsDst $name
    if (-not (Test-Path $src)) { throw "Missing plugin folder: $src" }
    Write-Host "[*] Installing $name -> $dst" -ForegroundColor Cyan
    if (Test-Path $dst) {
        Get-ChildItem -Path $dst -Force | Where-Object { $_.Name -ne 'node_modules' } | Remove-Item -Recurse -Force
    } else {
        New-Item -ItemType Directory -Force -Path $dst | Out-Null
    }
    Get-ChildItem -Path $src -Force | Where-Object { $_.Name -ne 'node_modules' } | Copy-Item -Destination $dst -Recurse -Force
}

Write-Host "[*] Installing agy-turbo npm dependencies..." -ForegroundColor Cyan
npm --prefix (Join-Path $PluginsDst 'agy-turbo') install --omit=dev

if ($WithAstGrep) {
    Write-Host "[*] Installing @ast-grep/cli globally..." -ForegroundColor Cyan
    npm install -g @ast-grep/cli
}

if ($WithPulse) {
    Write-Host "[*] Fetching official Antigravity Pulse payload from upstream release..." -ForegroundColor Cyan
    $toolsDir = Join-Path $HOME '.gemini\tools'
    New-Item -ItemType Directory -Force -Path $toolsDir | Out-Null
    $baseUrl = 'https://github.com/akelabs/antigravity-pulse/releases/latest/download'
    Invoke-WebRequest "$baseUrl/install-context-capsule.js" -OutFile (Join-Path $toolsDir 'install-context-capsule.js') -UseBasicParsing
    Invoke-WebRequest "$baseUrl/context-capsule-payload.js" -OutFile (Join-Path $toolsDir 'context-capsule-payload.js') -UseBasicParsing

    $unpackedPreload = Join-Path $env:LOCALAPPDATA 'Programs\antigravity\resources\app\dist\preload.js'
    if (Test-Path $unpackedPreload) {
        Write-Host "[*] Detected unpacked Antigravity preload.js — applying Pulse + RU patch..." -ForegroundColor Cyan
        node (Join-Path $PluginsDst 'agy-pulse-ru\scripts\apply-ru-patch.mjs')
    } else {
        Write-Host "[*] Running official Antigravity Pulse installer for app.asar..." -ForegroundColor Cyan
        node (Join-Path $toolsDir 'install-context-capsule.js')
        if (-not $SkipPulseRu) {
            node (Join-Path $PluginsDst 'agy-pulse-ru\scripts\apply-ru-patch.mjs')
        }
    }
}

$cfgPath = Join-Path $HOME '.gemini\config\config.json'
if (Test-Path $cfgPath) {
    $cfg = Get-Content $cfgPath -Raw | ConvertFrom-Json
    if (-not $cfg.plugins) { $cfg | Add-Member -NotePropertyName plugins -NotePropertyValue ([pscustomobject]@{}) }
    foreach ($name in $list) {
        if (-not $cfg.plugins.$name) {
            $cfg.plugins | Add-Member -NotePropertyName $name -NotePropertyValue ([pscustomobject]@{ enabled = $true })
        } else {
            $cfg.plugins.$name.enabled = $true
        }
    }
    $cfg | ConvertTo-Json -Depth 10 | Set-Content -Path $cfgPath -Encoding UTF8
    Write-Host "[OK] Enabled plugins in $cfgPath" -ForegroundColor Green
}

Write-Host ""
Write-Host "[DONE] Restart Google Antigravity to activate agy-economic." -ForegroundColor Green
