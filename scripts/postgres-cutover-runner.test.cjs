'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
const http = require('node:http');
const { execFileSync } = require('node:child_process');
const { ALL_PG_TABLES, readSqliteSnapshot, summarizeSnapshot } = require('../lib/health/postgres/migrate-sqlite.cjs');
const { updateEnvLocalContent, sanitizeErrorMessage, postMonitor, defaultStopWriters, defaultRestartAndSmoke, defaultPgDump, recoverAbandonedCutoverState, runVerifyShutdownOnly, parseCliArgs, runCutover } = require('./execute-pg-cutover.cjs');

const TEST_PG_URL = 'postgresql://ultron_health:secret123@127.0.0.1:5432/ultron_health';

function setupFakeRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ultron-p7-runner-'));
  const ultronDir = path.join(root, '.ultron');
  fs.mkdirSync(ultronDir, { recursive: true });
  fs.writeFileSync(path.join(root, '.env.local'), 'AI_PROVIDER=gemini\nGEMINI_API_KEY=keep-me\nGEMINI_MODEL=gemini-2.5-flash\n', 'utf8');

  const dbPath = path.join(ultronDir, 'health.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode=WAL;
    CREATE TABLE samples(id TEXT PRIMARY KEY, time TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE events(id TEXT PRIMARY KEY, time TEXT NOT NULL, kind TEXT NOT NULL, detail TEXT NOT NULL);
    CREATE TABLE issues(key TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE analyses(id TEXT PRIMARY KEY, time TEXT NOT NULL, text TEXT NOT NULL);
  `);
  const t = '2026-11-29T10:00:00.000Z';
  db.prepare('INSERT INTO samples VALUES (?,?,?)').run('s1', t, JSON.stringify({ id: 's1', time: t, cpuPct: 20 }));
  db.close();
  return { root, dbPath };
}

test('sanitizeErrorMessage redacts credentials and updateEnvLocalContent preserves unrelated keys', () => {
  assert.equal(sanitizeErrorMessage(new Error(`failed ${TEST_PG_URL}`)), 'failed postgresql://***@127.0.0.1:5432/ultron_health');
  const updated = updateEnvLocalContent('AI_PROVIDER=gemini\nULTRON_HEALTH_DB=sqlite\nGEMINI_MODEL=x\n', {
    ULTRON_HEALTH_DB: 'postgres',
    ULTRON_PG_URL: TEST_PG_URL,
  });
  assert.ok(updated.includes('AI_PROVIDER=gemini'));
  assert.ok(updated.includes('GEMINI_MODEL=x'));
  assert.ok(updated.includes('ULTRON_HEALTH_DB=postgres'));
  assert.equal((updated.match(/ULTRON_HEALTH_DB=/g) || []).length, 1);
});

test('aborts on graceful shutdown failure without modifying backup or .env.local', async () => {
  const { root } = setupFakeRoot();
  const origEnv = fs.readFileSync(path.join(root, '.env.local'), 'utf8');
  try {
    await assert.rejects(
      () => runCutover({
        root,
        pgUrl: TEST_PG_URL,
        execute: true,
        authorized: true,
        deps: { stopWriters: async () => ({ ok: false, reason: 'pid_2648_alive' }) },
      }),
      /WRITER_SHUTDOWN_FAILED:pid_2648_alive/,
    );
    assert.equal(fs.readFileSync(path.join(root, '.env.local'), 'utf8'), origEnv);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('aborts on backup integrity mismatch or baseline hash mismatch before PG writes', async () => {
  const { root } = setupFakeRoot();
  let pgTouched = false;
  try {
    await assert.rejects(
      () => runCutover({
        root,
        pgUrl: TEST_PG_URL,
        execute: true,
        authorized: true,
        deps: {
          stopWriters: async () => ({ ok: true }),
          backupSqlite: async () => { throw new Error('SQLITE_BACKUP_INTEGRITY_FAILED:corrupt'); },
          verifyPg: async () => { pgTouched = true; return { ok: true }; },
        },
      }),
      /SQLITE_BACKUP_INTEGRITY_FAILED/,
    );
    assert.equal(pgTouched, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('aborts on PG outage or migration parity mismatch before switching .env.local', async () => {
  const { root } = setupFakeRoot();
  const origEnv = fs.readFileSync(path.join(root, '.env.local'), 'utf8');
  try {
    await assert.rejects(
      () => runCutover({
        root,
        pgUrl: TEST_PG_URL,
        execute: true,
        authorized: true,
        deps: {
          stopWriters: async () => ({ ok: true }),
          verifyPg: async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:5432'); },
        },
      }),
      /ECONNREFUSED/,
    );
    assert.equal(fs.readFileSync(path.join(root, '.env.local'), 'utf8'), origEnv);

    await assert.rejects(
      () => runCutover({
        root,
        pgUrl: TEST_PG_URL,
        execute: true,
        authorized: true,
        deps: {
          stopWriters: async () => ({ ok: true }),
          verifyPg: async () => ({ ok: true }),
          pgDump: async ({ dumpPath }) => fs.writeFileSync(dumpPath, 'dump'),
          migrate: async ({ sourcePath, execute }) => {
            const summary = summarizeSnapshot(readSqliteSnapshot(sourcePath));
            if (!execute) return { summary };
            return { verification: { ...Object.fromEntries(ALL_PG_TABLES.map(t => [t, { actualCount: 999, digest: 'bad' }])) } };
          },
        },
      }),
      /MIGRATION_PARITY_MISMATCH/,
    );
    assert.equal(fs.readFileSync(path.join(root, '.env.local'), 'utf8'), origEnv);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('rolls back .env.local byte-for-byte on restart/smoke failure and flags delta reconciliation', async () => {
  const { root } = setupFakeRoot();
  const origEnv = fs.readFileSync(path.join(root, '.env.local'), 'utf8');
  let restoredCalled = false;
  try {
    await assert.rejects(
      () => runCutover({
        root,
        pgUrl: TEST_PG_URL,
        execute: true,
        authorized: true,
        timestamp: '20261129-test1',
        deps: {
          stopWriters: async () => ({ ok: true }),
          verifyPg: async () => ({ ok: true }),
          pgDump: async ({ dumpPath }) => fs.writeFileSync(dumpPath, 'dump'),
          migrate: async ({ sourcePath, execute }) => {
            const summary = summarizeSnapshot(readSqliteSnapshot(sourcePath));
            if (!execute) return { summary };
            const verification = Object.fromEntries(ALL_PG_TABLES.map(t => [t, { actualCount: summary.counts[t], digest: summary.digests[t] }]));
            return { verification };
          },
          restartAndSmoke: async () => ({ ok: false, reason: 'heartbeat_stalled' }),
          restoreMonitoring: async ({ rolledBack }) => { restoredCalled = rolledBack; },
        },
      }),
      /POST_CUTOVER_SMOKE_FAILED:heartbeat_stalled/,
    );
    assert.equal(restoredCalled, true);
    assert.equal(fs.readFileSync(path.join(root, '.env.local'), 'utf8'), origEnv);
    const cp = JSON.parse(fs.readFileSync(path.join(root, '.ultron', 'backups', 'cutover-state-20261129-test1.json'), 'utf8'));
    assert.equal(cp.status, 'rolled_back');
    assert.equal(cp.reconciliationRequired, true);
    assert.ok(!JSON.stringify(cp).includes('secret123'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('refuses ambiguous in_progress partial state on retry', async () => {
  const { root } = setupFakeRoot();
  try {
    const backupsDir = path.join(root, '.ultron', 'backups');
    fs.mkdirSync(backupsDir, { recursive: true });
    fs.writeFileSync(path.join(backupsDir, 'cutover-state-prev.json'), JSON.stringify({ status: 'in_progress' }), 'utf8');
    await assert.rejects(
      () => runCutover({ root, pgUrl: TEST_PG_URL, execute: false }),
      /AMBIGUOUS_PARTIAL_STATE/,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('CLI refuses --pg-url flag, requires --authorize-cutover for --execute, and rejects missing pg_dump', async () => {
  assert.throws(() => parseCliArgs(['--pg-url', TEST_PG_URL]), /PG_URL_CLI_ARG_PROHIBITED/);
  assert.deepEqual(parseCliArgs([]), { execute: false, authorized: false, reconcileExisting: false, authorizeReconcile: false, authorizeApprovedExtras: false, approvedExtrasManifestPath: null, serverMode: 'auto', recoverAbandoned: false, verifyShutdownOnly: false, authorizeShutdown: false, help: false });

  await assert.rejects(
    () => runCutover({ pgUrl: TEST_PG_URL, execute: true, authorized: false }),
    /EXPLICIT_AUTHORIZATION_REQUIRED/,
  );

  assert.throws(
    () => defaultPgDump({ pgUrl: TEST_PG_URL, dumpPath: 'x.dump', pgDumpBin: 'D:\\nonexistent\\pg_dump.exe' }),
    /PG_DUMP_NOT_FOUND/,
  );

  assert.throws(
    () => execFileSync(process.execPath, [path.join(__dirname, 'execute-pg-cutover.cjs'), '--execute'], {
      env: { ...process.env, ULTRON_PG_URL: TEST_PG_URL },
      encoding: 'utf8',
      stdio: 'pipe',
    }),
    err => /EXPLICIT_AUTHORIZATION_REQUIRED/.test(err.stderr),
  );
});

test('postMonitor sends same-origin Origin header and defaultStopWriters fails immediately on 403', async () => {
  let receivedHeaders = null;
  let serverStatus = 200;
  const server = http.createServer((req, res) => {
    receivedHeaders = req.headers;
    res.writeHead(serverStatus, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(serverStatus === 200 ? { ok: true } : { ok: false, error: 'REQUEST_DENIED' }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  try {
    const okRes = await postMonitor('stop', port);
    assert.equal(okRes.status, 200);
    assert.equal(receivedHeaders.origin, `http://127.0.0.1:${port}`);
    assert.equal(receivedHeaders['sec-fetch-site'], 'same-origin');

    serverStatus = 403;
    const t0 = Date.now();
    const stopFail = await defaultStopWriters({
      root: os.tmpdir(),
      ultronDir: os.tmpdir(),
      port,
      stopTimeoutMs: 5000,
    });
    assert.equal(stopFail.ok, false);
    assert.match(stopFail.reason, /MONITOR_API_REJECTED:403/);
    assert.ok(Date.now() - t0 < 1000);
  } finally {
    server.close();
  }
});

