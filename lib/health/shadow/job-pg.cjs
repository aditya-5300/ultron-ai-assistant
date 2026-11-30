'use strict';
const { randomUUID } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { validEntry } = require('../process-coverage.cjs');
const { createClient } = require('./client.cjs');
const { VERSION, POLICY, FINGERPRINTS, SCOPE, LIMITS, ShadowError, utcMillis, hash, bounded, verifyResponse } = require('./contract.cjs');
const { openingEligibility } = require('./eligibility.cjs');

const ANCHOR_MS = 90 * 60 * 1000;
const MIN_HISTORY_MS = ANCHOR_MS;
const MAX_GAP_MS = 10 * 60 * 1000;
const MISSING = Object.freeze({ value: null, observation_time: null, availability: 'unavailable', quality: 'missing' });
const idPattern = /^[A-Za-z0-9_-]{1,100}$/;
const cadence = new Set([15, 30, 60, 120, 300]);
const powerPlans = new Map([
  ['381b4222-f694-41f0-9685-ff5bb260df2e', 'balanced'],
  ['8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c', 'performance'],
  ['a1841308-3541-4fab-bc81-f71556f20b4a', 'saver'],
]);
const NON_RETRY = new Set(['INVALID_CONFIG', 'INCOMPATIBLE_DB']);
const REJECTED = new Set([
  'INVALID_TELEMETRY', 'STALE_TRIGGER', 'STALE_RESPONSE', 'CONTRACT_REJECTED', 'INVALID_RESPONSE',
  'CONFLICTING_HISTORY', 'CONFLICTING_EVENT', 'DUPLICATE_OPEN', 'INSUFFICIENT_HISTORY', 'INCOMPATIBLE', 'AUTH_REJECTED',
]);

const isoTime = v => (v instanceof Date ? v.toISOString() : v ?? null);

function reading(value, observed, acquired, maximum) {
  if (!bounded(value, 0, maximum) || !Number.isFinite(observed) || observed > acquired || acquired - observed >= 660000) {
    return MISSING;
  }
  return {
    value,
    observation_time: new Date(observed).toISOString(),
    availability: 'available',
    quality: observed === acquired ? 'fresh' : 'cached',
  };
}

function diskReading(value, observed, acquired, original) {
  const result = reading(value, observed, acquired, 100);
  return result === MISSING ? result : { ...result, observation_time: original };
}

async function ensureShadowCheckpointPg(pool) {
  await pool.query(
    'INSERT INTO shadow_checkpoint (id, installation, start_id, replay, asof, cursor, policy) VALUES (1, $1, NULL, NULL, NULL, NULL, $2) ON CONFLICT (id) DO NOTHING',
    [randomUUID(), POLICY],
  );
  const res = await pool.query('SELECT * FROM shadow_checkpoint WHERE id = 1');
  return res.rows[0] || null;
}

