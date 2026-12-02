<#
    Point the voice chat at a TURN relay.

    STUN is enough for two riders on ordinary home broadband. It is not enough
    on most mobile networks: carrier-grade NAT gives every connection a
    different outside port, so there is no hole to punch and voice just stays
    silent. A TURN server relays the audio in that case.

    Cloudflare Realtime has a TURN service. Make a key in the dashboard under
    Realtime -> TURN Server (direct link:
    https://dash.cloudflare.com/?to=/:account/realtime/turn). It shows a key ID
    (uid) and a secret, and the secret is only shown once. Then:

        pwsh -File server\set-turn.ps1 -CloudflareKeyId <id> -CloudflareToken <token>

    Or point it at any TURN server of your own:

        pwsh -File server\set-turn.ps1 -Url turn:host:3478 -User me -Pass secret

    Either way the credentials go in server\.env, which git ignores. They are
    never printed, logged or committed. -Clear takes them out again.
#>
[CmdletBinding(DefaultParameterSetName = 'cf')]
param(
    [Parameter(ParameterSetName = 'cf')][string]$CloudflareKeyId,
    [Parameter(ParameterSetName = 'cf')][string]$CloudflareToken,
    [Parameter(ParameterSetName = 'own')][string]$Url,
    [Parameter(ParameterSetName = 'own')][string]$User,
    [Parameter(ParameterSetName = 'own')][string]$Pass,
    [Parameter(ParameterSetName = 'clear')][switch]$Clear,
    [int]$Port = 3010
)

$ErrorActionPreference = 'Stop'
$envPath = Join-Path $PSScriptRoot '.env'

# keep whatever else is in there, drop only the TURN lines we manage
$keep = @()
if (Test-Path $envPath) {
    $keep = Get-Content $envPath | Where-Object {
        $_ -notmatch '^\s*(CF_TURN_KEY_ID|CF_TURN_API_TOKEN|TURN_URL|TURN_USER|TURN_PASS)\s*='
    }
}

$lines = @($keep)
if (-not $Clear) {
    if ($PSCmdlet.ParameterSetName -eq 'cf') {
        if (-not $CloudflareKeyId -or -not $CloudflareToken) { throw 'Need both -CloudflareKeyId and -CloudflareToken' }
        $lines += "CF_TURN_KEY_ID=$CloudflareKeyId"
        $lines += "CF_TURN_API_TOKEN=$CloudflareToken"
    } else {
        if (-not $Url) { throw 'Need -Url (e.g. turn:host:3478)' }
        $lines += "TURN_URL=$Url"
        $lines += "TURN_USER=$User"
        $lines += "TURN_PASS=$Pass"
    }
}

Set-Content -Path $envPath -Value $lines -Encoding utf8
Write-Host "wrote $envPath ($($lines.Count) lines)"

# restart the server so it picks the credentials up, then prove it worked
$conn = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
if ($conn) {
    Write-Host 'restarting the lobby server...'
    Stop-Process -Id $conn.OwningProcess -Force
    Start-Sleep -Seconds 2
}
& (Join-Path $PSScriptRoot 'autostart.ps1') | Out-Null
Start-Sleep -Seconds 3

try {
    $ice = Invoke-RestMethod "http://127.0.0.1:$Port/api/ice" -TimeoutSec 10
    if ($ice.turn) {
        Write-Host 'TURN is live: voice will fall back to a relay when two riders cannot reach each other.' -ForegroundColor Green
    } else {
        Write-Warning "No TURN in /api/ice$(if ($ice.err) { " - $($ice.err)" })"
    }
} catch {
    Write-Warning "Could not reach http://127.0.0.1:$Port/api/ice - $($_.Exception.Message)"
}
