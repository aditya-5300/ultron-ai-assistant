# ULTRON — Phase H3 SSD SMART Access Verification & Least-Privilege Design

- **Status**: **HOLD (Operator Elevated Check Pending)** — Read-only verification & design only. No scheduled task created, no self-elevation, no UAC changes, no driver installs, no production DB access, no collector restarts, and no config changes.

---

## 1. Current State & Elevation Baseline

- **Target Drive**: `Disk 0` — `KINGSTON OM8PDP3512B-AA1` (`BusType: NVMe`, `MediaType: SSD`, `FirmwareVersion: EDFK0S03`, `HealthStatus: Healthy`).
- **Non-Elevated Result**: `Get-PhysicalDisk | Get-StorageReliabilityCounter` throws `CimException: Access to a CIM resource was not available to the client.` → `collect-health.ps1` returns `temperatureC: null` (`temperatureStatus: "permission_denied"`), `wearPct: null` (`wearStatus: "permission_denied"`).

---

## 2. Minimal Read-Only Command for Operator-Controlled Elevation

*(Operator: open an **Administrator PowerShell** window manually and run this read-only command — zero writes, zero sensitive serial numbers printed.)*

```powershell
Get-PhysicalDisk | ForEach-Object {
  $r = $_ | Get-StorageReliabilityCounter -ErrorAction Stop
  [PSCustomObject]@{
    DeviceId        = [string]$_.DeviceId
    Model           = [string]$_.FriendlyName
    BusType         = [string]$_.BusType
    MediaType       = [string]$_.MediaType
    HealthStatus    = [string]$_.HealthStatus
    TemperatureC    = $r.Temperature
    TemperatureMaxC = $r.TemperatureMax
    WearPct         = $r.Wear
    ReadErrUncorr   = $r.ReadErrorsUncorrected
    WriteErrUncorr  = $r.WriteErrorsUncorrected
    Source          = 'MSFT_PhysicalDisk / MSFT_StorageReliabilityCounter'
    ObservedAtUtc   = [DateTime]::UtcNow.ToString('o')
  }
} | ConvertTo-Json -Depth 3
```

- **If `TemperatureC` / `WearPct` are populated**: Proceed to review the least-privilege helper design below (only if separately authorized).
- **If elevation still returns `null` or fails**: Keep **HOLD** and retain `null` + `permission_denied` / `unsupported` semantics.

---

## 3. Least-Privilege Helper Design (Design Only — Not Registered)

- **Architecture**: A dedicated, single-purpose Windows Scheduled Task (`ULTRON-SSD-SMART-Reader`) running under `NT AUTHORITY\SYSTEM` (or a constrained local service account) every `30s–60s` (or on-demand), executing a signed/fixed read-only PowerShell script from a root-owned directory (e.g., `C:\ProgramData\UltronSmart\read-ssd-smart.ps1`).
- **Output Contract**: Writes a sanitized JSON snapshot (`ssd-smart-snapshot.json`) containing only `{ schemaVersion, observedAtUtc, disks: [{ id, model, media, health, temperatureC, wearPct, uncorrectedErrors, source }] }` — zero serial numbers, zero user paths.
- **Consumer (`collect-health.ps1`)**: Reads `ssd-smart-snapshot.json` non-elevated; verifies `observedAtUtc` age `<= 120s` (otherwise marks `temperatureStatus: "stale"` / `wearStatus: "stale"` and returns `null`).

---

## 4. Security Risk Analysis

| Risk | Mitigation |
| --- | --- |
| **Script / Task Tampering** | Store helper script in an Administrators/SYSTEM-only directory (`icacls` denying non-admin write) so a non-elevated user cannot modify code executed as `SYSTEM`. |
| **Output File Spoofing / Symlink Attack** | Output directory owned by `SYSTEM`/Admins; file ACL grants `SYSTEM:Full`, `Users:Read` only (no user write/symlink creation). Consumer checks `!$item.Attributes.HasFlag([IO.FileAttributes]::ReparsePoint)`. |
| **Partial / Torn Reads** | Helper writes to a staging temp file in the same privileged directory, then performs atomic `Move-Item -Force` / `ReplaceFile` to `ssd-smart-snapshot.json`. |
| **Staleness Misreported as Live** | Consumer enforces `UtcNow - observedAtUtc <= 120s`; stale snapshots are rejected (`stale`, `null` values). |
| **Failure Isolation** | Helper has a `5s` timeout and exits cleanly on failure; `collect-health.ps1` falls back to non-elevated `Get-PhysicalDisk` (`HealthStatus`) + `permission_denied` without blocking `health-worker.cjs`. |

---

## 5. GO / HOLD & Prerequisites

- **Decision**: **HOLD** (awaiting operator-controlled Administrator PowerShell verification of `MSFT_StorageReliabilityCounter`).
- **Prerequisites to Proceed**:
  1. Operator runs the Section 2 command in an Administrator PowerShell and confirms genuine `TemperatureC` and `WearPct` values.
  2. Explicit authorization to implement and register a `SYSTEM`-owned script/task with strict ACLs (otherwise keep current non-elevated `null` + `permission_denied` behavior).