async function exportReplayPg(pool, sampleId, installation, checkpoint, now = Date.now()) {
  const anchorRes = await pool.query('SELECT id, time FROM health_samples WHERE id = $1', [sampleId]);
  const anchorRow = anchorRes.rows[0];
  const anchorTime = anchorRow ? isoTime(anchorRow.time) : null;
  const end = utcMillis(anchorTime);
  if (!anchorRow || !Number.isFinite(end) || end > now + 2000) throw new ShadowError('INVALID_TELEMETRY');
  if (checkpoint && checkpoint.asof !== null && end < Number(checkpoint.asof)) throw new ShadowError('STALE_TRIGGER');

  const cutoff = new Date(end - LIMITS.max_history_seconds * 1000).toISOString();
  const histRes = await pool.query(
    'SELECT id, time, data FROM health_samples WHERE time >= $1 AND time <= $2 ORDER BY time DESC, id DESC LIMIT $3',
    [cutoff, anchorTime, LIMITS.max_records + 1],
  );
  const history = histRes.rows.reverse().map(r => ({ id: r.id, time: isoTime(r.time), data: r.data }));
  if (history.at(-1)?.id !== sampleId) throw new ShadowError('INVALID_TELEMETRY');

  let segment = 0;
  const decoded = [];
  let previous = -Infinity;
  const ids = new Set();
  for (const row of history) {
    const time = utcMillis(row.time);
    const sample = typeof row.data === 'string' ? JSON.parse(row.data) : row.data;
    if (
      !Number.isFinite(time) || new Date(time).toISOString() !== row.time || time <= previous ||
      !idPattern.test(row.id) || ids.has(row.id) || !sample || isoTime(sample.time) !== row.time || sample.id !== row.id ||
      !cadence.has(sample.intervalSeconds)
    ) {
      throw new ShadowError('INVALID_TELEMETRY');
    }
    if (time - previous > MAX_GAP_MS) segment = decoded.length;
    decoded.push({ sample, time, id: row.id });
    ids.add(row.id);
    previous = time;
  }

  const candidates = decoded.slice(segment);
  let start = checkpoint ? candidates.findIndex(item => item.id === checkpoint.start_id) : -1;
  if (start < 0 || candidates.length - start > LIMITS.max_records || end - candidates[start].time > LIMITS.max_history_seconds * 1000) {
    start = candidates.findLastIndex(item => item.time <= end - ANCHOR_MS);
  }
  if (start < 0 || end - candidates[start].time < MIN_HISTORY_MS) throw new ShadowError('INSUFFICIENT_HISTORY');
  const chosen = candidates.slice(start);
  if (chosen.length > LIMITS.max_records) throw new ShadowError('INSUFFICIENT_HISTORY');

  const startId = chosen[0].id;
  const replayId = hash(installation, startId, POLICY);
  const records = chosen.map(({ sample, time, id }, index) => {
    const volume = Array.isArray(sample.volumes) ? sample.volumes.find(item => typeof item?.drive === 'string' && item.drive.toUpperCase() === 'C:') : null;
    const validProcesses = typeof sample.coverage?.processes === 'string' && sample.coverage.processes.startsWith('ok:') &&
      !Object.hasOwn(sample.coverage, 'windows') && Array.isArray(sample.processes) &&
      sample.processes.length <= 24 && sample.processes.every(entry => validEntry(entry)) &&
      (Object.hasOwn(sample, 'processCoverageCurrent') ? sample.processCoverageCurrent === true : sample.processes.length > 0);
    const count = validProcesses ? sample.processes.filter(item => item?.responding === false).length : null;
    const deepTime = typeof sample.deepTime === 'string' ? sample.deepTime.replace(/(\.\d{6})\d(?=Z$|\+00:00$)/, '$1') : null;
    const deep = utcMillis(deepTime);
    if (volume && Number.isFinite(deep) && deep > time) throw new ShadowError('INVALID_TELEMETRY');
    return {
      telemetry_schema_version: VERSION,
      source: 'ultron',
      source_version: 'node-shadow-v1',
      sample_id: id,
      sample_time: sample.time,
      nominal_interval_seconds: sample.intervalSeconds,
      elapsed_seconds: index ? (time - chosen[index - 1].time) / 1000 : null,
      collection_duration_seconds: bounded(sample.durationMs, 0, 120000) ? sample.durationMs / 1000 : 0,
      ac_online: typeof sample.battery?.acOnline === 'boolean' ? sample.battery.acOnline : null,
      power_plan: powerPlans.get(typeof sample.powerPlan?.id === 'string' ? sample.powerPlan.id.toLowerCase() : null) || 'unknown',
      metrics: {
        cpu_usage_pct: reading(sample.cpuPct, time, time, 100),
        memory_usage_pct: reading(sample.memory?.usedPct, time, time, 100),
        disk_free_pct: diskReading(volume?.freePct, deep, time, deepTime),
        selected_process_nonresponding_count: reading(count, time, time, 24),
      },
    };
  });

  const request = {
    api_version: VERSION,
    feature_schema_version: VERSION,
    feature_fingerprints: FINGERPRINTS,
    request_id: randomUUID(),
    replay_id: replayId,
    mode: 'bounded_replay',
    scope: SCOPE,
    telemetry: {
      telemetry_schema_version: VERSION,
      window_start: records[0].sample_time,
      window_end: anchorTime,
      as_of: anchorTime,
      records,
    },
  };
  if (Buffer.byteLength(JSON.stringify(request)) > LIMITS.max_body_bytes) throw new ShadowError('INSUFFICIENT_HISTORY');
  return { request, startId, end };
}

