<#
  Registers a Windows scheduled task that runs watch-mailbox.ps1 every N minutes,
  hidden (no window flashing). Remove it with:  .\install-watcher.ps1 -Uninstall
#>
param(
  [int]$EveryMinutes = 5,
  [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'
$taskName = 'Nudgewire Watcher'

if ($Uninstall) {
  Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
  Write-Output "Removed '$taskName'."
  return
}

$script = (Resolve-Path (Join-Path $PSScriptRoot 'watch-mailbox.ps1')).Path
$config = Join-Path $PSScriptRoot '..\mailbox.config.json'
if (-not (Test-Path $config)) { throw "Create mailbox.config.json first (copy mailbox.config.example.json)." }

# Record where claude.exe is, since scheduled tasks may not have the same PATH.
$cfg = Get-Content $config -Raw | ConvertFrom-Json
if (-not $cfg.claudePath) {
  $claude = (Get-Command claude -ErrorAction SilentlyContinue).Source
  if ($claude) {
    $cfg | Add-Member -NotePropertyName claudePath -NotePropertyValue $claude -Force
    $cfg | ConvertTo-Json | Set-Content $config -Encoding utf8
  }
}

# conhost --headless runs PowerShell without opening a window.
$action  = New-ScheduledTaskAction -Execute 'conhost.exe' `
  -Argument "--headless powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$script`""
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) `
  -RepetitionInterval (New-TimeSpan -Minutes $EveryMinutes)
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew `
  -ExecutionTimeLimit (New-TimeSpan -Minutes 20) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries

Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings `
  -Description 'Checks the Nudgewire mailbox and lets Claude Code answer new messages.' -Force | Out-Null

Write-Output "Installed '$taskName': runs every $EveryMinutes minute(s). Log: $(Join-Path (Resolve-Path (Join-Path $PSScriptRoot '..')) 'logs\watcher.log')"
