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

# pwsh directly, with its own -WindowStyle Hidden to keep the window off the screen.
# (Wrapping it in `conhost --headless`, the way the ReemLab watchdog task does, made
# the task report success without ever starting the server.)
$action = New-ScheduledTaskAction -Execute $pwsh `
    -Argument "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$script`"" `
    -WorkingDirectory $PSScriptRoot

$atLogon = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
$atLogon.Delay = 'PT1M'
# No RepetitionDuration: Task Scheduler reads a missing duration as "repeat forever".
# Passing [TimeSpan]::MaxValue here is rejected as out of range.
$every2 = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 2)

$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 5) -StartWhenAvailable

Register-ScheduledTask -TaskName $taskName -Action $action -Trigger @($atLogon, $every2) `
    -Settings $settings -Description 'Keeps the Rigor Mortis co-op lobby server on :3010 alive' -Force | Out-Null

"registered '$taskName' (logon + every 2 minutes)"
Start-ScheduledTask -TaskName $taskName
"started it once now; see %LOCALAPPDATA%\ReemLab\rigor-server.log"
