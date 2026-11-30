'use strict';
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { createHash } = require('node:crypto');
const { execFileSync, spawn } = require('node:child_process');
const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
const { ALL_PG_TABLES, readSqliteSnapshot, summarizeSnapshot, migrateSqliteToPg } = require('../lib/health/postgres/migrate-sqlite.cjs');
const { assertLocalPgConfig } = require('../lib/health/postgres/store-pg.cjs');
const { verifyPgProductionProvisioning } = require('./verify-pg-production-provisioning.cjs');

const DEFAULT_PG_DUMP_BIN = 'D:\\pg17\\bin\\pg_dump.exe';

function sanitizeErrorMessage(err) {
  const msg = err && err.message ? String(err.message) : String(err);
  return msg.replace(/postgresql?:\/\/[^@\s]+@/gi, 'postgresql://***@');
}

function writeJsonAtomic(filePath, data) {
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function updateEnvLocalContent(existingContent, updates) {
  const lines = existingContent ? existingContent.split(/\r?\n/) : [];
  const filtered = lines.filter(line => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) return true;
    const eq = line.indexOf('=');
    if (eq < 0) return true;
    const key = line.slice(0, eq).trim();
    return !Object.hasOwn(updates, key);
  });
  while (filtered.length && filtered[filtered.length - 1] === '') filtered.pop();
  for (const [k, v] of Object.entries(updates)) {
    if (v !== null && v !== undefined) {
      filtered.push(`${k}=${v}`);
    }
  }
  return filtered.join('\n') + '\n';
}

function postMonitor(action, port = 3000, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ action });
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: '/api/monitor',
      method: 'POST',
      headers: {
        'Host': `127.0.0.1:${port}`,
        'Origin': `http://127.0.0.1:${port}`,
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
        let parsed = raw;
        try { parsed = JSON.parse(raw); } catch {}
        if (res.statusCode < 200 || res.statusCode >= 300) {
          const err = new Error(`MONITOR_API_REJECTED:${res.statusCode}:${parsed?.error || parsed?.code || 'http_error'}`);
          err.statusCode = res.statusCode;
          return reject(err);
        }
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(new Error('MONITOR_HTTP_TIMEOUT')); });
    req.write(body);
    req.end();
  });
}

