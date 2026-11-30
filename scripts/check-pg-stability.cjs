'use strict';
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { performance } = require('node:perf_hooks');
const { execFileSync } = require('node:child_process');
const { assertLocalPgConfig } = require('../lib/health/postgres/store-pg.cjs');
const { freshness, recentHeartbeat } = require('../lib/health/monitor-status.cjs');

const MAX_STABILITY_FILES = 100;

function redactSecrets(text) {
  return String(text || '').replace(/postgresql?:\/\/[^\s'"]+/gi, 'postgresql://***@');
}

function readPgConfigFromEnvOrLocal(root, env = process.env) {
  let dbMode = String(env.ULTRON_HEALTH_DB || '').trim().toLowerCase();
  let pgUrl = env.ULTRON_PG_URL || '';
  const envPath = path.join(root, '.env.local');
  if (fs.existsSync(envPath)) {
    const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq < 0) continue;
      const k = line.slice(0, eq).trim();
      const v = line.slice(eq + 1).trim();
      if (k === 'ULTRON_HEALTH_DB' && !dbMode) dbMode = v.toLowerCase();
      if (k === 'ULTRON_PG_URL' && !pgUrl) pgUrl = v;
    }
  }
  return { dbMode: dbMode || 'sqlite', pgUrl };
}

function defaultPostMonitorState(port = 3000, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ action: 'state' });
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: '/api/monitor',
      method: 'POST',
      headers: {
        Host: `127.0.0.1:${port}`,
        Origin: `http://127.0.0.1:${port}`,
        'Sec-Fetch-Site': 'same-origin',
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      },
      timeout: timeoutMs,
    }, res => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { raw += chunk; });
      res.on('end', () => {
        let parsed = null;
        try { parsed = JSON.parse(raw); } catch {}
        resolve({ statusCode: res.statusCode, body: parsed });
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('API_TIMEOUT')));
    req.write(body);
    req.end();
  });
}

function defaultGetProcessMemoryMB({ workerPid = null, port = 3000 } = {}) {
  if (process.platform !== 'win32') return null;
  try {
    const ps = `
      $nextPid = (Get-NetTCPConnection -LocalPort ${Number(port)} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty OwningProcess)
      $procs = Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'postgres.exe' -or $_.ProcessId -eq $nextPid -or ($_.ProcessId -eq ${Number(workerPid || 0)}) }
      $nextW = ($procs | Where-Object { $_.ProcessId -eq $nextPid } | Measure-Object -Property WorkingSetSize -Sum).Sum
      $workW = ($procs | Where-Object { $_.ProcessId -eq ${Number(workerPid || 0)} } | Measure-Object -Property WorkingSetSize -Sum).Sum
      $pgW = ($procs | Where-Object { $_.Name -eq 'postgres.exe' } | Measure-Object -Property WorkingSetSize -Sum).Sum
      @{ next = [double]$nextW; worker = [double]$workW; pg = [double]$pgW } | ConvertTo-Json -Compress
    `;
    const raw = execFileSync('powershell.exe', ['-NoProfile', '-Command', ps], { encoding: 'utf8', timeout: 8000 });
    const parsed = JSON.parse(raw || '{}');
    return {
      nextTotalMB: Math.round((Number(parsed.next || 0) / (1024 * 1024)) * 10) / 10,
      workerMB: Math.round((Number(parsed.worker || 0) / (1024 * 1024)) * 10) / 10,
      postgresTotalMB: Math.round((Number(parsed.pg || 0) / (1024 * 1024)) * 10) / 10,
    };
  } catch {
    return null;
  }
}

function analyzeSampleWindow(ascRows, nowMs = Date.now()) {
  let nonMonotonic = 0;
  let maxGapSec = 0;
  let gapsOver90sCount = 0;
  for (let i = 1; i < ascRows.length; i++) {
    const prevMs = new Date(ascRows[i - 1].time).getTime();
    const curMs = new Date(ascRows[i].time).getTime();
    if (!Number.isFinite(prevMs) || !Number.isFinite(curMs) || curMs < prevMs) {
      nonMonotonic++;
      continue;
    }
    const gapSec = Math.round((curMs - prevMs) / 1000);
    if (gapSec > maxGapSec) maxGapSec = gapSec;
    if (gapSec > 90) gapsOver90sCount++;
  }
  const latestRaw = ascRows.length ? ascRows[ascRows.length - 1].time : null;
  const latestIso = latestRaw instanceof Date ? latestRaw.toISOString() : (latestRaw || null);
  const futureCount = ascRows.filter(r => {
    const ms = new Date(r.time).getTime();
    return Number.isFinite(ms) && ms > nowMs + 5000;
  }).length;
  return { nonMonotonic: nonMonotonic + futureCount, maxGapSec, gapsOver90sCount, latestIso };
}