async function consumePg(pool, replay, findings, expected, runMetricsFn = null) {
  const prepared = findings.map(finding => ({
    finding,
    time: utcMillis(finding.decision_at),
    serialized: JSON.stringify(finding),
    digest: hash(JSON.stringify(Object.entries(finding).sort().map(([key, value]) =>
      [key, key === 'evidence' ? Object.entries(value).sort() : value]))),
  }));

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const cpRes = await client.query('SELECT * FROM shadow_checkpoint WHERE id = 1 FOR UPDATE');
    const current = cpRes.rows[0];
    if (
      !current || current.policy !== POLICY || current.replay !== expected.replay ||
      (current.asof === null ? null : Number(current.asof)) !== (expected.asof === null ? null : Number(expected.asof)) ||
      current.cursor !== expected.cursor || current.installation !== expected.installation ||
      (current.asof !== null && replay.end < Number(current.asof))
    ) {
      throw new ShadowError('STALE_RESPONSE');
    }

    const lastSampleId = replay.request.telemetry.records.at(-1).sample_id;
    const sampleCheck = await client.query('SELECT id FROM health_samples WHERE id = ANY($1::text[])', [[replay.startId, lastSampleId]]);
    const foundIds = new Set(sampleCheck.rows.map(r => r.id));
    if (!foundIds.has(replay.startId) || !foundIds.has(lastSampleId)) {
      throw new ShadowError('STALE_RESPONSE');
    }

    const namespace = replay.request.replay_id;
    const rotated = current.replay !== null && current.replay !== namespace;
    const cutoff = rotated ? replay.end : (current.asof === null ? null : Number(current.asof));
    const now = Date.now();

    if (rotated) {
      await client.query(
        `INSERT INTO shadow_rebase_guard (subsystem, last_at)
         SELECT subsystem, last_at FROM shadow_findings WHERE replay = $1 AND state = 'active'
         ON CONFLICT (subsystem) DO UPDATE SET last_at = GREATEST(shadow_rebase_guard.last_at, EXCLUDED.last_at)`,
        [current.replay],
      );
      await client.query("UPDATE shadow_findings SET state = 'superseded', updated_at = $1 WHERE replay = $2 AND state = 'active'", [now, current.replay]);
      await client.query('DELETE FROM shadow_consumed WHERE replay = $1', [current.replay]);
    }

    let cursor = rotated ? null : current.cursor;
    let openings = 0, newEvents = 0, repeated = 0, eligible = 0, savedTransitions = 0;
    const expectedRepeats = rotated ? 0 : Number((await client.query('SELECT count(*)::int AS count FROM shadow_consumed WHERE replay = $1', [namespace])).rows[0].count);

    for (const { finding, time, serialized, digest } of prepared) {
      const priorRes = await client.query('SELECT digest FROM shadow_consumed WHERE id = $1', [finding.event_id]);
      if (priorRes.rows.length) {
        if (priorRes.rows[0].digest !== digest) throw new ShadowError('CONFLICTING_EVENT');
        repeated++;
        continue;
      }
      if (!rotated && cutoff !== null && time <= cutoff) throw new ShadowError('CONFLICTING_HISTORY');
      await client.query('INSERT INTO shadow_consumed (id, replay, at, digest) VALUES ($1, $2, $3, $4)', [finding.event_id, namespace, time, digest]);
      cursor = finding.event_id;

      const existingRes = await client.query('SELECT * FROM shadow_findings WHERE id = $1', [finding.finding_id]);
      const existing = existingRes.rows[0] || null;
      if (finding.transition !== 'INSUFFICIENT_EVIDENCE') {
        if (finding.transition === 'OPEN') {
          if (existing) throw new ShadowError('DUPLICATE_OPEN');
          const guardRes = await client.query('SELECT 1 FROM shadow_rebase_guard WHERE subsystem = $1', [finding.subsystem]);
          const reason = openingEligibility(finding.transition, current.asof, rotated, time, guardRes.rows.length > 0);
          await client.query(
            'INSERT INTO shadow_eligibility (finding, event, replay, at, policy, reason) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING',
            [finding.finding_id, finding.event_id, namespace, time, POLICY, reason],
          );
          if (reason === 'ELIGIBLE') eligible++;
          if (!rotated) openings++;
        } else if (!existing && cutoff !== null) {
          continue;
        } else if (!existing || existing.state !== 'active') {
          throw new ShadowError('CONFLICTING_EVENT');
        }

        await client.query(
          `INSERT INTO shadow_findings (id, replay, subsystem, state, last_at, created_at, updated_at, origin, policy, data)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)
           ON CONFLICT (id) DO UPDATE SET state = EXCLUDED.state, last_at = EXCLUDED.last_at, updated_at = EXCLUDED.updated_at, data = EXCLUDED.data`,
          [finding.finding_id, namespace, finding.subsystem, finding.state, time, existing ? Number(existing.created_at) : now, now, 'python-shadow', POLICY, serialized],
        );

        if (finding.transition === 'CLOSE' && finding.reason === 'fresh_recovery' && finding.evidence?.quality === 'fresh') {
          await client.query('DELETE FROM shadow_rebase_guard WHERE subsystem = $1 AND last_at < $2', [finding.subsystem, time]);
        }
      }

      await client.query(
        'INSERT INTO shadow_transitions (id, replay, finding, at, data) VALUES ($1, $2, $3, $4, $5::jsonb)',
        [finding.event_id, namespace, finding.finding_id, time, serialized],
      );
      savedTransitions++;
      if (!rotated) newEvents++;
    }

    if (repeated !== expectedRepeats) throw new ShadowError('CONFLICTING_HISTORY');
    if (current.start_id !== replay.startId || current.replay !== namespace || Number(current.asof) !== replay.end || current.cursor !== cursor) {
      await client.query('UPDATE shadow_checkpoint SET start_id = $1, replay = $2, asof = $3, cursor = $4 WHERE id = 1', [replay.startId, namespace, replay.end, cursor]);
    }

    const old = now - 7 * 86400000;
    await client.query('DELETE FROM shadow_transitions WHERE replay <> $1 AND at < $2', [namespace, old]);
    await client.query('DELETE FROM shadow_findings WHERE replay <> $1 AND updated_at < $2', [namespace, old]);
    await client.query('DELETE FROM shadow_eligibility WHERE replay <> $1 AND at < $2', [namespace, old]);
    await client.query(
      'INSERT INTO shadow_status (id, state, code, at) VALUES (1, $1, $2, $3) ON CONFLICT (id) DO UPDATE SET state = EXCLUDED.state, code = EXCLUDED.code, at = EXCLUDED.at',
      ['SHADOW', rotated ? 'REPLAY_REBASED' : 'OK', now],
    );
    await client.query('INSERT INTO shadow_attempts (at, state, code) VALUES ($1, $2, $3)', [now, 'SHADOW', rotated ? 'REPLAY_REBASED' : 'OK']);

    const counts = {
      openings, newEvents, rotated, rawTransitions: findings.length, repeated, savedTransitions,
      hypotheticalInterruptions: eligible,
    };
    if (typeof runMetricsFn === 'function') {
      const runInfo = runMetricsFn(counts);
      if (runInfo) {
        await client.query(
          'INSERT INTO shadow_runs (at, state, code, duration, metrics) VALUES ($1, $2, $3, $4, $5::jsonb)',
          [now, runInfo.state, runInfo.code, runInfo.duration, JSON.stringify(runInfo.metrics || {})],
        );
      }
    }

    await client.query('COMMIT');
    return counts;
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch {}
    throw error;
  } finally {
    client.release();
  }
}