function isVerifiedUltronWriter(proc, root) {
  if (!proc || !Number.isInteger(proc.ProcessId) || proc.ProcessId === process.pid) return false;
  const cmd = String(proc.CommandLine || '');
  const normCmd = cmd.replace(/\//g, '\\').toLowerCase();
  const normRoot = path.resolve(root).replace(/\//g, '\\').toLowerCase();
  return normCmd.includes(normRoot) && /(health-worker\.cjs|next\\dist\\bin\\next|start-server\.js)/i.test(normCmd);
}

function orderChildrenBeforeParents(procs) {
  const parentIds = new Set(procs.map(p => p.ParentProcessId).filter(Number.isInteger));
  return [...procs].sort((a, b) => {
    const aIsParent = parentIds.has(a.ProcessId) ? 1 : 0;
    const bIsParent = parentIds.has(b.ProcessId) ? 1 : 0;
    return aIsParent - bIsParent;
  });
}

function listUltronNodeProcesses(root) {
  const escapedRoot = root.replace(/\\/g, '\\\\').replace(/'/g, "''");
  const psCmd = `Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match '${escapedRoot}' -and $_.CommandLine -match 'health-worker\\.cjs|next|start-server\\.js' } | Select-Object ProcessId, ParentProcessId, CreationDate, CommandLine | ConvertTo-Json -Compress`;
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psCmd], {
    encoding: 'utf8',
    stdio: 'pipe',
  }).trim();
  if (!out) return [];
  const parsed = JSON.parse(out);
  const list = Array.isArray(parsed) ? parsed : [parsed];
  return list.filter(p => isVerifiedUltronWriter(p, root));
}

async function defaultStopWriters({
  root,
  ultronDir,
  stopTimeoutMs = 50000,
  port = 3000,
  postMonitorFn = postMonitor,
  listProcessesFn = listUltronNodeProcesses,
  killPidFn = (pid, sig = 'SIGTERM') => process.kill(pid, sig),
  pollIntervalMs = 1000,
  walQuietMs = 1500,
} = {}) {
  try {
    const stopRes = await postMonitorFn('stop', port);
    if (!stopRes?.body?.ok) {
      return { ok: false, reason: 'MONITOR_STOP_UNCONFIRMED' };
    }
  } catch (err) {
    if (err && err.code !== 'ECONNREFUSED') {
      return { ok: false, reason: sanitizeErrorMessage(err) };
    }
  }

  const lockPath = path.join(ultronDir, 'health-worker.lock');
  const deadline = Date.now() + stopTimeoutMs;
  while (Date.now() < deadline && fs.existsSync(lockPath)) {
    await new Promise(r => setTimeout(r, pollIntervalMs));
  }
  if (fs.existsSync(lockPath)) {
    let lockPid = null;
    try { lockPid = JSON.parse(fs.readFileSync(lockPath, 'utf8')).pid; } catch {}
    if (Number.isInteger(lockPid)) {
      let alive = false;
      try { killPidFn(lockPid, 0); alive = true; } catch (e) { alive = e?.code === 'EPERM'; }
      if (!alive) {
        return { ok: false, reason: `STALE_HEALTH_WORKER_LOCK:${lockPid}` };
      }
    }
    return { ok: false, reason: 'HEALTH_WORKER_LOCK_STILL_PRESENT' };
  }

  const initialProcs = orderChildrenBeforeParents(listProcessesFn(root).filter(p => isVerifiedUltronWriter(p, root)));
  const expectedByPid = new Map(initialProcs.map(p => [p.ProcessId, p]));
  for (const proc of initialProcs) {
    const latest = listProcessesFn(root).find(p => p.ProcessId === proc.ProcessId);
    if (!latest || !isVerifiedUltronWriter(latest, root)) continue;
    if (proc.CreationDate && latest.CreationDate && proc.CreationDate !== latest.CreationDate) continue;
    try { killPidFn(proc.ProcessId, 'SIGTERM', latest); } catch {}
  }

  let remaining = [];
  const procDeadline = Date.now() + Math.min(10000, stopTimeoutMs);
  while (Date.now() < procDeadline) {
    remaining = listProcessesFn(root).filter(p => {
      if (!isVerifiedUltronWriter(p, root)) return false;
      const orig = expectedByPid.get(p.ProcessId);
      if (orig?.CreationDate && p.CreationDate && orig.CreationDate !== p.CreationDate) return false;
      return true;
    });
    if (remaining.length === 0) break;
    await new Promise(r => setTimeout(r, Math.min(500, pollIntervalMs)));
  }
  if (remaining.length > 0) {
    return { ok: false, reason: `WRITER_PROCESSES_REMAIN:${remaining.map(p => p.ProcessId).join(',')}` };
  }

  const walPath = path.join(ultronDir, 'health.sqlite-wal');
  if (fs.existsSync(walPath)) {
    const st1 = fs.statSync(walPath);
    await new Promise(r => setTimeout(r, walQuietMs));
    const st2 = fs.statSync(walPath);
    if (st1.size !== st2.size || st1.mtimeMs !== st2.mtimeMs) {
      return { ok: false, reason: 'SQLITE_WAL_STILL_CHANGING' };
    }
  }

  return { ok: true };
}

function recoverAbandonedCutoverState(backupsDir) {
  if (!fs.existsSync(backupsDir)) return { recovered: [] };
  const archiveDir = path.join(backupsDir, 'archived');
  const recovered = [];
  for (const file of fs.readdirSync(backupsDir).filter(f => f.startsWith('cutover-state-') && f.endsWith('.json'))) {
    const fullPath = path.join(backupsDir, file);
    const st = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
    if (st.status !== 'in_progress') continue;
    if (st.stage !== 'stopping_writers' || st.backupDir !== null || st.pgDumpPath !== null || st.envBackupPath !== null) {
      throw new Error(`UNSAFE_TO_AUTO_RECOVER:${file}:stage=${st.stage}`);
    }
    fs.mkdirSync(archiveDir, { recursive: true, mode: 0o700 });
    const archived = {
      ...st,
      status: 'abandoned',
      abandonedAt: new Date().toISOString(),
      abandonedReason: 'PRE_BACKUP_SHUTDOWN_ABORTED',
    };
    const destPath = path.join(archiveDir, file);
    writeJsonAtomic(destPath, archived);
    fs.unlinkSync(fullPath);
    recovered.push({ file, archivedTo: destPath });
  }
  return { recovered };
}

const BUILD_FRESHNESS_SOURCES = Object.freeze([
  'app/api/monitor/route.ts',
  'lib/health/store.cjs',
  'lib/health/postgres/store-pg.cjs',
  'lib/health/worker-diagnostics.cjs',
  'next.config.ts',
]);

function validateNextServerMode({ root, serverMode = 'auto' } = {}) {
  if (!['auto', 'dev', 'start'].includes(serverMode)) {
    throw new Error(`INVALID_NEXT_SERVER_MODE:${serverMode}`);
  }
  const nextBin = path.join(root, 'node_modules', 'next', 'dist', 'bin', 'next');
  if (!fs.existsSync(nextBin)) {
    throw new Error('NEXT_BINARY_MISSING');
  }
  if (serverMode === 'dev') {
    return { mode: 'dev', nextBin, buildVerified: false };
  }

  const buildIdPath = path.join(root, '.next', 'BUILD_ID');
  const hasBuildId = fs.existsSync(buildIdPath);
  if (!hasBuildId) {
    if (serverMode === 'start') {
      throw new Error('NEXT_BUILD_MISSING_FOR_START_MODE');
    }
    return { mode: 'dev', nextBin, buildVerified: false };
  }

  const routeBundlePath = path.join(root, '.next', 'server', 'app', 'api', 'monitor', 'route.js');
  if (!fs.existsSync(routeBundlePath)) {
    throw new Error('NEXT_BUILD_BUNDLE_MISSING:app/api/monitor/route.js');
  }
  const bundleText = fs.readFileSync(routeBundlePath, 'utf8');
  if (!bundleText.includes('createHealthStore')) {
    throw new Error('NEXT_BUILD_MISSING_PG_SUPPORT:app/api/monitor/route.js');
  }

  const buildMtimeMs = Math.min(fs.statSync(buildIdPath).mtimeMs, fs.statSync(routeBundlePath).mtimeMs);
  for (const rel of BUILD_FRESHNESS_SOURCES) {
    const srcPath = path.join(root, rel);
    if (fs.existsSync(srcPath) && fs.statSync(srcPath).mtimeMs > buildMtimeMs + 1000) {
      throw new Error(`STALE_NEXT_BUILD:${rel}`);
    }
  }
  return { mode: 'start', nextBin, buildVerified: true };
}

async function defaultRestartAndSmoke({
  root,
  port = 3000,
  maxWaitMs = 90000,
  pollIntervalMs = 5000,
  serverMode = 'auto',
  postMonitorFn = postMonitor,
  spawnFn = spawn,
  killPidFn = (pid, sig = 'SIGTERM') => process.kill(pid, sig),
} = {}) {
  let serverUp = false;
  let spawnedNextPid = null;
  try {
    const res = await postMonitorFn('state', port, 2000);
    serverUp = res.status === 200;
  } catch {}

  if (!serverUp) {
    let resolved;
    try {
      resolved = validateNextServerMode({ root, serverMode });
    } catch (err) {
      return { ok: false, reason: err.message };
    }
    const child = spawnFn(process.execPath, [resolved.nextBin, resolved.mode], {
      cwd: root,
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
    });
    spawnedNextPid = child.pid || null;
    child.unref();
    const readyDeadline = Date.now() + 30000;
    while (Date.now() < readyDeadline) {
      try {
        const res = await postMonitorFn('state', port, 2000);
        if (res.status === 200) { serverUp = true; break; }
      } catch {}
      await new Promise(r => setTimeout(r, 1000));
    }
    if (!serverUp) {
      if (spawnedNextPid) { try { killPidFn(spawnedNextPid, 'SIGTERM'); } catch {} }
      return { ok: false, reason: 'NEXT_SERVER_START_TIMEOUT' };
    }
  }

  const startRes = await postMonitorFn('start', port);
  if (startRes.status !== 200 || !startRes.body?.ok) {
    if (spawnedNextPid) { try { killPidFn(spawnedNextPid, 'SIGTERM'); } catch {} }
    return { ok: false, reason: 'WORKER_START_API_FAILED' };
  }

  let baselineHb = null;
  let baselineLatest = null;
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, pollIntervalMs));
    let stateRes;
    try {
      stateRes = await postMonitorFn('state', port, 5000);
    } catch {
      continue;
    }
    const b = stateRes.body || {};
    if (baselineHb === null) {
      baselineHb = Number(b.worker?.heartbeat || 0);
      baselineLatest = b.latest?.time || null;
      continue;
    }
    const hb = Number(b.worker?.heartbeat || 0);
    const latestTime = b.latest?.time || null;
    if (b.collectorAlive && b.worker?.status === 'running' && hb > baselineHb && latestTime && latestTime !== baselineLatest) {
      return { ok: true, totalSamples: b.totalSamples, latestTime, spawnedNextPid };
    }
  }

  if (spawnedNextPid) {
    try { killPidFn(spawnedNextPid, 'SIGTERM'); } catch {}
  }
  return { ok: false, reason: 'WORKER_NOT_RUNNING_AFTER_CUTOVER', spawnedNextPid };
}

