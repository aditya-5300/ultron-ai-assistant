'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { MIGRATIONS, canonicalRecordHash } = require('../lib/health/postgres/schema.cjs');
const { assertLocalPgConfig, createPgStore } = require('../lib/health/postgres/store-pg.cjs');

/**
 * Stateful in-memory PostgreSQL Pool/Client double for Phase 2 synthetic testing
 * without requiring PostgreSQL or `pg` installed on the host.
 */
function createSyntheticPgPool({ failOnSql = null, failConnect = null } = {}) {
  const state = {
    migrations: new Map(),
    samples: new Map(),
    settings: new Map(),
    events: [],
    issues: new Map(),
    analyses: [],
    shadowStatus: null,
    shadowAttempts: [],
    shadowCheckpoint: null,
  };
  let snapshot = null;
  let inTx = false;

  function cloneState() {
    return {
      migrations: new Map(state.migrations),
      samples: new Map(state.samples),
      settings: new Map(state.settings),
      events: [...state.events],
      issues: new Map(state.issues),
      analyses: [...state.analyses],
      shadowStatus: state.shadowStatus ? { ...state.shadowStatus } : null,
      shadowAttempts: [...state.shadowAttempts],
      shadowCheckpoint: state.shadowCheckpoint ? { ...state.shadowCheckpoint } : null,
    };
  }
  function restoreState(s) {
    state.migrations = s.migrations;
    state.samples = s.samples;
    state.settings = s.settings;
    state.events = s.events;
    state.issues = s.issues;
    state.analyses = s.analyses;
    state.shadowStatus = s.shadowStatus;
    state.shadowAttempts = s.shadowAttempts;
    state.shadowCheckpoint = s.shadowCheckpoint;
  }

  async function execQuery(sql, params = []) {
    if (failOnSql && failOnSql(sql, params)) throw new Error('PG_SIMULATED_FAILURE');
    const q = sql.trim().replace(/\s+/g, ' ');
    if (q === 'BEGIN') { snapshot = cloneState(); inTx = true; return { rows: [] }; }
    if (q === 'COMMIT') { snapshot = null; inTx = false; return { rows: [] }; }
    if (q === 'ROLLBACK') { if (snapshot) restoreState(snapshot); snapshot = null; inTx = false; return { rows: [] }; }
    if (q.startsWith('CREATE TABLE') || q.startsWith('CREATE INDEX')) return { rows: [] };

    if (q.startsWith('SELECT version, checksum FROM schema_migrations')) {
      return { rows: [...state.migrations.values()].sort((a, b) => a.version - b.version) };
    }
    if (q.startsWith('INSERT INTO schema_migrations')) {
      state.migrations.set(params[0], { version: params[0], name: params[1], checksum: params[2] });
      return { rows: [] };
    }
    if (q.startsWith('SELECT value FROM health_settings')) {
      const val = state.settings.get(params[0]);
      return { rows: val !== undefined ? [{ value: val }] : [] };
    }
    if (q.startsWith('INSERT INTO health_settings')) {
      state.settings.set(params[0], JSON.parse(params[1]));
      return { rows: [] };
    }
    if (q.startsWith('INSERT INTO health_samples')) {
      state.samples.set(params[0], { id: params[0], time: params[1], data: JSON.parse(params[2]) });
      return { rows: [] };
    }
    if (q.startsWith('SELECT data FROM health_samples WHERE id =')) {
      const r = state.samples.get(params[0]);
      return { rows: r ? [{ data: r.data }] : [] };
    }
    if (q.startsWith('SELECT data FROM health_samples ORDER BY time DESC')) {
      const rows = [...state.samples.values()].sort((a, b) => b.time.localeCompare(a.time) || b.id.localeCompare(a.id));
      return { rows: rows.slice(0, params[0] || 1).map(r => ({ data: r.data })) };
    }
    if (q.startsWith('SELECT data FROM health_samples WHERE time >=')) {
      const rows = [...state.samples.values()].filter(r => r.time >= params[0]).sort((a, b) => b.time.localeCompare(a.time));
      return { rows: rows.slice(0, params[1]).map(r => ({ data: r.data })) };
    }
    if (q.startsWith('SELECT id, time, data FROM health_samples')) {
      let rows = [...state.samples.values()];
      if (q.includes('(time > $1')) {
        rows = rows.filter(r => r.time > params[0] || (r.time === params[0] && r.id > params[1]));
        if (q.includes('AND time <= $3')) rows = rows.filter(r => r.time <= params[2]);
      } else if (q.includes('WHERE time > $1')) {
        rows = rows.filter(r => r.time > params[0] || (r.time === params[0] && r.id > params[1]));
      } else if (q.includes('WHERE time <= $1')) {
        rows = rows.filter(r => r.time <= params[0]);
      }
      rows.sort((a, b) => a.time.localeCompare(b.time) || a.id.localeCompare(b.id));
      const limit = params[params.length - 1];
      return { rows: rows.slice(0, limit) };
    }
    if (q.startsWith('SELECT COUNT(*)::int AS count')) {
      let rows = [...state.samples.values()];
      if (params.length) rows = rows.filter(r => r.time <= params[0]);
      rows.sort((a, b) => a.time.localeCompare(b.time));
      return { rows: [{ count: rows.length, min_time: rows[0]?.time || null, max_time: rows.at(-1)?.time || null }] };
    }
    if (q.startsWith('DELETE FROM health_samples WHERE time <')) {
      for (const [id, r] of state.samples) if (r.time < params[0]) state.samples.delete(id);
      return { rows: [] };
    }
    if (q.startsWith('DELETE FROM health_samples WHERE id NOT IN')) {
      const keep = new Set([...state.samples.values()].sort((a, b) => b.time.localeCompare(a.time)).slice(0, 20160).map(r => r.id));
      for (const id of state.samples.keys()) if (!keep.has(id)) state.samples.delete(id);
      return { rows: [] };
    }
    if (q.startsWith('SELECT data FROM health_issues WHERE key =')) {
      const r = state.issues.get(params[0]);
      return { rows: r ? [{ data: r.data }] : [] };
    }
    if (q.startsWith('INSERT INTO health_issues')) {
      state.issues.set(params[0], { key: params[0], last_seen: params[1], data: JSON.parse(params[2]) });
      return { rows: [] };
    }
    if (q.startsWith('UPDATE health_issues SET data =')) {
      const cur = state.issues.get(params[1]);
      if (cur) cur.data = JSON.parse(params[0]);
      return { rows: [] };
    }
    if (q.startsWith('SELECT data FROM health_issues ORDER BY')) {
      return { rows: [...state.issues.values()].sort((a, b) => b.last_seen.localeCompare(a.last_seen)).map(r => ({ data: r.data })) };
    }
    if (q.startsWith('INSERT INTO health_events')) {
      state.events.push({ id: params[0], time: params[1], kind: params[2], detail: params[3] });
      return { rows: [] };
    }
    if (q.startsWith('SELECT id, time, kind, detail FROM health_events')) {
      return { rows: [...state.events].sort((a, b) => b.time.localeCompare(a.time)).slice(0, params[0]) };
    }
    if (q.startsWith('DELETE FROM health_events')) {
      state.events = state.events.filter(e => e.time >= params[0]).slice(-2000);
      return { rows: [] };
    }
    if (q.startsWith('INSERT INTO health_analyses')) {
      state.analyses.push({ id: params[0], time: params[1], text: params[2] });
      return { rows: [] };
    }
    if (q.startsWith('SELECT id, time, text FROM health_analyses')) {
      return { rows: [...state.analyses].sort((a, b) => b.time.localeCompare(a.time)).slice(0, params[0]) };
    }
    if (q.startsWith('DELETE FROM health_analyses')) {
      state.analyses = state.analyses.filter(a => a.time >= params[0]).slice(-30);
      return { rows: [] };
    }
    if (q.startsWith('DELETE FROM health_issues')) return { rows: [] };
    if (q.startsWith('INSERT INTO shadow_status')) {
      state.shadowStatus = { id: 1, state: params[0], code: params[1], at: params[2] };
      return { rows: [] };
    }
    if (q.startsWith('INSERT INTO shadow_attempts')) {
      state.shadowAttempts.push({ at: params[0], state: params[1], code: params[2] });
      return { rows: [] };
    }
    if (q.startsWith('SELECT * FROM shadow_checkpoint')) {
      return { rows: state.shadowCheckpoint ? [state.shadowCheckpoint] : [] };
    }
    if (q.startsWith('DELETE FROM health_') || q.startsWith('DELETE FROM shadow_')) {
      if (q === 'DELETE FROM health_samples') state.samples.clear();
      if (q === 'DELETE FROM health_events') state.events = [];
      if (q === 'DELETE FROM health_issues') state.issues.clear();
      if (q === 'DELETE FROM health_analyses') state.analyses = [];
      if (q.startsWith('DELETE FROM health_settings')) {
        for (const k of [...state.settings.keys()]) if (!['config', 'worker'].includes(k)) state.settings.delete(k);
      }
      if (q === 'DELETE FROM shadow_status') state.shadowStatus = null;
      if (q === 'DELETE FROM shadow_attempts') state.shadowAttempts = [];
      return { rows: [] };
    }
    throw new Error(`UNHANDLED_SQL: ${q}`);
  }

  return {
    state,
    query: execQuery,
    async connect() {
      if (failConnect) throw failConnect();
      return { query: execQuery, release() {} };
    },
    async end() {},
  };
}

