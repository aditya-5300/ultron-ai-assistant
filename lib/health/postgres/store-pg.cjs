'use strict';
const { randomUUID } = require('node:crypto');
const { MIGRATIONS } = require('./schema.cjs');
const { KB, sensorAvailable } = require('../core.cjs');
const { project } = require('../collection-capture.cjs');

// Restricts PostgreSQL connections to this local machine and caps pool size and query timeouts
// so monitoring never leaks telemetry off-device or hangs the Node.js event loop.
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const isoTime = v => (v instanceof Date ? v.toISOString() : v ?? null);
const DEFAULT_POOL_LIMITS = Object.freeze({
  max: 8,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000,
  statement_timeout: 5000,
});

function assertLocalPgConfig(config = {}) {
  let host = config.host || '127.0.0.1';
  let port = Number(config.port || 5432);
  let database = config.database || 'ultron_health';
  let user = config.user || 'ultron_health';

  if (typeof config.connectionString === 'string' && config.connectionString.length > 0) {
    let parsed;
    try {
      parsed = new URL(config.connectionString);
    } catch {
      throw new Error('INVALID_PG_CONNECTION_STRING');
    }
    if (!['postgres:', 'postgresql:'].includes(parsed.protocol)) {
      throw new Error('INVALID_PG_PROTOCOL');
    }
    host = parsed.hostname;
    port = parsed.port ? Number(parsed.port) : 5432;
    database = parsed.pathname.replace(/^\//, '') || database;
    user = parsed.username || user;
  }

  if (!LOCAL_HOSTS.has(host)) {
    throw new Error(`REMOTE_PG_PROHIBITED: host "${host}" is not loopback`);
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('INVALID_PG_PORT');
  }
  if (!/^[A-Za-z0-9_]{1,63}$/.test(database) || !/^[A-Za-z0-9_]{1,63}$/.test(user)) {
    throw new Error('INVALID_PG_IDENTIFIER');
  }
  if (config.ssl && config.ssl !== false) {
    throw new Error('PG_SSL_LOCALHOST_ONLY');
  }

  const max = Math.max(1, Math.min(10, Math.trunc(Number(config.max || DEFAULT_POOL_LIMITS.max))));
  const connectionTimeoutMillis = Math.max(500, Math.min(10000, Math.trunc(Number(config.connectionTimeoutMillis || DEFAULT_POOL_LIMITS.connectionTimeoutMillis))));
  const statementTimeout = Math.max(500, Math.min(10000, Math.trunc(Number(config.statement_timeout || DEFAULT_POOL_LIMITS.statement_timeout))));

  return {
    ...(config.connectionString ? { connectionString: config.connectionString } : { host, port, database, user, password: config.password || '' }),
    ...(typeof config.options === 'string' && config.options ? { options: config.options } : {}),
    ssl: false,
    max,
    idleTimeoutMillis: DEFAULT_POOL_LIMITS.idleTimeoutMillis,
    connectionTimeoutMillis,
    statement_timeout: statementTimeout,
  };
}

function createPgPool(config = {}, pgLoader = () => require('pg')) {
  const safe = assertLocalPgConfig(config);
  const pg = pgLoader();
  const Pool = pg?.Pool;
  if (typeof Pool !== 'function') throw new Error('PG_DRIVER_UNAVAILABLE');
  return new Pool(safe);
}

async function withTransaction(pool, fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch {}
    throw error;
  } finally {
    client.release();
  }
}

async function runMigrations(pool, migrations = MIGRATIONS) {
  return withTransaction(pool, async client => {
    await client.query(migrations[0].statements[0]);
    const existing = await client.query('SELECT version, checksum FROM schema_migrations ORDER BY version ASC');
    const applied = new Map(existing.rows.map(r => [Number(r.version), r.checksum]));
    for (const m of migrations) {
      if (applied.has(m.version)) {
        if (applied.get(m.version) !== m.checksum) {
          throw new Error(`MIGRATION_CHECKSUM_MISMATCH:v${m.version}`);
        }
        continue;
      }
      for (const sql of m.statements) {
        await client.query(sql);
      }
      await client.query(
        'INSERT INTO schema_migrations (version, name, checksum) VALUES ($1, $2, $3)',
        [m.version, m.name, m.checksum],
      );
    }
    return migrations.map(m => m.version);
  });
}