function defaultPgDump({ pgUrl, dumpPath, pgDumpBin = DEFAULT_PG_DUMP_BIN }) {
  if (!fs.existsSync(pgDumpBin)) {
    throw new Error(`PG_DUMP_NOT_FOUND:${pgDumpBin}`);
  }
  const parsed = new URL(pgUrl);
  const pw = decodeURIComponent(parsed.password || '');
  const user = decodeURIComponent(parsed.username || 'ultron_health');
  const db = parsed.pathname.replace(/^\//, '') || 'ultron_health';
  const host = parsed.hostname || '127.0.0.1';
  const port = parsed.port || '5432';
  execFileSync(pgDumpBin, ['-Fc', '-h', host, '-p', String(port), '-U', user, '-d', db, '-f', dumpPath], {
    env: { ...process.env, PGPASSWORD: pw },
    stdio: 'pipe',
  });
}

function defaultSqliteBackupAndVerify({ sourceSqlite, backupDir }) {
  if (!fs.existsSync(sourceSqlite)) {
    throw new Error(`SOURCE_SQLITE_NOT_FOUND:${sourceSqlite}`);
  }
  fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  const backupSqlite = path.join(backupDir, 'health.sqlite');
  for (const suffix of ['', '-wal', '-shm']) {
    const src = sourceSqlite + suffix;
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, backupSqlite + suffix);
    }
  }
  const db = new DatabaseSync(backupSqlite);
  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    const row = db.prepare('PRAGMA integrity_check').get();
    if (!row || row.integrity_check !== 'ok') {
      throw new Error(`SQLITE_BACKUP_INTEGRITY_FAILED:${row?.integrity_check || 'unknown'}`);
    }
  } finally {
    db.close();
  }
  const baseline = summarizeSnapshot(readSqliteSnapshot(backupSqlite));
  return { backupSqlite, baseline };
}

