'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
const { canonicalRecordHash } = require('../lib/health/postgres/schema.cjs');
const {
  ALL_PG_TABLES,
  readSqliteSnapshot,
  migrateSqliteToPg,
} = require('../lib/health/postgres/migrate-sqlite.cjs');

function createTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ultron-pg-mig-'));
}

function createSyntheticSqlite(dbPath, { userVersion = 2, populate = true } = {}) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA journal_mode=WAL;');
    db.exec(`
      CREATE TABLE samples(id TEXT PRIMARY KEY, time TEXT NOT NULL, data TEXT NOT NULL);
      CREATE INDEX sample_time ON samples(time);
      CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE events(id TEXT PRIMARY KEY, time TEXT NOT NULL, kind TEXT NOT NULL, detail TEXT NOT NULL);
      CREATE TABLE issues(key TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE analyses(id TEXT PRIMARY KEY, time TEXT NOT NULL, text TEXT NOT NULL);
    `);
    if (userVersion >= 1) {
      db.exec(`
        CREATE TABLE shadow_status (id INTEGER PRIMARY KEY CHECK(id=1), state TEXT NOT NULL, code TEXT NOT NULL, at INTEGER NOT NULL);
        CREATE TABLE shadow_attempts (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, state TEXT NOT NULL, code TEXT NOT NULL);
        CREATE TABLE shadow_checkpoint (id INTEGER PRIMARY KEY CHECK(id=1), installation TEXT NOT NULL, start_id TEXT, replay TEXT, asof REAL, cursor TEXT, policy TEXT NOT NULL);
        CREATE TABLE shadow_findings (id TEXT PRIMARY KEY, replay TEXT NOT NULL, subsystem TEXT NOT NULL, state TEXT NOT NULL, last_at REAL NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, origin TEXT NOT NULL, policy TEXT NOT NULL, data TEXT NOT NULL);
        CREATE TABLE shadow_consumed (id TEXT PRIMARY KEY, replay TEXT NOT NULL, at REAL NOT NULL, digest TEXT NOT NULL);
        CREATE TABLE shadow_transitions (id TEXT PRIMARY KEY, replay TEXT NOT NULL, finding TEXT NOT NULL, at REAL NOT NULL, data TEXT NOT NULL);
      `);
    }
    if (userVersion >= 2) {
      db.exec(`
        CREATE TABLE shadow_runs (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, state TEXT NOT NULL, code TEXT NOT NULL, duration REAL NOT NULL, metrics TEXT NOT NULL);
        CREATE TABLE shadow_eligibility (finding TEXT PRIMARY KEY, event TEXT UNIQUE NOT NULL, replay TEXT NOT NULL, at REAL NOT NULL, policy TEXT NOT NULL, reason TEXT NOT NULL);
        CREATE TABLE shadow_rebase_guard (subsystem TEXT PRIMARY KEY, last_at REAL NOT NULL);
      `);
    }
    db.exec(`PRAGMA user_version=${userVersion};`);

    if (populate) {
      const s1 = { id: 's-1', time: '2026-11-28T10:00:00.000Z', cpuPct: 18.5, nested: { b: 2, a: 1 }, analysis: { issues: [] } };
      const s2 = { id: 's-2', time: '2026-11-28T15:30:30.250+05:30', cpuPct: 88.2, analysis: { issues: [{ key: 'cpu-load' }] } };
      db.prepare('INSERT INTO samples VALUES (?,?,?)').run('s-1', s1.time, JSON.stringify(s1));
      db.prepare('INSERT INTO samples VALUES (?,?,?)').run('s-2', s2.time, JSON.stringify(s2));
      db.prepare('INSERT INTO settings VALUES (?,?)').run('config', JSON.stringify({ enabled: false, intervalSeconds: 30, retentionDays: 7 }));
      db.prepare('INSERT INTO settings VALUES (?,?)').run('worker', JSON.stringify({ status: 'stopped', heartbeat: 0 }));
      db.prepare('INSERT INTO events VALUES (?,?,?,?)').run('ev-1', '2026-11-28T10:00:30.250Z', 'detection', 'CPU warning');
      db.prepare('INSERT INTO issues VALUES (?,?)').run('cpu-load', JSON.stringify({ key: 'cpu-load', firstSeen: '2026-11-28T10:00:00.000Z', lastSeen: '2026-11-28T10:00:30.250Z', status: 'active' }));
      db.prepare('INSERT INTO analyses VALUES (?,?,?)').run('an-1', '2026-11-28T10:01:00.000Z', 'Synthetic analysis summary');

      if (userVersion >= 1) {
        db.prepare('INSERT INTO shadow_status VALUES (1,?,?,?)').run('SHADOW', 'OK', 1795860000000);
        db.prepare('INSERT INTO shadow_attempts VALUES (?,?,?,?)').run(42, 1795860000000, 'SHADOW', 'OK');
        db.prepare('INSERT INTO shadow_checkpoint VALUES (1,?,?,?,?,?,?)').run('inst-1', 's-1', 'rep-1', 1795860030250, 'evt-1', 'shadow_v1');
        db.prepare('INSERT INTO shadow_findings VALUES (?,?,?,?,?,?,?,?,?,?)').run(
          'f-1', 'rep-1', 'cpu', 'active', 1795860030250, 1795860000000, 1795860030250, 'python-shadow', 'shadow_v1',
          JSON.stringify({ finding_id: 'f-1', evidence: { z: 9, a: 1 } }),
        );
        db.prepare('INSERT INTO shadow_consumed VALUES (?,?,?,?)').run('evt-1', 'rep-1', 1795860030250, 'abc123');
        db.prepare('INSERT INTO shadow_transitions VALUES (?,?,?,?,?)').run('evt-1', 'rep-1', 'f-1', 1795860030250, JSON.stringify({ event_id: 'evt-1', transition: 'OPEN' }));
      }
      if (userVersion >= 2) {
        db.prepare('INSERT INTO shadow_runs VALUES (?,?,?,?,?,?)').run(7, 1795860030500, 'SHADOW', 'OK', 12.4, JSON.stringify({ openings: 1 }));
        db.prepare('INSERT INTO shadow_eligibility VALUES (?,?,?,?,?,?)').run('f-1', 'evt-1', 'rep-1', 1795860030250, 'shadow_v1', 'eligible');
        db.prepare('INSERT INTO shadow_rebase_guard VALUES (?,?)').run('cpu', 1795860030250);
      }
    }
  } finally {
    db.close();
  }
}