test('localhost-only enforcement rejects remote hosts and invalid URLs', () => {
  assert.equal(assertLocalPgConfig({ host: '127.0.0.1' }).host, '127.0.0.1');
  assert.ok(assertLocalPgConfig({ connectionString: 'postgresql://ultron_health@localhost:5432/ultron_health' }).connectionString.includes('localhost'));
  assert.throws(() => assertLocalPgConfig({ host: '10.0.0.5' }), /REMOTE_PG_PROHIBITED/);
  assert.throws(() => assertLocalPgConfig({ connectionString: 'postgresql://user@db.example.com:5432/ultron_health' }), /REMOTE_PG_PROHIBITED/);
  assert.throws(() => assertLocalPgConfig({ host: '127.0.0.1', ssl: true }), /PG_SSL_LOCALHOST_ONLY/);
});

test('versioned migrations are idempotent and detect checksum tampering', async () => {
  const pool = createSyntheticPgPool();
  const store = createPgStore({ pool });
  const applied = await store.init();
  assert.deepEqual(applied, [1, 2]);
  assert.deepEqual(await store.init(), [1, 2]);

  pool.state.migrations.set(1, { ...pool.state.migrations.get(1), checksum: 'tampered' });
  await assert.rejects(() => store.init(), /MIGRATION_CHECKSUM_MISMATCH/);
});

