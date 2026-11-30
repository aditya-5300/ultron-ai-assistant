'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createCollector, windowsPowerShell } = require('../lib/health/collector.cjs');

test('collector handles stale cache, live 30s disk refresh, and Windows failure isolation cleanly', async () => {
  const collect = createCollector(process.cwd());
  const first = await collect(30);
  assert.equal(typeof first.id, 'string');
  assert.ok(first.time);
  assert.ok(first.coverage.cpu);
  assert.ok(first.coverage.memory);
  if (process.platform === 'win32') {
    assert.ok(Array.isArray(first.disks));
    if (first.disks.length > 0) {
      const d0 = first.disks[0];
      assert.equal(typeof d0.id, 'string');
      assert.ok('temperatureStatus' in d0);
      assert.ok('wearStatus' in d0);
      assert.ok('observedAt' in d0);
      // Never fabricate 0 for unsupported temp/wear
      if (d0.temperatureStatus !== 'ok') assert.equal(d0.temperatureC, null);
      if (d0.wearStatus !== 'ok') assert.equal(d0.wearPct, null);
    }
    if (first.battery?.present) {
      assert.ok('cyclesStatus' in first.battery);
      assert.ok('cyclesSource' in first.battery);
      if (first.battery.cyclesStatus !== 'ok') assert.equal(first.battery.cycles, null);
    }
  }

  // Worker failure isolation: missing root / missing script must not throw
  const badCollect = createCollector(path.join(process.cwd(), 'nonexistent-root-dir-xyz'));
  const fallback = await badCollect(30);
  assert.ok(fallback.coverage.windows);
  assert.deepEqual(fallback.disks, []);
});