function createInMemoryPgPool({ failOnSql = null } = {}) {
  const tables = Object.fromEntries(ALL_PG_TABLES.map(t => [t, new Map()]));
  const migrations = new Map();
  const seqs = { shadow_attempts: 1, shadow_runs: 1 };
  let snapshot = null;

  function clone() {
    return {
      tables: Object.fromEntries(Object.entries(tables).map(([k, m]) => [k, new Map(m)])),
      migrations: new Map(migrations),
      seqs: { ...seqs },
    };
  }
  function restore(s) {
    for (const k of ALL_PG_TABLES) tables[k] = s.tables[k];
    migrations.clear();
    for (const [k, v] of s.migrations) migrations.set(k, v);
    seqs.shadow_attempts = s.seqs.shadow_attempts;
    seqs.shadow_runs = s.seqs.shadow_runs;
  }

  async function query(sql, params = []) {
    if (failOnSql && failOnSql(sql, params)) throw new Error('PG_SIMULATED_FAILURE');
    const q = sql.trim().replace(/\s+/g, ' ');
    if (q === 'BEGIN') { snapshot = clone(); return { rows: [] }; }
    if (q === 'COMMIT') { snapshot = null; return { rows: [] }; }
    if (q === 'ROLLBACK') { if (snapshot) restore(snapshot); snapshot = null; return { rows: [] }; }
    if (q.startsWith('CREATE TABLE') || q.startsWith('CREATE INDEX')) return { rows: [] };
    if (q.startsWith("SELECT to_regclass('schema_migrations')")) {
      return { rows: [{ tbl: migrations.size ? 'schema_migrations' : null }] };
    }
    if (q.startsWith('SELECT version, checksum FROM schema_migrations')) {
      return { rows: [...migrations.values()].sort((a, b) => a.version - b.version) };
    }
    if (q.startsWith('INSERT INTO schema_migrations')) {
      migrations.set(params[0], { version: params[0], name: params[1], checksum: params[2] });
      return { rows: [] };
    }
    const countMatch = q.match(/^SELECT COUNT\(\*\)::int AS count FROM ([a-z_]+)$/);
    if (countMatch) {
      return { rows: [{ count: tables[countMatch[1]].size }] };
    }
    if (q.startsWith('SELECT setval(pg_get_serial_sequence(')) {
      const m = q.match(/'([a-z_]+)'/);
      if (m) {
        const ids = [...tables[m[1]].keys()].map(Number);
        seqs[m[1]] = ids.length ? Math.max(...ids) : 1;
      }
      return { rows: [] };
    }

    if (q.startsWith('INSERT INTO health_samples')) {
      tables.health_samples.set(params[0], { id: params[0], time: new Date(params[1]), data: JSON.parse(params[2]) });
      return { rows: [] };
    }
    if (q.startsWith('INSERT INTO health_settings')) {
      tables.health_settings.set(params[0], { key: params[0], value: JSON.parse(params[1]) });
      return { rows: [] };
    }
    if (q.startsWith('INSERT INTO health_events')) {
      tables.health_events.set(params[0], { id: params[0], time: new Date(params[1]), kind: params[2], detail: params[3] });
      return { rows: [] };
    }
    if (q.startsWith('INSERT INTO health_issues')) {
      tables.health_issues.set(params[0], { key: params[0], last_seen: new Date(params[1]), data: JSON.parse(params[2]) });
      return { rows: [] };
    }
    if (q.startsWith('INSERT INTO health_analyses')) {
      tables.health_analyses.set(params[0], { id: params[0], time: new Date(params[1]), text: params[2] });
      return { rows: [] };
    }
    if (q.startsWith('INSERT INTO shadow_status')) {
      tables.shadow_status.set(params[0], { id: params[0], state: params[1], code: params[2], at: String(params[3]) });
      return { rows: [] };
    }
    if (q.startsWith('INSERT INTO shadow_attempts')) {
      tables.shadow_attempts.set(params[0], { id: String(params[0]), at: String(params[1]), state: params[2], code: params[3] });
      return { rows: [] };
    }
    if (q.startsWith('INSERT INTO shadow_checkpoint')) {
      tables.shadow_checkpoint.set(params[0], {
        id: params[0], installation: params[1], start_id: params[2], replay: params[3], asof: params[4], cursor: params[5], policy: params[6],
      });
      return { rows: [] };
    }
    if (q.startsWith('INSERT INTO shadow_findings')) {
      tables.shadow_findings.set(params[0], {
        id: params[0], replay: params[1], subsystem: params[2], state: params[3], last_at: params[4],
        created_at: String(params[5]), updated_at: String(params[6]), origin: params[7], policy: params[8], data: JSON.parse(params[9]),
      });
      return { rows: [] };
    }
    if (q.startsWith('INSERT INTO shadow_consumed')) {
      tables.shadow_consumed.set(params[0], { id: params[0], replay: params[1], at: params[2], digest: params[3] });
      return { rows: [] };
    }
    if (q.startsWith('INSERT INTO shadow_transitions')) {
      tables.shadow_transitions.set(params[0], { id: params[0], replay: params[1], finding: params[2], at: params[3], data: JSON.parse(params[4]) });
      return { rows: [] };
    }
    if (q.startsWith('INSERT INTO shadow_runs')) {
      tables.shadow_runs.set(params[0], { id: String(params[0]), at: String(params[1]), state: params[2], code: params[3], duration: params[4], metrics: JSON.parse(params[5]) });
      return { rows: [] };
    }
    if (q.startsWith('INSERT INTO shadow_eligibility')) {
      tables.shadow_eligibility.set(params[0], { finding: params[0], event: params[1], replay: params[2], at: params[3], policy: params[4], reason: params[5] });
      return { rows: [] };
    }
    if (q.startsWith('INSERT INTO shadow_rebase_guard')) {
      tables.shadow_rebase_guard.set(params[0], { subsystem: params[0], last_at: params[1] });
      return { rows: [] };
    }

    if (q.startsWith('SELECT id, time, data FROM health_samples')) {
      return { rows: [...tables.health_samples.values()].sort((a, b) => a.time - b.time || a.id.localeCompare(b.id)) };
    }
    if (q.startsWith('SELECT key, value FROM health_settings')) {
      return { rows: [...tables.health_settings.values()].sort((a, b) => a.key.localeCompare(b.key)) };
    }
    if (q.startsWith('SELECT id, time, kind, detail FROM health_events')) {
      return { rows: [...tables.health_events.values()].sort((a, b) => a.time - b.time || a.id.localeCompare(b.id)) };
    }
    if (q.startsWith('SELECT key, last_seen, data FROM health_issues')) {
      return { rows: [...tables.health_issues.values()].sort((a, b) => a.key.localeCompare(b.key)) };
    }
    if (q.startsWith('SELECT id, time, text FROM health_analyses')) {
      return { rows: [...tables.health_analyses.values()].sort((a, b) => a.time - b.time || a.id.localeCompare(b.id)) };
    }
    for (const t of ['shadow_status', 'shadow_attempts', 'shadow_checkpoint', 'shadow_findings', 'shadow_consumed', 'shadow_transitions', 'shadow_runs']) {
      if (q.includes(`FROM ${t}`)) {
        return { rows: [...tables[t].values()].sort((a, b) => String(a.id).localeCompare(String(b.id), undefined, { numeric: typeof a.id === 'number' || /^\d+$/.test(a.id) })) };
      }
    }
    if (q.includes('FROM shadow_eligibility')) {
      return { rows: [...tables.shadow_eligibility.values()].sort((a, b) => a.finding.localeCompare(b.finding)) };
    }
    if (q.includes('FROM shadow_rebase_guard')) {
      return { rows: [...tables.shadow_rebase_guard.values()].sort((a, b) => a.subsystem.localeCompare(b.subsystem)) };
    }
    throw new Error(`UNSUPPORTED_MOCK_SQL:${q}`);
  }

  return {
    tables,
    seqs,
    query,
    connect: async () => ({ query, release: () => {} }),
  };
}

