'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { randomUUID } = require('node:crypto');

const exec = promisify(execFile);
const windowsPowerShell = () => path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell\\v1.0\\powershell.exe');
const powerCfgPath = () => path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'powercfg.exe');

let inFlightMeasurement = null;

function toFiniteNonNeg(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(String(value).trim());
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function computeBatteryHealth(designCapacity, fullChargeCapacity) {
  const design = toFiniteNonNeg(designCapacity);
  const full = toFiniteNonNeg(fullChargeCapacity);
  if (design === null || design <= 0 || full === null) return null;
  const pct = Math.round((full / design) * 1000) / 10;
  return Math.max(0, Math.min(100, pct));
}

function normalizeCycleCount(value) {
  if (value === null || value === undefined || String(value).trim() === '') {
    return { cycles: null, cyclesStatus: 'unsupported' };
  }
  const n = Number(String(value).trim());
  if (!Number.isFinite(n) || n <= 0) {
    return { cycles: null, cyclesStatus: 'unsupported' };
  }
  return { cycles: Math.trunc(n), cyclesStatus: 'ok' };
}

function extractXmlTag(block, tagName) {
  const re = new RegExp(`<${tagName}>([\\s\\S]*?)<\\/${tagName}>`, 'i');
  const m = block.match(re);
  return m ? m[1].trim() : null;
}

function parseBatteryReportXml(xmlText) {
  if (typeof xmlText !== 'string' || !xmlText.trim()) return null;
  const batteriesSection = xmlText.match(/<Batteries>([\s\S]*?)<\/Batteries>/i);
  if (!batteriesSection) return null;
  const batteryMatches = [...batteriesSection[1].matchAll(/<Battery>([\s\S]*?)<\/Battery>/gi)];
  if (batteryMatches.length === 0) return { present: false, count: 0 };

  const first = batteryMatches[0][1];
  const id = extractXmlTag(first, 'Id') || null;
  const designCapacity = toFiniteNonNeg(extractXmlTag(first, 'DesignCapacity'));
  const fullCapacity = toFiniteNonNeg(extractXmlTag(first, 'FullChargeCapacity'));
  const healthPct = computeBatteryHealth(designCapacity, fullCapacity);
  const { cycles, cyclesStatus } = normalizeCycleCount(extractXmlTag(first, 'CycleCount'));

  return {
    present: true,
    count: batteryMatches.length,
    id,
    designCapacity,
    fullCapacity,
    healthPct,
    cycles,
    cyclesStatus,
    cyclesSource: cyclesStatus === 'ok'
      ? 'Windows battery report'
      : 'Windows battery report (not reported by battery)',
  };
}

function selectWmiBatteryPair(staticRows, fullChargeRows) {
  const statics = Array.isArray(staticRows) ? staticRows : (staticRows ? [staticRows] : []);
  const fulls = Array.isArray(fullChargeRows) ? fullChargeRows : (fullChargeRows ? [fullChargeRows] : []);
  if (statics.length === 0 || fulls.length === 0) return null;

  for (const s of statics) {
    if (!s || typeof s !== 'object') continue;
    const sName = s.InstanceName ? String(s.InstanceName).trim() : null;
    const match = sName
      ? fulls.find(f => f && String(f.InstanceName || '').trim() === sName)
      : (statics.length === 1 && fulls.length === 1 ? fulls[0] : null);
    if (!match) continue;
    const designCapacity = toFiniteNonNeg(s.DesignedCapacity);
    const fullCapacity = toFiniteNonNeg(match.FullChargedCapacity);
    const healthPct = computeBatteryHealth(designCapacity, fullCapacity);
    if (healthPct !== null) {
      return {
        id: sName || null,
        designCapacity,
        fullCapacity,
        healthPct,
      };
    }
  }
  return null;
}

async function defaultExec(file, args, options) {
  return exec(file, args, options);
}

async function measureViaPowerCfg(execFn, tmpRoot) {
  const folder = path.join(tmpRoot, '.ultron', 'health-tmp');
  fs.mkdirSync(folder, { recursive: true });
  const tempXml = path.join(folder, `battery-report-${randomUUID()}.xml`);
  try {
    await execFn(powerCfgPath(), ['/batteryreport', '/xml', '/output', tempXml], {
      windowsHide: true,
      timeout: 20000,
      encoding: 'utf8',
    });
    const xmlText = fs.readFileSync(tempXml, 'utf8');
    const parsed = parseBatteryReportXml(xmlText);
    if (!parsed) throw new Error('Unsupported battery report XML');
    if (!parsed.present) {
      return {
        present: false,
        id: null,
        designCapacity: null,
        fullCapacity: null,
        healthPct: null,
        cycles: null,
        cyclesStatus: 'unavailable',
        cyclesSource: 'none',
        capacitySource: 'Windows battery report (XML)',
        status: 'no_battery',
        reason: 'No battery detected',
        observedAt: new Date().toISOString(),
      };
    }
    if (parsed.healthPct === null) {
      throw new Error('Battery report missing valid capacity values');
    }
    return {
      present: true,
      id: parsed.id,
      designCapacity: parsed.designCapacity,
      fullCapacity: parsed.fullCapacity,
      healthPct: parsed.healthPct,
      cycles: parsed.cycles,
      cyclesStatus: parsed.cyclesStatus,
      cyclesSource: parsed.cyclesSource,
      capacitySource: 'Windows battery report (XML)',
      status: 'ok',
      reason: null,
      observedAt: new Date().toISOString(),
    };
  } finally {
    try {
      if (fs.existsSync(tempXml)) fs.unlinkSync(tempXml);
    } catch {}
  }
}

async function measureViaWmi(execFn) {
  const ps = [
    "$ErrorActionPreference='Stop'",
    '$wb = @(Get-CimInstance Win32_Battery -ErrorAction SilentlyContinue)',
    'if ($wb.Count -eq 0) { @{ present = $false } | ConvertTo-Json -Compress; exit 0 }',
    '$static = @(Get-CimInstance -Namespace root/wmi -ClassName BatteryStaticData -ErrorAction Stop | Select-Object InstanceName, DesignedCapacity)',
    '$full = @(Get-CimInstance -Namespace root/wmi -ClassName BatteryFullChargedCapacity -ErrorAction Stop | Select-Object InstanceName, FullChargedCapacity)',
    '$cyc = @(Get-CimInstance -Namespace root/wmi -ClassName BatteryCycleCount -ErrorAction SilentlyContinue | Select-Object InstanceName, CycleCount)',
    '@{ present = $true; count = $wb.Count; static = $static; full = $full; cycles = $cyc } | ConvertTo-Json -Depth 4 -Compress',
  ].join('; ');
  const { stdout } = await execFn(windowsPowerShell(), ['-NoProfile', '-NonInteractive', '-Command', ps], {
    windowsHide: true,
    timeout: 15000,
    encoding: 'utf8',
  });
  const data = JSON.parse(String(stdout || '').trim().replace(/^\uFEFF/, ''));
  if (!data || data.present === false) {
    return {
      present: false,
      id: null,
      designCapacity: null,
      fullCapacity: null,
      healthPct: null,
      cycles: null,
      cyclesStatus: 'unavailable',
      cyclesSource: 'none',
      capacitySource: 'Windows WMI (Win32_Battery)',
      status: 'no_battery',
      reason: 'No battery detected',
      observedAt: new Date().toISOString(),
    };
  }
  const pair = selectWmiBatteryPair(data.static, data.full);
  if (!pair) throw new Error('WMI battery capacity pair unavailable');

  const cycRows = Array.isArray(data.cycles) ? data.cycles : (data.cycles ? [data.cycles] : []);
  const cycMatch = pair.id
    ? cycRows.find(c => c && String(c.InstanceName || '').trim() === pair.id)
    : cycRows[0];
  const { cycles, cyclesStatus } = normalizeCycleCount(cycMatch?.CycleCount);

  return {
    present: true,
    id: pair.id,
    designCapacity: pair.designCapacity,
    fullCapacity: pair.fullCapacity,
    healthPct: pair.healthPct,
    cycles,
    cyclesStatus,
    cyclesSource: cyclesStatus === 'ok'
      ? 'WMI BatteryCycleCount'
      : 'WMI BatteryCycleCount (not reported by battery)',
    capacitySource: 'Windows WMI (BatteryStaticData / BatteryFullChargedCapacity)',
    status: 'ok',
    reason: null,
    observedAt: new Date().toISOString(),
  };
}

async function runBatteryHealthMeasurement({ execFn = defaultExec, tmpRoot = process.cwd(), platform = process.platform } = {}) {
  if (platform !== 'win32') {
    return {
      present: false,
      id: null,
      designCapacity: null,
      fullCapacity: null,
      healthPct: null,
      cycles: null,
      cyclesStatus: 'unavailable',
      cyclesSource: 'none',
      capacitySource: 'unavailable',
      status: 'unavailable',
      reason: 'Requires Windows battery APIs',
      observedAt: new Date().toISOString(),
    };
  }
  try {
    return await measureViaPowerCfg(execFn, tmpRoot);
  } catch (xmlErr) {
    try {
      return await measureViaWmi(execFn);
    } catch (wmiErr) {
      const msg = String(wmiErr?.message || xmlErr?.message || 'Battery query failed').slice(0, 120);
      return {
        present: true,
        id: null,
        designCapacity: null,
        fullCapacity: null,
        healthPct: null,
        cycles: null,
        cyclesStatus: 'unavailable',
        cyclesSource: 'unavailable',
        capacitySource: 'unavailable',
        status: 'unavailable',
        reason: msg,
        observedAt: new Date().toISOString(),
      };
    }
  }
}

function measureBatteryHealth(options = {}) {
  // Single-flight lock prevents overlapping powercfg/WMI measurements from concurrent 60s polls.
  if (options.execFn) {
    return runBatteryHealthMeasurement(options);
  }
  if (!inFlightMeasurement) {
    inFlightMeasurement = runBatteryHealthMeasurement(options).finally(() => {
      inFlightMeasurement = null;
    });
  }
  return inFlightMeasurement;
}

module.exports = {
  computeBatteryHealth,
  normalizeCycleCount,
  parseBatteryReportXml,
  selectWmiBatteryPair,
  measureBatteryHealth,
};
