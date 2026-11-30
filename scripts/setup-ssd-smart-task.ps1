# Operator-only setup script for ULTRON-SSD-SMART-Reader Scheduled Task.
# MUST be run manually by an Administrator ONLY when separately authorized.
# Never elevates ULTRON, Next.js, or PostgreSQL.
param(
  [string]$InstallDir = 'C:\ProgramData\UltronSmart',
  [string]$TaskName = 'ULTRON-SSD-SMART-Reader'
)
$ErrorActionPreference = 'Stop'
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) { throw 'Administrator privileges required to register the least-privilege scheduled task.' }

$srcScript = Join-Path $PSScriptRoot 'read-ssd-smart.ps1'
if (-not (Test-Path -LiteralPath $srcScript)) { throw "Missing helper script: $srcScript" }

if ([System.IO.File]::Exists($InstallDir)) {
  throw "Install path exists as a file, not a directory: $InstallDir"
}
if ([System.IO.Directory]::Exists($InstallDir)) {
  $existingDir = Get-Item -LiteralPath $InstallDir -Force
  if ($existingDir.Attributes.HasFlag([System.IO.FileAttributes]::ReparsePoint)) {
    throw "Reparse-point/symlink install directory rejected before writes or ACL changes: $InstallDir"
  }
} else {
  New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
}

# Strict ACLs: SYSTEM & Administrators FullControl; Users ReadOnly (no non-admin write/delete/reparse)
$acl = Get-Acl -LiteralPath $InstallDir
$acl.SetAccessRuleProtection($true, $false)
$acl.SetOwner([System.Security.Principal.NTAccount]'BUILTIN\Administrators')
$acl.Access | ForEach-Object { $acl.RemoveAccessRule($_) | Out-Null }
$acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new('NT AUTHORITY\SYSTEM', 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
$acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new('BUILTIN\Administrators', 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
$acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new('BUILTIN\Users', 'ReadAndExecute', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
Set-Acl -LiteralPath $InstallDir -AclObject $acl

$dstScript = Join-Path $InstallDir 'read-ssd-smart.ps1'
if ([System.IO.File]::Exists($dstScript) -or [System.IO.Directory]::Exists($dstScript)) {
  $existingScript = Get-Item -LiteralPath $dstScript -Force
  if ($existingScript.Attributes.HasFlag([System.IO.FileAttributes]::ReparsePoint)) {
    throw "Reparse-point/symlink target script rejected: $dstScript"
  }
}
Copy-Item -LiteralPath $srcScript -Destination $dstScript -Force

$psExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$action = New-ScheduledTaskAction -Execute $psExe -Argument "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$dstScript`" -OutDir `"$InstallDir`""
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddSeconds(10) -RepetitionInterval (New-TimeSpan -Minutes 1) -RepetitionDuration (New-TimeSpan -Days 3650)
$trigger.Repetition.StopAtDurationEnd = $false
$principal = New-ScheduledTaskPrincipal -UserId 'NT AUTHORITY\SYSTEM' -LogonType ServiceAccount -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Seconds 30) -MultipleInstances IgnoreNew

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
Write-Output "Registered $TaskName writing snapshots to $InstallDir\ssd-smart-snapshot.json"
