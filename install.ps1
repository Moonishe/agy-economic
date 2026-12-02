<#
agy-economic - installer for Google Antigravity (Windows PowerShell).
Installs agy-turbo, agy-fast, and agy-pulse-ru into %USERPROFILE%\.gemini\config\plugins\
and installs npm dependencies for agy-turbo.
#>
param(
    [switch]$WithAstGrep,
    [switch]$SkipPulseRu
)

$ErrorActionPreference = 'Stop'
$PluginsDst = Join-Path $HOME '.gemini\config\plugins'
$RepoPlugins = Join-Path $PSScriptRoot 'plugins'

New-Item -ItemType Directory -Force -Path $PluginsDst | Out-Null

$list = @('agy-turbo', 'agy-fast')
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
    Copy-Item -Path (Join-Path $src '*') -Destination $dst -Recurse -Force
}

Write-Host "[*] Installing agy-turbo npm dependencies..." -ForegroundColor Cyan
npm --prefix (Join-Path $PluginsDst 'agy-turbo') install --omit=dev

if ($WithAstGrep) {
    Write-Host "[*] Installing @ast-grep/cli globally..." -ForegroundColor Cyan
    npm install -g @ast-grep/cli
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
