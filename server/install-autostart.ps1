# Registers "Rigor Mortis Co-op" as a scheduled task: runs autostart.ps1 at logon and
# every 2 minutes after that, in your own user context (no admin rights needed).
# Shaped like the existing ReemLab Watchdog task so it behaves the same way after a reboot.
#
#   pwsh -NoProfile -File server\install-autostart.ps1          install or update
#   pwsh -NoProfile -File server\install-autostart.ps1 -Remove   take it away again
param([switch]$Remove)

$taskName = 'Rigor Mortis Co-op'
$script = Join-Path $PSScriptRoot 'autostart.ps1'
$pwsh = (Get-Command pwsh -ErrorAction SilentlyContinue).Source
if (-not $pwsh) { $pwsh = "$env:ProgramFiles\PowerShell\7\pwsh.exe" }

if ($Remove) {
    Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
    "removed '$taskName'"
    return
}

if (-not (Test-Path $script)) { throw "autostart.ps1 is missing next to this script" }

# conhost --headless keeps the window off the screen on every run
$action = New-ScheduledTaskAction -Execute "$env:WINDIR\System32\conhost.exe" `
    -Argument "--headless `"$pwsh`" -NoProfile -ExecutionPolicy Bypass -File `"$script`""

$atLogon = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
$atLogon.Delay = 'PT1M'
$every2 = New-ScheduledTaskTrigger -Once -At (Get-Date) `
    -RepetitionInterval (New-TimeSpan -Minutes 2) -RepetitionDuration ([TimeSpan]::MaxValue)

$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 5) -StartWhenAvailable

Register-ScheduledTask -TaskName $taskName -Action $action -Trigger @($atLogon, $every2) `
    -Settings $settings -Description 'Keeps the Rigor Mortis co-op lobby server on :3010 alive' -Force | Out-Null

"registered '$taskName' (logon + every 2 minutes)"
Start-ScheduledTask -TaskName $taskName
"started it once now; see %LOCALAPPDATA%\ReemLab\rigor-server.log"