function createPgStore({ pool = null, config = {}, pgLoader = () => require('pg') } = {}) {
  const ownedPool = !pool;
  const activePool = pool || createPgPool(config, pgLoader);

  async function init() {
    return runMigrations(activePool);
  }

  async function close() {
    if (ownedPool && typeof activePool.end === 'function') {
      await activePool.end();
    }
  }

  async function setting(key, fallback) {
    const res = await activePool.query('SELECT value FROM health_settings WHERE key = $1', [key]);
    return res.rows.length ? res.rows[0].value : fallback;
  }

  async function set(key, value) {
    await activePool.query(
      'INSERT INTO health_settings (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value',
      [key, JSON.stringify(value)],
    );
  }

  async function configState() {
    return { enabled: false, intervalSeconds: 30, retentionDays: 7, ...(await setting('config', {})) };
  }

  async function event(kind, detail) {
    await activePool.query(
      'INSERT INTO health_events (id, time, kind, detail) VALUES ($1, $2, $3, $4)',
      [randomUUID(), new Date().toISOString(), kind, String(detail).slice(0, 2000)],
    );
  }

  async function events(limit = 100) {
    const safe = Math.max(1, Math.min(500, Math.trunc(Number(limit) || 100)));
    const res = await activePool.query('SELECT id, time, kind, detail FROM health_events ORDER BY time DESC LIMIT $1', [safe]);
    return res.rows.map(r => ({ ...r, time: isoTime(r.time) }));
  }

  async function analyses(limit = 5) {
    const safe = Math.max(1, Math.min(30, Math.trunc(Number(limit) || 5)));
    const res = await activePool.query('SELECT id, time, text FROM health_analyses ORDER BY time DESC LIMIT $1', [safe]);
    return res.rows.map(r => ({ ...r, time: isoTime(r.time) }));
  }

  async function saveAnalysis(text) {
    await activePool.query(
      'INSERT INTO health_analyses (id, time, text) VALUES ($1, $2, $3)',
      [randomUUID(), new Date().toISOString(), String(text).slice(0, 20000)],
    );
  }

  async function getSample(id) {
    const res = await activePool.query('SELECT data FROM health_samples WHERE id = $1', [id]);
    return res.rows.length ? res.rows[0].data : null;
  }

  async function latest() {
    const res = await activePool.query('SELECT data FROM health_samples ORDER BY time DESC, id DESC LIMIT 1');
    return res.rows.length ? res.rows[0].data : null;
  }

  async function history(hours = 24, limit = 2000) {
    const safeHours = Math.max(1, Math.min(168, Number(hours) || 24));
    const safeLimit = Math.max(1, Math.min(2000, Math.trunc(Number(limit) || 2000)));
    const since = new Date(Date.now() - safeHours * 3600000).toISOString();
    const res = await activePool.query(
      'SELECT data FROM health_samples WHERE time >= $1 ORDER BY time DESC, id DESC LIMIT $2',
      [since, safeLimit],
    );
    return res.rows.map(r => r.data).reverse();
  }

  async function historyPage({ afterTime = null, afterId = null, asOfTime = null, limit = 500 } = {}) {
    const safeLimit = Math.max(1, Math.min(1000, Math.trunc(Number(limit) || 500)));
    const upper = typeof asOfTime === 'string' ? asOfTime : null;
    let res;
    if (afterTime === null) {
      res = upper
        ? await activePool.query('SELECT id, time, data FROM health_samples WHERE time <= $1 ORDER BY time ASC, id ASC LIMIT $2', [upper, safeLimit + 1])
        : await activePool.query('SELECT id, time, data FROM health_samples ORDER BY time ASC, id ASC LIMIT $1', [safeLimit + 1]);
    } else {
      res = upper
        ? await activePool.query('SELECT id, time, data FROM health_samples WHERE (time > $1 OR (time = $1 AND id > $2)) AND time <= $3 ORDER BY time ASC, id ASC LIMIT $4', [afterTime, String(afterId || ''), upper, safeLimit + 1])
        : await activePool.query('SELECT id, time, data FROM health_samples WHERE time > $1 OR (time = $1 AND id > $2) ORDER BY time ASC, id ASC LIMIT $3', [afterTime, String(afterId || ''), safeLimit + 1]);
    }
    const hasMore = res.rows.length > safeLimit;
    const pageRows = (hasMore ? res.rows.slice(0, safeLimit) : res.rows).map(r => {
      const time = isoTime(r.time);
      let projected = null;
      let valid = false;
      try {
        const sample = r.data;
        if (sample && sample.id === r.id && isoTime(sample.time) === time) {
          projected = project(sample);
          valid = true;
        }
      } catch {
        valid = false;
      }
      return valid
        ? { id: r.id, time, data: r.data, valid: true, projected }
        : { id: r.id, time, data: r.data, valid: false };
    });
    const last = pageRows.at(-1);
    return {
      rows: pageRows,
      nextCursor: last ? { time: last.time, id: last.id } : null,
      hasMore,
    };
  }

  async function modelHistory() {
    const sevenDaysAgo = new Date(Date.now() - 7 * 86400000).toISOString();
    const twoHoursAgo = new Date(Date.now() - 7200000).toISOString();
    const res = await activePool.query(
      `SELECT data FROM health_samples
       WHERE time >= $1
         AND (time >= $2 OR time IN (
           SELECT MAX(time) FROM health_samples WHERE time >= $1 GROUP BY date_trunc('hour', time AT TIME ZONE 'UTC')
         ))
       ORDER BY time ASC, id ASC`,
      [sevenDaysAgo, twoHoursAgo],
    );
    return res.rows.map(r => r.data);
  }

  async function chartHistory(hours = 6) {
    const safeHours = Math.max(1, Math.min(168, Number(hours) || 6));
    const since = new Date(Date.now() - safeHours * 3600000).toISOString();
    const bucketSeconds = Math.max(1, Math.ceil(safeHours * 3600 / 360));
    const res = await activePool.query(
      `SELECT data FROM health_samples
       WHERE time IN (
         SELECT MAX(time) FROM health_samples
         WHERE time >= $1
         GROUP BY FLOOR(EXTRACT(EPOCH FROM time) / $2)
       )
       ORDER BY time ASC, id ASC`,
      [since, bucketSeconds],
    );
    return res.rows.map(r => r.data);
  }

  async function historyBounds(asOfTime = null) {
    const upper = typeof asOfTime === 'string' ? asOfTime : null;
    const res = upper
      ? await activePool.query('SELECT COUNT(*)::int AS count, MIN(time) AS min_time, MAX(time) AS max_time FROM health_samples WHERE time <= $1', [upper])
      : await activePool.query('SELECT COUNT(*)::int AS count, MIN(time) AS min_time, MAX(time) AS max_time FROM health_samples');
    const row = res.rows[0] || {};
    return { count: Number(row.count || 0), minTime: isoTime(row.min_time), maxTime: isoTime(row.max_time) };
  }

  async function getIssues() {
    const res = await activePool.query('SELECT data FROM health_issues ORDER BY last_seen DESC');
    return res.rows.map(r => r.data);
  }

  async function queueTrainingExport(request) {
    return withTransaction(activePool, async client => {
      const curRes = await client.query('SELECT value FROM health_settings WHERE key = $1 FOR UPDATE', ['trainingExport']);
      const current = curRes.rows.length ? curRes.rows[0].value : null;
      if (current && (current.status === 'pending' || current.status === 'running')) {
        return { ok: false, reason: 'EXPORT_IN_PROGRESS' };
      }
      const next = { ...request, status: 'pending' };
      await client.query(
        'INSERT INTO health_settings (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value',
        ['trainingExport', JSON.stringify(next)],
      );
      return { ok: true, request: next };
    });
  }

  async function saveSample(sample) {
    const cfg = await configState();
    const cutoff = new Date(Date.parse(sample.time) - cfg.retentionDays * 86400000).toISOString();
    return withTransaction(activePool, async client => {
      await client.query(
        'INSERT INTO health_samples (id, time, data) VALUES ($1, $2, $3::jsonb) ON CONFLICT (id) DO UPDATE SET time = EXCLUDED.time, data = EXCLUDED.data',
        [sample.id, sample.time, JSON.stringify(sample)],
      );
      const prevIssuesRes = await client.query('SELECT data FROM health_issues ORDER BY last_seen DESC');
      const previous = prevIssuesRes.rows.map(r => r.data);
      const currentIssues = sample.analysis?.issues || [];
      for (const issue of currentIssues) {
        const before = previous.find(item => item.key === issue.key);
        const next = { ...issue, firstSeen: before?.firstSeen || sample.time, lastSeen: sample.time, status: 'active', missing: 0 };
        await client.query(
          'INSERT INTO health_issues (key, last_seen, data) VALUES ($1, $2, $3::jsonb) ON CONFLICT (key) DO UPDATE SET last_seen = EXCLUDED.last_seen, data = EXCLUDED.data',
          [issue.key, sample.time, JSON.stringify(next)],
        );
        if (!before || before.status === 'resolved' || before.severity !== issue.severity) {
          await client.query(
            'INSERT INTO health_events (id, time, kind, detail) VALUES ($1, $2, $3, $4)',
            [randomUUID(), new Date().toISOString(), 'detection', `${String(issue.severity || 'warning').toUpperCase()}: ${issue.title || issue.key}. ${(issue.evidence || []).join(' ')}`.slice(0, 2000)],
          );
        }
      }
      for (const before of previous.filter(item => item.status === 'active' && !currentIssues.some(issue => issue.key === item.key))) {
        const available = sensorAvailable(before, sample);
        if (!available) {
          before.unverified = true;
          before.missing = 0;
          before.lastRecoveryCheck = null;
          await client.query(
            'UPDATE health_issues SET data = $1::jsonb WHERE key = $2',
            [JSON.stringify(before), before.key],
          );
          continue;
        }
        before.unverified = false;
        const recoveryGap = Date.parse(sample.time) - Date.parse(before.lastRecoveryCheck || '');
        if (!Number.isFinite(recoveryGap) || recoveryGap <= 0 || recoveryGap > Math.max(120000, (sample.intervalSeconds || 30) * 2500)) {
          before.missing = 0;
        }
        before.missing = (before.missing || 0) + 1;
        before.lastRecoveryCheck = sample.time;
        if (before.missing >= 3) {
          before.status = 'resolved';
          before.resolvedAt = sample.time;
          await client.query(
            'INSERT INTO health_events (id, time, kind, detail) VALUES ($1, $2, $3, $4)',
            [randomUUID(), new Date().toISOString(), 'resolution', `Signal no longer observed across three polls: ${before.title || before.key}. This is not proof of permanent repair.`.slice(0, 2000)],
          );
        }
        await client.query(
          'UPDATE health_issues SET data = $1::jsonb WHERE key = $2',
          [JSON.stringify(before), before.key],
        );
      }
      const prevRiskRes = await client.query('SELECT value FROM health_settings WHERE key = $1', ['riskKeys']);
      const previousRisks = prevRiskRes.rows.length ? prevRiskRes.rows[0].value : [];
      const currentRisks = sample.analysis?.risks || [];
      for (const risk of currentRisks) {
        if (!previousRisks.includes(risk.key)) {
          await client.query(
            'INSERT INTO health_events (id, time, kind, detail) VALUES ($1, $2, $3, $4)',
            [randomUUID(), new Date().toISOString(), 'projection', `${risk.title}. ${risk.evidence}`.slice(0, 2000)],
          );
        }
      }
      await client.query(
        'INSERT INTO health_settings (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value',
        ['riskKeys', JSON.stringify(currentRisks.map(risk => risk.key))],
      );
      await client.query('DELETE FROM health_samples WHERE time < $1', [cutoff]);
      await client.query('DELETE FROM health_samples WHERE id NOT IN (SELECT id FROM health_samples ORDER BY time DESC, id DESC LIMIT 20160)');
      await client.query('DELETE FROM health_events WHERE time < $1 OR id NOT IN (SELECT id FROM health_events ORDER BY time DESC LIMIT 2000)', [cutoff]);
      await client.query('DELETE FROM health_analyses WHERE time < $1 OR id NOT IN (SELECT id FROM health_analyses ORDER BY time DESC LIMIT 30)', [cutoff]);
      await client.query('DELETE FROM health_issues WHERE key NOT IN (SELECT key FROM health_issues ORDER BY last_seen DESC LIMIT 200)');
    });
  }

  async function shadowRecordRun(state, code, duration, metrics) {
    return activePool.query(
      'INSERT INTO shadow_runs (at, state, code, duration, metrics) VALUES ($1, $2, $3, $4, $5::jsonb)',
      [Date.now(), state, code, Number(duration) || 0, JSON.stringify(metrics || {})],
    );
  }

  async function shadowStatus(state, code) {
    const now = Date.now();
    return withTransaction(activePool, async client => {
      await client.query(
        'INSERT INTO shadow_status (id, state, code, at) VALUES (1, $1, $2, $3) ON CONFLICT (id) DO UPDATE SET state = EXCLUDED.state, code = EXCLUDED.code, at = EXCLUDED.at',
        [state, code, now],
      );
      await client.query('INSERT INTO shadow_attempts (at, state, code) VALUES ($1, $2, $3)', [now, state, code]);
    });
  }

  async function shadowCheckpoint() {
    const res = await activePool.query('SELECT * FROM shadow_checkpoint WHERE id = 1');
    return res.rows[0] || null;
  }

  async function clear() {
    const worker = await setting('worker', {});
    const cfg = await configState();
    if (cfg.enabled || (worker.status !== 'stopped' && Date.now() - (worker.heartbeat || 0) < 45000)) {
      throw new Error('Stop the collector and wait for it to exit before clearing history.');
    }
    return withTransaction(activePool, async client => {
      await client.query('DELETE FROM health_samples');
      await client.query('DELETE FROM health_events');
      await client.query('DELETE FROM health_issues');
      await client.query('DELETE FROM health_analyses');
      await client.query("DELETE FROM health_settings WHERE key NOT IN ('config', 'worker')");
      await client.query('DELETE FROM shadow_findings');
      await client.query('DELETE FROM shadow_transitions');
      await client.query('DELETE FROM shadow_consumed');
      await client.query('DELETE FROM shadow_status');
      await client.query('DELETE FROM shadow_attempts');
      await client.query('DELETE FROM shadow_runs');
      await client.query('DELETE FROM shadow_eligibility');
      await client.query('DELETE FROM shadow_rebase_guard');
    });
  }

  return {
    KB,
    pool: activePool,
    init,
    close,
    setting,
    set,
    config: configState,
    event,
    events,
    analyses,
    saveAnalysis,
    getSample,
    latest,
    history,
    historyPage,
    historyBounds,
    modelHistory,
    chartHistory,
    getIssues,
    queueTrainingExport,
    saveSample,
    shadowStatus,
    shadowRecordRun,
    shadowCheckpoint,
    clear,
  };
}

module.exports = {
  LOCAL_HOSTS,
  assertLocalPgConfig,
  createPgPool,
  runMigrations,
  createPgStore,
};
