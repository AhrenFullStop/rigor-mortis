# Starts the Rigor Mortis co-op server if nothing is listening on its port.
# Safe to run on a schedule: it never touches a healthy server.
# Log: %LOCALAPPDATA%\ReemLab\rigor-server.log
param(
    [int]$Port = 3010,
    [switch]$Verbose
)

$ErrorActionPreference = 'Continue'
$serverDir = $PSScriptRoot
$stateDir = Join-Path $env:LOCALAPPDATA 'ReemLab'
$logFile = Join-Path $stateDir 'rigor-server.log'
New-Item -ItemType Directory -Force $stateDir | Out-Null

function Write-Line($msg) {
    if ((Test-Path $logFile) -and (Get-Item $logFile).Length -gt 1MB) { Move-Item $logFile "$logFile.1" -Force }
    "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') $msg" | Add-Content $logFile
}

if (Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue) {
    if ($Verbose) { Write-Line "port $Port already serving" }
    exit 0
}

$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) {
    foreach ($guess in "C:\nvm4w\nodejs\node.exe", "$env:ProgramFiles\nodejs\node.exe") {
        if (Test-Path $guess) { $node = $guess; break }
    }
}
if (-not $node) { Write-Line 'no node.exe found; not starting'; exit 1 }

Write-Line "port $Port down; starting the co-op server"
$out = Join-Path $stateDir 'rigor-server.out.log'
Start-Process -FilePath $node -ArgumentList 'index.js' -WorkingDirectory $serverDir `
    -WindowStyle Hidden -RedirectStandardOutput $out -RedirectStandardError "$out.err"

Start-Sleep -Seconds 3
try {
    $h = Invoke-WebRequest "http://127.0.0.1:$Port/health" -UseBasicParsing -TimeoutSec 5
    Write-Line "  up: $($h.Content)"
} catch {
    Write-Line "  did not answer /health yet: $($_.Exception.Message)"
}