function createPgJob(store, config, admission = null) {
  const client = createClient(config);
  return async (sampleId, scheduler) => {
    const timing = {};
    const attempt = performance.now();
    let compatibility = null, rawTransitions = null, validated = null;
    try {
      await store.init();
      const saved = await ensureShadowCheckpointPg(store.pool);
      const started = performance.now();
      const replay = await exportReplayPg(store.pool, sampleId, saved.installation, saved);
      timing.exportMs = performance.now() - started;
      const body = JSON.stringify(replay.request);
      timing.encodeMs = performance.now() - started - timing.exportMs;
      const sent = performance.now();
      const output = await client.infer(body, () => { compatibility = true; });
      timing.httpMs = performance.now() - sent;
      rawTransitions = Array.isArray(output?.findings) ? output.findings.length : null;
      const validating = performance.now();
      const findings = verifyResponse(output, replay.request);
      validated = findings.length;
      timing.validateMs = performance.now() - validating;
      if (admission) timing.admissionMs = await admission.wait();
      const persisting = performance.now();
      const counts = await consumePg(store.pool, replay, findings, saved, result => ({
        state: 'SHADOW',
        code: result.rotated ? 'REPLAY_REBASED' : 'OK',
        duration: performance.now() - attempt,
        metrics: {
          ...result,
          timing: { ...timing, persistMs: performance.now() - persisting },
          compatibility,
          validated,
          rows: replay.request.telemetry.records.length,
          start: Date.parse(replay.request.telemetry.window_start),
          scheduler,
        },
      }));
      timing.persistMs = performance.now() - persisting;
      return { ok: true, ...counts, timing, rows: replay.request.telemetry.records.length };
    } catch (error) {
      const code = error instanceof ShadowError ? error.code :
        error?.code === '57014' ? 'TIMEOUT' :
        error?.code === 'ECONNREFUSED' ? 'UNAVAILABLE' : 'INTERNAL_ERROR';
      const state = code === 'INCOMPATIBLE' || NON_RETRY.has(code) ? 'INCOMPATIBLE' :
        ['UNAVAILABLE', 'TIMEOUT', 'AUTH_REJECTED'].includes(code) ? 'UNAVAILABLE' : 'DEGRADED';
      let recorded = false;
      if (!admission || admission.idle()) {
        try {
          await store.shadowStatus(state, code);
          await store.shadowRecordRun(state, code, performance.now() - attempt, {
            compatibility: code === 'INCOMPATIBLE' ? false : compatibility,
            rawTransitions,
            validated,
            timing,
            scheduler,
          });
          recorded = true;
        } catch {}
      }
      return { ok: false, code, recorded, transient: !REJECTED.has(code) && !NON_RETRY.has(code) };
    }
  };
}

module.exports = {
  ensureShadowCheckpointPg,
  exportReplayPg,
  consumePg,
  createPgJob,
};