async function defaultRestoreMonitoring({
  root,
  port = 3000,
  serverMode = 'auto',
  postMonitorFn = postMonitor,
  spawnFn = spawn,
  stopWritersFn = defaultStopWriters,
  restartAndSmokeFn = defaultRestartAndSmoke,
  killPidFn = (pid, sig = 'SIGTERM') => process.kill(pid, sig),
  maxWaitMs = 90000,
} = {}) {
  if (String(process.env.ULTRON_HEALTH_DB || '').trim().toLowerCase() === 'postgres') {
    return { ok: false, reason: 'REFUSE_RESTORE_PROCESS_ENV_POSTGRES' };
  }
  const envLocalPath = path.join(root, '.env.local');
  if (fs.existsSync(envLocalPath)) {
    const envText = fs.readFileSync(envLocalPath, 'utf8');
    if (/^\s*ULTRON_HEALTH_DB\s*=\s*postgres\s*$/im.test(envText)) {
      return { ok: false, reason: 'REFUSE_RESTORE_ENV_STILL_POSTGRES' };
    }
  }
  const stopRes = await stopWritersFn({ root, ultronDir: path.join(root, '.ultron') });
  if (!stopRes || stopRes.ok !== true) {
    return { ok: false, reason: `STALE_WRITER_CLEANUP_FAILED:${stopRes?.reason || 'unknown'}` };
  }
  let safeMode = 'dev';
  if (serverMode !== 'dev') {
    try {
      safeMode = validateNextServerMode({ root, serverMode: 'auto' }).mode;
    } catch (err) {
      if (String(err?.message || '').includes('NEXT_BINARY_MISSING')) {
        return { ok: false, reason: 'NEXT_BINARY_MISSING' };
      }
      // Stale or incomplete .next build: fall back safely to live dev mode rather than failing recovery or running outdated code.
      safeMode = 'dev';
    }
  }
  return restartAndSmokeFn({
    root,
    port,
    maxWaitMs,
    pollIntervalMs: 3000,
    serverMode: safeMode,
    postMonitorFn,
    spawnFn,
    killPidFn,
  });
}