function compareStabilityReports(current, baseline = null) {
  const flags = [];
  if (!current.pg?.available) flags.push('PG_UNAVAILABLE');
  if (!current.worker?.heartbeatFresh || !current.worker?.collectorAlive) flags.push('STALE_HEARTBEAT');
  if (current.worker?.status !== 'running') flags.push('WORKER_NOT_RUNNING');
  if (current.samples?.count === 0) flags.push('ZERO_SAMPLES');
  else if (current.samples?.freshness !== 'fresh') flags.push('MISSING_SAMPLES');
  if ((current.samples?.nonMonotonic || 0) > 0) flags.push('CLOCK_IRREGULARITY');
  if ((current.samples?.duplicateIdCount || 0) > 0) flags.push('DUPLICATE_SAMPLE_IDS');
  if ((current.pg?.deadlocks || 0) > 0) flags.push('DEADLOCKS_DETECTED');
  if (!current.api?.reachable) flags.push('API_UNREACHABLE');
  else if (current.pg?.available && current.api.totalSamples !== current.samples.count) {
    flags.push('API_PG_COUNT_MISMATCH');
  }

  let comparison = null;
  if (baseline) {
    const sampleDelta = (current.samples?.count ?? 0) - (baseline.samples?.count ?? 0);
    const collectorErrorDelta = (current.collectorErrorsSince ?? 0) - (baseline.collectorErrorsSince ?? 0);
    const deadlockDelta = (current.pg?.deadlocks ?? 0) - (baseline.pg?.deadlocks ?? 0);
    const connectionDelta = (current.pg?.numbackends ?? 0) - (baseline.pg?.numbackends ?? 0);
    const dbSizeDeltaMB = Math.round(((current.pg?.dbSizeMB ?? 0) - (baseline.pg?.dbSizeMB ?? 0)) * 100) / 100;
    const workerMemDeltaMB = (current.processMemoryMB && baseline.processMemoryMB)
      ? Math.round((current.processMemoryMB.workerMB - baseline.processMemoryMB.workerMB) * 10) / 10
      : null;

    if (sampleDelta < 0) flags.push('COUNTER_RESET');
    if (collectorErrorDelta > 0) flags.push('NEW_COLLECTOR_ERRORS');
    if (deadlockDelta > 0 && !flags.includes('DEADLOCKS_DETECTED')) flags.push('DEADLOCKS_DETECTED');
    if (connectionDelta > 5) flags.push('UNEXPECTED_CONNECTION_GROWTH');
    if (dbSizeDeltaMB > 100) flags.push('SUSTAINED_DB_GROWTH');
    if (workerMemDeltaMB !== null && workerMemDeltaMB > 150) flags.push('SUSTAINED_WORKER_MEMORY_GROWTH');

    comparison = {
      baselineTs: baseline.ts,
      sampleDelta,
      collectorErrorDelta,
      deadlockDelta,
      connectionDelta,
      dbSizeDeltaMB,
      workerMemDeltaMB,
    };
  }
  return { ok: flags.length === 0, flags, comparison };
}

function loadLatestStabilityReport(stabilityDir) {
  if (!fs.existsSync(stabilityDir)) return null;
  const files = fs.readdirSync(stabilityDir)
    .filter(f => f.startsWith('stability-') && f.endsWith('.json'))
    .sort();
  if (!files.length) return null;
  try {
    return JSON.parse(fs.readFileSync(path.join(stabilityDir, files[files.length - 1]), 'utf8'));
  } catch {
    return null;
  }
}

function saveStabilityReport(stabilityDir, report, { maxFiles = MAX_STABILITY_FILES } = {}) {
  fs.mkdirSync(stabilityDir, { recursive: true, mode: 0o700 });
  const stamp = report.ts.replace(/[:.]/g, '-').slice(0, 19);
  const filePath = path.join(stabilityDir, `stability-${stamp}.json`);
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(report, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmpPath, filePath);

  const files = fs.readdirSync(stabilityDir)
    .filter(f => f.startsWith('stability-') && f.endsWith('.json'))
    .sort();
  if (files.length > maxFiles) {
    for (const old of files.slice(0, files.length - maxFiles)) {
      try { fs.unlinkSync(path.join(stabilityDir, old)); } catch {}
    }
  }
  return filePath;
}