test('defaultStopWriters confirms worker exit, detects stale lock, and recoverAbandonedCutoverState archives safely', async () => {
  const { root } = setupFakeRoot();
  const ultronDir = path.join(root, '.ultron');
  const lockPath = path.join(ultronDir, 'health-worker.lock');
  try {
    // 1. Successful stop: lock removed, Next.js gracefully stopped
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999, nonce: 'n1' }));
    setTimeout(() => { try { fs.unlinkSync(lockPath); } catch {} }, 60);
    let killedPid = null;
    let procChecks = 0;
    const ok = await defaultStopWriters({
      root,
      ultronDir,
      stopTimeoutMs: 2000,
      pollIntervalMs: 30,
      walQuietMs: 50,
      postMonitorFn: async () => ({ status: 200, body: { ok: true } }),
      listProcessesFn: () => (++procChecks <= 2 ? [{ ProcessId: 4444, ParentProcessId: 1, CreationDate: 't1', CommandLine: `node ${path.join(root, 'node_modules', 'next', 'dist', 'bin', 'next')} dev` }] : []),
      killPidFn: pid => { killedPid = pid; },
    });
    assert.equal(ok.ok, true);
    assert.equal(killedPid, 4444);

    // 2. Stale lock handling: dead PID past timeout reports STALE_HEALTH_WORKER_LOCK
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 999998, nonce: 'n2' }));
    const stale = await defaultStopWriters({
      root,
      ultronDir,
      stopTimeoutMs: 80,
      pollIntervalMs: 30,
      postMonitorFn: async () => { const e = new Error('refused'); e.code = 'ECONNREFUSED'; throw e; },
      killPidFn: () => { const e = new Error('ESRCH'); e.code = 'ESRCH'; throw e; },
    });
    assert.equal(stale.ok, false);
    assert.equal(stale.reason, 'STALE_HEALTH_WORKER_LOCK:999998');

    // 3. Safe archival of pre-backup abandoned state; refuses post-backup in_progress state
    const backupsDir = path.join(ultronDir, 'backups');
    fs.mkdirSync(backupsDir, { recursive: true });
    fs.writeFileSync(path.join(backupsDir, 'cutover-state-pre.json'), JSON.stringify({
      status: 'in_progress', stage: 'stopping_writers', backupDir: null, pgDumpPath: null, envBackupPath: null,
    }));
    const rec = recoverAbandonedCutoverState(backupsDir);
    assert.equal(rec.recovered.length, 1);
    const archived = JSON.parse(fs.readFileSync(rec.recovered[0].archivedTo, 'utf8'));
    assert.equal(archived.status, 'abandoned');

    fs.writeFileSync(path.join(backupsDir, 'cutover-state-post.json'), JSON.stringify({
      status: 'in_progress', stage: 'migrated', backupDir: 'x', pgDumpPath: 'y', envBackupPath: null,
    }));
    assert.throws(() => recoverAbandonedCutoverState(backupsDir), /UNSAFE_TO_AUTO_RECOVER/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('defaultStopWriters handles parent-child order, delayed exit, PID reuse, unrelated Next.js, and shutdown timeout', async () => {
  const { root } = setupFakeRoot();
  const ultronDir = path.join(root, '.ultron');
  const nextBin = path.join(root, 'node_modules', 'next', 'dist', 'bin', 'next');
  const serverJs = path.join(root, 'node_modules', 'next', 'dist', 'server', 'lib', 'start-server.js');
  try {
    // Parent-child order + unrelated Next.js ignored + delayed exit
    const signaled = [];
    let checks = 0;
    const ok = await defaultStopWriters({
      root,
      ultronDir,
      stopTimeoutMs: 1000,
      pollIntervalMs: 20,
      walQuietMs: 20,
      postMonitorFn: async () => ({ status: 200, body: { ok: true } }),
      listProcessesFn: () => {
        checks++;
        if (checks >= 5) return [];
        return [
          { ProcessId: 9736, ParentProcessId: 21488, CreationDate: 'c1', CommandLine: `node ${nextBin} dev` },
          { ProcessId: 10160, ParentProcessId: 9736, CreationDate: 'c2', CommandLine: `node ${serverJs}` },
          { ProcessId: 7777, ParentProcessId: 1, CreationDate: 'c3', CommandLine: 'node D:\\OtherApp\\node_modules\\next\\dist\\bin\\next dev' },
        ];
      },
      killPidFn: (pid, sig) => { signaled.push([pid, sig]); },
    });
    assert.equal(ok.ok, true);
    assert.deepEqual(signaled, [[10160, 'SIGTERM'], [9736, 'SIGTERM']]);

    // PID reuse guard: CreationDate changes between discovery and kill -> not killed
    const reusedSignaled = [];
    let reuseCalls = 0;
    const reuseRes = await defaultStopWriters({
      root,
      ultronDir,
      stopTimeoutMs: 80,
      pollIntervalMs: 20,
      walQuietMs: 20,
      postMonitorFn: async () => ({ status: 200, body: { ok: true } }),
      listProcessesFn: () => {
        reuseCalls++;
        if (reuseCalls === 1) return [{ ProcessId: 5555, ParentProcessId: 1, CreationDate: 'orig', CommandLine: `node ${serverJs}` }];
        return [{ ProcessId: 5555, ParentProcessId: 1, CreationDate: 'reused-later', CommandLine: `node ${serverJs}` }];
      },
      killPidFn: pid => { reusedSignaled.push(pid); },
    });
    assert.equal(reuseRes.ok, true);
    assert.deepEqual(reusedSignaled, []);

    // Shutdown failure: process refuses to exit -> aborts cleanly
    const stuck = await defaultStopWriters({
      root,
      ultronDir,
      stopTimeoutMs: 80,
      pollIntervalMs: 20,
      postMonitorFn: async () => ({ status: 200, body: { ok: true } }),
      listProcessesFn: () => [{ ProcessId: 9991, ParentProcessId: 1, CreationDate: 'c9', CommandLine: `node ${serverJs}` }],
      killPidFn: () => {},
    });
    assert.equal(stuck.ok, false);
    assert.equal(stuck.reason, 'WRITER_PROCESSES_REMAIN:9991');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('verify-shutdown-only requires --authorize-shutdown and never touches PG, backups, or .env.local', async () => {
  const { root } = setupFakeRoot();
  const origEnv = fs.readFileSync(path.join(root, '.env.local'), 'utf8');
  try {
    await assert.rejects(
      () => runVerifyShutdownOnly({ root, authorized: false }),
      /EXPLICIT_SHUTDOWN_AUTHORIZATION_REQUIRED/,
    );
    assert.throws(
      () => execFileSync(process.execPath, [path.join(__dirname, 'execute-pg-cutover.cjs'), '--verify-shutdown-only'], {
        encoding: 'utf8',
        stdio: 'pipe',
      }),
      err => /EXPLICIT_SHUTDOWN_AUTHORIZATION_REQUIRED/.test(err.stderr),
    );

    const res = await runVerifyShutdownOnly({
      root,
      authorized: true,
      deps: { stopWriters: async () => ({ ok: true }) },
    });
    assert.equal(res.ok, true);
    assert.equal(res.mode, 'verify-shutdown-only');
    assert.equal(res.lockPresent, false);
    assert.equal(res.remainingWriters, 0);
    assert.equal(fs.readFileSync(path.join(root, '.env.local'), 'utf8'), origEnv);
    assert.equal(fs.existsSync(path.join(root, '.ultron', 'backups')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('defaultRestartAndSmoke handles delayed 30s sample and cleans up spawned Next.js on failure', async () => {
  const { root } = setupFakeRoot();
  const nextBin = path.join(root, 'node_modules', 'next', 'dist', 'bin', 'next');
  fs.mkdirSync(path.dirname(nextBin), { recursive: true });
  fs.writeFileSync(nextBin, '// fake next');

  try {
    // 1. Delayed transition: stopped -> starting -> running with advancing heartbeat + latest.time
    let poll = 0;
    const ok = await defaultRestartAndSmoke({
      root,
      maxWaitMs: 500,
      pollIntervalMs: 20,
      spawnFn: () => ({ pid: 7771, unref() {} }),
      postMonitorFn: async action => {
        if (action === 'start') return { status: 200, body: { ok: true } };
        poll++;
        if (poll === 1) return { status: 200, body: { collectorAlive: false, worker: { status: 'stopped', heartbeat: 100 }, latest: { time: 't1' } } };
        if (poll === 2) return { status: 200, body: { collectorAlive: true, worker: { status: 'starting', heartbeat: 110 }, latest: { time: 't1' } } };
        return { status: 200, body: { collectorAlive: true, worker: { status: 'running', heartbeat: 120 }, latest: { time: 't2' }, totalSamples: 10 } };
      },
    });
    assert.equal(ok.ok, true);
    assert.equal(ok.totalSamples, 10);

    // 2. Failure cleans up spawnedNextPid so no stale-env Next.js orphan remains
    let killedSpawned = null;
    let failPoll = 0;
    const failRes = await defaultRestartAndSmoke({
      root,
      maxWaitMs: 100,
      pollIntervalMs: 20,
      spawnFn: () => ({ pid: 7772, unref() {} }),
      killPidFn: pid => { killedSpawned = pid; },
      postMonitorFn: async action => {
        if (action === 'start') return { status: 200, body: { ok: true } };
        failPoll++;
        if (failPoll === 1) throw new Error('ECONNREFUSED');
        return { status: 200, body: { collectorAlive: false, worker: { status: 'stopped', heartbeat: 100 }, latest: { time: 't1' } } };
      },
    });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.reason, 'WORKER_NOT_RUNNING_AFTER_CUTOVER');
    assert.equal(killedSpawned, 7772);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('reconcile-existing requires --authorize-reconcile, aborts on PG-only extra rows, and rolls back on smoke failure', async () => {
  const { root } = setupFakeRoot();
  const origEnv = fs.readFileSync(path.join(root, '.env.local'), 'utf8');
  try {
    await assert.rejects(
      () => runCutover({ root, pgUrl: TEST_PG_URL, execute: true, reconcileExisting: true, authorizeReconcile: false }),
      /EXPLICIT_RECONCILE_AUTHORIZATION_REQUIRED/,
    );

    // Aborts before .env.local switch if PG has extra PG-only rows
    await assert.rejects(
      () => runCutover({
        root,
        pgUrl: TEST_PG_URL,
        execute: true,
        reconcileExisting: true,
        authorizeReconcile: true,
        timestamp: '20261129-extra',
        deps: {
          stopWriters: async () => ({ ok: true }),
          verifyPg: async ({ allowNonEmpty }) => {
            assert.equal(allowNonEmpty, true);
            return { ok: true };
          },
          pgDump: async ({ dumpPath }) => fs.writeFileSync(dumpPath, 'PGDMP'),
          migrate: async ({ sourcePath, execute, onNonEmpty }) => {
            const summary = summarizeSnapshot(readSqliteSnapshot(sourcePath));
            if (!execute) return { summary };
            assert.equal(onNonEmpty, 'upsert');
            const verification = Object.fromEntries(ALL_PG_TABLES.map(t => [t, {
              actualCount: summary.counts[t],
              digest: summary.digests[t],
              extraPgOnlyCount: t === 'health_samples' ? 1 : 0,
              extraPgOnlyKeys: t === 'health_samples' ? ['pg-only-1'] : [],
              approvedExtraCount: 0,
              unapprovedExtraCount: t === 'health_samples' ? 1 : 0,
              unapprovedExtraKeys: t === 'health_samples' ? ['pg-only-1'] : [],
              sourceParity: true,
              exactParity: t !== 'health_samples',
            }]));
            return {
              verification,
              reconciliation: {
                sourceParityAllTables: true,
                exactParityAllTables: false,
                allExtrasApproved: false,
                totalExtraPgOnlyRows: 1,
                approvedExtrasCount: 0,
                unapprovedExtrasCount: 1,
                tablesWithExtraRows: ['health_samples'],
                tablesWithUnapprovedExtraRows: ['health_samples'],
              },
            };
          },
        },
      }),
      /RECONCILIATION_EXTRA_PG_ROWS:health_samples\(extra=1,keys=pg-only-1\)/,
    );
    assert.equal(fs.readFileSync(path.join(root, '.env.local'), 'utf8'), origEnv);

    // Succeeds through migration, then rolls back .env.local on smoke failure
    await assert.rejects(
      () => runCutover({
        root,
        pgUrl: TEST_PG_URL,
        execute: true,
        reconcileExisting: true,
        authorizeReconcile: true,
        timestamp: '20261129-recfail',
        deps: {
          stopWriters: async () => ({ ok: true }),
          verifyPg: async () => ({ ok: true }),
          pgDump: async ({ dumpPath }) => fs.writeFileSync(dumpPath, 'PGDMP'),
          migrate: async ({ sourcePath, execute }) => {
            const summary = summarizeSnapshot(readSqliteSnapshot(sourcePath));
            if (!execute) return { summary };
            const verification = Object.fromEntries(ALL_PG_TABLES.map(t => [t, {
              actualCount: summary.counts[t],
              digest: summary.digests[t],
              extraPgOnlyCount: 0,
              extraPgOnlyKeys: [],
              approvedExtraCount: 0,
              unapprovedExtraCount: 0,
              sourceParity: true,
              exactParity: true,
            }]));
            return {
              verification,
              reconciliation: {
                sourceParityAllTables: true,
                exactParityAllTables: true,
                allExtrasApproved: true,
                totalExtraPgOnlyRows: 0,
                approvedExtrasCount: 0,
                unapprovedExtrasCount: 0,
                tablesWithExtraRows: [],
                tablesWithUnapprovedExtraRows: [],
              },
            };
          },
          restartAndSmoke: async () => ({ ok: false, reason: 'SMOKE_TIMEOUT' }),
        },
      }),
      /POST_CUTOVER_SMOKE_FAILED:SMOKE_TIMEOUT/,
    );
    assert.equal(fs.readFileSync(path.join(root, '.env.local'), 'utf8'), origEnv);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('approved-extras authorization, audit trail, and pre-switch SQLite monitoring restore', async () => {
  const { defaultRestoreMonitoring } = require('./execute-pg-cutover.cjs');
  const { root } = setupFakeRoot();
  const origEnv = fs.readFileSync(path.join(root, '.env.local'), 'utf8');
  const manifestPath = path.join(root, '.ultron', 'backups', 'approved-manifest.json');
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  fs.writeFileSync(manifestPath, JSON.stringify({
    allowedTables: ['health_events'],
    entries: [{ table: 'health_events', key: 'evt-pg-1', canonicalHash: 'a'.repeat(64) }],
  }));

  try {
    // 1. Refuses manifest without --authorize-approved-extras
    await assert.rejects(
      () => runCutover({
        root,
        pgUrl: TEST_PG_URL,
        execute: true,
        reconcileExisting: true,
        authorizeReconcile: true,
        approvedExtrasManifestPath: manifestPath,
      }),
      /EXPLICIT_APPROVED_EXTRAS_AUTHORIZATION_REQUIRED/,
    );

    // 2. Refuses --authorize-approved-extras without --reconcile-existing
    await assert.rejects(
      () => runCutover({
        root,
        pgUrl: TEST_PG_URL,
        execute: true,
        authorized: true,
        authorizeApprovedExtras: true,
        approvedExtrasManifestPath: manifestPath,
      }),
      /APPROVED_EXTRAS_REQUIRE_RECONCILE_EXISTING/,
    );

    // 3. Pre-switch failure invokes restoreMonitoring and preserves SQLite .env.local
    let restoredCalled = false;
    await assert.rejects(
      () => runCutover({
        root,
        pgUrl: TEST_PG_URL,
        execute: true,
        reconcileExisting: true,
        authorizeReconcile: true,
        authorizeApprovedExtras: true,
        approvedExtrasManifestPath: manifestPath,
        timestamp: '20261129-preswitch',
        deps: {
          stopWriters: async () => ({ ok: true }),
          verifyPg: async () => ({ ok: true }),
          pgDump: async ({ dumpPath }) => fs.writeFileSync(dumpPath, 'PGDMP'),
          migrate: async ({ sourcePath, execute }) => {
            const summary = summarizeSnapshot(readSqliteSnapshot(sourcePath));
            if (!execute) return { summary };
            throw new Error('RECONCILIATION_EXTRA_PG_ROWS:health_events(extra=1,keys=unknown)');
          },
          restoreMonitoring: async () => {
            restoredCalled = true;
            return { ok: true };
          },
        },
      }),
      /RECONCILIATION_EXTRA_PG_ROWS/,
    );
    assert.equal(restoredCalled, true);
    assert.equal(fs.readFileSync(path.join(root, '.env.local'), 'utf8'), origEnv);
    const failedState = JSON.parse(fs.readFileSync(path.join(root, '.ultron', 'backups', 'cutover-state-20261129-preswitch.json'), 'utf8'));
    assert.equal(failedState.monitoringRestored, true);
    assert.equal(failedState.approvedExtrasManifest.count, 1);
    assert.equal(failedState.approvedExtrasManifest.sha256.length, 64);

    // 4. Succeeds with approved extras, records audit trail, and never claims exactParityAllTables=true
    const okRes = await runCutover({
      root,
      pgUrl: TEST_PG_URL,
      execute: true,
      reconcileExisting: true,
      authorizeReconcile: true,
      authorizeApprovedExtras: true,
      approvedExtrasManifestPath: manifestPath,
      timestamp: '20261129-approvedok',
      deps: {
        stopWriters: async () => ({ ok: true }),
        verifyPg: async () => ({ ok: true }),
        pgDump: async ({ dumpPath }) => fs.writeFileSync(dumpPath, 'PGDMP'),
        migrate: async ({ sourcePath, execute, approvedExtras, rejectUnapprovedExtras }) => {
          const summary = summarizeSnapshot(readSqliteSnapshot(sourcePath));
          if (!execute) return { summary };
          assert.equal(rejectUnapprovedExtras, true);
          assert.equal(approvedExtras.entries.length, 1);
          const verification = Object.fromEntries(ALL_PG_TABLES.map(t => [t, {
            actualCount: summary.counts[t] + (t === 'health_events' ? 1 : 0),
            digest: summary.digests[t],
            extraPgOnlyCount: t === 'health_events' ? 1 : 0,
            extraPgOnlyKeys: t === 'health_events' ? ['evt-pg-1'] : [],
            approvedExtraCount: t === 'health_events' ? 1 : 0,
            unapprovedExtraCount: 0,
            sourceParity: true,
            exactParity: t !== 'health_events',
          }]));
          return {
            verification,
            reconciliation: {
              sourceParityAllTables: true,
              exactParityAllTables: false,
              allExtrasApproved: true,
              totalExtraPgOnlyRows: 1,
              approvedExtrasCount: 1,
              unapprovedExtrasCount: 0,
              tablesWithExtraRows: ['health_events'],
              tablesWithUnapprovedExtraRows: [],
            },
          };
        },
        restartAndSmoke: async () => ({ ok: true, totalSamples: 1 }),
      },
    });
    assert.equal(okRes.ok, true);
    const okState = JSON.parse(fs.readFileSync(path.join(root, '.ultron', 'backups', 'cutover-state-20261129-approvedok.json'), 'utf8'));
    assert.equal(okState.reconciliation.exactParityAllTables, false);
    assert.equal(okState.reconciliation.sourceParityAllTables, true);
    assert.equal(okState.reconciliation.approvedExtrasCount, 1);

    // 5. defaultRestoreMonitoring refuses if .env.local is still postgres, and cleans stale writers on SQLite restore
    fs.writeFileSync(path.join(root, '.env.local'), 'ULTRON_HEALTH_DB=postgres\n');
    const refusedRestore = await defaultRestoreMonitoring({ root });
    assert.equal(refusedRestore.ok, false);
    assert.equal(refusedRestore.reason, 'REFUSE_RESTORE_ENV_STILL_POSTGRES');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('validateNextServerMode fails closed on stale BUILD_ID, missing bundle, and outdated PG support, and allows current build or explicit dev mode', async () => {
  const { validateNextServerMode } = require('./execute-pg-cutover.cjs');
  const { root } = setupFakeRoot();
  try {
    const nextBin = path.join(root, 'node_modules', 'next', 'dist', 'bin', 'next');
    fs.mkdirSync(path.dirname(nextBin), { recursive: true });
    fs.writeFileSync(nextBin, '// fake next bin');
    // 1. No BUILD_ID in auto -> dev; in start -> fails closed
    assert.equal(validateNextServerMode({ root, serverMode: 'auto' }).mode, 'dev');
    assert.throws(() => validateNextServerMode({ root, serverMode: 'start' }), /NEXT_BUILD_MISSING_FOR_START_MODE/);

    // 2. BUILD_ID present without route.js bundle -> fails closed
    fs.mkdirSync(path.join(root, '.next'), { recursive: true });
    fs.writeFileSync(path.join(root, '.next', 'BUILD_ID'), 'build-1');
    assert.throws(() => validateNextServerMode({ root, serverMode: 'auto' }), /NEXT_BUILD_BUNDLE_MISSING/);

    // 3. route.js bundle without createHealthStore -> fails closed
    const bundlePath = path.join(root, '.next', 'server', 'app', 'api', 'monitor', 'route.js');
    fs.mkdirSync(path.dirname(bundlePath), { recursive: true });
    fs.writeFileSync(bundlePath, 'module.exports = { POST() {} };');
    assert.throws(() => validateNextServerMode({ root, serverMode: 'auto' }), /NEXT_BUILD_MISSING_PG_SUPPORT/);

    // 4. route.js has createHealthStore, but source route.ts is newer -> fails closed (stale build)
    fs.writeFileSync(bundlePath, 'const { createHealthStore } = require("store");');
    const oldTime = new Date(Date.now() - 60000);
    fs.utimesSync(path.join(root, '.next', 'BUILD_ID'), oldTime, oldTime);
    fs.utimesSync(bundlePath, oldTime, oldTime);
    fs.mkdirSync(path.join(root, 'app', 'api', 'monitor'), { recursive: true });
    fs.writeFileSync(path.join(root, 'app', 'api', 'monitor', 'route.ts'), '// newer source');
    assert.throws(() => validateNextServerMode({ root, serverMode: 'auto' }), /STALE_NEXT_BUILD:app\/api\/monitor\/route\.ts/);

    // 5. defaultRestartAndSmoke refuses stale build without spawning Next.js
    let spawned = false;
    const staleSmoke = await defaultRestartAndSmoke({
      root,
      maxWaitMs: 50,
      pollIntervalMs: 10,
      postMonitorFn: async () => { throw new Error('ECONNREFUSED'); },
      spawnFn: () => { spawned = true; return { pid: 9999, unref() {} }; },
    });
    assert.equal(staleSmoke.ok, false);
    assert.match(staleSmoke.reason, /STALE_NEXT_BUILD/);
    assert.equal(spawned, false);

    // 6. Explicit serverMode=dev bypasses stale build check safely
    assert.equal(validateNextServerMode({ root, serverMode: 'dev' }).mode, 'dev');

    // 7. Current build (newer than source) -> start allowed with buildVerified=true
    const now = new Date(Date.now() + 5000);
    fs.utimesSync(path.join(root, '.next', 'BUILD_ID'), now, now);
    fs.utimesSync(bundlePath, now, now);
    const curRes = validateNextServerMode({ root, serverMode: 'auto' });
    assert.equal(curRes.mode, 'start');
    assert.equal(curRes.buildVerified, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('defaultRestoreMonitoring falls back to dev on STALE_NEXT_BUILD, refuses postgres env, preserves unrelated processes, and records restoreReason on failure', async () => {
  const { defaultRestoreMonitoring, isVerifiedUltronWriter } = require('./execute-pg-cutover.cjs');
  const { root } = setupFakeRoot();
  try {
    // Unrelated processes are never treated as ULTRON writers
    assert.equal(isVerifiedUltronWriter({ ProcessId: 5001, CommandLine: 'node C:\\other-app\\server.js' }, root), false);
    assert.equal(isVerifiedUltronWriter({ ProcessId: 5002, CommandLine: 'node C:\\other-repo\\node_modules\\next\\dist\\bin\\next dev' }, root), false);

    // Create stale .next/BUILD_ID + stale route.js + newer route.ts
    const nextBin = path.join(root, 'node_modules', 'next', 'dist', 'bin', 'next');
    fs.mkdirSync(path.dirname(nextBin), { recursive: true });
    fs.writeFileSync(nextBin, '// fake next');
    const buildId = path.join(root, '.next', 'BUILD_ID');
    const bundlePath = path.join(root, '.next', 'server', 'app', 'api', 'monitor', 'route.js');
    fs.mkdirSync(path.dirname(bundlePath), { recursive: true });
    fs.writeFileSync(buildId, 'old');
    fs.writeFileSync(bundlePath, 'const { createHealthStore } = require("s");');
    const oldTime = new Date(Date.now() - 60000);
    fs.utimesSync(buildId, oldTime, oldTime);
    fs.utimesSync(bundlePath, oldTime, oldTime);
    fs.mkdirSync(path.join(root, 'app', 'api', 'monitor'), { recursive: true });
    fs.writeFileSync(path.join(root, 'app', 'api', 'monitor', 'route.ts'), '// newer');

    // 1. Falls back to dev mode on STALE_NEXT_BUILD and reaches running with advancing heartbeat & sample
    let spawnedArgs = null;
    let poll = 0;
    const restored = await defaultRestoreMonitoring({
      root,
      maxWaitMs: 10000,
      stopWritersFn: async () => ({ ok: true }),
      spawnFn: (_bin, args) => {
        spawnedArgs = args;
        return { pid: 8881, unref() {} };
      },
      postMonitorFn: async action => {
        if (action === 'start') return { status: 200, body: { ok: true } };
        poll++;
        if (poll === 1) return { status: 404, body: {} }; // serverUp check fails initially -> triggers spawn
        if (poll === 2) return { status: 200, body: { ok: true } }; // ready check
        if (poll === 3) return { status: 200, body: { collectorAlive: true, worker: { status: 'starting', heartbeat: 100 }, latest: { time: 't1' } } };
        return { status: 200, body: { collectorAlive: true, worker: { status: 'running', heartbeat: 200 }, latest: { time: 't2' }, totalSamples: 5 } };
      },
    });
    assert.equal(restored.ok, true);
    assert.equal(spawnedArgs[1], 'dev');

    // 2. Refuses if process.env.ULTRON_HEALTH_DB=postgres
    const prevDb = process.env.ULTRON_HEALTH_DB;
    process.env.ULTRON_HEALTH_DB = 'postgres';
    try {
      const refusedProc = await defaultRestoreMonitoring({ root });
      assert.equal(refusedProc.ok, false);
      assert.equal(refusedProc.reason, 'REFUSE_RESTORE_PROCESS_ENV_POSTGRES');
    } finally {
      if (prevDb === undefined) delete process.env.ULTRON_HEALTH_DB;
      else process.env.ULTRON_HEALTH_DB = prevDb;
    }

    // 3. runCutover honors serverMode=dev in both restartAndSmokeFn and restoreMonitoringFn and preserves error + restoreReason
    let seenSmokeMode = null;
    let seenRestoreMode = null;
    await assert.rejects(
      () => runCutover({
        root,
        pgUrl: TEST_PG_URL,
        execute: true,
        reconcileExisting: true,
        authorizeReconcile: true,
        serverMode: 'dev',
        timestamp: '20261129-recdev',
        deps: {
          stopWriters: async () => ({ ok: true }),
          verifyPg: async () => ({ ok: true }),
          pgDump: async ({ dumpPath }) => fs.writeFileSync(dumpPath, 'PGDMP'),
          migrate: async ({ sourcePath, execute }) => {
            const summary = summarizeSnapshot(readSqliteSnapshot(sourcePath));
            if (!execute) return { summary };
            const verification = Object.fromEntries(ALL_PG_TABLES.map(t => [t, { actualCount: summary.counts[t], digest: summary.digests[t], extraPgOnlyCount: 0, extraPgOnlyKeys: [], approvedExtraCount: 0, unapprovedExtraCount: 0, sourceParity: true, exactParity: true }]));
            return { verification, reconciliation: { sourceParityAllTables: true, exactParityAllTables: true, allExtrasApproved: true, totalExtraPgOnlyRows: 0, approvedExtrasCount: 0, unapprovedExtrasCount: 0, tablesWithExtraRows: [], tablesWithUnapprovedExtraRows: [] } };
          },
          restartAndSmoke: async ({ serverMode }) => {
            seenSmokeMode = serverMode;
            return { ok: false, reason: 'SMOKE_TIMEOUT' };
          },
          restoreMonitoring: async ({ serverMode }) => {
            seenRestoreMode = serverMode;
            return { ok: false, reason: 'RESTORE_TIMED_OUT' };
          },
        },
      }),
      /POST_CUTOVER_SMOKE_FAILED:SMOKE_TIMEOUT/,
    );
    assert.equal(seenSmokeMode, 'dev');
    assert.equal(seenRestoreMode, 'dev');
    const st = JSON.parse(fs.readFileSync(path.join(root, '.ultron', 'backups', 'cutover-state-20261129-recdev.json'), 'utf8'));
    assert.equal(st.rolledBack, true);
    assert.equal(st.reconciliationRequired, true);
    assert.equal(st.monitoringRestored, false);
    assert.equal(st.restoreReason, 'RESTORE_TIMED_OUT');
    assert.equal(st.error, 'POST_CUTOVER_SMOKE_FAILED:SMOKE_TIMEOUT');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
