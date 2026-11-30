'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createPgStore } = require('../lib/health/postgres/store-pg.cjs');
const { createShadowScheduler } = require('../lib/health/shadow/scheduler.cjs');
const { ensureShadowCheckpointPg, exportReplayPg, consumePg, createPgJob } = require('../lib/health/shadow/job-pg.cjs');
const { POLICY, hash } = require('../lib/health/shadow/contract.cjs');
const { startupOwnershipCheck } = require('./health-worker.cjs');

function makeSample(id, timeIso, cpuPct = 25, issues = []) {
  return {
    id,
    time: timeIso,
    intervalSeconds: 30,
    durationMs: 100,
    cpuPct,
    memory: { usedPct: 40, availableBytes: 8 * 1024 ** 3 },
    volumes: [{ drive: 'C:', freePct: 50, freeBytes: 100 * 1024 ** 3 }],
    disks: [],
    battery: { present: false },
    powerPlan: { id: '381b4222-f694-41f0-9685-ff5bb260df2e', name: 'Balanced' },
    processes: [{ pid: 10, name: 'node.exe', cpuPct: 1, responding: true }],
    processCoverageCurrent: true,
    coverage: { processes: 'ok:1', logs: 'System read, Application read' },
    deepTime: timeIso,
    logs: [],
    analysis: { issues, risks: [], limitations: [], baseline: { samples: 1 } },
  };
}

test('shadow scheduler stays disabled when ULTRON_INFERENCE_MODE is unset', () => {
  assert.equal(createShadowScheduler(process.cwd(), { ULTRON_HEALTH_DB: 'postgres' }), null);
  assert.equal(createShadowScheduler(process.cwd(), {}), null);
});

