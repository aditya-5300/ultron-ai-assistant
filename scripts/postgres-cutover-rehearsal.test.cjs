'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
const { ALL_PG_TABLES, readSqliteSnapshot, summarizeSnapshot } = require('../lib/health/postgres/migrate-sqlite.cjs');
const { runCutover } = require('./execute-pg-cutover.cjs');

const SYNTH_PG_URL = 'postgresql://ultron_health:rehearsalPass99@127.0.0.1:5432/ultron_health';

function createRehearsalRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ultron-p7-rehearsal-'));
  const ultronDir = path.join(root, '.ultron');
  fs.mkdirSync(ultronDir, { recursive: true });
  fs.writeFileSync(
    path.join(root, '.env.local'),
    'AI_PROVIDER=gemini\nGEMINI_API_KEY=synth-key\nGEMINI_MODEL=gemini-2.5-flash\n',
    'utf8',
  );

  const dbPath = path.join(ultronDir, 'health.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode=WAL;
    CREATE TABLE samples(id TEXT PRIMARY KEY, time TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE events(id TEXT PRIMARY KEY, time TEXT NOT NULL, kind TEXT NOT NULL, detail TEXT NOT NULL);
    CREATE TABLE issues(key TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE analyses(id TEXT PRIMARY KEY, time TEXT NOT NULL, text TEXT NOT NULL);
    CREATE TABLE shadow_status (id INTEGER PRIMARY KEY CHECK(id=1), state TEXT NOT NULL, code TEXT NOT NULL, at INTEGER NOT NULL);
    CREATE TABLE shadow_attempts (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, state TEXT NOT NULL, code TEXT NOT NULL);
    CREATE TABLE shadow_checkpoint (id INTEGER PRIMARY KEY CHECK(id=1), installation TEXT NOT NULL, start_id TEXT, replay TEXT, asof REAL, cursor TEXT, policy TEXT NOT NULL);
    CREATE TABLE shadow_findings (id TEXT PRIMARY KEY, replay TEXT NOT NULL, subsystem TEXT NOT NULL, state TEXT NOT NULL, last_at REAL NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, origin TEXT NOT NULL, policy TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE shadow_consumed (id TEXT PRIMARY KEY, replay TEXT NOT NULL, at REAL NOT NULL, digest TEXT NOT NULL);
    CREATE TABLE shadow_transitions (id TEXT PRIMARY KEY, replay TEXT NOT NULL, finding TEXT NOT NULL, at REAL NOT NULL, data TEXT NOT NULL);
    CREATE TABLE shadow_runs (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, state TEXT NOT NULL, code TEXT NOT NULL, duration REAL NOT NULL, metrics TEXT NOT NULL);
    CREATE TABLE shadow_eligibility (finding TEXT PRIMARY KEY, event TEXT UNIQUE NOT NULL, replay TEXT NOT NULL, at REAL NOT NULL, policy TEXT NOT NULL, reason TEXT NOT NULL);
    CREATE TABLE shadow_rebase_guard (subsystem TEXT PRIMARY KEY, last_at REAL NOT NULL);
    PRAGMA user_version=2;
  `);
  const t1 = '2026-11-29T12:00:00.000Z';
  const t2 = '2026-11-29T12:00:30.000Z';
  db.prepare('INSERT INTO samples VALUES (?,?,?)').run('r-1', t1, JSON.stringify({ id: 'r-1', time: t1, cpuPct: 14 }));
  db.prepare('INSERT INTO settings VALUES (?,?)').run('config', JSON.stringify({ enabled: false, intervalSeconds: 30, retentionDays: 7 }));
  db.prepare('INSERT INTO events VALUES (?,?,?,?)').run('ev-1', t1, 'lifecycle', 'rehearsal');
  db.prepare('INSERT INTO issues VALUES (?,?)').run('cpu-load', JSON.stringify({ key: 'cpu-load', firstSeen: t1, lastSeen: t1, status: 'active' }));
  db.prepare('INSERT INTO analyses VALUES (?,?,?)').run('an-1', t1, 'ok');
  db.prepare('INSERT INTO shadow_checkpoint VALUES (1,?,NULL,NULL,NULL,NULL,?)').run('inst-r', 'phase6-approved-v1');
  // Leave uncheckpointed WAL frame before closing
  db.prepare('INSERT INTO samples VALUES (?,?,?)').run('r-2', t2, JSON.stringify({ id: 'r-2', time: t2, cpuPct: 16 }));
  db.close();
  return root;
}

test('full end-to-end synthetic cutover rehearsal verifies exact stage order, 14-table parity, env switch, and zero secret leaks', async () => {
  const root = createRehearsalRoot();
  const order = [];
  let sawEnvSwitchedAtRestart = false;

  try {
    const res = await runCutover({
      root,
      pgUrl: SYNTH_PG_URL,
      execute: true,
      authorized: true,
      timestamp: '20261129-rehearsal',
      deps: {
        stopWriters: async () => { order.push('stopWriters'); return { ok: true }; },
        verifyPg: async () => { order.push('verifyPg'); return { ok: true }; },
        pgDump: async ({ dumpPath }) => {
          order.push('pgDump');
          fs.writeFileSync(dumpPath, 'PGDMP-SYNTHETIC');
        },
        migrate: async ({ sourcePath, execute }) => {
          const summary = summarizeSnapshot(readSqliteSnapshot(sourcePath));
          if (!execute) {
            order.push('dryRun');
            return { summary };
          }
          order.push('executeMigrate');
          const verification = Object.fromEntries(ALL_PG_TABLES.map(t => [t, { actualCount: summary.counts[t], digest: summary.digests[t] }]));
          return { verification };
        },
        restartAndSmoke: async ({ root: r }) => {
          const envText = fs.readFileSync(path.join(r, '.env.local'), 'utf8');
          sawEnvSwitchedAtRestart = envText.includes('ULTRON_HEALTH_DB=postgres') && envText.includes('GEMINI_API_KEY=synth-key');
          order.push('restartAndSmoke');
          return { ok: true, totalSamples: 2 };
        },
      },
    });

    assert.equal(res.ok, true);
    assert.deepEqual(order, ['stopWriters', 'verifyPg', 'dryRun', 'pgDump', 'executeMigrate', 'restartAndSmoke']);
    assert.equal(sawEnvSwitchedAtRestart, true);
    assert.equal(res.counts.health_samples, 2);
    assert.equal(res.counts.shadow_checkpoint, 1);

    const cpText = fs.readFileSync(res.checkpointPath, 'utf8');
    const cp = JSON.parse(cpText);
    assert.equal(cp.status, 'completed');
    assert.equal(cp.stage, 'cutover_verified');
    assert.ok(!cpText.includes('rehearsalPass99'));
    assert.ok(fs.existsSync(res.envBackupPath));
    assert.ok(fs.existsSync(res.pgDumpPath));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('rehearsal failure cases: duplicate worker PID, baseline mismatch, stale env rollback + PG delta flag', async () => {
  const root = createRehearsalRoot();
  const origEnv = fs.readFileSync(path.join(root, '.env.local'), 'utf8');

  try {
    // 1. Duplicate worker PID remaining -> aborts before backup
    await assert.rejects(
      () => runCutover({
        root,
        pgUrl: SYNTH_PG_URL,
        execute: true,
        authorized: true,
        timestamp: '20261129-dup',
        deps: { stopWriters: async () => ({ ok: false, reason: 'WRITER_PROCESSES_REMAIN:99999' }) },
      }),
      /WRITER_PROCESSES_REMAIN:99999/,
    );
    assert.equal(fs.readFileSync(path.join(root, '.env.local'), 'utf8'), origEnv);

    // 2. Dry-run baseline mismatch -> aborts before pgDump / execute
    await assert.rejects(
      () => runCutover({
        root,
        pgUrl: SYNTH_PG_URL,
        execute: true,
        authorized: true,
        timestamp: '20261129-base',
        deps: {
          stopWriters: async () => ({ ok: true }),
          verifyPg: async () => ({ ok: true }),
          migrate: async ({ sourcePath }) => {
            const summary = summarizeSnapshot(readSqliteSnapshot(sourcePath));
            summary.counts.health_samples = 999;
            return { summary };
          },
        },
      }),
      /BASELINE_MISMATCH:health_samples/,
    );

    // 3. Stale env / smoke failure after switch -> rolls back .env.local & flags delta reconciliation
    await assert.rejects(
      () => runCutover({
        root,
        pgUrl: SYNTH_PG_URL,
        execute: true,
        authorized: true,
        timestamp: '20261129-stale',
        deps: {
          stopWriters: async () => ({ ok: true }),
          verifyPg: async () => ({ ok: true }),
          pgDump: async ({ dumpPath }) => fs.writeFileSync(dumpPath, 'PGDMP'),
          migrate: async ({ sourcePath, execute }) => {
            const summary = summarizeSnapshot(readSqliteSnapshot(sourcePath));
            if (!execute) return { summary };
            return { verification: Object.fromEntries(ALL_PG_TABLES.map(t => [t, { actualCount: summary.counts[t], digest: summary.digests[t] }])) };
          },
          restartAndSmoke: async () => ({ ok: false, reason: 'STALE_SQLITE_MODE' }),
        },
      }),
      /POST_CUTOVER_SMOKE_FAILED:STALE_SQLITE_MODE/,
    );
    assert.equal(fs.readFileSync(path.join(root, '.env.local'), 'utf8'), origEnv);
    const cpStale = JSON.parse(fs.readFileSync(path.join(root, '.ultron', 'backups', 'cutover-state-20261129-stale.json'), 'utf8'));
    assert.equal(cpStale.status, 'rolled_back');
    assert.equal(cpStale.reconciliationRequired, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
