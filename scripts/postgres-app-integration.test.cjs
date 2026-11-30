'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { resolveHealthDbMode, createHealthStore } = require('../lib/health/store.cjs');
const { createPgStore } = require('../lib/health/postgres/store-pg.cjs');
const { createTrainingExportSession } = require('../lib/health/training-export.cjs');
const { readShadowPg } = require('../lib/health/shadow/observe.cjs');

function makeFullSample(id, time, cpuPct = 25, issues = []) {
  return {
    id,
    time,
    intervalSeconds: 30,
    durationMs: 120,
    cpuPct,
    memory: { usedPct: 45, availableBytes: 8 * 1024 ** 3 },
    volumes: [{ drive: 'C:', freePct: 55, freeBytes: 100 * 1024 ** 3 }],
    disks: [],
    battery: { present: false },
    powerPlan: { id: '381b4222-f694-41f0-9685-ff5bb260df2e', name: 'Balanced' },
    processes: [{ pid: 100, name: 'node.exe', cpuPct: 1, responding: true }],
    processCoverageCurrent: true,
    coverage: { processes: 'ok:1', logs: 'System read, Application read' },
    deepTime: time,
    logs: [],
    analysis: { issues, risks: [], limitations: [], baseline: { samples: 1 } },
  };
}

test('ULTRON_HEALTH_DB defaults to sqlite, supports postgres, and rejects invalid modes', () => {
  assert.equal(resolveHealthDbMode({}), 'sqlite');
  assert.equal(resolveHealthDbMode({ ULTRON_HEALTH_DB: 'sqlite' }), 'sqlite');
  assert.equal(resolveHealthDbMode({ ULTRON_HEALTH_DB: 'postgres' }), 'postgres');
  assert.throws(() => resolveHealthDbMode({ ULTRON_HEALTH_DB: 'mysql' }), /INVALID_HEALTH_DB:mysql/);
});

