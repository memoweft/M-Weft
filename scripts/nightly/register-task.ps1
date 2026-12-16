[CmdletBinding(SupportsShouldProcess)]
param(
    [string]$Script = (Join-Path $PSScriptRoot 'run-nightly.ps1'), [int]$MaxMinutes = 90,
    [Parameter(Mandatory)][string]$Worktree,
    [Parameter(Mandatory)][string]$ReportRoot,
    [Parameter(Mandatory)][string]$Orchestrator
)
$ErrorActionPreference = 'Stop'
$scriptPath = (Resolve-Path -LiteralPath $Script).Path
$stablePwshPath = Join-Path $env:LOCALAPPDATA 'Microsoft/WindowsApps/pwsh.exe'
$pwshPath = if (Test-Path -LiteralPath $stablePwshPath -PathType Leaf) { $stablePwshPath } else { (Get-Command pwsh -ErrorAction Stop).Source }
$actionArguments = "-NoProfile -WindowStyle Hidden -File `"$scriptPath`" -MaxMinutes $MaxMinutes"
foreach ($option in @('Worktree', 'ReportRoot', 'Orchestrator')) {
    $value = [IO.Path]::GetFullPath((Get-Variable -Name $option -ValueOnly))
    if ($value.Contains('"')) { throw 'Directory arguments cannot contain quotes' }
    $actionArguments += " -$option `"$value`""
}
$workingDirectory = Split-Path $scriptPath
if ($WhatIfPreference) {
    Write-Output "Execute: $pwshPath"
    Write-Output "Arguments: $actionArguments"
    Write-Output "WorkingDirectory: $workingDirectory"
}
$action = New-ScheduledTaskAction -Execute $pwshPath -Argument $actionArguments -WorkingDirectory $workingDirectory
$trigger = New-ScheduledTaskTrigger -Daily -At '03:00'
# Interactive user required for Electron/native screenshots and desktop notifications.
$principal = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Minutes ($MaxMinutes + 5)) -MultipleInstances IgnoreNew
# Default settings: DisallowStartIfOnBatteries=true, StopIfGoingOnBatteries=true.
if ($PSCmdlet.ShouldProcess('M-Weft Nightly Regression', 'Register current-user daily AC-only task')) {
    Register-ScheduledTask -TaskName 'M-Weft Nightly Regression' -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Description 'Synthetic five-end nightly screenshots; isolated worktrees; 14-day local reports' -Force
}