test('CLI requires explicit --source and never implicitly opens production health.sqlite', () => {
  assert.throws(
    () => execFileSync(process.execPath, [path.join(__dirname, 'migrate-health-sqlite-to-pg.cjs')], { encoding: 'utf8', stdio: 'pipe' }),
    err => /MISSING_SOURCE_FLAG/.test(err.stderr),
  );
});

test('dry-run, transactional execute, exact counts, UTC timestamps, JSON parity, and schema versions (v0, v1, v2)', async () => {
  const dir = createTempDir();
  try {
    for (const version of [0, 1, 2]) {
      const dbPath = path.join(dir, `synthetic-v${version}.sqlite`);
      createSyntheticSqlite(dbPath, { userVersion: version, populate: true });
      const pool = createInMemoryPgPool();

      const dry = await migrateSqliteToPg({ sourcePath: dbPath, pool });
      assert.equal(dry.mode, 'dry-run');
      assert.equal(dry.userVersion, version);
      assert.equal(dry.summary.counts.health_samples, 2);
      assert.equal(pool.tables.health_samples.size, 0);

      const execRes = await migrateSqliteToPg({ sourcePath: dbPath, pool, execute: true });
      assert.equal(execRes.mode, 'execute');
      assert.equal(execRes.verification.health_samples.actualCount, 2);
      assert.equal(execRes.verification.health_samples.digest, dry.summary.digests.health_samples);
      if (version >= 1) {
        assert.equal(pool.seqs.shadow_attempts, 42);
      }
      if (version >= 2) {
        assert.equal(pool.seqs.shadow_runs, 7);
        assert.equal(execRes.verification.shadow_eligibility.actualCount, 1);
      }

      // Non-empty target refused by default
      await assert.rejects(
        () => migrateSqliteToPg({ sourcePath: dbPath, pool, execute: true }),
        /TARGET_NOT_EMPTY/,
      );

      // Explicit upsert mode succeeds idempotently without data loss
      const rerun = await migrateSqliteToPg({ sourcePath: dbPath, pool, execute: true, onNonEmpty: 'upsert' });
      assert.equal(rerun.verification.health_samples.actualCount, 2);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('partial-failure rollback leaves zero partial state', async () => {
  const dir = createTempDir();
  try {
    const dbPath = path.join(dir, 'rollback.sqlite');
    createSyntheticSqlite(dbPath, { userVersion: 2, populate: true });
    const pool = createInMemoryPgPool({
      failOnSql: sql => sql.includes('INSERT INTO shadow_findings'),
    });

    await assert.rejects(
      () => migrateSqliteToPg({ sourcePath: dbPath, pool, execute: true }),
      /PG_SIMULATED_FAILURE/,
    );
    for (const t of ALL_PG_TABLES) {
      assert.equal(pool.tables[t].size, 0, `${t} must be empty after rollback`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('rejects missing tables, corrupt JSON, corrupt timestamps, and duplicate IDs', () => {
  const dir = createTempDir();
  try {
    const missingDb = path.join(dir, 'missing-table.sqlite');
    const db1 = new DatabaseSync(missingDb);
    db1.exec('CREATE TABLE samples(id TEXT PRIMARY KEY, time TEXT NOT NULL, data TEXT NOT NULL);');
    db1.close();
    assert.throws(() => readSqliteSnapshot(missingDb), /MISSING_SOURCE_TABLE:settings/);

    const corruptJsonDb = path.join(dir, 'corrupt-json.sqlite');
    createSyntheticSqlite(corruptJsonDb, { userVersion: 0, populate: false });
    const db2 = new DatabaseSync(corruptJsonDb);
    db2.prepare('INSERT INTO samples VALUES (?,?,?)').run('bad-1', '2026-11-28T10:00:00.000Z', '{not-json');
    db2.close();
    assert.throws(() => readSqliteSnapshot(corruptJsonDb), /CORRUPT_JSON:samples\.bad-1/);

    const corruptTsDb = path.join(dir, 'corrupt-ts.sqlite');
    createSyntheticSqlite(corruptTsDb, { userVersion: 0, populate: false });
    const db3 = new DatabaseSync(corruptTsDb);
    db3.prepare('INSERT INTO events VALUES (?,?,?,?)').run('ev-bad', 'not-a-date', 'info', 'oops');
    db3.close();
    assert.throws(() => readSqliteSnapshot(corruptTsDb), /CORRUPT_TIMESTAMP:events\.ev-bad/);

    const dupDb = path.join(dir, 'dup-id.sqlite');
    const db4 = new DatabaseSync(dupDb);
    db4.exec('CREATE TABLE samples(id TEXT, time TEXT, data TEXT); CREATE TABLE settings(key TEXT, value TEXT); CREATE TABLE events(id TEXT, time TEXT, kind TEXT, detail TEXT); CREATE TABLE issues(key TEXT, data TEXT); CREATE TABLE analyses(id TEXT, time TEXT, text TEXT);');
    db4.prepare('INSERT INTO samples VALUES (?,?,?)').run('dup-1', '2026-11-28T10:00:00.000Z', '{"id":"dup-1","time":"2026-11-28T10:00:00.000Z"}');
    db4.prepare('INSERT INTO samples VALUES (?,?,?)').run('dup-1', '2026-11-28T10:00:01.000Z', '{"id":"dup-1","time":"2026-11-28T10:00:01.000Z"}');
    db4.close();
    assert.throws(() => readSqliteSnapshot(dupDb), /DUPLICATE_ID:samples:dup-1/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('WAL read-only snapshot stays consistent under concurrent SQLite writes', async () => {
  const dir = createTempDir();
  try {
    const dbPath = path.join(dir, 'concurrent.sqlite');
    createSyntheticSqlite(dbPath, { userVersion: 2, populate: true });
    const writer = new DatabaseSync(dbPath);
    writer.exec('PRAGMA busy_timeout=5000;');
    writer.exec('BEGIN IMMEDIATE');
    writer.prepare('INSERT INTO samples VALUES (?,?,?)').run(
      's-concurrent',
      '2026-11-28T10:02:00.000Z',
      JSON.stringify({ id: 's-concurrent', time: '2026-11-28T10:02:00.000Z', cpuPct: 12 }),
    );
    // Snapshot reads committed WAL state cleanly without blocking or tearing
    const snap = readSqliteSnapshot(dbPath);
    assert.equal(snap.records.health_samples.length, 2);
    writer.exec('COMMIT');
    writer.close();

    const snapAfter = readSqliteSnapshot(dbPath);
    assert.equal(snapAfter.records.health_samples.length, 3);
    assert.equal(
      canonicalRecordHash('health_samples', snapAfter.records.health_samples[2]).length,
      64,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('reconciliation upsert updates mutable settings/issues/shadow, preserves sequences, and explicitly reports PG-only extra rows', async () => {
  const dir = createTempDir();
  try {
    const dbPath = path.join(dir, 'reconcile.sqlite');
    createSyntheticSqlite(dbPath, { userVersion: 2, populate: true });
    const pool = createInMemoryPgPool();

    const initial = await migrateSqliteToPg({ sourcePath: dbPath, pool, execute: true });
    assert.equal(initial.reconciliation.exactParityAllTables, true);
    assert.equal(initial.reconciliation.totalExtraPgOnlyRows, 0);

    // Simulate a PG-only extra/stale sample in PG
    pool.tables.health_samples.set('pg-only-extra', {
      id: 'pg-only-extra',
      time: new Date('2026-11-28T11:00:00.000Z'),
      data: { id: 'pg-only-extra', time: '2026-11-28T11:00:00.000Z', cpuPct: 5 },
    });

    // Mutate SQLite with new sample + updated setting + resolved issue + updated shadow_checkpoint
    const db = new DatabaseSync(dbPath);
    db.prepare('INSERT INTO samples VALUES (?,?,?)').run('s-3', '2026-11-28T10:02:00.000Z', JSON.stringify({ id: 's-3', time: '2026-11-28T10:02:00.000Z', cpuPct: 19 }));
    db.prepare('INSERT OR REPLACE INTO settings VALUES (?,?)').run('worker', JSON.stringify({ status: 'running', heartbeat: 12345 }));
    db.prepare('INSERT OR REPLACE INTO issues VALUES (?,?)').run('cpu-load', JSON.stringify({ key: 'cpu-load', firstSeen: '2026-11-28T10:00:00.000Z', lastSeen: '2026-11-28T10:02:00.000Z', status: 'resolved' }));
    db.prepare('UPDATE shadow_checkpoint SET cursor=? WHERE id=1').run('evt-2');
    db.close();

    const recon = await migrateSqliteToPg({ sourcePath: dbPath, pool, execute: true, onNonEmpty: 'upsert' });
    assert.equal(recon.verification.health_samples.expectedCount, 3);
    assert.equal(recon.verification.health_samples.actualCount, 4);
    assert.equal(recon.verification.health_samples.extraPgOnlyCount, 1);
    assert.deepEqual(recon.verification.health_samples.extraPgOnlyKeys, ['pg-only-extra']);
    assert.equal(recon.verification.health_samples.exactParity, false);
    assert.equal(recon.reconciliation.exactParityAllTables, false);
    assert.equal(recon.reconciliation.totalExtraPgOnlyRows, 1);
    assert.deepEqual(recon.reconciliation.tablesWithExtraRows, ['health_samples']);

    // Mutable state parity verified
    assert.equal(pool.tables.health_settings.get('worker').value.status, 'running');
    assert.equal(pool.tables.health_issues.get('cpu-load').data.status, 'resolved');
    assert.equal(pool.tables.shadow_checkpoint.get(1).cursor, 'evt-2');
    assert.equal(pool.seqs.shadow_attempts, 42);
    assert.equal(pool.seqs.shadow_runs, 7);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const pgUrl = process.env.ULTRON_PG_TEST_URL || '';
test('real PostgreSQL synthetic migration, verification, sequence reset, and idempotent rerun', { skip: !pgUrl ? 'ULTRON_PG_TEST_URL not set' : false }, async () => {
  const { createPgStore } = require('../lib/health/postgres/store-pg.cjs');
  const { withIsolatedPgEnv } = require('./pg-test-isolation.cjs');
  await withIsolatedPgEnv(pgUrl, async ({ pool, schema }) => {
    const cur = await pool.query('SELECT current_schema() AS current_schema');
    assert.equal(cur.rows[0].current_schema, schema);
    const dir = createTempDir();
    const store = createPgStore({ pool });
    try {
      await store.init();
      await store.set('worker', { status: 'stopped', heartbeat: 0 });
      await store.set('config', { enabled: false, intervalSeconds: 30, retentionDays: 7 });
      await store.clear();
      await store.pool.query("DELETE FROM health_settings WHERE key IN ('config', 'worker')");

      const dbPath = path.join(dir, 'real-pg-synthetic.sqlite');
      createSyntheticSqlite(dbPath, { userVersion: 2, populate: true });

      const res = await migrateSqliteToPg({
        sourcePath: dbPath,
        pool: store.pool,
        execute: true,
      });
      assert.equal(res.verification.health_samples.actualCount, 2);
      assert.equal(res.verification.shadow_findings.actualCount, 1);

      await assert.rejects(
        () => migrateSqliteToPg({ sourcePath: dbPath, pool: store.pool, execute: true }),
        /TARGET_NOT_EMPTY/,
      );

      const rerun = await migrateSqliteToPg({
        sourcePath: dbPath,
        pool: store.pool,
        execute: true,
        onNonEmpty: 'upsert',
      });
      assert.equal(rerun.verification.health_samples.actualCount, 2);
      assert.equal(rerun.reconciliation.exactParityAllTables, true);

      // Mutate SQLite with new sample + updated setting/issue, then reconcile via upsert
      const db = new DatabaseSync(dbPath);
      db.prepare('INSERT INTO samples VALUES (?,?,?)').run('s-delta', '2026-11-28T10:02:00.000Z', JSON.stringify({ id: 's-delta', time: '2026-11-28T10:02:00.000Z', cpuPct: 21 }));
      db.prepare('INSERT OR REPLACE INTO settings VALUES (?,?)').run('worker', JSON.stringify({ status: 'running', heartbeat: 777 }));
      db.close();

      const deltaRes = await migrateSqliteToPg({
        sourcePath: dbPath,
        pool: store.pool,
        execute: true,
        onNonEmpty: 'upsert',
      });
      assert.equal(deltaRes.verification.health_samples.actualCount, 3);
      assert.equal(deltaRes.reconciliation.exactParityAllTables, true);

      // PG-only extra row is explicitly reported (never silently exactParity=true)
      await store.pool.query("INSERT INTO health_samples (id, time, data) VALUES ('pg-extra', '2026-11-28T12:00:00.000Z', '{\"id\":\"pg-extra\"}'::jsonb)");
      const extraRes = await migrateSqliteToPg({
        sourcePath: dbPath,
        pool: store.pool,
        execute: true,
        onNonEmpty: 'upsert',
      });
      assert.equal(extraRes.reconciliation.exactParityAllTables, false);
      assert.equal(extraRes.verification.health_samples.extraPgOnlyCount, 1);
      assert.deepEqual(extraRes.verification.health_samples.extraPgOnlyKeys, ['pg-extra']);

      await store.set('worker', { status: 'stopped', heartbeat: 0 });
      await store.set('config', { enabled: false, intervalSeconds: 30, retentionDays: 7 });
      await store.clear();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('approved extras allowlist validates hashes before COMMIT, rolls back unknown/tampered/unexpected-table extras, and allows safe retry', async () => {
  const { canonicalRecordHash } = require('../lib/health/postgres/schema.cjs');
  const dir = createTempDir();
  try {
    const dbPath = path.join(dir, 'allowlist.sqlite');
    createSyntheticSqlite(dbPath, { userVersion: 2, populate: true });
    const pool = createInMemoryPgPool();

    await migrateSqliteToPg({ sourcePath: dbPath, pool, execute: true });

    const approvedEvent = {
      id: 'pg-approved-evt-1',
      time: new Date('2026-11-29T16:57:15.741Z'),
      kind: 'lifecycle',
      detail: 'Monitoring collector started.',
    };
    pool.tables.health_events.set(approvedEvent.id, approvedEvent);
    const approvedHash = canonicalRecordHash('health_events', {
      id: approvedEvent.id,
      time: approvedEvent.time.toISOString(),
      kind: approvedEvent.kind,
      detail: approvedEvent.detail,
    });

    // Add a new SQLite sample that must NOT be committed if parity validation fails
    const db = new DatabaseSync(dbPath);
    db.prepare('INSERT INTO samples VALUES (?,?,?)').run(
      's-new-rollback-check',
      '2026-11-28T10:05:00.000Z',
      JSON.stringify({ id: 's-new-rollback-check', time: '2026-11-28T10:05:00.000Z', cpuPct: 33 }),
    );
    db.close();

    // 1. Unknown extra with rejectUnapprovedExtras=true -> throws & rolls back
    await assert.rejects(
      () => migrateSqliteToPg({ sourcePath: dbPath, pool, execute: true, onNonEmpty: 'upsert', rejectUnapprovedExtras: true }),
      /RECONCILIATION_EXTRA_PG_ROWS:health_events\(extra=1,keys=pg-approved-evt-1\)/,
    );
    assert.equal(pool.tables.health_samples.has('s-new-rollback-check'), false);

    // 2. Tampered hash in allowlist -> throws & rolls back
    await assert.rejects(
      () => migrateSqliteToPg({
        sourcePath: dbPath,
        pool,
        execute: true,
        onNonEmpty: 'upsert',
        approvedExtras: {
          allowedTables: ['health_events'],
          entries: [{ table: 'health_events', key: 'pg-approved-evt-1', canonicalHash: '0'.repeat(64) }],
        },
      }),
      /APPROVED_EXTRA_HASH_MISMATCH:health_events:keys=pg-approved-evt-1/,
    );
    assert.equal(pool.tables.health_samples.has('s-new-rollback-check'), false);

    // 3. Unexpected table extra -> throws & rolls back
    pool.tables.health_samples.set('unexpected-sample', {
      id: 'unexpected-sample',
      time: new Date('2026-11-29T17:00:00.000Z'),
      data: { id: 'unexpected-sample' },
    });
    const validAllowlist = {
      allowedTables: ['health_events'],
      entries: [{ table: 'health_events', key: 'pg-approved-evt-1', canonicalHash: approvedHash }],
    };
    await assert.rejects(
      () => migrateSqliteToPg({
        sourcePath: dbPath,
        pool,
        execute: true,
        onNonEmpty: 'upsert',
        approvedExtras: validAllowlist,
      }),
      /UNEXPECTED_EXTRA_TABLE:health_samples:keys=unexpected-sample/,
    );
    assert.equal(pool.tables.health_samples.has('s-new-rollback-check'), false);

    // 4. Remove unexpected sample and retry with valid allowlist -> succeeds, preserves extra, reports sourceParityAllTables=true & exactParityAllTables=false
    pool.tables.health_samples.delete('unexpected-sample');
    const okRes = await migrateSqliteToPg({
      sourcePath: dbPath,
      pool,
      execute: true,
      onNonEmpty: 'upsert',
      approvedExtras: validAllowlist,
    });
    assert.equal(okRes.reconciliation.sourceParityAllTables, true);
    assert.equal(okRes.reconciliation.exactParityAllTables, false);
    assert.equal(okRes.reconciliation.allExtrasApproved, true);
    assert.equal(okRes.reconciliation.approvedExtrasCount, 1);
    assert.equal(okRes.reconciliation.unapprovedExtrasCount, 0);
    assert.equal(okRes.verification.health_events.approvedExtraCount, 1);
    assert.equal(okRes.verification.health_events.exactParity, false);
    assert.equal(pool.tables.health_samples.has('s-new-rollback-check'), true);
    assert.equal(pool.tables.health_events.has('pg-approved-evt-1'), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('isolated real PostgreSQL reconciliation allowlist, rollback before COMMIT, and safe retry', {
  skip: !process.env.ULTRON_PG_TEST_URL ? 'ULTRON_PG_TEST_URL not set' : false,
}, async () => {
  const { canonicalRecordHash } = require('../lib/health/postgres/schema.cjs');
  const { withIsolatedPgEnv } = require('./pg-test-isolation.cjs');
  await withIsolatedPgEnv(process.env.ULTRON_PG_TEST_URL, async ({ pool, schema }) => {
    const cur = await pool.query('SELECT current_schema() AS current_schema');
    assert.equal(cur.rows[0].current_schema, schema);
    const dir = createTempDir();
    try {
      const dbPath = path.join(dir, 'pg-allowlist.sqlite');
      createSyntheticSqlite(dbPath, { userVersion: 2, populate: true });
      await migrateSqliteToPg({ sourcePath: dbPath, pool, execute: true });

      const evtTime = '2026-11-29T16:57:15.741Z';
      const evtDetail = 'Monitoring collector started.';
      await pool.query(
        'INSERT INTO health_events (id, time, kind, detail) VALUES ($1, $2, $3, $4)',
        ['pg-real-approved-1', evtTime, 'lifecycle', evtDetail],
      );
      const approvedHash = canonicalRecordHash('health_events', {
        id: 'pg-real-approved-1',
        time: evtTime,
        kind: 'lifecycle',
        detail: evtDetail,
      });

      const db = new DatabaseSync(dbPath);
      db.prepare('INSERT INTO samples VALUES (?,?,?)').run(
        's-pg-rollback',
        '2026-11-28T10:09:00.000Z',
        JSON.stringify({ id: 's-pg-rollback', time: '2026-11-28T10:09:00.000Z', cpuPct: 44 }),
      );
      db.close();

      // 1. Unknown extra -> throws & rolls back before COMMIT
      await assert.rejects(
        () => migrateSqliteToPg({ sourcePath: dbPath, pool, execute: true, onNonEmpty: 'upsert', rejectUnapprovedExtras: true }),
        /RECONCILIATION_EXTRA_PG_ROWS:health_events/,
      );
      const checkRolledBack1 = await pool.query("SELECT id FROM health_samples WHERE id = 's-pg-rollback'");
      assert.equal(checkRolledBack1.rows.length, 0);

      // 2. Changed hash in allowlist -> throws & rolls back before COMMIT
      await assert.rejects(
        () => migrateSqliteToPg({
          sourcePath: dbPath,
          pool,
          execute: true,
          onNonEmpty: 'upsert',
          approvedExtras: {
            allowedTables: ['health_events'],
            entries: [{ table: 'health_events', key: 'pg-real-approved-1', canonicalHash: '0'.repeat(64) }],
          },
        }),
        /APPROVED_EXTRA_HASH_MISMATCH:health_events:keys=pg-real-approved-1/,
      );
      const checkRolledBack2 = await pool.query("SELECT id FROM health_samples WHERE id = 's-pg-rollback'");
      assert.equal(checkRolledBack2.rows.length, 0);

      // 3. Retry with valid allowlist -> commits s-pg-rollback, preserves pg-real-approved-1, reports sourceParityAllTables=true & exactParityAllTables=false
      const okRes = await migrateSqliteToPg({
        sourcePath: dbPath,
        pool,
        execute: true,
        onNonEmpty: 'upsert',
        approvedExtras: {
          allowedTables: ['health_events'],
          entries: [{ table: 'health_events', key: 'pg-real-approved-1', canonicalHash: approvedHash }],
        },
      });
      assert.equal(okRes.reconciliation.sourceParityAllTables, true);
      assert.equal(okRes.reconciliation.exactParityAllTables, false);
      assert.equal(okRes.reconciliation.allExtrasApproved, true);
      assert.equal(okRes.reconciliation.approvedExtrasCount, 1);
      assert.equal(okRes.reconciliation.unapprovedExtrasCount, 0);
      const checkCommitted = await pool.query("SELECT id FROM health_samples WHERE id = 's-pg-rollback'");
      assert.equal(checkCommitted.rows.length, 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('10 approved PG-only health_events pass parity, while 11th unknown event, hash mismatch, or duplicate entry rolls back before COMMIT', async () => {
  const { canonicalRecordHash } = require('../lib/health/postgres/schema.cjs');
  const dir = createTempDir();
  try {
    const dbPath = path.join(dir, 'ten-events.sqlite');
    createSyntheticSqlite(dbPath, { userVersion: 2, populate: true });
    const pool = createInMemoryPgPool();
    await migrateSqliteToPg({ sourcePath: dbPath, pool, execute: true });

    const entries = [];
    for (let i = 1; i <= 10; i++) {
      const evt = {
        id: `pg-evt-${i}`,
        time: new Date(`2026-11-29T17:00:${String(i).padStart(2, '0')}.000Z`),
        kind: 'lifecycle',
        detail: `Monitoring event ${i}`,
      };
      pool.tables.health_events.set(evt.id, evt);
      entries.push({
        table: 'health_events',
        key: evt.id,
        canonicalHash: canonicalRecordHash('health_events', {
          id: evt.id,
          time: evt.time.toISOString(),
          kind: evt.kind,
          detail: evt.detail,
        }),
      });
    }

    const db = new DatabaseSync(dbPath);
    db.prepare('INSERT INTO samples VALUES (?,?,?)').run(
      's-ten-check',
      '2026-11-28T10:15:00.000Z',
      JSON.stringify({ id: 's-ten-check', time: '2026-11-28T10:15:00.000Z', cpuPct: 19 }),
    );
    db.close();

    // 1. Duplicate entry in manifest -> rejected before COMMIT
    await assert.rejects(
      () => migrateSqliteToPg({
        sourcePath: dbPath,
        pool,
        execute: true,
        onNonEmpty: 'upsert',
        approvedExtras: { allowedTables: ['health_events'], entries: [...entries, entries[0]] },
      }),
      /DUPLICATE_APPROVED_EXTRA_KEY:health_events:pg-evt-1/,
    );
    assert.equal(pool.tables.health_samples.has('s-ten-check'), false);

    // 2. Hash mismatch on one of the 10 -> rejected & rolled back
    const badEntries = entries.map((e, idx) => (idx === 9 ? { ...e, canonicalHash: 'f'.repeat(64) } : e));
    await assert.rejects(
      () => migrateSqliteToPg({
        sourcePath: dbPath,
        pool,
        execute: true,
        onNonEmpty: 'upsert',
        approvedExtras: { allowedTables: ['health_events'], entries: badEntries },
      }),
      /APPROVED_EXTRA_HASH_MISMATCH:health_events:keys=pg-evt-10/,
    );
    assert.equal(pool.tables.health_samples.has('s-ten-check'), false);

    // 3. 11th unknown event in PG -> rejected & rolled back
    pool.tables.health_events.set('pg-evt-11-unknown', {
      id: 'pg-evt-11-unknown',
      time: new Date('2026-11-29T17:01:00.000Z'),
      kind: 'lifecycle',
      detail: 'Unexpected 11th event',
    });
    await assert.rejects(
      () => migrateSqliteToPg({
        sourcePath: dbPath,
        pool,
        execute: true,
        onNonEmpty: 'upsert',
        approvedExtras: { allowedTables: ['health_events'], entries },
      }),
      /RECONCILIATION_EXTRA_PG_ROWS:health_events\(extra=1,keys=pg-evt-11-unknown\)/,
    );
    assert.equal(pool.tables.health_samples.has('s-ten-check'), false);

    // 4. Remove 11th unknown event -> 10 approved extras succeed
    pool.tables.health_events.delete('pg-evt-11-unknown');
    const okRes = await migrateSqliteToPg({
      sourcePath: dbPath,
      pool,
      execute: true,
      onNonEmpty: 'upsert',
      approvedExtras: { allowedTables: ['health_events'], entries },
    });
    assert.equal(okRes.reconciliation.sourceParityAllTables, true);
    assert.equal(okRes.reconciliation.allExtrasApproved, true);
    assert.equal(okRes.reconciliation.approvedExtrasCount, 10);
    assert.equal(okRes.reconciliation.unapprovedExtrasCount, 0);
    assert.equal(okRes.reconciliation.exactParityAllTables, false);
    assert.equal(pool.tables.health_samples.has('s-ten-check'), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