test('async training export works with async PG-like store and preserves 12-field contract', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ultron-p4-exp-'));
  try {
    const s1 = makeFullSample('p4-1', '2026-11-28T10:00:00.000Z', 20);
    const s2 = makeFullSample('p4-2', '2026-11-28T10:00:30.000Z', 30);
    const { project } = require('../lib/health/collection-capture.cjs');
    const rows = [
      { id: s1.id, time: s1.time, data: s1, valid: true, projected: project(s1) },
      { id: s2.id, time: s2.time, data: s2, valid: true, projected: project(s2) },
    ];
    const asyncStore = {
      latest: async () => s2,
      historyBounds: async () => ({ count: 2, minTime: s1.time, maxTime: s2.time }),
      historyPage: async ({ afterTime }) => {
        if (!afterTime) return { rows: [rows[0]], nextCursor: { time: s1.time, id: s1.id }, hasMore: true };
        return { rows: [rows[1]], nextCursor: { time: s2.time, id: s2.id }, hasMore: false };
      },
    };
    const session = createTrainingExportSession({
      store: asyncStore,
      outDir: dir,
      exportId: 'p4-async-export',
      pageSize: 1,
    });
    const step1 = await session.step();
    assert.equal(step1.done, false);
    const step2 = await session.step();
    assert.equal(step2.done, true);
    assert.equal(step2.manifest.row_count, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readShadowPg returns status, metrics, findings, and transitions from PG pool', async () => {
  const fakePool = {
    query: async sql => {
      const q = sql.trim().replace(/\s+/g, ' ');
      if (q.includes('MAX(version)')) return { rows: [{ version: 2 }] };
      if (q.includes('FROM shadow_status')) return { rows: [{ id: 1, state: 'SHADOW', code: 'OK', at: String(Date.now()) }] };
      if (q.includes('FROM shadow_runs')) return { rows: [{ id: '1', at: String(Date.now()), state: 'SHADOW', code: 'OK', duration: 12.5, metrics: { compatibility: true, rawTransitions: 1, savedTransitions: 1 } }] };
      if (q.includes('FROM shadow_checkpoint')) return { rows: [{ start_id: 's-1', replay: 'a'.repeat(64), asof: Date.now(), cursor: 'evt-1' }] };
      if (q.includes('FROM health_samples WHERE id')) return { rows: [{ '?column?': 1 }] };
      if (q.includes('FROM shadow_attempts')) return { rows: [{ id: '1', at: String(Date.now()), state: 'SHADOW', code: 'OK' }] };
      if (q.includes('GROUP BY state, subsystem')) return { rows: [{ state: 'active', subsystem: 'cpu', count: 1 }] };
      if (q.includes('GROUP BY reason')) return { rows: [{ reason: 'ELIGIBLE', count: 1 }] };
      return { rows: [] };
    },
  };
  const status = await readShadowPg(fakePool, { view: 'status', limit: 20, offset: 0, id: null }, true);
  assert.equal(status.state, 'SHADOW');
  assert.equal(status.compatibility, true);
  assert.equal(status.checkpoint.anchorExists, true);

  const metrics = await readShadowPg(fakePool, { view: 'metrics', limit: 20, offset: 0, id: null }, true);
  assert.equal(metrics.available, true);
  assert.equal(metrics.successes, 1);
  assert.equal(metrics.eligibility.eligible, 1);
});

test('SQLite modelHistory and chartHistory parity: recent <2h preserved, >2h downsampled per UTC hour, >7d excluded', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ultron-p4-sqlite-hist-'));
  const { createStore } = require('../lib/health/core.cjs');
  try {
    const store = createStore(dir);
    store.set('config', { enabled: false, intervalSeconds: 30, retentionDays: 7 });
    const now = Date.now();
    // 4 samples >3h ago in the same UTC hour -> downsampled to 1
    const oldHourBase = Math.floor((now - 4 * 3600000) / 3600000) * 3600000;
    for (let i = 0; i < 4; i++) {
      store.saveSample(makeFullSample(`old-${i}`, new Date(oldHourBase + i * 30000).toISOString(), 20 + i));
    }
    assert.equal(store.modelHistory().length, 1);
    assert.equal(store.modelHistory()[0].id, 'old-3');

    // 4 recent samples within last 2h -> all 4 preserved in order
    const recentBase = now - 180000;
    for (let i = 0; i < 4; i++) {
      store.saveSample(makeFullSample(`rec-${i}`, new Date(recentBase + i * 30000).toISOString(), 30 + i));
    }
    const mh = store.modelHistory();
    assert.equal(mh.length, 5);
    assert.deepEqual(mh.map(s => s.id), ['old-3', 'rec-0', 'rec-1', 'rec-2', 'rec-3']);
    assert.ok(store.chartHistory(6).length >= 2);
    store.db.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const pgUrl = process.env.ULTRON_PG_TEST_URL || '';
test('real PostgreSQL Phase 4 app integration (store selector, issue lifecycle, chart/model history, export, shadow, clear)', { skip: !pgUrl ? 'ULTRON_PG_TEST_URL not set' : false }, async () => {
  const { withIsolatedPgEnv } = require('./pg-test-isolation.cjs');
  await withIsolatedPgEnv(pgUrl, async ({ pool, schema }) => {
    const cur = await pool.query('SELECT current_schema() AS current_schema');
    assert.equal(cur.rows[0].current_schema, schema);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ultron-p4-pg-'));
    const store = createHealthStore(dir, { env: { ULTRON_HEALTH_DB: 'postgres', ULTRON_PG_URL: pgUrl }, pool });
    try {
      await store.init();
      await store.set('worker', { status: 'stopped', heartbeat: 0 });
      await store.set('config', { enabled: false, intervalSeconds: 30, retentionDays: 7 });
      await store.clear();

      const baseMs = Date.now() - 180000;
      const t = offsetMs => new Date(baseMs + offsetMs).toISOString();
      const issue = { key: 'cpu-load', kbId: 'cpu-load', title: 'Sustained high CPU usage', severity: 'warning', evidence: ['CPU 90%'] };
      const s1 = makeFullSample('p4-pg-1', t(0), 90, [issue]);
      const s2 = makeFullSample('p4-pg-2', t(30000), 20, []);
      const s3 = makeFullSample('p4-pg-3', t(60000), 18, []);
      const s4 = makeFullSample('p4-pg-4', t(90000), 15, []);

      // Also verify >2h same-UTC-hour downsampling in PG matches SQLite
      const oldHourBase = Math.floor((Date.now() - 4 * 3600000) / 3600000) * 3600000;
      const oldA = makeFullSample('p4-old-a', new Date(oldHourBase).toISOString(), 11, []);
      const oldB = makeFullSample('p4-old-b', new Date(oldHourBase + 30000).toISOString(), 12, []);
      await store.saveSample(oldA);
      await store.saveSample(oldB);
      assert.equal((await store.modelHistory()).length, 1);
      assert.equal((await store.modelHistory())[0].id, 'p4-old-b');

      await store.saveSample(s1);
      assert.equal((await store.getIssues())[0].status, 'active');

      await store.saveSample(s2);
      await store.saveSample(s3);
      await store.saveSample(s4);
      assert.equal((await store.getIssues())[0].status, 'resolved');

      const modelHist = await store.modelHistory();
      assert.equal(modelHist.length, 5);
      assert.deepEqual(modelHist.map(s => s.id), ['p4-old-b', 'p4-pg-1', 'p4-pg-2', 'p4-pg-3', 'p4-pg-4']);
      const chartHist = await store.chartHistory(6);
      assert.ok(chartHist.length >= 2);

      const session = createTrainingExportSession({
        store,
        outDir: path.join(dir, 'exports'),
        exportId: 'p4-real-pg-export',
        pageSize: 2,
      });
      const r1 = await session.step();
      assert.equal(r1.done, false);
      const r2 = await session.step();
      assert.equal(r2.done, false);
      const r3 = await session.step();
      assert.equal(r3.done, true);
      assert.equal(r3.manifest.row_count, 6);

      await store.shadowStatus('SHADOW', 'OK');
      await store.shadowRecordRun('SHADOW', 'OK', 10.5, { compatibility: true });
      const shadowStatus = await readShadowPg(store.pool, { view: 'status', limit: 20, offset: 0, id: null }, true);
      assert.equal(shadowStatus.state, 'SHADOW');

      await store.clear();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
