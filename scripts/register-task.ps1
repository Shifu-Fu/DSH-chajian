# Register the DSH-chajian backup scheduled task (runs every 3 days). Requires admin.
$ErrorActionPreference = 'Stop'
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot  = Split-Path -Parent $scriptDir
$backup    = Join-Path $scriptDir 'backup.ps1'
$taskName  = 'DSH-chajian Backup'

$action = New-ScheduledTaskAction -Execute 'powershell.exe' `
  -Argument ('-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}"' -f $backup) `
  -WorkingDirectory $repoRoot

$trigger = New-ScheduledTaskTrigger -Daily -DaysInterval 3 -At '04:30'

$principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited

$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes 30) -MultipleInstances IgnoreNew

Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger `
  -Principal $principal -Settings $settings -Description 'Backup all DSH plugins to the public GitHub repo DSH-chajian every 3 days (redacted).' -Force | Out-Null

$t = Get-ScheduledTask -TaskName $taskName
"Registered: $($t.TaskName)  State=$($t.State)"
$t.Triggers | ForEach-Object { "Trigger: every $($_.DaysInterval) day(s) at $($_.StartBoundary)" }
$t.Actions | ForEach-Object { "Action: $($_.Execute) $($_.Arguments)" }