function loadAndValidateApprovedExtrasManifest(manifestPath) {
  const resolved = path.resolve(manifestPath);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    throw new Error(`APPROVED_EXTRAS_MANIFEST_NOT_FOUND:${resolved}`);
  }
  const raw = fs.readFileSync(resolved, 'utf8');
  const sha256 = createHash('sha256').update(raw, 'utf8').digest('hex');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`APPROVED_EXTRAS_MANIFEST_INVALID_JSON:${resolved}`);
  }
  if (!parsed || !Array.isArray(parsed.entries) || parsed.entries.length === 0) {
    throw new Error(`APPROVED_EXTRAS_MANIFEST_EMPTY:${resolved}`);
  }
  return { resolvedPath: resolved, sha256, manifest: parsed };
}

async function runCutover({
  root = process.cwd(),
  pgUrl = process.env.ULTRON_PG_URL || '',
  execute = false,
  authorized = false,
  reconcileExisting = false,
  authorizeReconcile = false,
  authorizeApprovedExtras = false,
  approvedExtrasManifestPath = null,
  approvedExtras = null,
  serverMode = 'auto',
  timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19),
  expectedDatabase = 'ultron_health',
  expectedRole = 'ultron_health',
  deps = {},
} = {}) {
  if (reconcileExisting && !authorizeReconcile) {
    throw new Error('EXPLICIT_RECONCILE_AUTHORIZATION_REQUIRED: pass --authorize-reconcile alongside --reconcile-existing');
  }
  if ((approvedExtrasManifestPath || approvedExtras) && !authorizeApprovedExtras) {
    throw new Error('EXPLICIT_APPROVED_EXTRAS_AUTHORIZATION_REQUIRED: pass --authorize-approved-extras alongside --approved-extras-manifest');
  }
  if (authorizeApprovedExtras && !reconcileExisting) {
    throw new Error('APPROVED_EXTRAS_REQUIRE_RECONCILE_EXISTING');
  }
  if (authorizeApprovedExtras && !approvedExtrasManifestPath && !approvedExtras) {
    throw new Error('MISSING_APPROVED_EXTRAS_MANIFEST: pass --approved-extras-manifest=<path>');
  }
  if (execute && !reconcileExisting && !authorized) {
    throw new Error('EXPLICIT_AUTHORIZATION_REQUIRED: pass --authorize-cutover alongside --execute');
  }
  if (!pgUrl) throw new Error('MISSING_ULTRON_PG_URL');
  assertLocalPgConfig({ connectionString: pgUrl });

  let loadedApprovedExtras = approvedExtras;
  let manifestAudit = null;
  if (approvedExtrasManifestPath) {
    const loaded = loadAndValidateApprovedExtrasManifest(approvedExtrasManifestPath);
    loadedApprovedExtras = loaded.manifest;
    manifestAudit = {
      path: loaded.resolvedPath,
      sha256: loaded.sha256,
      count: loaded.manifest.entries.length,
      allowedTables: loaded.manifest.allowedTables || [],
    };
  } else if (approvedExtras) {
    const entries = Array.isArray(approvedExtras) ? approvedExtras : (approvedExtras.entries || []);
    manifestAudit = {
      path: null,
      sha256: createHash('sha256').update(JSON.stringify(approvedExtras), 'utf8').digest('hex'),
      count: entries.length,
      allowedTables: approvedExtras.allowedTables || [],
    };
  }

  const ultronDir = path.join(root, '.ultron');
  const backupsDir = path.join(ultronDir, 'backups');
  fs.mkdirSync(backupsDir, { recursive: true, mode: 0o700 });

  const incomplete = fs.readdirSync(backupsDir)
    .filter(f => f.startsWith('cutover-state-') && f.endsWith('.json'))
    .find(f => {
      try {
        const st = JSON.parse(fs.readFileSync(path.join(backupsDir, f), 'utf8'));
        return st && st.status === 'in_progress';
      } catch {
        return true;
      }
    });
  if (incomplete) {
    throw new Error(`AMBIGUOUS_PARTIAL_STATE:${incomplete}: manual recovery required before retrying cutover`);
  }

  const checkpointPath = path.join(backupsDir, `cutover-state-${timestamp}.json`);
  const state = {
    timestamp,
    mode: execute ? 'execute' : 'dry-run',
    status: 'in_progress',
    stage: 'init',
    backupDir: null,
    pgDumpPath: null,
    envBackupPath: null,
    rolledBack: false,
    reconciliationRequired: false,
    approvedExtrasManifest: manifestAudit,
    reconciliation: null,
    monitoringRestored: null,
    error: null,
  };
  const saveState = () => writeJsonAtomic(checkpointPath, state);
  saveState();

  const stopWriters = deps.stopWriters || defaultStopWriters;
  const backupSqliteFn = deps.backupSqlite || defaultSqliteBackupAndVerify;
  const verifyPgFn = deps.verifyPg || verifyPgProductionProvisioning;
  const pgDumpFn = deps.pgDump || defaultPgDump;
  const migrateFn = deps.migrate || migrateSqliteToPg;
  const restartAndSmokeFn = deps.restartAndSmoke || defaultRestartAndSmoke;
  const restoreMonitoringFn = deps.restoreMonitoring || (deps.stopWriters ? (async () => ({ ok: true, skipped: true })) : defaultRestoreMonitoring);

  const envLocalPath = path.join(root, '.env.local');
  const sourceSqlite = path.join(ultronDir, 'health.sqlite');
  let envSwitched = false;
  let writersStopped = false;

  try {
    state.stage = 'stopping_writers';
    saveState();
    const stopRes = await stopWriters({ root, ultronDir });
    if (!stopRes || stopRes.ok !== true) {
      throw new Error(`WRITER_SHUTDOWN_FAILED:${stopRes?.reason || 'writers_still_active'}`);
    }
    writersStopped = true;
    state.stage = 'writers_stopped';
    saveState();

    const backupDir = path.join(backupsDir, `health-precutover-${timestamp}`);
    const { backupSqlite, baseline } = await backupSqliteFn({ sourceSqlite, backupDir });
    state.backupDir = backupDir;
    state.stage = 'sqlite_backed_up';
    saveState();

    const pgCheck = await verifyPgFn({ pgUrl, expectedDatabase, expectedRole, allowNonEmpty: reconcileExisting });
    if (!pgCheck || pgCheck.ok !== true) {
      throw new Error('PG_PROVISIONING_VERIFY_FAILED');
    }

    const dryRun = await migrateFn({ sourcePath: backupSqlite, pgConfig: { connectionString: pgUrl }, execute: false });
    for (const table of ALL_PG_TABLES) {
      if (dryRun.summary.counts[table] !== baseline.counts[table] || dryRun.summary.digests[table] !== baseline.digests[table]) {
        throw new Error(`BASELINE_MISMATCH:${table}`);
      }
    }

    const dumpPrefix = reconcileExisting ? 'ultron-pg-prereconcile' : 'ultron-pg-precutover';
    const pgDumpPath = path.join(backupsDir, `${dumpPrefix}-${timestamp}.dump`);
    await pgDumpFn({ pgUrl, dumpPath: pgDumpPath });
    if (!fs.existsSync(pgDumpPath) || fs.statSync(pgDumpPath).size <= 0) {
      throw new Error('PG_DUMP_EMPTY_OR_MISSING');
    }
    state.pgDumpPath = pgDumpPath;
    state.stage = 'pg_verified_and_dumped';
    saveState();

    if (!execute) {
      state.status = 'completed';
      state.stage = 'dry_run_complete';
      saveState();
      return { ok: true, mode: 'dry-run', checkpointPath, backupDir, pgDumpPath, counts: baseline.counts, digests: baseline.digests };
    }

    const migRes = await migrateFn({
      sourcePath: backupSqlite,
      pgConfig: { connectionString: pgUrl },
      execute: true,
      onNonEmpty: reconcileExisting ? 'upsert' : 'refuse',
      approvedExtras: reconcileExisting ? loadedApprovedExtras : null,
      rejectUnapprovedExtras: true,
    });
    state.reconciliation = migRes.reconciliation || null;
    if (reconcileExisting && migRes.reconciliation) {
      const rec = migRes.reconciliation;
      if (rec.unapprovedExtrasCount > 0 || rec.allExtrasApproved !== true) {
        const details = (rec.tablesWithUnapprovedExtraRows || rec.tablesWithExtraRows || [])
          .map(t => `${t}(extra=${migRes.verification?.[t]?.unapprovedExtraCount ?? migRes.verification?.[t]?.extraPgOnlyCount},keys=${(migRes.verification?.[t]?.unapprovedExtraKeys || migRes.verification?.[t]?.extraPgOnlyKeys || []).join('|')})`)
          .join(',');
        throw new Error(`RECONCILIATION_EXTRA_PG_ROWS:${details || 'parity_false'}`);
      }
      if (rec.sourceParityAllTables !== true) {
        throw new Error('RECONCILIATION_SOURCE_PARITY_FALSE');
      }
    }
    for (const table of ALL_PG_TABLES) {
      const v = migRes.verification?.[table];
      const expectedActual = baseline.counts[table] + (v?.approvedExtraCount || 0);
      if (
        !v
        || v.actualCount !== expectedActual
        || v.digest !== baseline.digests[table]
        || (v.unapprovedExtraCount !== undefined ? v.unapprovedExtraCount > 0 : (v.extraPgOnlyCount || 0) > 0)
      ) {
        throw new Error(`MIGRATION_PARITY_MISMATCH:${table}`);
      }
    }
    state.stage = 'migrated';
    saveState();

    const envBackupPath = path.join(backupsDir, `env-local-precutover-${timestamp}.bak`);
    const prevEnv = fs.existsSync(envLocalPath) ? fs.readFileSync(envLocalPath, 'utf8') : '';
    fs.writeFileSync(envBackupPath, prevEnv, { encoding: 'utf8', mode: 0o600 });
    state.envBackupPath = envBackupPath;

    const nextEnv = updateEnvLocalContent(prevEnv, {
      ULTRON_HEALTH_DB: 'postgres',
      ULTRON_PG_URL: pgUrl,
    });
    fs.writeFileSync(envLocalPath, nextEnv, { encoding: 'utf8', mode: 0o600 });
    envSwitched = true;
    state.stage = 'env_switched';
    saveState();

    const smokeRes = await restartAndSmokeFn({ root, serverMode });
    if (!smokeRes || smokeRes.ok !== true) {
      throw new Error(`POST_CUTOVER_SMOKE_FAILED:${smokeRes?.reason || 'unknown'}`);
    }

    state.status = 'completed';
    state.stage = 'cutover_verified';
    saveState();
    return {
      ok: true,
      mode: 'execute',
      checkpointPath,
      backupDir,
      pgDumpPath,
      envBackupPath,
      counts: baseline.counts,
      digests: baseline.digests,
    };
  } catch (error) {
    state.error = sanitizeErrorMessage(error);
    if (envSwitched && state.envBackupPath && fs.existsSync(state.envBackupPath)) {
      const backupContent = fs.readFileSync(state.envBackupPath, 'utf8');
      fs.writeFileSync(envLocalPath, backupContent, { encoding: 'utf8', mode: 0o600 });
      state.rolledBack = true;
      state.reconciliationRequired = true;
    }
    if (writersStopped) {
      try {
        const restRes = await restoreMonitoringFn({ root, rolledBack: state.rolledBack, serverMode });
        state.monitoringRestored = restRes && typeof restRes.ok === 'boolean' ? restRes.ok : true;
        if (state.monitoringRestored === false) {
          state.restoreReason = restRes?.reason || 'RESTORE_FAILED';
        }
      } catch (restoreErr) {
        state.monitoringRestored = false;
        state.restoreReason = sanitizeErrorMessage(restoreErr);
      }
    }
    state.status = state.rolledBack ? 'rolled_back' : 'failed';
    saveState();
    throw error;
  }
}

