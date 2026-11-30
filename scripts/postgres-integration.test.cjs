'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createPgStore } = require('../lib/health/postgres/store-pg.cjs');
const { withIsolatedPgEnv } = require('./pg-test-isolation.cjs');

const pgUrl = process.env.ULTRON_PG_TEST_URL || '';

test('real local PostgreSQL integration (migrations, indexes, CRUD, JSONB, TIMESTAMPTZ, retention, pagination, concurrency, shadow, rollback, outage)', { skip: !pgUrl ? 'ULTRON_PG_TEST_URL not set' : false }, async () => {
  await withIsolatedPgEnv(pgUrl, async ({ pool, schema }) => {
    const cur = await pool.query('SELECT current_schema() AS current_schema');
    assert.equal(cur.rows[0].current_schema, schema);
    const store = createPgStore({ pool });
    const v1 = await store.init();
    const v2 = await store.init();
    assert.deepEqual(v1, [1, 2]);
    assert.deepEqual(v2, [1, 2]);

    const idxRes = await store.pool.query('SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() ORDER BY indexname');
    const indexes = new Set(idxRes.rows.map(r => r.indexname));
    for (const reqIdx of ['idx_health_samples_time_id', 'idx_health_events_time', 'idx_health_issues_last_seen', 'idx_shadow_findings_replay']) {
      assert.ok(indexes.has(reqIdx), `missing index ${reqIdx}`);
    }

    await store.set('worker', { status: 'stopped', heartbeat: 0 });
    await store.set('config', { enabled: false, intervalSeconds: 30, retentionDays: 1 });
    await store.clear();

    const oldSample = { id: 'pg-old', time: '2026-11-20T10:00:00.000Z', cpuPct: 10, analysis: { issues: [] } };
    const s1 = { id: 'pg-1', time: '2026-11-28T10:00:00.123Z', cpuPct: 22.5, analysis: { issues: [{ key: 'cpu-load', severity: 'warning' }] } };
    const s2 = { id: 'pg-2', time: '2026-11-28T10:00:30.456Z', cpuPct: 31.0, analysis: { issues: [] } };
    await store.saveSample(oldSample);
    await store.saveSample(s1);
    await store.saveSample(s2);

    assert.equal(await store.getSample('pg-old'), null);
    assert.equal((await store.latest()).id, 'pg-2');
    assert.equal((await store.getIssues()).length, 1);

    const p1 = await store.historyPage({ limit: 1 });
    assert.equal(p1.rows.length, 1);
    assert.equal(p1.rows[0].time, '2026-11-28T10:00:00.123Z');
    const p2 = await store.historyPage({ afterTime: p1.nextCursor.time, afterId: p1.nextCursor.id, limit: 5 });
    assert.equal(p2.rows.length, 1);
    assert.equal(p2.hasMore, false);
    assert.equal((await store.historyBounds()).count, 2);

    const [q1, q2] = await Promise.all([
      store.queueTrainingExport({ id: 'pg-req-1', exportId: 'pg-exp-1' }),
      store.queueTrainingExport({ id: 'pg-req-2', exportId: 'pg-exp-2' }),
    ]);
    assert.equal([q1.ok, q2.ok].filter(Boolean).length, 1);

    await store.shadowStatus('SHADOW', 'OK');
    assert.equal(await store.shadowCheckpoint(), null);

    await assert.rejects(
      () => store.pool.query('BEGIN').then(() => store.pool.query("INSERT INTO health_samples (id, time, data) VALUES ('pg-tx-fail', '2026-11-28T10:01:00.000Z', '{}'::jsonb)")).then(() => store.pool.query('SELECT * FROM nonexistent_table')),
    );
    try { await store.pool.query('ROLLBACK'); } catch {}
    assert.equal(await store.getSample('pg-tx-fail'), null);

    await store.clear();
    assert.equal((await store.historyBounds()).count, 0);
  });

  const badStore = createPgStore({ config: { host: '127.0.0.1', port: 54399, database: 'ultron_health_dev', user: 'ultron_health', password: 'x', connectionTimeoutMillis: 500 } });
  try {
    await assert.rejects(() => badStore.init(), /ECONNREFUSED|timeout/i);
  } finally {
    await badStore.close();
  }
});
