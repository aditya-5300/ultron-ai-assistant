'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createStore } = require('../lib/health/core.cjs');
const { createPgStore } = require('../lib/health/postgres/store-pg.cjs');
const {
  analyzeSampleWindow,
  compareStabilityReports,
  saveStabilityReport,
  runStabilityCheck,
} = require('./check-pg-stability.cjs');

function makeTempRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ultron-stability-'));
  fs.mkdirSync(path.join(dir, '.ultron'), { recursive: true });
  return dir;
}

function createInMemoryPgRetentionPool() {
  const samples = new Map();
  const settings = new Map();
  const migrations = new Map();
  async function query(sql, params = []) {
    const q = sql.trim().replace(/\s+/g, ' ');
    if (q === 'BEGIN' || q === 'COMMIT' || q === 'ROLLBACK' || q.startsWith('CREATE TABLE') || q.startsWith('CREATE INDEX')) {
      return { rows: [] };
    }
    if (q.startsWith('SELECT version, checksum FROM schema_migrations')) {
      return { rows: [...migrations.values()].sort((a, b) => a.version - b.version) };
    }
    if (q.startsWith('INSERT INTO schema_migrations')) {
      migrations.set(params[0], { version: params[0], name: params[1], checksum: params[2] });
      return { rows: [] };
    }
    if (q.startsWith('SELECT value FROM health_settings WHERE key = $1')) {
      const row = settings.get(params[0]);
      return { rows: row ? [{ value: row }] : [] };
    }
    if (q.startsWith('INSERT INTO health_settings')) {
      settings.set(params[0], JSON.parse(params[1]));
      return { rows: [] };
    }
    if (q.startsWith('SELECT data FROM health_issues')) {
      return { rows: [] };
    }
    if (q.startsWith('INSERT INTO health_samples')) {
      samples.set(params[0], { id: params[0], time: String(params[1]), data: JSON.parse(params[2]) });
      return { rows: [] };
    }
    if (q.startsWith('SELECT data FROM health_samples WHERE id = $1')) {
      const row = samples.get(params[0]);
      return { rows: row ? [{ data: row.data }] : [] };
    }
    if (q.startsWith('DELETE FROM health_samples WHERE time < $1')) {
      const cutoffMs = Date.parse(params[0]);
      for (const [id, row] of samples.entries()) {
        if (Date.parse(row.time) < cutoffMs) samples.delete(id);
      }
      return { rows: [] };
    }
    if (q.startsWith('DELETE FROM health_samples WHERE id NOT IN')) {
      const keep = [...samples.values()]
        .sort((a, b) => Date.parse(b.time) - Date.parse(a.time) || b.id.localeCompare(a.id))
        .slice(0, 20160)
        .map(r => r.id);
      const keepSet = new Set(keep);
      for (const id of samples.keys()) {
        if (!keepSet.has(id)) samples.delete(id);
      }
      return { rows: [] };
    }
    return { rows: [] };
  }
  return {
    query,
    connect: async () => ({ query, release: () => {} }),
  };
}

test('isolated 7-day retention pruning removes >7d records and preserves <=7d records without touching production', async () => {
  const dir = makeTempRoot();
  try {
    // 1. Isolated SQLite 7-day prune (triggered automatically on saveSample)
    const store = createStore(dir);
    const now = Date.now();
    const oldIso = new Date(now - 9 * 86400000).toISOString();
    const freshIso = new Date(now - 2 * 86400000).toISOString();
    const currentIso = new Date(now).toISOString();
    store.saveSample({ id: 'old-1', time: oldIso, cpuPct: 10, memory: { usedPct: 30 }, disks: [], volumes: [], processes: [], logs: [], analysis: { issues: [], risks: [], limitations: [] } });
    store.saveSample({ id: 'fresh-1', time: freshIso, cpuPct: 20, memory: { usedPct: 40 }, disks: [], volumes: [], processes: [], logs: [], analysis: { issues: [], risks: [], limitations: [] } });
    store.saveSample({ id: 'current-1', time: currentIso, cpuPct: 25, memory: { usedPct: 45 }, disks: [], volumes: [], processes: [], logs: [], analysis: { issues: [], risks: [], limitations: [] } });
    assert.equal(store.getSample('old-1'), null);
    assert.ok(store.getSample('fresh-1'));
    assert.ok(store.getSample('current-1'));

    // 2. Isolated in-memory PG 7-day prune (triggered automatically on saveSample)
    const pool = createInMemoryPgRetentionPool();
    const pgStore = createPgStore({ pool });
    await pgStore.init();
    await pgStore.saveSample({ id: 'pg-old-1', time: oldIso, cpuPct: 10, memory: { usedPct: 30 }, disks: [], volumes: [], processes: [], logs: [], analysis: { issues: [], risks: [], limitations: [] } });
    await pgStore.saveSample({ id: 'pg-fresh-1', time: freshIso, cpuPct: 20, memory: { usedPct: 40 }, disks: [], volumes: [], processes: [], logs: [], analysis: { issues: [], risks: [], limitations: [] } });
    await pgStore.saveSample({ id: 'pg-current-1', time: currentIso, cpuPct: 25, memory: { usedPct: 45 }, disks: [], volumes: [], processes: [], logs: [], analysis: { issues: [], risks: [], limitations: [] } });
    assert.equal(await pgStore.getSample('pg-old-1'), null);
    assert.ok(await pgStore.getSample('pg-fresh-1'));
    assert.ok(await pgStore.getSample('pg-current-1'));
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
  }
});

