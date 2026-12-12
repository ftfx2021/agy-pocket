# Start AGY Pocket locally (Windows PowerShell)
$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
Set-Location $Root

if (-not (Test-Path "config.json")) {
  Copy-Item "config.example.json" "config.json"
  Write-Host "Created config.json from config.example.json - please edit your password!" -ForegroundColor Yellow
}

node server.mjs
