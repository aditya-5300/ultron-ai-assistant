'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
const { execFileSync } = require('node:child_process');
const { ALL_PG_TABLES, summarizeSnapshot, readSqliteSnapshot } = require('../lib/health/postgres/migrate-sqlite.cjs');
const { assertLocalPgConfig } = require('../lib/health/postgres/store-pg.cjs');
const { verifyPgProductionProvisioning } = require('./verify-pg-production-provisioning.cjs');

test('disposable synthetic SQLite backup/restore preserves WAL frames, integrity, counts, and all 14 table hashes', () => {
  assert.equal(ALL_PG_TABLES.length, 14);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ultron-p6-backup-'));
  try {
    const srcPath = path.join(dir, 'synthetic-source.sqlite');
    const backupDir = path.join(dir, 'backup');
    fs.mkdirSync(backupDir);
    const backupPath = path.join(backupDir, 'synthetic-source.sqlite');
    const db = new DatabaseSync(srcPath);
    try {
      db.exec(`
        PRAGMA journal_mode=WAL;
        CREATE TABLE samples(id TEXT PRIMARY KEY, time TEXT NOT NULL, data TEXT NOT NULL);
        CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE events(id TEXT PRIMARY KEY, time TEXT NOT NULL, kind TEXT NOT NULL, detail TEXT NOT NULL);
        CREATE TABLE issues(key TEXT PRIMARY KEY, data TEXT NOT NULL);
        CREATE TABLE analyses(id TEXT PRIMARY KEY, time TEXT NOT NULL, text TEXT NOT NULL);
      `);
      const t1 = '2026-11-29T10:00:00.000Z';
      const t2 = '2026-11-29T10:00:30.000Z';
      db.prepare('INSERT INTO samples VALUES (?,?,?)').run('s-1', t1, JSON.stringify({ id: 's-1', time: t1, cpuPct: 22 }));
      db.prepare('INSERT INTO settings VALUES (?,?)').run('config', JSON.stringify({ enabled: false, intervalSeconds: 30, retentionDays: 7 }));
      db.prepare('INSERT INTO events VALUES (?,?,?,?)').run('e-1', t1, 'lifecycle', 'synthetic');
      db.prepare('INSERT INTO issues VALUES (?,?)').run('cpu-load', JSON.stringify({ key: 'cpu-load', firstSeen: t1, lastSeen: t1, status: 'active' }));
      db.prepare('INSERT INTO analyses VALUES (?,?,?)').run('a-1', t1, 'ok');
      // Write an uncheckpointed WAL frame, close writer cleanly, copy db+wal+shm together, and checkpoint the offline copy
      db.prepare('INSERT INTO samples VALUES (?,?,?)').run('s-2', t2, JSON.stringify({ id: 's-2', time: t2, cpuPct: 24 }));
    } finally {
      db.close();
    }

    for (const suffix of ['', '-wal', '-shm']) {
      if (fs.existsSync(srcPath + suffix)) {
        fs.copyFileSync(srcPath + suffix, backupPath + suffix);
      }
    }
    const checkDb = new DatabaseSync(backupPath);
    try {
      checkDb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      const integrity = checkDb.prepare('PRAGMA integrity_check').get();
      assert.equal(integrity.integrity_check, 'ok');
    } finally {
      checkDb.close();
    }

    const srcSummary = summarizeSnapshot(readSqliteSnapshot(srcPath));
    const bakSummary = summarizeSnapshot(readSqliteSnapshot(backupPath));
    assert.deepEqual(bakSummary.counts, srcSummary.counts);
    assert.deepEqual(bakSummary.digests, srcSummary.digests);
    assert.equal(bakSummary.counts.health_samples, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('migration CLI accepts ULTRON_PG_URL from environment without --pg-url CLI flag', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ultron-p7a-cli-'));
  try {
    const srcPath = path.join(dir, 'cli-src.sqlite');
    const db = new DatabaseSync(srcPath);
    db.exec(`
      CREATE TABLE samples(id TEXT PRIMARY KEY, time TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE events(id TEXT PRIMARY KEY, time TEXT NOT NULL, kind TEXT NOT NULL, detail TEXT NOT NULL);
      CREATE TABLE issues(key TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE analyses(id TEXT PRIMARY KEY, time TEXT NOT NULL, text TEXT NOT NULL);
    `);
    db.close();
    // Rejects remote ULTRON_PG_URL from env without needing --pg-url CLI arg
    assert.throws(
      () => execFileSync(process.execPath, [path.join(__dirname, 'migrate-health-sqlite-to-pg.cjs'), '--source', srcPath], {
        env: { ...process.env, ULTRON_PG_URL: 'postgresql://ultron_health:pw@10.0.0.5:5432/ultron_health' },
        encoding: 'utf8',
        stdio: 'pipe',
      }),
      err => /REMOTE_PG_PROHIBITED/.test(err.stderr),
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('production PG config enforces loopback-only, least-privilege identifiers, and no remote SSL', () => {
  const safe = assertLocalPgConfig({ connectionString: 'postgresql://ultron_health:secret@127.0.0.1:5432/ultron_health' });
  assert.equal(safe.ssl, false);
  assert.ok(safe.max <= 10);
  assert.ok(safe.statement_timeout <= 10000);
  assert.throws(
    () => assertLocalPgConfig({ connectionString: 'postgresql://ultron_health:secret@192.168.1.50:5432/ultron_health' }),
    /REMOTE_PG_PROHIBITED/,
  );
  assert.throws(
    () => assertLocalPgConfig({ host: '127.0.0.1', database: 'ultron_health', user: 'ultron_health', ssl: true }),
    /PG_SSL_LOCALHOST_ONLY/,
  );
});

test('verifyPgProductionProvisioning refuses dev DB, superuser roles, and non-empty targets', async () => {
  const makeFakePool = ({ db = 'ultron_health', owner = 'ultron_health', rolsuper = false, existing = [], sampleCount = 0 } = {}) => ({
    query: async sql => {
      const q = sql.trim().replace(/\s+/g, ' ');
      if (q.includes('current_database()')) return { rows: [{ db, usr: 'ultron_health', schema: 'public', owner }] };
      if (q.includes('FROM pg_roles')) return { rows: [{ rolsuper, rolcreatedb: false, rolcreaterole: false, rolcanlogin: true }] };
      if (q.includes('FROM pg_tables')) return { rows: existing.map(tablename => ({ tablename })) };
      if (q.includes('FROM health_samples')) return { rows: [{ count: sampleCount }] };
      return { rows: [{ count: 0 }] };
    },
    connect: async () => ({ query: async () => ({ rows: [] }), release: () => {} }),
  });

  await assert.rejects(
    () => verifyPgProductionProvisioning({ pool: makeFakePool({ db: 'ultron_health_dev' }) }),
    /TARGET_DB_MISMATCH/,
  );
  await assert.rejects(
    () => verifyPgProductionProvisioning({ pool: makeFakePool({ rolsuper: true }) }),
    /ROLE_PRIVILEGE_VIOLATION/,
  );
  await assert.rejects(
    () => verifyPgProductionProvisioning({ pool: makeFakePool({ existing: ['health_samples'], sampleCount: 3 }) }),
    /TARGET_NOT_EMPTY:health_samples=3/,
  );
});