test('CRUD, retention, keyset pagination, concurrent queue admission, shadow status, and rollback', async () => {
  const pool = createSyntheticPgPool();
  const store = createPgStore({ pool });
  await store.init();
  await store.set('config', { enabled: false, intervalSeconds: 30, retentionDays: 1 });

  const oldSample = { id: 'old', time: '2026-11-20T10:00:00.000Z', cpuPct: 10, analysis: { issues: [] } };
  const s1 = { id: 's1', time: '2026-11-28T10:00:00.000Z', cpuPct: 20, analysis: { issues: [{ key: 'cpu-load', severity: 'warning' }] } };
  const s2 = { id: 's2', time: '2026-11-28T10:00:30.000Z', cpuPct: 30, analysis: { issues: [] } };
  await store.saveSample(oldSample);
  await store.saveSample(s1);
  await store.saveSample(s2);

  assert.equal(await store.getSample('old'), null);
  assert.equal((await store.latest()).id, 's2');
  assert.equal((await store.getIssues()).length, 1);

  const p1 = await store.historyPage({ limit: 1 });
  assert.equal(p1.rows.length, 1);
  assert.equal(p1.hasMore, true);
  const p2 = await store.historyPage({ afterTime: p1.nextCursor.time, afterId: p1.nextCursor.id, limit: 5 });
  assert.equal(p2.rows.length, 1);
  assert.equal(p2.hasMore, false);
  assert.equal((await store.historyBounds()).count, 2);

  const q1 = await store.queueTrainingExport({ id: 'r1', exportId: 'e1' });
  const q2 = await store.queueTrainingExport({ id: 'r2', exportId: 'e2' });
  assert.equal(q1.ok, true);
  assert.equal(q2.ok, false);
  assert.equal(q2.reason, 'EXPORT_IN_PROGRESS');

  await store.shadowStatus('SHADOW', 'OK');
  assert.equal(pool.state.shadowStatus.code, 'OK');
  assert.equal(pool.state.shadowAttempts.length, 1);

  await store.set('worker', { status: 'stopped', heartbeat: 0 });
  await store.clear();
  assert.equal((await store.historyBounds()).count, 0);
  assert.equal(pool.state.shadowStatus, null);
});

test('transaction rollback and outage handling leave zero partial state', async () => {
  const failPool = createSyntheticPgPool({
    failOnSql: sql => sql.includes('INSERT INTO health_issues'),
  });
  const store = createPgStore({ pool: failPool });
  await store.init();
  await assert.rejects(
    () => store.saveSample({ id: 's-fail', time: '2026-11-28T10:00:00.000Z', analysis: { issues: [{ key: 'k1' }] } }),
    /PG_SIMULATED_FAILURE/,
  );
  assert.equal(await store.getSample('s-fail'), null);

  const outagePool = createSyntheticPgPool({
    failConnect: () => Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { code: 'ECONNREFUSED' }),
  });
  const outageStore = createPgStore({ pool: outagePool });
  await assert.rejects(() => outageStore.init(), /ECONNREFUSED/);

  const h1 = canonicalRecordHash('health_samples', { b: 2, a: 1 });
  const h2 = canonicalRecordHash('health_samples', { a: 1, b: 2 });
  assert.equal(h1, h2);
  assert.equal(MIGRATIONS.length, 2);
});