async function runVerifyShutdownOnly({
  root = process.cwd(),
  authorized = false,
  deps = {},
} = {}) {
  if (!authorized) {
    throw new Error('EXPLICIT_SHUTDOWN_AUTHORIZATION_REQUIRED: pass --authorize-shutdown alongside --verify-shutdown-only');
  }
  const ultronDir = path.join(root, '.ultron');
  const stopWriters = deps.stopWriters || defaultStopWriters;
  const stopRes = await stopWriters({ root, ultronDir });
  if (!stopRes || stopRes.ok !== true) {
    throw new Error(`WRITER_SHUTDOWN_FAILED:${stopRes?.reason || 'writers_still_active'}`);
  }
  const lockPresent = fs.existsSync(path.join(ultronDir, 'health-worker.lock'));
  const walPath = path.join(ultronDir, 'health.sqlite-wal');
  const walBytes = fs.existsSync(walPath) ? fs.statSync(walPath).size : 0;
  return {
    ok: true,
    mode: 'verify-shutdown-only',
    lockPresent,
    walBytes,
    remainingWriters: 0,
  };
}

function parseCliArgs(argv) {
  let execute = false;
  let authorized = false;
  let reconcileExisting = false;
  let authorizeReconcile = false;
  let authorizeApprovedExtras = false;
  let approvedExtrasManifestPath = null;
  let recoverAbandoned = false;
  let verifyShutdownOnly = false;
  let authorizeShutdown = false;
  let serverMode = 'auto';
  let help = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--execute') execute = true;
    else if (arg === '--dry-run') execute = false;
    else if (arg === '--authorize-cutover') authorized = true;
    else if (arg === '--reconcile-existing') reconcileExisting = true;
    else if (arg === '--authorize-reconcile') authorizeReconcile = true;
    else if (arg === '--authorize-approved-extras') authorizeApprovedExtras = true;
    else if (arg.startsWith('--approved-extras-manifest=')) approvedExtrasManifestPath = arg.slice('--approved-extras-manifest='.length);
    else if (arg === '--approved-extras-manifest' && argv[i + 1]) approvedExtrasManifestPath = argv[++i];
    else if (arg.startsWith('--server-mode=')) serverMode = arg.slice('--server-mode='.length);
    else if (arg === '--server-mode' && argv[i + 1]) serverMode = argv[++i];
    else if (arg === '--recover-abandoned') recoverAbandoned = true;
    else if (arg === '--verify-shutdown-only') verifyShutdownOnly = true;
    else if (arg === '--authorize-shutdown') authorizeShutdown = true;
    else if (arg === '--help' || arg === '-h') help = true;
    else if (arg.startsWith('--pg-url')) throw new Error('PG_URL_CLI_ARG_PROHIBITED: pass ULTRON_PG_URL via environment only');
    else throw new Error(`UNKNOWN_ARG:${arg}`);
  }
  return {
    execute,
    authorized,
    reconcileExisting,
    authorizeReconcile,
    authorizeApprovedExtras,
    approvedExtrasManifestPath,
    serverMode,
    recoverAbandoned,
    verifyShutdownOnly,
    authorizeShutdown,
    help,
  };
}

