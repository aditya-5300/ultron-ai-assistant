param(
  [string]$OutDir = 'C:\ProgramData\UltronSmart'
)
# Read-only SSD SMART snapshot writer for least-privilege SYSTEM scheduled task.
# Never writes serial numbers or user paths; writes atomically via temp file + replace.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

if ([System.IO.File]::Exists($OutDir) -or [System.IO.Directory]::Exists($OutDir)) {
  $dirItem = Get-Item -LiteralPath $OutDir -Force
  if ($dirItem.Attributes.HasFlag([System.IO.FileAttributes]::ReparsePoint)) {
    throw 'Reparse point output directory rejected.'
  }
} else {
  [System.IO.Directory]::CreateDirectory($OutDir) | Out-Null
}

$target = Join-Path $OutDir 'ssd-smart-snapshot.json'
if ([System.IO.File]::Exists($target)) {
  $targetItem = Get-Item -LiteralPath $target -Force
  if ($targetItem.Attributes.HasFlag([System.IO.FileAttributes]::ReparsePoint)) {
    throw 'Reparse point snapshot target rejected.'
  }
}

function Read-Num($Value) {
  if ($null -eq $Value) { return $null }
  try { $n = [double]$Value; if ($n -ge 0 -and $n -lt 2147483647) { return $n } } catch {}
  return $null
}

$observedAtUtc = [DateTime]::UtcNow.ToString('o')
$disks = @(Get-PhysicalDisk | ForEach-Object {
  $tempValid = $null
  $wearValid = $null
  $errSum = $null
  try {
    $r = $_ | Get-StorageReliabilityCounter -ErrorAction Stop
    $temp = Read-Num $r.Temperature
    $tempValid = if ($null -ne $temp -and $temp -gt 0 -and $temp -lt 150) { $temp } else { $null }
    $wear = Read-Num $r.Wear
    $wearValid = if ($null -ne $wear -and $wear -ge 0 -and $wear -le 100) { $wear } else { $null }
    $errSum = if ($null -ne $r.ReadErrorsUncorrected -and $null -ne $r.WriteErrorsUncorrected) {
      [double]$r.ReadErrorsUncorrected + [double]$r.WriteErrorsUncorrected
    } else { $null }
  } catch {
    # Isolate individual disk query failures so one unsupported/removable disk cannot block Disk 0.
  }

  [ordered]@{
    id = [string]$_.DeviceId
    model = if ($_.FriendlyName) { [string]$_.FriendlyName } else { $null }
    busType = [string]$_.BusType
    media = [string]$_.MediaType
    health = [string]$_.HealthStatus
    temperatureC = $tempValid
    wearPct = $wearValid
    uncorrectedErrors = $errSum
    source = 'MSFT_PhysicalDisk / MSFT_StorageReliabilityCounter'
    observedAt = $observedAtUtc
  }
})

$payload = [ordered]@{
  schemaVersion = '1.0.0'
  source = 'MSFT_PhysicalDisk / MSFT_StorageReliabilityCounter'
  observedAtUtc = $observedAtUtc
  disks = $disks
} | ConvertTo-Json -Depth 5 -Compress

$tmp = Join-Path $OutDir ("ssd-smart-snapshot.tmp." + $PID + ".json")
$bak = Join-Path $OutDir ("ssd-smart-snapshot.bak." + $PID + ".json")
try {
  [System.IO.File]::WriteAllText($tmp, $payload, [System.Text.UTF8Encoding]::new($false))
  for ($attempt = 1; $attempt -le 3; $attempt++) {
    try {
      if ([System.IO.File]::Exists($target)) {
        [System.IO.File]::Replace($tmp, $target, $bak, $true)
      } else {
        Move-Item -LiteralPath $tmp -Destination $target -Force
      }
      break
    } catch [System.IO.IOException] {
      if ($attempt -ge 3) { throw }
      Start-Sleep -Milliseconds 25
    }
  }
} finally {
  if ([System.IO.File]::Exists($tmp)) { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue }
  if ([System.IO.File]::Exists($bak)) { Remove-Item -LiteralPath $bak -Force -ErrorAction SilentlyContinue }
}