test('flags missing PG, secret redaction, API failure, and zero samples', async () => {
  const dir = makeTempRoot();
  try {
    const res = await runStabilityCheck({
      root: dir,
      save: true,
      deps: {
        readPgConfig: () => ({ dbMode: 'postgres', pgUrl: 'postgresql://ultron_health:TOP_SECRET_PW@127.0.0.1:59999/ultron_health' }),
        createPgClient: () => ({
          connect: async () => { throw new Error('connect failed postgresql://ultron_health:TOP_SECRET_PW@127.0.0.1:59999/ultron_health'); },
          query: async () => ({ rows: [] }),
          end: async () => {},
        }),
        postMonitorState: async () => { throw new Error('ECONNREFUSED postgresql://ultron_health:TOP_SECRET_PW@127.0.0.1:5432/db'); },
        getProcessMemoryMB: () => ({ nextTotalMB: 100, workerMB: 50, postgresTotalMB: 80 }),
      },
    });
    assert.equal(res.report.ok, false);
    assert.ok(res.report.flags.includes('PG_UNAVAILABLE'));
    assert.ok(res.report.flags.includes('API_UNREACHABLE'));
    assert.ok(res.report.flags.includes('ZERO_SAMPLES'));
    assert.ok(res.report.flags.includes('STALE_HEARTBEAT'));
    const rawSaved = fs.readFileSync(res.savedPath, 'utf8');
    assert.equal(rawSaved.includes('TOP_SECRET_PW'), false);
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
  }
});

test('flags stale worker, clock irregularities, counter resets, API/PG mismatch, deadlocks, connection & memory growth', () => {
  const nowMs = Date.parse('2026-11-30T00:00:00.000Z');
  const win = analyzeSampleWindow([
    { id: '1', time: '2026-11-29T23:59:30.000Z' },
    { id: '2', time: '2026-11-29T23:59:00.000Z' }, // backward clock jump
    { id: '3', time: '2026-11-30T00:05:00.000Z' }, // future timestamp
  ], nowMs);
  assert.ok(win.nonMonotonic >= 2);

  const baseline = {
    ts: '2026-11-29T23:00:00.000Z',
    samples: { count: 100 },
    collectorErrorsSince: 0,
    pg: { deadlocks: 0, numbackends: 3, dbSizeMB: 35 },
    processMemoryMB: { workerMB: 60 },
  };
  const current = {
    ts: '2026-11-30T00:00:00.000Z',
    pg: { available: true, deadlocks: 1, numbackends: 12, dbSizeMB: 160 },
    worker: { status: 'stopped', heartbeatFresh: false, collectorAlive: false },
    samples: { count: 50, freshness: 'stale', nonMonotonic: win.nonMonotonic, duplicateIdCount: 1 },
    api: { reachable: true, totalSamples: 49 },
    collectorErrorsSince: 2,
    processMemoryMB: { workerMB: 250 },
  };

  const cmp = compareStabilityReports(current, baseline);
  assert.equal(cmp.ok, false);
  for (const expectedFlag of [
    'STALE_HEARTBEAT',
    'WORKER_NOT_RUNNING',
    'MISSING_SAMPLES',
    'CLOCK_IRREGULARITY',
    'DUPLICATE_SAMPLE_IDS',
    'DEADLOCKS_DETECTED',
    'API_PG_COUNT_MISMATCH',
    'COUNTER_RESET',
    'NEW_COLLECTOR_ERRORS',
    'UNEXPECTED_CONNECTION_GROWTH',
    'SUSTAINED_DB_GROWTH',
    'SUSTAINED_WORKER_MEMORY_GROWTH',
  ]) {
    assert.ok(cmp.flags.includes(expectedFlag), `missing flag ${expectedFlag}`);
  }
});

test('saveStabilityReport enforces bounded retention under .ultron/stability/', () => {
  const dir = makeTempRoot();
  try {
    const stabilityDir = path.join(dir, '.ultron', 'stability');
    for (let i = 0; i < 6; i++) {
      saveStabilityReport(stabilityDir, { ts: `2026-11-30T00:00:0${i}.000Z`, ok: true }, { maxFiles: 3 });
    }
    const files = fs.readdirSync(stabilityDir).filter(f => f.endsWith('.json'));
    assert.equal(files.length, 3);
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
  }
});