if (require.main === module) {
  (async () => {
    const args = parseCliArgs(process.argv.slice(2));
    if (args.help) {
      console.log('Usage: node scripts/execute-pg-cutover.cjs [--dry-run | --execute --authorize-cutover | --execute --reconcile-existing --authorize-reconcile | --recover-abandoned | --verify-shutdown-only --authorize-shutdown]');
      process.exit(0);
    }
    const root = path.resolve(__dirname, '..');
    if (args.recoverAbandoned) {
      const rec = recoverAbandonedCutoverState(path.join(root, '.ultron', 'backups'));
      console.log(JSON.stringify(rec, null, 2));
      return;
    }
    if (args.verifyShutdownOnly) {
      const res = await runVerifyShutdownOnly({ root, authorized: args.authorizeShutdown });
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    const res = await runCutover({
      root,
      execute: args.execute,
      authorized: args.authorized,
      reconcileExisting: args.reconcileExisting,
      authorizeReconcile: args.authorizeReconcile,
      authorizeApprovedExtras: args.authorizeApprovedExtras,
      approvedExtrasManifestPath: args.approvedExtrasManifestPath,
      serverMode: args.serverMode,
    });
    console.log(JSON.stringify(res, null, 2));
  })().catch(err => {
    console.error(sanitizeErrorMessage(err));
    process.exit(1);
  }).finally(() => {
    delete process.env.ULTRON_PG_URL;
  });
}

module.exports = {
  DEFAULT_PG_DUMP_BIN,
  isVerifiedUltronWriter,
  orderChildrenBeforeParents,
  sanitizeErrorMessage,
  updateEnvLocalContent,
  postMonitor,
  defaultStopWriters,
  defaultRestartAndSmoke,
  defaultRestoreMonitoring,
  validateNextServerMode,
  defaultPgDump,
  defaultSqliteBackupAndVerify,
  loadAndValidateApprovedExtrasManifest,
  recoverAbandonedCutoverState,
  runVerifyShutdownOnly,
  parseCliArgs,
  runCutover,
};
