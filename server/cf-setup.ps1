<#
.SYNOPSIS
  Point rigor.reem.dev at the co-op server through the existing Cloudflare tunnel.

  1. Tunnel ingress: rigor.reem.dev -> http://localhost:3010. Every rule already
     on the tunnel is kept, ours goes in front of the catch-all.
  2. DNS: proxied CNAME rigor -> <tunnel>.cfargotunnel.com

  Idempotent and re-runnable. Prints the plan and changes nothing unless -Apply
  is given.

.NOTES
  Same shape as opencut\deploy\cloudflare-setup.ps1 and reads the same API token
  from ~\.secrets\cloudflare-api-token.txt. Nothing secret is printed. The token
  needs Zone (reem.dev) > DNS: Edit and Account > Cloudflare Tunnel: Edit.

  No Cloudflare Access policy is created: friends joining a lobby have to reach
  this hostname without signing in to anything.

  The route this writes was first added by hand in the dashboard, so this script
  has only ever been read, never run. Check the plan it prints before -Apply.
#>
[CmdletBinding()]
param(
    [string]$Zone = "reem.dev",
    [string]$Hostname = "rigor.reem.dev",
    [int]$Port = 3010,
    [string]$TunnelId = "95272909-021c-43a2-aa79-8523a26845f9",
    [string]$TokenFile = "$env:USERPROFILE\.secrets\cloudflare-api-token.txt",
    [switch]$Apply
)

$ErrorActionPreference = "Stop"
$Api = "https://api.cloudflare.com/client/v4"

function Get-ApiToken {
    if (-not (Test-Path $TokenFile)) { throw "Token file not found: $TokenFile" }
    $lines = Get-Content $TokenFile | ForEach-Object { $_.Trim() } | Where-Object { $_ }
    $tok = $lines | Where-Object { $_ -match '^cfat[_A-Za-z0-9-]+$' } | Select-Object -First 1
    if (-not $tok) { $tok = $lines | Where-Object { $_ -match '^[A-Za-z0-9_-]{40}$' } | Select-Object -First 1 }
    if (-not $tok) { throw "No token-shaped line found in $TokenFile" }
    return $tok
}

$script:Headers = @{ Authorization = "Bearer $(Get-ApiToken)"; "Content-Type" = "application/json" }

function Invoke-Cf {
    param([string]$Method, [string]$Path, $Body = $null)
    $req = @{ Method = $Method; Uri = "$Api$Path"; Headers = $script:Headers }
    if ($null -ne $Body) { $req.Body = ($Body | ConvertTo-Json -Depth 20 -Compress) }
    try {
        $resp = Invoke-RestMethod @req
    } catch {
        $detail = ""
        if ($_.ErrorDetails -and $_.ErrorDetails.Message) { $detail = $_.ErrorDetails.Message }
        throw "Cloudflare API $Method $Path failed: $($_.Exception.Message) $detail"
    }
    if (-not $resp.success) { throw "Cloudflare API $Method $Path returned errors: $(($resp.errors | ConvertTo-Json -Compress))" }
    return $resp.result
}

function Show-Ingress($label, $rules) {
    Write-Host $label
    foreach ($r in $rules) {
        $where = if ($r.hostname) { $r.hostname + $(if ($r.path) { " (path " + $r.path.Substring(0, [Math]::Min(28, $r.path.Length)) + "…)" } else { "" }) } else { "*" }
        Write-Host ("    {0,-44} -> {1}" -f $where, $r.service)
    }
}

# ---------------------------------------------------------------- ids
$zoneInfo = Invoke-Cf GET "/zones?name=$Zone"
if (-not $zoneInfo) { throw "Zone $Zone not visible to this token" }
$zoneId = $zoneInfo[0].id
$accountId = $zoneInfo[0].account.id
Write-Host "Zone $Zone ok; account $($accountId.Substring(0,6))..."

$tunnel = Invoke-Cf GET "/accounts/$accountId/cfd_tunnel/$TunnelId"
Write-Host "Tunnel '$($tunnel.name)' is $($tunnel.status)"

# ---------------------------------------------------------------- plan
$current = Invoke-Cf GET "/accounts/$accountId/cfd_tunnel/$TunnelId/configurations"
$existing = @()
if ($current.config -and $current.config.ingress) { $existing = @($current.config.ingress) }
if (-not $existing) { throw "Refusing to touch the tunnel: it has no ingress rules to merge with" }
Show-Ingress "Current ingress:" $existing

$named = @($existing | Where-Object { $_.hostname })
if ($named.Count -lt 1) { throw "Refusing to write: no hostname rules in the current config" }

$kept = @($existing | Where-Object { $_.hostname -and $_.hostname -ne $Hostname })
$ours = @{ hostname = $Hostname; service = "http://localhost:$Port"; originRequest = @{ connectTimeout = 30; noHappyEyeballs = $true } }
$newIngress = @($ours) + $kept + @(@{ service = "http_status:404" })
Show-Ingress "Planned ingress:" $newIngress

$target = "$TunnelId.cfargotunnel.com"
$records = Invoke-Cf GET "/zones/$zoneId/dns_records?name=$Hostname"
if ($records) {
    $rec = $records[0]
    $dnsOk = ($rec.type -eq "CNAME" -and $rec.content -eq $target -and $rec.proxied)
    Write-Host "DNS: $Hostname exists as $($rec.type) -> $($rec.content) (proxied=$($rec.proxied))$(if ($dnsOk) { ' - already correct' } else { ' - will be updated' })"
} else {
    Write-Host "DNS: $Hostname does not exist - will be created as proxied CNAME -> $target"
}

if (-not $Apply) {
    Write-Host ""
    Write-Host "Plan only. Re-run with -Apply to make these changes."
    return
}

# ---------------------------------------------------------------- 1. DNS
try {
    if ($records) {
        $rec = $records[0]
        if ($rec.type -ne "CNAME" -or $rec.content -ne $target -or -not $rec.proxied) {
            Invoke-Cf PATCH "/zones/$zoneId/dns_records/$($rec.id)" @{ type = "CNAME"; name = $Hostname; content = $target; proxied = $true } | Out-Null
            Write-Host "DNS record updated"
        } else { Write-Host "DNS record already correct" }
    } else {
        Invoke-Cf POST "/zones/$zoneId/dns_records" @{ type = "CNAME"; name = $Hostname; content = $target; proxied = $true; ttl = 1 } | Out-Null
        Write-Host "DNS record created"
    }
} catch {
    Write-Warning "DNS record NOT written: $($_.Exception.Message)"
    Write-Warning "The API token needs Zone ($Zone) > DNS: Edit."
    $script:Failed = $true
}

# ---------------------------------------------------------------- 2. tunnel ingress
$cfgBody = @{ config = @{ ingress = $newIngress } }
if ($current.config.'warp-routing') { $cfgBody.config.'warp-routing' = $current.config.'warp-routing' }
if ($current.config.originRequest) { $cfgBody.config.originRequest = $current.config.originRequest }
try {
    Invoke-Cf PUT "/accounts/$accountId/cfd_tunnel/$TunnelId/configurations" $cfgBody | Out-Null
    Write-Host "Tunnel ingress updated: $Hostname -> http://localhost:$Port, $($kept.Count) existing hostname rule(s) kept"
} catch {
    Write-Warning "Tunnel ingress NOT updated: $($_.Exception.Message)"
    Write-Warning "The API token needs Account > Cloudflare Tunnel: Edit."
    $script:Failed = $true
}

if ($script:Failed) { Write-Host "Finished with steps pending (see warnings above)." }
else { Write-Host "Done. https://$Hostname should answer /health once DNS propagates." }