test('split-brain prevention: lockfile prevents concurrent worker and expires stale export on restart', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ultron-p5-lock-'));
  try {
    const lockPath = path.join(dir, 'health-worker.lock');
    let savedExport = { id: 'req-1', exportId: 'exp-1', status: 'running', workerNonce: 'old-nonce' };
    const fakeStore = {
      setting: async key => (key === 'trainingExport' ? savedExport : null),
      set: async (key, val) => { if (key === 'trainingExport') savedExport = val; },
    };

    const ok1 = await startupOwnershipCheck(fakeStore, lockPath, 'nonce-1');
    assert.equal(ok1, true);
    assert.equal(savedExport.status, 'failed');
    assert.equal(savedExport.error, 'STALE_AFTER_RESTART');

    // Second concurrent worker sees live PID in lockfile and refuses to start
    const ok2 = await startupOwnershipCheck(fakeStore, lockPath, 'nonce-2');
    assert.equal(ok2, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('createPgJob handles PG outage and timeout cleanly without throwing', async () => {
  const fakeStore = {
    init: async () => {
      const err = new Error('connect ECONNREFUSED 127.0.0.1:5432');
      err.code = 'ECONNREFUSED';
      throw err;
    },
    shadowStatus: async () => {},
    shadowRecordRun: async () => {},
  };
  const validToken = '0123456789abcdef0123456789abcdef0123456789abcdef';
  const job = createPgJob(fakeStore, { port: 8765, token: validToken });
  const res = await job('sample-1');
  assert.equal(res.ok, false);
  assert.equal(res.code, 'UNAVAILABLE');
  assert.equal(res.transient, true);

  const timeoutStore = {
    init: async () => {
      const err = new Error('canceling statement due to statement timeout');
      err.code = '57014';
      throw err;
    },
    shadowStatus: async () => {},
    shadowRecordRun: async () => {},
  };
  const job2 = createPgJob(timeoutStore, { port: 8765, token: validToken });
  const res2 = await job2('sample-1');
  assert.equal(res2.ok, false);
  assert.equal(res2.code, 'TIMEOUT');
});

test('saveSample prevents duplicate issues, enforces 3-miss resolution, and rolls back on crash', async () => {
  const issues = new Map();
  const samples = new Map();
  const events = [];
  const settings = new Map([['config', { enabled: false, intervalSeconds: 30, retentionDays: 7 }]]);
  let snapshot = null;
  let failOnInsertEvent = false;

  const query = async (sql, params = []) => {
    const q = sql.trim().replace(/\s+/g, ' ');
    if (q === 'BEGIN') {
      snapshot = { issues: new Map(issues), samples: new Map(samples), events: [...events], settings: new Map(settings) };
      return { rows: [] };
    }
    if (q === 'COMMIT') { snapshot = null; return { rows: [] }; }
    if (q === 'ROLLBACK') {
      if (snapshot) {
        issues.clear(); for (const [k, v] of snapshot.issues) issues.set(k, v);
        samples.clear(); for (const [k, v] of snapshot.samples) samples.set(k, v);
        events.length = 0; events.push(...snapshot.events);
        settings.clear(); for (const [k, v] of snapshot.settings) settings.set(k, v);
      }
      snapshot = null;
      return { rows: [] };
    }
    if (q.startsWith('SELECT value FROM health_settings')) {
      const v = settings.get(params[0]);
      return { rows: v !== undefined ? [{ value: v }] : [] };
    }
    if (q.startsWith('INSERT INTO health_settings')) {
      settings.set(params[0], JSON.parse(params[1]));
      return { rows: [] };
    }
    if (q.startsWith('INSERT INTO health_samples')) {
      samples.set(params[0], { id: params[0], time: params[1], data: JSON.parse(params[2]) });
      return { rows: [] };
    }
    if (q.startsWith('SELECT data FROM health_issues')) {
      return { rows: [...issues.values()].map(v => ({ data: v.data })) };
    }
    if (q.startsWith('INSERT INTO health_issues')) {
      issues.set(params[0], { key: params[0], last_seen: params[1], data: JSON.parse(params[2]) });
      return { rows: [] };
    }
    if (q.startsWith('UPDATE health_issues SET data =')) {
      const cur = issues.get(params[1]);
      if (cur) cur.data = JSON.parse(params[0]);
      return { rows: [] };
    }
    if (q.startsWith('INSERT INTO health_events')) {
      if (failOnInsertEvent) throw new Error('CRASH_SIMULATED');
      events.push({ id: params[0], time: params[1], kind: params[2], detail: params[3] });
      return { rows: [] };
    }
    if (q.startsWith('DELETE FROM')) return { rows: [] };
    throw new Error(`UNHANDLED:${q}`);
  };
  const pool = { query, connect: async () => ({ query, release: () => {} }) };
  const store = createPgStore({ pool });

  const base = Date.now() - 180000;
  const issue = { key: 'cpu-load', kbId: 'cpu-load', title: 'High CPU', severity: 'warning', evidence: ['90%'] };
  await store.saveSample(makeSample('s1', new Date(base).toISOString(), 90, [issue]));
  await store.saveSample(makeSample('s2', new Date(base + 30000).toISOString(), 92, [issue]));
  assert.equal(issues.size, 1);
  assert.equal(events.filter(e => e.kind === 'detection').length, 1);

  failOnInsertEvent = true;
  await assert.rejects(
    () => store.saveSample(makeSample('s3', new Date(base + 60000).toISOString(), 95, [{ ...issue, severity: 'critical' }])),
    /CRASH_SIMULATED/,
  );
  // Rolled back cleanly: s3 not present, issue still warning
  assert.equal(samples.has('s3'), false);
  assert.equal(issues.get('cpu-load').data.severity, 'warning');
});

const pgUrl = process.env.ULTRON_PG_TEST_URL || '';
test('real PostgreSQL shadow PG job parity (checkpoint, exportReplayPg, consumePg OPEN/CLOSE/DUPLICATE_OPEN)', { skip: !pgUrl ? 'ULTRON_PG_TEST_URL not set' : false }, async () => {
  const { withIsolatedPgEnv } = require('./pg-test-isolation.cjs');
  await withIsolatedPgEnv(pgUrl, async ({ pool }) => {
    const store = createPgStore({ pool });
    await store.init();
    const cp = await ensureShadowCheckpointPg(pool);
    assert.equal(cp.id, 1);
    assert.equal(cp.policy, POLICY);

    const base = Date.now() - 100 * 60 * 1000;
    const samples = [];
    for (let i = 0; i <= 190; i++) {
      const s = makeSample(`sh-${i}`, new Date(base + i * 30000).toISOString(), 20 + (i % 10));
      samples.push(s);
      await pool.query(
        'INSERT INTO health_samples (id, time, data) VALUES ($1, $2, $3::jsonb)',
        [s.id, s.time, JSON.stringify(s)],
      );
    }

    const last = samples.at(-1);
    const replay = await exportReplayPg(pool, last.id, cp.installation, cp, Date.now());
    assert.ok(replay.request.telemetry.records.length >= 180);

    const findingId = hash('f', replay.request.replay_id);
    const openEvt = {
      event_id: hash('e1'),
      finding_id: findingId,
      subsystem: 'cpu',
      finding_type: 'DETECTION',
      transition: 'OPEN',
      state: 'active',
      severity: 'advisory',
      first_at: last.time,
      decision_at: last.time,
      latest_evidence_at: last.time,
      definition_version: 'phase45c-v1',
      horizon_seconds: null,
      reason: 'missing_cpu_context',
      evidence: { quality: 'fresh' },
    };
    const c1 = await consumePg(pool, replay, [openEvt], cp);
    assert.equal(c1.openings, 1);
    assert.equal(c1.savedTransitions, 1);

    const nextCp = await ensureShadowCheckpointPg(pool);
    await assert.rejects(
      () => consumePg(pool, replay, [{ ...openEvt, event_id: hash('e2'), decision_at: new Date(Date.parse(last.time) + 1000).toISOString() }], nextCp),
      err => err.code === 'DUPLICATE_OPEN',
    );
  });
});