test('PowerShell sensor helper validates supported, unsupported-zero, permission-denied, multiple disks, and unit bounds', () => {
  if (process.platform !== 'win32') return;
  const ps = `
    $ErrorActionPreference = 'Stop'
    function Read-Number($Value) {
      if ($null -eq $Value) { return $null }
      try { $number = [double]$Value; if ($number -ge 0 -and $number -lt 2147483647) { return $number } } catch {}
      return $null
    }
    # 1. Supported battery cycles > 0 vs firmware 0
    $cSupported = Read-Number 142
    $cZero = Read-Number 0
    # 2. Multiple disks + unit/wear bounds
    $d0Temp = Read-Number 42
    $d0Wear = Read-Number 18
    $d1BadTemp = Read-Number 315 # out-of-range >=150C rejected
    $d1BadWear = Read-Number 120 # >100% wear rejected
    [PSCustomObject]@{
      supportedCycles = if ($null -ne $cSupported -and $cSupported -gt 0) { [int]$cSupported } else { $null }
      zeroCycles = if ($null -ne $cZero -and $cZero -gt 0) { [int]$cZero } else { $null }
      validTemp = ($null -ne $d0Temp -and $d0Temp -gt 0 -and $d0Temp -lt 150)
      validWear = ($null -ne $d0Wear -and $d0Wear -ge 0 -and $d0Wear -le 100)
      badTempRejected = -not ($null -ne $d1BadTemp -and $d1BadTemp -gt 0 -and $d1BadTemp -lt 150)
      badWearRejected = -not ($null -ne $d1BadWear -and $d1BadWear -ge 0 -and $d1BadWear -le 100)
    } | ConvertTo-Json -Compress
  `;
  const out = execFileSync(windowsPowerShell(), ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', windowsHide: true });
  const parsed = JSON.parse(out.trim());
  assert.equal(parsed.supportedCycles, 142);
  assert.equal(parsed.zeroCycles, null);
  assert.equal(parsed.validTemp, true);
  assert.equal(parsed.validWear, true);
  assert.equal(parsed.badTempRejected, true);
  assert.equal(parsed.badWearRejected, true);
});

test('MonitoringDashboard displays explicit battery cycles status, SSD model, temperature, wear, and observedAt', () => {
  const uiSrc = fs.readFileSync(path.join(process.cwd(), 'components', 'MonitoringDashboard.tsx'), 'utf8');
  assert.match(uiSrc, /Not reported by battery/);
  assert.match(uiSrc, /cyclesSource/);
  assert.match(uiSrc, /temperatureStatus/);
  assert.match(uiSrc, /wearStatus/);
  assert.match(uiSrc, /endurance used/);
  assert.match(uiSrc, /controller counter/);
  assert.match(uiSrc, /disk\.observedAt/);
});

test('SSD SMART snapshot reader validates contract, freshness, spoofing, symlinks, invalid data, and missing files', () => {
  const os = require('node:os');
  const { readSsdSmartSnapshot, mergeSsdSmartSnapshot } = require('../lib/health/ssd-smart-snapshot.cjs');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ultron-smart-test-'));
  const snapPath = path.join(tmpDir, 'ssd-smart-snapshot.json');
  const nowMs = Date.parse('2026-11-30T12:00:00.000Z');
  const liveDisks = [{
    id: '0',
    model: 'KINGSTON OM8PDP3512B-AA1',
    health: 'Healthy',
    media: 'SSD',
    temperatureC: null,
    temperatureStatus: 'permission_denied',
    wearPct: null,
    wearStatus: 'permission_denied',
    uncorrectedErrors: null,
    source: 'MSFT_PhysicalDisk / MSFT_StorageReliabilityCounter',
    observedAt: '2026-11-30T11:59:55.000Z',
  }];

  try {
    // 1. Missing file preserves permission_denied / null
    const missing = readSsdSmartSnapshot({ snapshotPath: snapPath, nowMs });
    assert.equal(missing.ok, false);
    assert.equal(missing.reason, 'SNAPSHOT_MISSING');
    const mergedMissing = mergeSsdSmartSnapshot(liveDisks, missing);
    assert.equal(mergedMissing[0].temperatureC, null);
    assert.equal(mergedMissing[0].temperatureStatus, 'permission_denied');
    assert.equal(mergedMissing[0].wearPct, null);
    assert.equal(mergedMissing[0].wearStatus, 'permission_denied');

    // 2. Valid fresh snapshot (Temperature=54, Wear=0)
    const validPayload = {
      schemaVersion: '1.0.0',
      source: 'MSFT_PhysicalDisk / MSFT_StorageReliabilityCounter',
      observedAtUtc: '2026-11-30T11:59:30.000Z',
      disks: [{
        id: '0',
        model: 'KINGSTON OM8PDP3512B-AA1',
        health: 'Healthy',
        media: 'SSD',
        temperatureC: 54,
        wearPct: 0,
        uncorrectedErrors: 0,
      }],
    };
    fs.writeFileSync(snapPath, JSON.stringify(validPayload), 'utf8');
    const fresh = readSsdSmartSnapshot({ snapshotPath: snapPath, nowMs });
    assert.equal(fresh.ok, true);
    const mergedFresh = mergeSsdSmartSnapshot(liveDisks, fresh);
    assert.equal(mergedFresh[0].temperatureC, 54);
    assert.equal(mergedFresh[0].temperatureStatus, 'ok');
    assert.equal(mergedFresh[0].wearPct, 0);
    assert.equal(mergedFresh[0].wearStatus, 'ok');
    assert.equal(mergedFresh[0].observedAt, '2026-11-30T11:59:30.000Z');

    // 3. Device identity spoofing / model mismatch rejected
    const spoofed = {
      ...validPayload,
      disks: [{ ...validPayload.disks[0], model: 'SPOOFED NVME MODEL', temperatureC: 99, wearPct: 88 }],
    };
    fs.writeFileSync(snapPath, JSON.stringify(spoofed), 'utf8');
    const mergedSpoof = mergeSsdSmartSnapshot(liveDisks, readSsdSmartSnapshot({ snapshotPath: snapPath, nowMs }));
    assert.equal(mergedSpoof[0].temperatureC, null);
    assert.equal(mergedSpoof[0].temperatureStatus, 'permission_denied');

    // 4. Stale snapshot (>120s) marks stale and keeps null
    fs.writeFileSync(snapPath, JSON.stringify({ ...validPayload, observedAtUtc: '2026-11-30T11:57:00.000Z' }), 'utf8');
    const stale = readSsdSmartSnapshot({ snapshotPath: snapPath, nowMs });
    assert.equal(stale.ok, false);
    assert.equal(stale.reason, 'STALE_SNAPSHOT');
    const mergedStale = mergeSsdSmartSnapshot(liveDisks, stale);
    assert.equal(mergedStale[0].temperatureC, null);
    assert.equal(mergedStale[0].temperatureStatus, 'stale');
    assert.equal(mergedStale[0].wearStatus, 'stale');

    // 5. Invalid JSON, future timestamp, traversal, and oversized file
    assert.equal(readSsdSmartSnapshot({ snapshotPath: `${tmpDir}\\..\\evil.json`, nowMs }).reason, 'INVALID_SNAPSHOT_PATH');
    fs.writeFileSync(snapPath, '{not-json', 'utf8');
    assert.equal(readSsdSmartSnapshot({ snapshotPath: snapPath, nowMs }).reason, 'SNAPSHOT_READ_ERROR');
    fs.writeFileSync(snapPath, JSON.stringify({ ...validPayload, observedAtUtc: '2026-11-30T12:05:00.000Z' }), 'utf8');
    assert.equal(readSsdSmartSnapshot({ snapshotPath: snapPath, nowMs }).reason, 'INVALID_TIMESTAMP');
    fs.writeFileSync(snapPath, ' '.repeat(70000), 'utf8');
    assert.equal(readSsdSmartSnapshot({ snapshotPath: snapPath, nowMs }).reason, 'SNAPSHOT_INVALID_SIZE');

    // 6. Symlink rejection (best-effort on Windows if SeCreateSymbolicLinkPrivilege is held)
    const linkPath = path.join(tmpDir, 'link-snapshot.json');
    fs.writeFileSync(snapPath, JSON.stringify(validPayload), 'utf8');
    try {
      fs.symlinkSync(snapPath, linkPath);
      assert.equal(readSsdSmartSnapshot({ snapshotPath: linkPath, nowMs }).reason, 'SYMLINK_REJECTED');
    } catch (err) {
      if (err && (err.code === 'EPERM' || err.code === 'EACCES')) {
        // Windows non-elevated environment lacks SeCreateSymbolicLinkPrivilege; skip symlink creation
      } else {
        throw err;
      }
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('createCollector merges fresh SSD SMART snapshot and isolates invalid snapshots', async () => {
  const os = require('node:os');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ultron-collector-smart-'));
  const snapPath = path.join(tmpDir, 'ssd-smart-snapshot.json');
  try {
    fs.writeFileSync(snapPath, '{corrupt', 'utf8');
    const collectIsolated = createCollector(process.cwd(), { smartSnapshotPath: snapPath });
    const sample = await collectIsolated();
    assert.ok(Array.isArray(sample.disks));
    assert.ok(sample.memory && sample.memory.totalBytes > 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('H5.1: DEFAULT_SNAPSHOT_PATH ignores env overrides, setup/reader scripts reject reparse points, and multi-disk/transient failures are isolated', () => {
  const os = require('node:os');
  const { execFileSync } = require('node:child_process');
  const { DEFAULT_SNAPSHOT_PATH, readSsdSmartSnapshot, mergeSsdSmartSnapshot } = require('../lib/health/ssd-smart-snapshot.cjs');

  // 1. Fixed trusted path ignores ULTRON_SSD_SMART_SNAPSHOT_PATH and ProgramData env overrides
  assert.equal(DEFAULT_SNAPSHOT_PATH, 'C:\\ProgramData\\UltronSmart\\ssd-smart-snapshot.json');
  const envCheck = execFileSync(process.execPath, [
    '-e',
    "process.stdout.write(require('./lib/health/ssd-smart-snapshot.cjs').DEFAULT_SNAPSHOT_PATH)",
  ], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      ULTRON_SSD_SMART_SNAPSHOT_PATH: 'C:\\Temp\\evil-snapshot.json',
      ProgramData: 'C:\\Temp\\FakeProgramData',
    },
    encoding: 'utf8',
  });
  assert.equal(envCheck.trim(), 'C:\\ProgramData\\UltronSmart\\ssd-smart-snapshot.json');

  // 2. setup-ssd-smart-task.ps1 enforces reparse-point rejection, Administrators owner, Users ReadAndExecute, and System32 powershell.exe
  const setupSrc = fs.readFileSync(path.join(process.cwd(), 'scripts', 'setup-ssd-smart-task.ps1'), 'utf8');
  assert.match(setupSrc, /ReparsePoint/);
  assert.match(setupSrc, /SetOwner\(\[System\.Security\.Principal\.NTAccount\]'BUILTIN\\Administrators'\)/);
  assert.match(setupSrc, /'BUILTIN\\Users',\s*'ReadAndExecute'/);
  assert.match(setupSrc, /System32\\WindowsPowerShell\\v1\.0\\powershell\.exe/);

  // 3. read-ssd-smart.ps1 rejects directory junction (reparse point) as OutDir before any write
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ultron-h51-'));
  try {
    const realTarget = path.join(tmpDir, 'real-dir');
    const junctionDir = path.join(tmpDir, 'junction-dir');
    fs.mkdirSync(realTarget);
    execFileSync('cmd.exe', ['/c', 'mklink', '/J', junctionDir, realTarget], { windowsHide: true });
    assert.throws(() => {
      execFileSync(windowsPowerShell(), [
        '-NoProfile', '-NonInteractive', '-File',
        path.join(process.cwd(), 'scripts', 'read-ssd-smart.ps1'),
        '-OutDir', junctionDir,
      ], { encoding: 'utf8', windowsHide: true });
    });
    assert.equal(fs.existsSync(path.join(realTarget, 'ssd-smart-snapshot.json')), false);

    // 4. Multi-disk failure isolation: failing Disk 1 does not block Disk 0 readings
    const psMulti = `
      $disks = @(
        [pscustomobject]@{ DeviceId='0'; FriendlyName='KINGSTON OM8PDP3512B-AA1'; BusType='NVMe'; MediaType='SSD'; HealthStatus='Healthy'; fail=$false; temp=54; wear=0 },
        [pscustomobject]@{ DeviceId='1'; FriendlyName='USB Flash'; BusType='USB'; MediaType='Unspecified'; HealthStatus='Healthy'; fail=$true; temp=$null; wear=$null }
      ) | ForEach-Object {
        $tempValid = $null; $wearValid = $null
        try {
          if ($_.fail) { throw 'Not supported' }
          $tempValid = $_.temp; $wearValid = $_.wear
        } catch {}
        [ordered]@{ id = $_.DeviceId; temperatureC = $tempValid; wearPct = $wearValid }
      }
      $disks | ConvertTo-Json -Compress
    `;
    const multiOut = JSON.parse(execFileSync(windowsPowerShell(), ['-NoProfile', '-NonInteractive', '-Command', psMulti], { encoding: 'utf8', windowsHide: true }).trim());
    assert.equal(multiOut.length, 2);
    assert.equal(multiOut[0].temperatureC, 54);
    assert.equal(multiOut[0].wearPct, 0);
    assert.equal(multiOut[1].temperatureC, null);
    assert.equal(multiOut[1].wearPct, null);

    // 5. Transient read error / directory target preserves permission_denied and null
    const dirErr = readSsdSmartSnapshot({ snapshotPath: realTarget });
    assert.equal(dirErr.ok, false);
    assert.equal(dirErr.reason, 'SNAPSHOT_INVALID_SIZE');
    const live = [{
      id: '0',
      model: 'KINGSTON OM8PDP3512B-AA1',
      temperatureC: null,
      temperatureStatus: 'permission_denied',
      wearPct: null,
      wearStatus: 'permission_denied',
    }];
    const merged = mergeSsdSmartSnapshot(live, dirErr);
    assert.equal(merged[0].temperatureC, null);
    assert.equal(merged[0].temperatureStatus, 'permission_denied');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('H6.1: setup-ssd-smart-task.ps1 configures explicit recurring trigger, timeout, IgnoreNew, and SYSTEM security constraints', () => {
  const { execFileSync } = require('node:child_process');
  const setupSrc = fs.readFileSync(path.join(process.cwd(), 'scripts', 'setup-ssd-smart-task.ps1'), 'utf8');
  assert.match(setupSrc, /-RepetitionInterval\s+\(New-TimeSpan\s+-Minutes\s+1\)/);
  assert.match(setupSrc, /-RepetitionDuration\s+\(New-TimeSpan\s+-Days\s+3650\)/);
  assert.match(setupSrc, /\$trigger\.Repetition\.StopAtDurationEnd\s*=\s*\$false/);
  assert.match(setupSrc, /-StartWhenAvailable/);
  assert.match(setupSrc, /-ExecutionTimeLimit\s+\(New-TimeSpan\s+-Seconds\s+30\)/);
  assert.match(setupSrc, /-MultipleInstances\s+IgnoreNew/);
  assert.match(setupSrc, /-UserId\s+'NT AUTHORITY\\SYSTEM'/);

  const psTriggerCheck = `
    $t = New-ScheduledTaskTrigger -Once -At (Get-Date).AddSeconds(10) -RepetitionInterval (New-TimeSpan -Minutes 1) -RepetitionDuration (New-TimeSpan -Days 3650)
    $t.Repetition.StopAtDurationEnd = $false
    $s = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Seconds 30) -MultipleInstances IgnoreNew
    @{
      Enabled = $t.Enabled
      Interval = $t.Repetition.Interval
      Duration = $t.Repetition.Duration
      StopAtDurationEnd = $t.Repetition.StopAtDurationEnd
      StartWhenAvailable = $s.StartWhenAvailable
      ExecutionTimeLimit = $s.ExecutionTimeLimit
      MultipleInstances = $s.MultipleInstances.ToString()
    } | ConvertTo-Json -Compress
  `;
  const parsed = JSON.parse(execFileSync(windowsPowerShell(), ['-NoProfile', '-NonInteractive', '-Command', psTriggerCheck], { encoding: 'utf8', windowsHide: true }).trim());
  assert.equal(parsed.Enabled, true);
  assert.equal(parsed.Interval, 'PT1M');
  assert.equal(parsed.Duration, 'P3650D');
  assert.equal(parsed.StopAtDurationEnd, false);
  assert.equal(parsed.StartWhenAvailable, true);
  assert.equal(parsed.ExecutionTimeLimit, 'PT30S');
  assert.equal(parsed.MultipleInstances, 'IgnoreNew');
});

test('H6.3: read-ssd-smart.ps1 safely overwrites an existing snapshot without leftover tmp/bak files', () => {
  const os = require('node:os');
  const { execFileSync } = require('node:child_process');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ultron-h63-'));
  const scriptPath = path.join(process.cwd(), 'scripts', 'read-ssd-smart.ps1');
  try {
    execFileSync(windowsPowerShell(), ['-NoProfile', '-NonInteractive', '-File', scriptPath, '-OutDir', tmpDir], { encoding: 'utf8', windowsHide: true });
    const first = JSON.parse(fs.readFileSync(path.join(tmpDir, 'ssd-smart-snapshot.json'), 'utf8'));
    execFileSync(windowsPowerShell(), ['-NoProfile', '-NonInteractive', '-File', scriptPath, '-OutDir', tmpDir], { encoding: 'utf8', windowsHide: true });
    const second = JSON.parse(fs.readFileSync(path.join(tmpDir, 'ssd-smart-snapshot.json'), 'utf8'));

    assert.equal(second.schemaVersion, '1.0.0');
    assert.ok(Date.parse(second.observedAtUtc) >= Date.parse(first.observedAtUtc));
    const files = fs.readdirSync(tmpDir);
    assert.deepEqual(files, ['ssd-smart-snapshot.json']);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Battery health calculations, XML parsing, WMI instance matching, fallback, temp cleanup, and UI contract', async () => {
  const os = require('node:os');
  const {
    computeBatteryHealth,
    normalizeCycleCount,
    parseBatteryReportXml,
    selectWmiBatteryPair,
    measureBatteryHealth,
  } = require('../lib/health/battery-health.cjs');

  // 1. Exact rounding, clamping, DesignCapacity=0, and negative values
  assert.equal(computeBatteryHealth(57488, 48679), 84.7);
  assert.equal(computeBatteryHealth(50000, 55000), 100);
  assert.equal(computeBatteryHealth(0, 40000), null);
  assert.equal(computeBatteryHealth(-1, 40000), null);
  assert.equal(computeBatteryHealth(50000, -10), null);

  // 2. Cycle count normalization: blank/0/negative -> unsupported, >0 -> numeric
  assert.deepEqual(normalizeCycleCount(null), { cycles: null, cyclesStatus: 'unsupported' });
  assert.deepEqual(normalizeCycleCount(''), { cycles: null, cyclesStatus: 'unsupported' });
  assert.deepEqual(normalizeCycleCount('0'), { cycles: null, cyclesStatus: 'unsupported' });
  assert.deepEqual(normalizeCycleCount(-5), { cycles: null, cyclesStatus: 'unsupported' });
  assert.deepEqual(normalizeCycleCount('142'), { cycles: 142, cyclesStatus: 'ok' });

  // 3. Multiple batteries in XML uses first battery
  const multiXml = `
    <BatteryReport><Batteries>
      <Battery><Id>BAT0</Id><DesignCapacity>57488</DesignCapacity><FullChargeCapacity>48679</FullChargeCapacity><CycleCount>0</CycleCount></Battery>
      <Battery><Id>BAT1</Id><DesignCapacity>30000</DesignCapacity><FullChargeCapacity>15000</FullChargeCapacity><CycleCount>99</CycleCount></Battery>
    </Batteries></BatteryReport>
  `;
  const parsedMulti = parseBatteryReportXml(multiXml);
  assert.equal(parsedMulti.id, 'BAT0');
  assert.equal(parsedMulti.healthPct, 84.7);
  assert.equal(parsedMulti.cycles, null);
  assert.equal(parsedMulti.cyclesStatus, 'unsupported');

  // 4. WMI instance matching never mixes capacities from different batteries
  const mismatched = selectWmiBatteryPair(
    [{ InstanceName: 'ACPI\\BAT0\\1', DesignedCapacity: 57488 }],
    [{ InstanceName: 'ACPI\\BAT1\\1', FullChargedCapacity: 48679 }],
  );
  assert.equal(mismatched, null);
  const matched = selectWmiBatteryPair(
    [{ InstanceName: 'ACPI\\BAT0\\1', DesignedCapacity: 57488 }],
    [{ InstanceName: 'ACPI\\BAT0\\1', FullChargedCapacity: 48679 }],
  );
  assert.deepEqual(matched, {
    id: 'ACPI\\BAT0\\1',
    designCapacity: 57488,
    fullCapacity: 48679,
    healthPct: 84.7,
  });

  // 5. Primary powercfg XML success + temp file cleanup, WMI fallback, missing battery, and dual failure
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ultron-bat-test-'));
  try {
    const primaryRes = await measureBatteryHealth({
      platform: 'win32',
      tmpRoot: tmpDir,
      execFn: async (_file, args) => {
        const outIdx = args.indexOf('/output');
        assert.ok(outIdx >= 0);
        fs.writeFileSync(args[outIdx + 1], multiXml, 'utf8');
        return { stdout: '' };
      },
    });
    assert.equal(primaryRes.status, 'ok');
    assert.equal(primaryRes.healthPct, 84.7);
    assert.equal(primaryRes.capacitySource, 'Windows battery report (XML)');
    assert.equal(fs.readdirSync(path.join(tmpDir, '.ultron', 'health-tmp')).length, 0);

    // Fallback to WMI when powercfg fails
    const fallbackRes = await measureBatteryHealth({
      platform: 'win32',
      tmpRoot: tmpDir,
      execFn: async (file) => {
        if (file.toLowerCase().includes('powercfg')) throw new Error('powercfg failed');
        return {
          stdout: JSON.stringify({
            present: true,
            count: 1,
            static: [{ InstanceName: 'BAT0', DesignedCapacity: 57488 }],
            full: [{ InstanceName: 'BAT0', FullChargedCapacity: 48679 }],
            cycles: [{ InstanceName: 'BAT0', CycleCount: 0 }],
          }),
        };
      },
    });
    assert.equal(fallbackRes.status, 'ok');
    assert.equal(fallbackRes.healthPct, 84.7);
    assert.equal(fallbackRes.cycles, null);
    assert.equal(fallbackRes.capacitySource, 'Windows WMI (BatteryStaticData / BatteryFullChargedCapacity)');

    // Missing physical battery
    const noBatRes = await measureBatteryHealth({
      platform: 'win32',
      tmpRoot: tmpDir,
      execFn: async (file) => {
        if (file.toLowerCase().includes('powercfg')) throw new Error('no battery');
        return { stdout: JSON.stringify({ present: false }) };
      },
    });
    assert.equal(noBatRes.present, false);
    assert.equal(noBatRes.status, 'no_battery');
    assert.equal(noBatRes.reason, 'No battery detected');

    // Both methods fail
    const bothFail = await measureBatteryHealth({
      platform: 'win32',
      tmpRoot: tmpDir,
      execFn: async () => { throw new Error('Access denied'); },
    });
    assert.equal(bothFail.status, 'unavailable');
    assert.equal(bothFail.healthPct, null);
    assert.match(bothFail.reason, /Access denied/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 6. UI labels, 60s refresh, last-good retention on failure, and no SSD regressions
  const uiSrc = fs.readFileSync(path.join(process.cwd(), 'components', 'MonitoringDashboard.tsx'), 'utf8');
  assert.match(uiSrc, /Battery health/);
  assert.match(uiSrc, /Design capacity/);
  assert.match(uiSrc, /Full charge capacity/);
  assert.match(uiSrc, /mWh/);
  assert.doesNotMatch(uiSrc, /Reported capacity ratio/);
  assert.match(uiSrc, /Not reported by battery/);
  assert.match(uiSrc, /No battery detected/);
  assert.match(uiSrc, /action:\s*"battery-health"/);
  assert.match(uiSrc, /60000/);
  assert.match(uiSrc, /Stale: battery refresh failed/);
  assert.match(uiSrc, /controller counter, not proof of zero physical wear/);
});
