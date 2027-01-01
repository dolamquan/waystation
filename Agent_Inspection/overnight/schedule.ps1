<#
.SYNOPSIS
  Registers (or removes) a Windows scheduled task that runs the overnight loop every night.

.EXAMPLE
  .\schedule.ps1 -State C:\code\agents-overnight\.overnight -At 01:00
  .\schedule.ps1 -State C:\code\agents-overnight\.overnight -Unregister

.NOTES
  The task wakes the PC (allow wake timers in Power Options > Sleep), runs only while you are
  signed in (no password is stored), never starts a second copy, and is stopped by Windows after
  -MaxHours. The loop itself keeps the PC awake while it runs. Output goes to <State>\scheduler.log.
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory)][string]$State,
  [string]$At = '01:00',
  [string]$TaskName = 'Waystation Overnight Loop',
  # Above the loop's own limits.max_hours (6) plus one long arena round (3), so Windows only stops a stuck loop.
  [double]$MaxHours = 10,
  [switch]$Disabled,
  [switch]$Unregister
)
$ErrorActionPreference = 'Stop'

if ($Unregister) {
  if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Output "Removed scheduled task '$TaskName'."
  } else {
    Write-Output "No scheduled task named '$TaskName'."
  }
  return
}

$stateDir = (Resolve-Path -LiteralPath $State).Path
if (-not (Test-Path -LiteralPath (Join-Path $stateDir 'overnight.json'))) {
  throw "No overnight.json in $stateDir. Run 'python loop.py init' first."
}
$python = (Get-Command python -ErrorAction Stop).Source
$loop = Join-Path $PSScriptRoot 'loop.py'
$log = Join-Path $stateDir 'scheduler.log'
$command = "`"$python`" `"$loop`" run --state `"$stateDir`" >> `"$log`" 2>&1"

$action = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\cmd.exe" -Argument "/d /c `"$command`"" -WorkingDirectory $stateDir
$trigger = New-ScheduledTaskTrigger -Daily -At $At
$settings = New-ScheduledTaskSettingsSet -WakeToRun -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -MultipleInstances IgnoreNew -Priority 4 -ExecutionTimeLimit (New-TimeSpan -Minutes ([int]($MaxHours * 60)))
$principal = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
$description = "Overnight improvement loop for $stateDir. Remove with: schedule.ps1 -State `"$stateDir`" -Unregister"

$task = Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings `
  -Principal $principal -Description $description -Force
if ($Disabled) { $task = Disable-ScheduledTask -TaskName $TaskName }
$next = (Get-ScheduledTaskInfo -TaskName $TaskName).NextRunTime
Write-Output "Registered '$TaskName' ($($task.State)): every day at $At, next run $next."
Write-Output "Log: $log"