async function runStabilityCheck({
  root = process.cwd(),
  port = 3000,
  sinceIso = '2026-11-29T18:37:50.000Z',
  save = false,
  nowMs = Date.now(),
  deps = {},
} = {}) {
  const { dbMode, pgUrl } = deps.readPgConfig ? deps.readPgConfig() : readPgConfigFromEnvOrLocal(root);
  const stabilityDir = path.join(root, '.ultron', 'stability');
  const baseline = deps.baseline !== undefined ? deps.baseline : loadLatestStabilityReport(stabilityDir);

  let pgSection = {
    available: false,
    connectMs: null,
    pingMs: null,
    recentQueryMs: null,
    numbackends: 0,
    xactCommit: 0,
    xactRollback: 0,
    deadlocks: 0,
    dbSizeMB: 0,
    lockCount: 0,
    error: null,
  };
  let workerSection = {
    pid: null,
    status: 'unknown',
    heartbeat: null,
    heartbeatFresh: false,
    collectorAlive: false,
  };
  let samplesSection = {
    count: 0,
    latestTime: null,
    freshness: 'missing',
    recentChecked: 0,
    nonMonotonic: 0,
    maxGapSec: 0,
    gapsOver90sCount: 0,
    duplicateIdCount: 0,
  };
  let retentionSection = { intervalSeconds: 30, retentionDays: 7 };
  let collectorErrorsSince = 0;

  if (!pgUrl) {
    pgSection.error = 'MISSING_PG_URL';
  } else {
    const createClient = deps.createPgClient || (url => {
      const { Client } = require('pg');
      assertLocalPgConfig({ connectionString: url });
      return new Client({ connectionString: url, connectionTimeoutMillis: 5000, statement_timeout: 5000 });
    });
    const client = createClient(pgUrl);
    try {
      const tConn0 = performance.now();
      await client.connect();
      pgSection.connectMs = Math.round(performance.now() - tConn0);
      await client.query('BEGIN READ ONLY');

      const tPing0 = performance.now();
      await client.query('SELECT 1');
      pgSection.pingMs = Math.round((performance.now() - tPing0) * 100) / 100;

      const bounds = (await client.query('SELECT COUNT(*)::int AS cnt, MIN(time) AS min_t, MAX(time) AS max_t FROM health_samples')).rows[0];
      const dupRows = (await client.query('SELECT id FROM (SELECT id FROM health_samples ORDER BY time DESC, id DESC LIMIT 500) r GROUP BY id HAVING COUNT(*) > 1 LIMIT 5')).rows;
      const tHist0 = performance.now();
      const recentRows = (await client.query('SELECT id, time FROM health_samples ORDER BY time DESC, id DESC LIMIT 120')).rows;
      pgSection.recentQueryMs = Math.round((performance.now() - tHist0) * 100) / 100;

      const asc = [...recentRows].reverse();
      const win = analyzeSampleWindow(asc, nowMs);

      const dbStats = (await client.query(`
        SELECT numbackends, xact_commit, xact_rollback, deadlocks, pg_database_size(datname) AS db_bytes
        FROM pg_stat_database WHERE datname = current_database()
      `)).rows[0] || {};
      const lockRes = (await client.query(`
        SELECT COUNT(*)::int AS c FROM pg_locks
        WHERE database = (SELECT oid FROM pg_database WHERE datname = current_database())
      `)).rows[0] || {};

      const settingsRows = (await client.query("SELECT key, value FROM health_settings WHERE key IN ('config','worker')")).rows;
      const settingsMap = Object.fromEntries(settingsRows.map(r => [r.key, r.value]));
      const cfg = settingsMap.config || {};
      const wk = settingsMap.worker || {};
      retentionSection = {
        intervalSeconds: Number(cfg.intervalSeconds || 30),
        retentionDays: Number(cfg.retentionDays || 7),
      };

      const errRes = (await client.query("SELECT COUNT(*)::int AS c FROM health_events WHERE kind = 'collector-error' AND time >= $1", [sinceIso])).rows[0] || {};
      collectorErrorsSince = Number(errRes.c || 0);

      await client.query('ROLLBACK');

      const hb = Number(wk.heartbeat || 0);
      const hbFresh = recentHeartbeat(hb, nowMs);
      workerSection = {
        pid: wk.pid ?? null,
        status: wk.status || 'unknown',
        heartbeat: hb || null,
        heartbeatFresh: hbFresh,
        collectorAlive: Boolean(wk.pid && hbFresh && !['stopped', 'error'].includes(wk.status || '')),
      };

      const latestIso = win.latestIso || (bounds.max_t instanceof Date ? bounds.max_t.toISOString() : bounds.max_t) || null;
      samplesSection = {
        count: Number(bounds.cnt || 0),
        latestTime: latestIso,
        freshness: freshness(latestIso ? { time: latestIso } : null, retentionSection.intervalSeconds, nowMs),
        recentChecked: asc.length,
        nonMonotonic: win.nonMonotonic,
        maxGapSec: win.maxGapSec,
        gapsOver90sCount: win.gapsOver90sCount,
        duplicateIdCount: dupRows.length,
      };

      pgSection = {
        available: true,
        connectMs: pgSection.connectMs,
        pingMs: pgSection.pingMs,
        recentQueryMs: pgSection.recentQueryMs,
        numbackends: Number(dbStats.numbackends || 0),
        xactCommit: Number(dbStats.xact_commit || 0),
        xactRollback: Number(dbStats.xact_rollback || 0),
        deadlocks: Number(dbStats.deadlocks || 0),
        dbSizeMB: Math.round((Number(dbStats.db_bytes || 0) / (1024 * 1024)) * 100) / 100,
        lockCount: Number(lockRes.c || 0),
        error: null,
      };
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch {}
      pgSection.error = redactSecrets(err?.code || err?.message || 'PG_ERROR').slice(0, 120);
    } finally {
      try { await client.end(); } catch {}
    }
  }

  let apiSection = {
    reachable: false,
    statusCode: null,
    totalSamples: null,
    historyCount: null,
    issuesCount: null,
    apiPgParity: null,
    error: null,
  };
  try {
    const postApi = deps.postMonitorState || defaultPostMonitorState;
    const apiRes = await postApi(port, 5000);
    if (apiRes && apiRes.statusCode === 200 && apiRes.body) {
      const b = apiRes.body;
      apiSection = {
        reachable: true,
        statusCode: 200,
        totalSamples: Number(b.totalSamples ?? 0),
        historyCount: Array.isArray(b.history) ? b.history.length : 0,
        issuesCount: Array.isArray(b.issues) ? b.issues.length : 0,
        apiPgParity: pgSection.available ? Number(b.totalSamples ?? 0) === samplesSection.count : null,
        error: null,
      };
    } else {
      apiSection.statusCode = apiRes?.statusCode ?? null;
      apiSection.error = `HTTP_${apiRes?.statusCode || 'ERROR'}`;
    }
  } catch (err) {
    apiSection.error = redactSecrets(err?.message || 'API_ERROR').slice(0, 80);
  }

  const processMemoryMB = deps.getProcessMemoryMB
    ? deps.getProcessMemoryMB({ workerPid: workerSection.pid, port })
    : defaultGetProcessMemoryMB({ workerPid: workerSection.pid, port });

  const report = {
    ts: new Date(nowMs).toISOString(),
    dbMode,
    pgUrlPresent: Boolean(pgUrl),
    worker: workerSection,
    samples: samplesSection,
    pg: pgSection,
    api: apiSection,
    collectorErrorsSince,
    retention: retentionSection,
    processMemoryMB,
  };

  const { ok, flags, comparison } = compareStabilityReports(report, baseline);
  report.ok = ok;
  report.flags = flags;
  report.comparison = comparison;

  let savedPath = null;
  if (save) {
    savedPath = saveStabilityReport(stabilityDir, report);
  }
  return { report, savedPath };
}

if (require.main === module) {
  (async () => {
    const args = process.argv.slice(2);
    let root = process.cwd();
    let port = 3000;
    let save = false;
    for (const a of args) {
      if (a.startsWith('--root=')) root = path.resolve(a.slice('--root='.length));
      else if (a.startsWith('--port=')) port = Number(a.slice('--port='.length));
      else if (a === '--save') save = true;
    }
    const res = await runStabilityCheck({ root, port, save });
    console.log(JSON.stringify(res, null, 2));
    process.exitCode = res.report.ok ? 0 : 1;
  })().catch(err => {
    console.error(redactSecrets(err?.message || err));
    process.exit(1);
  });
}

module.exports = {
  MAX_STABILITY_FILES,
  redactSecrets,
  readPgConfigFromEnvOrLocal,
  analyzeSampleWindow,
  compareStabilityReports,
  loadLatestStabilityReport,
  saveStabilityReport,
  runStabilityCheck,
};
