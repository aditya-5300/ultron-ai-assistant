'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
const { MIGRATIONS, canonicalRecordHash } = require('./schema.cjs');
const { createPgPool, runMigrations, assertLocalPgConfig } = require('./store-pg.cjs');

// Safely copies historical health and shadow tables from local SQLite into PostgreSQL.
// Uses idempotent inserts and SHA-256 record hashes so re-runs never duplicate or corrupt history.
const CORE_TABLES = Object.freeze(['samples', 'settings', 'events', 'issues', 'analyses']);
const SHADOW_V1_TABLES = Object.freeze([
  'shadow_status',
  'shadow_attempts',
  'shadow_checkpoint',
  'shadow_findings',
  'shadow_consumed',
  'shadow_transitions',
]);
const SHADOW_V2_TABLES = Object.freeze([
  'shadow_runs',
  'shadow_eligibility',
  'shadow_rebase_guard',
]);
const ALL_PG_TABLES = Object.freeze([
  'health_samples',
  'health_settings',
  'health_events',
  'health_issues',
  'health_analyses',
  ...SHADOW_V1_TABLES,
  ...SHADOW_V2_TABLES,
]);

function toUtcIso(value, context) {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw new Error(`CORRUPT_TIMESTAMP:${context}`);
    return value.toISOString();
  }
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`CORRUPT_TIMESTAMP:${context}`);
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) {
    throw new Error(`CORRUPT_TIMESTAMP:${context}`);
  }
  return new Date(ms).toISOString();
}

function parseJson(raw, context) {
  if (typeof raw !== 'string') throw new Error(`CORRUPT_JSON:${context}`);
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(`CORRUPT_JSON:${context}`);
  }
}

function toFiniteInt(value, context) {
  const num = typeof value === 'string' ? Number(value) : value;
  if (typeof num !== 'number' || !Number.isFinite(num) || !Number.isSafeInteger(num)) {
    throw new Error(`CORRUPT_INTEGER:${context}`);
  }
  return num;
}

function toFiniteNum(value, context, nullable = false) {
  if (value === null || value === undefined) {
    if (nullable) return null;
    throw new Error(`CORRUPT_NUMBER:${context}`);
  }
  const num = Number(value);
  if (!Number.isFinite(num)) throw new Error(`CORRUPT_NUMBER:${context}`);
  return num;
}

function assertNonEmptyString(value, context) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`CORRUPT_STRING:${context}`);
  }
  return value;
}

function assertUniqueKey(seen, key, context) {
  if (seen.has(key)) throw new Error(`DUPLICATE_ID:${context}:${key}`);
  seen.add(key);
}

function digestRowHashes(hashes) {
  return createHash('sha256').update(hashes.join('\n'), 'utf8').digest('hex');
}

function readSqliteSnapshot(sourcePath) {
  if (typeof sourcePath !== 'string' || !sourcePath.trim()) {
    throw new Error('MISSING_SOURCE_PATH');
  }
  const resolved = path.resolve(sourcePath);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    throw new Error(`SOURCE_NOT_FOUND:${resolved}`);
  }

  const db = new DatabaseSync(resolved, { readOnly: true });
  try {
    db.exec('BEGIN');
    try {
      const tableRows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
      const tables = new Set(tableRows.map(r => r.name));
      for (const req of CORE_TABLES) {
        if (!tables.has(req)) throw new Error(`MISSING_SOURCE_TABLE:${req}`);
      }
      const userVersion = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0);

      const snapshot = {
        sourcePath: resolved,
        userVersion,
        tablesPresent: [...tables].sort(),
        records: {
          health_samples: [],
          health_settings: [],
          health_events: [],
          health_issues: [],
          health_analyses: [],
          shadow_status: [],
          shadow_attempts: [],
          shadow_checkpoint: [],
          shadow_findings: [],
          shadow_consumed: [],
          shadow_transitions: [],
          shadow_runs: [],
          shadow_eligibility: [],
          shadow_rebase_guard: [],
        },
      };

      const seenSamples = new Set();
      for (const r of db.prepare('SELECT id, time, data FROM samples ORDER BY time ASC, id ASC').all()) {
        const id = assertNonEmptyString(r.id, 'samples.id');
        assertUniqueKey(seenSamples, id, 'samples');
        const time = toUtcIso(r.time, `samples.${id}`);
        const data = parseJson(r.data, `samples.${id}`);
        if (!data || typeof data !== 'object' || Array.isArray(data)) {
          throw new Error(`CORRUPT_SOURCE_RECORD:samples:${id}`);
        }
        if (data.id !== undefined && data.id !== id) {
          throw new Error(`CORRUPT_SOURCE_RECORD:samples:${id}:id_mismatch`);
        }
        if (data.time !== undefined && toUtcIso(data.time, `samples.${id}.data.time`) !== time) {
          throw new Error(`CORRUPT_SOURCE_RECORD:samples:${id}:time_mismatch`);
        }
        snapshot.records.health_samples.push({ id, time, data });
      }

      const seenSettings = new Set();
      for (const r of db.prepare('SELECT key, value FROM settings ORDER BY key ASC').all()) {
        const key = assertNonEmptyString(r.key, 'settings.key');
        assertUniqueKey(seenSettings, key, 'settings');
        const value = parseJson(r.value, `settings.${key}`);
        snapshot.records.health_settings.push({ key, value });
      }

      const seenEvents = new Set();
      for (const r of db.prepare('SELECT id, time, kind, detail FROM events ORDER BY time ASC, id ASC').all()) {
        const id = assertNonEmptyString(r.id, 'events.id');
        assertUniqueKey(seenEvents, id, 'events');
        const time = toUtcIso(r.time, `events.${id}`);
        if (typeof r.kind !== 'string' || typeof r.detail !== 'string') {
          throw new Error(`CORRUPT_SOURCE_RECORD:events:${id}`);
        }
        snapshot.records.health_events.push({ id, time, kind: r.kind, detail: r.detail });
      }

      const seenIssues = new Set();
      for (const r of db.prepare('SELECT key, data FROM issues ORDER BY key ASC').all()) {
        const key = assertNonEmptyString(r.key, 'issues.key');
        assertUniqueKey(seenIssues, key, 'issues');
        const data = parseJson(r.data, `issues.${key}`);
        if (!data || typeof data !== 'object' || Array.isArray(data)) {
          throw new Error(`CORRUPT_SOURCE_RECORD:issues:${key}`);
        }
        const lastSeen = toUtcIso(data.lastSeen || data.firstSeen, `issues.${key}.lastSeen`);
        snapshot.records.health_issues.push({ key, last_seen: lastSeen, data });
      }

      const seenAnalyses = new Set();
      for (const r of db.prepare('SELECT id, time, text FROM analyses ORDER BY time ASC, id ASC').all()) {
        const id = assertNonEmptyString(r.id, 'analyses.id');
        assertUniqueKey(seenAnalyses, id, 'analyses');
        const time = toUtcIso(r.time, `analyses.${id}`);
        if (typeof r.text !== 'string') {
          throw new Error(`CORRUPT_SOURCE_RECORD:analyses:${id}`);
        }
        snapshot.records.health_analyses.push({ id, time, text: r.text });
      }

      if (tables.has('shadow_status')) {
        for (const r of db.prepare('SELECT id, state, code, at FROM shadow_status ORDER BY id ASC').all()) {
          snapshot.records.shadow_status.push({
            id: toFiniteInt(r.id, 'shadow_status.id'),
            state: assertNonEmptyString(r.state, 'shadow_status.state'),
            code: assertNonEmptyString(r.code, 'shadow_status.code'),
            at: toFiniteInt(r.at, 'shadow_status.at'),
          });
        }
      }

      if (tables.has('shadow_attempts')) {
        for (const r of db.prepare('SELECT id, at, state, code FROM shadow_attempts ORDER BY id ASC').all()) {
          snapshot.records.shadow_attempts.push({
            id: toFiniteInt(r.id, 'shadow_attempts.id'),
            at: toFiniteInt(r.at, 'shadow_attempts.at'),
            state: assertNonEmptyString(r.state, 'shadow_attempts.state'),
            code: assertNonEmptyString(r.code, 'shadow_attempts.code'),
          });
        }
      }

      if (tables.has('shadow_checkpoint')) {
        for (const r of db.prepare('SELECT id, installation, start_id, replay, asof, cursor, policy FROM shadow_checkpoint ORDER BY id ASC').all()) {
          snapshot.records.shadow_checkpoint.push({
            id: toFiniteInt(r.id, 'shadow_checkpoint.id'),
            installation: assertNonEmptyString(r.installation, 'shadow_checkpoint.installation'),
            start_id: r.start_id ?? null,
            replay: r.replay ?? null,
            asof: toFiniteNum(r.asof, 'shadow_checkpoint.asof', true),
            cursor: r.cursor ?? null,
            policy: assertNonEmptyString(r.policy, 'shadow_checkpoint.policy'),
          });
        }
      }

      if (tables.has('shadow_findings')) {
        const seen = new Set();
        for (const r of db.prepare('SELECT id, replay, subsystem, state, last_at, created_at, updated_at, origin, policy, data FROM shadow_findings ORDER BY id ASC').all()) {
          const id = assertNonEmptyString(r.id, 'shadow_findings.id');
          assertUniqueKey(seen, id, 'shadow_findings');
          snapshot.records.shadow_findings.push({
            id,
            replay: assertNonEmptyString(r.replay, `shadow_findings.${id}.replay`),
            subsystem: assertNonEmptyString(r.subsystem, `shadow_findings.${id}.subsystem`),
            state: assertNonEmptyString(r.state, `shadow_findings.${id}.state`),
            last_at: toFiniteNum(r.last_at, `shadow_findings.${id}.last_at`),
            created_at: toFiniteInt(r.created_at, `shadow_findings.${id}.created_at`),
            updated_at: toFiniteInt(r.updated_at, `shadow_findings.${id}.updated_at`),
            origin: assertNonEmptyString(r.origin, `shadow_findings.${id}.origin`),
            policy: assertNonEmptyString(r.policy, `shadow_findings.${id}.policy`),
            data: parseJson(r.data, `shadow_findings.${id}.data`),
          });
        }
      }

      if (tables.has('shadow_consumed')) {
        const seen = new Set();
        for (const r of db.prepare('SELECT id, replay, at, digest FROM shadow_consumed ORDER BY id ASC').all()) {
          const id = assertNonEmptyString(r.id, 'shadow_consumed.id');
          assertUniqueKey(seen, id, 'shadow_consumed');
          snapshot.records.shadow_consumed.push({
            id,
            replay: assertNonEmptyString(r.replay, `shadow_consumed.${id}.replay`),
            at: toFiniteNum(r.at, `shadow_consumed.${id}.at`),
            digest: assertNonEmptyString(r.digest, `shadow_consumed.${id}.digest`),
          });
        }
      }

      if (tables.has('shadow_transitions')) {
        const seen = new Set();
        for (const r of db.prepare('SELECT id, replay, finding, at, data FROM shadow_transitions ORDER BY id ASC').all()) {
          const id = assertNonEmptyString(r.id, 'shadow_transitions.id');
          assertUniqueKey(seen, id, 'shadow_transitions');
          snapshot.records.shadow_transitions.push({
            id,
            replay: assertNonEmptyString(r.replay, `shadow_transitions.${id}.replay`),
            finding: assertNonEmptyString(r.finding, `shadow_transitions.${id}.finding`),
            at: toFiniteNum(r.at, `shadow_transitions.${id}.at`),
            data: parseJson(r.data, `shadow_transitions.${id}.data`),
          });
        }
      }

      if (tables.has('shadow_runs')) {
        for (const r of db.prepare('SELECT id, at, state, code, duration, metrics FROM shadow_runs ORDER BY id ASC').all()) {
          snapshot.records.shadow_runs.push({
            id: toFiniteInt(r.id, 'shadow_runs.id'),
            at: toFiniteInt(r.at, 'shadow_runs.at'),
            state: assertNonEmptyString(r.state, 'shadow_runs.state'),
            code: assertNonEmptyString(r.code, 'shadow_runs.code'),
            duration: toFiniteNum(r.duration, 'shadow_runs.duration'),
            metrics: parseJson(r.metrics, `shadow_runs.${r.id}.metrics`),
          });
        }
      }

      if (tables.has('shadow_eligibility')) {
        const seen = new Set();
        for (const r of db.prepare('SELECT finding, event, replay, at, policy, reason FROM shadow_eligibility ORDER BY finding ASC').all()) {
          const finding = assertNonEmptyString(r.finding, 'shadow_eligibility.finding');
          assertUniqueKey(seen, finding, 'shadow_eligibility');
          snapshot.records.shadow_eligibility.push({
            finding,
            event: assertNonEmptyString(r.event, `shadow_eligibility.${finding}.event`),
            replay: assertNonEmptyString(r.replay, `shadow_eligibility.${finding}.replay`),
            at: toFiniteNum(r.at, `shadow_eligibility.${finding}.at`),
            policy: assertNonEmptyString(r.policy, `shadow_eligibility.${finding}.policy`),
            reason: assertNonEmptyString(r.reason, `shadow_eligibility.${finding}.reason`),
          });
        }
      }

      if (tables.has('shadow_rebase_guard')) {
        const seen = new Set();
        for (const r of db.prepare('SELECT subsystem, last_at FROM shadow_rebase_guard ORDER BY subsystem ASC').all()) {
          const subsystem = assertNonEmptyString(r.subsystem, 'shadow_rebase_guard.subsystem');
          assertUniqueKey(seen, subsystem, 'shadow_rebase_guard');
          snapshot.records.shadow_rebase_guard.push({
            subsystem,
            last_at: toFiniteNum(r.last_at, `shadow_rebase_guard.${subsystem}.last_at`),
          });
        }
      }

      db.exec('COMMIT');
      return snapshot;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  } finally {
    db.close();
  }
}

function summarizeSnapshot(snapshot) {
  const counts = {};
  const digests = {};
  for (const table of ALL_PG_TABLES) {
    const rows = snapshot.records[table];
    counts[table] = rows.length;
    digests[table] = digestRowHashes(rows.map(r => canonicalRecordHash(table, r)));
  }
  return { counts, digests };
}

function normalizePgRow(table, row) {
  switch (table) {
    case 'health_samples':
      return { id: row.id, time: toUtcIso(row.time, 'pg.health_samples.time'), data: row.data };
    case 'health_settings':
      return { key: row.key, value: row.value };
    case 'health_events':
      return { id: row.id, time: toUtcIso(row.time, 'pg.health_events.time'), kind: row.kind, detail: row.detail };
    case 'health_issues':
      return { key: row.key, last_seen: toUtcIso(row.last_seen, 'pg.health_issues.last_seen'), data: row.data };
    case 'health_analyses':
      return { id: row.id, time: toUtcIso(row.time, 'pg.health_analyses.time'), text: row.text };
    case 'shadow_status':
      return { id: Number(row.id), state: row.state, code: row.code, at: Number(row.at) };
    case 'shadow_attempts':
      return { id: Number(row.id), at: Number(row.at), state: row.state, code: row.code };
    case 'shadow_checkpoint':
      return {
        id: Number(row.id),
        installation: row.installation,
        start_id: row.start_id ?? null,
        replay: row.replay ?? null,
        asof: row.asof === null || row.asof === undefined ? null : Number(row.asof),
        cursor: row.cursor ?? null,
        policy: row.policy,
      };
    case 'shadow_findings':
      return {
        id: row.id,
        replay: row.replay,
        subsystem: row.subsystem,
        state: row.state,
        last_at: Number(row.last_at),
        created_at: Number(row.created_at),
        updated_at: Number(row.updated_at),
        origin: row.origin,
        policy: row.policy,
        data: row.data,
      };
    case 'shadow_consumed':
      return { id: row.id, replay: row.replay, at: Number(row.at), digest: row.digest };
    case 'shadow_transitions':
      return { id: row.id, replay: row.replay, finding: row.finding, at: Number(row.at), data: row.data };
    case 'shadow_runs':
      return { id: Number(row.id), at: Number(row.at), state: row.state, code: row.code, duration: Number(row.duration), metrics: row.metrics };
    case 'shadow_eligibility':
      return { finding: row.finding, event: row.event, replay: row.replay, at: Number(row.at), policy: row.policy, reason: row.reason };
    case 'shadow_rebase_guard':
      return { subsystem: row.subsystem, last_at: Number(row.last_at) };
    default:
      throw new Error(`UNKNOWN_TABLE:${table}`);
  }
}

const PG_SELECT_SQL = {
  health_samples: 'SELECT id, time, data FROM health_samples ORDER BY time ASC, id ASC',
  health_settings: 'SELECT key, value FROM health_settings ORDER BY key ASC',
  health_events: 'SELECT id, time, kind, detail FROM health_events ORDER BY time ASC, id ASC',
  health_issues: 'SELECT key, last_seen, data FROM health_issues ORDER BY key ASC',
  health_analyses: 'SELECT id, time, text FROM health_analyses ORDER BY time ASC, id ASC',
  shadow_status: 'SELECT id, state, code, at FROM shadow_status ORDER BY id ASC',
  shadow_attempts: 'SELECT id, at, state, code FROM shadow_attempts ORDER BY id ASC',
  shadow_checkpoint: 'SELECT id, installation, start_id, replay, asof, cursor, policy FROM shadow_checkpoint ORDER BY id ASC',
  shadow_findings: 'SELECT id, replay, subsystem, state, last_at, created_at, updated_at, origin, policy, data FROM shadow_findings ORDER BY id ASC',
  shadow_consumed: 'SELECT id, replay, at, digest FROM shadow_consumed ORDER BY id ASC',
  shadow_transitions: 'SELECT id, replay, finding, at, data FROM shadow_transitions ORDER BY id ASC',
  shadow_runs: 'SELECT id, at, state, code, duration, metrics FROM shadow_runs ORDER BY id ASC',
  shadow_eligibility: 'SELECT finding, event, replay, at, policy, reason FROM shadow_eligibility ORDER BY finding ASC',
  shadow_rebase_guard: 'SELECT subsystem, last_at FROM shadow_rebase_guard ORDER BY subsystem ASC',
};

async function getTargetCounts(client) {
  const counts = {};
  for (const table of ALL_PG_TABLES) {
    const res = await client.query(`SELECT COUNT(*)::int AS count FROM ${table}`);
    counts[table] = Number(res.rows[0]?.count || 0);
  }
  return counts;
}

async function insertSnapshotIntoClient(client, snapshot) {
  const r = snapshot.records;
  for (const s of r.health_samples) {
    await client.query(
      'INSERT INTO health_samples (id, time, data) VALUES ($1, $2, $3::jsonb) ON CONFLICT (id) DO UPDATE SET time = EXCLUDED.time, data = EXCLUDED.data',
      [s.id, s.time, JSON.stringify(s.data)],
    );
  }
  for (const s of r.health_settings) {
    await client.query(
      'INSERT INTO health_settings (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value',
      [s.key, JSON.stringify(s.value)],
    );
  }
  for (const e of r.health_events) {
    await client.query(
      'INSERT INTO health_events (id, time, kind, detail) VALUES ($1, $2, $3, $4) ON CONFLICT (id) DO UPDATE SET time = EXCLUDED.time, kind = EXCLUDED.kind, detail = EXCLUDED.detail',
      [e.id, e.time, e.kind, e.detail],
    );
  }
  for (const i of r.health_issues) {
    await client.query(
      'INSERT INTO health_issues (key, last_seen, data) VALUES ($1, $2, $3::jsonb) ON CONFLICT (key) DO UPDATE SET last_seen = EXCLUDED.last_seen, data = EXCLUDED.data',
      [i.key, i.last_seen, JSON.stringify(i.data)],
    );
  }
  for (const a of r.health_analyses) {
    await client.query(
      'INSERT INTO health_analyses (id, time, text) VALUES ($1, $2, $3) ON CONFLICT (id) DO UPDATE SET time = EXCLUDED.time, text = EXCLUDED.text',
      [a.id, a.time, a.text],
    );
  }
  for (const st of r.shadow_status) {
    await client.query(
      'INSERT INTO shadow_status (id, state, code, at) VALUES ($1, $2, $3, $4) ON CONFLICT (id) DO UPDATE SET state = EXCLUDED.state, code = EXCLUDED.code, at = EXCLUDED.at',
      [st.id, st.state, st.code, st.at],
    );
  }
  for (const at of r.shadow_attempts) {
    await client.query(
      'INSERT INTO shadow_attempts (id, at, state, code) VALUES ($1, $2, $3, $4) ON CONFLICT (id) DO UPDATE SET at = EXCLUDED.at, state = EXCLUDED.state, code = EXCLUDED.code',
      [at.id, at.at, at.state, at.code],
    );
  }
  for (const cp of r.shadow_checkpoint) {
    await client.query(
      'INSERT INTO shadow_checkpoint (id, installation, start_id, replay, asof, cursor, policy) VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (id) DO UPDATE SET installation = EXCLUDED.installation, start_id = EXCLUDED.start_id, replay = EXCLUDED.replay, asof = EXCLUDED.asof, cursor = EXCLUDED.cursor, policy = EXCLUDED.policy',
      [cp.id, cp.installation, cp.start_id, cp.replay, cp.asof, cp.cursor, cp.policy],
    );
  }
  for (const f of r.shadow_findings) {
    await client.query(
      'INSERT INTO shadow_findings (id, replay, subsystem, state, last_at, created_at, updated_at, origin, policy, data) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb) ON CONFLICT (id) DO UPDATE SET replay = EXCLUDED.replay, subsystem = EXCLUDED.subsystem, state = EXCLUDED.state, last_at = EXCLUDED.last_at, created_at = EXCLUDED.created_at, updated_at = EXCLUDED.updated_at, origin = EXCLUDED.origin, policy = EXCLUDED.policy, data = EXCLUDED.data',
      [f.id, f.replay, f.subsystem, f.state, f.last_at, f.created_at, f.updated_at, f.origin, f.policy, JSON.stringify(f.data)],
    );
  }
  for (const c of r.shadow_consumed) {
    await client.query(
      'INSERT INTO shadow_consumed (id, replay, at, digest) VALUES ($1, $2, $3, $4) ON CONFLICT (id) DO UPDATE SET replay = EXCLUDED.replay, at = EXCLUDED.at, digest = EXCLUDED.digest',
      [c.id, c.replay, c.at, c.digest],
    );
  }
  for (const t of r.shadow_transitions) {
    await client.query(
      'INSERT INTO shadow_transitions (id, replay, finding, at, data) VALUES ($1, $2, $3, $4, $5::jsonb) ON CONFLICT (id) DO UPDATE SET replay = EXCLUDED.replay, finding = EXCLUDED.finding, at = EXCLUDED.at, data = EXCLUDED.data',
      [t.id, t.replay, t.finding, t.at, JSON.stringify(t.data)],
    );
  }
  for (const run of r.shadow_runs) {
    await client.query(
      'INSERT INTO shadow_runs (id, at, state, code, duration, metrics) VALUES ($1, $2, $3, $4, $5, $6::jsonb) ON CONFLICT (id) DO UPDATE SET at = EXCLUDED.at, state = EXCLUDED.state, code = EXCLUDED.code, duration = EXCLUDED.duration, metrics = EXCLUDED.metrics',
      [run.id, run.at, run.state, run.code, run.duration, JSON.stringify(run.metrics)],
    );
  }
  for (const el of r.shadow_eligibility) {
    await client.query(
      'INSERT INTO shadow_eligibility (finding, event, replay, at, policy, reason) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (finding) DO UPDATE SET event = EXCLUDED.event, replay = EXCLUDED.replay, at = EXCLUDED.at, policy = EXCLUDED.policy, reason = EXCLUDED.reason',
      [el.finding, el.event, el.replay, el.at, el.policy, el.reason],
    );
  }
  for (const rg of r.shadow_rebase_guard) {
    await client.query(
      'INSERT INTO shadow_rebase_guard (subsystem, last_at) VALUES ($1, $2) ON CONFLICT (subsystem) DO UPDATE SET last_at = EXCLUDED.last_at',
      [rg.subsystem, rg.last_at],
    );
  }

  for (const seqTable of ['shadow_attempts', 'shadow_runs']) {
    await client.query(
      `SELECT setval(pg_get_serial_sequence('${seqTable}', 'id'), COALESCE((SELECT MAX(id) FROM ${seqTable}), 1), (SELECT MAX(id) IS NOT NULL FROM ${seqTable}))`,
    );
  }
}

function getRecordKey(table, row) {
  switch (table) {
    case 'health_settings':
    case 'health_issues':
      return String(row.key);
    case 'shadow_eligibility':
      return String(row.finding);
    case 'shadow_rebase_guard':
      return String(row.subsystem);
    default:
      return String(row.id);
  }
}

function normalizeApprovedExtras(approvedExtras = null) {
  if (!approvedExtras) {
    return { allowedTables: new Set(), byTable: new Map() };
  }
  const entries = Array.isArray(approvedExtras)
    ? approvedExtras
    : Array.isArray(approvedExtras.entries)
      ? approvedExtras.entries
      : [];
  const allowedTables = new Set(
    Array.isArray(approvedExtras.allowedTables) && approvedExtras.allowedTables.length > 0
      ? approvedExtras.allowedTables
      : entries.map(e => e.table).filter(Boolean),
  );
  const byTable = new Map();
  for (const entry of entries) {
    if (!entry || typeof entry.table !== 'string' || typeof entry.canonicalHash !== 'string') {
      throw new Error('INVALID_APPROVED_EXTRAS_ENTRY');
    }
    const key = String(entry.key ?? entry.id ?? '');
    if (!key) throw new Error(`INVALID_APPROVED_EXTRAS_KEY:${entry.table}`);
    if (!allowedTables.has(entry.table)) {
      throw new Error(`UNEXPECTED_APPROVED_EXTRA_TABLE:${entry.table}`);
    }
    if (!byTable.has(entry.table)) byTable.set(entry.table, new Map());
    const tableMap = byTable.get(entry.table);
    if (tableMap.has(key)) {
      throw new Error(`DUPLICATE_APPROVED_EXTRA_KEY:${entry.table}:${key}`);
    }
    tableMap.set(key, entry.canonicalHash);
  }
  return { allowedTables, byTable };
}

async function verifyClientAgainstSnapshot(
  client,
  snapshot,
  { allowExtraTargetRows = false, approvedExtras = null, rejectUnapprovedExtras = false } = {},
) {
  const { allowedTables, byTable } = normalizeApprovedExtras(approvedExtras);
  const report = {};
  for (const table of ALL_PG_TABLES) {
    const expectedRows = snapshot.records[table];
    const res = await client.query(PG_SELECT_SQL[table]);
    const actualRows = res.rows.map(row => normalizePgRow(table, row));

    if (!allowExtraTargetRows && actualRows.length !== expectedRows.length) {
      throw new Error(`VERIFY_COUNT_MISMATCH:${table}:expected=${expectedRows.length}:actual=${actualRows.length}`);
    }

    const expectedHashes = expectedRows.map(r => canonicalRecordHash(table, r));
    const actualHashes = actualRows.map(r => canonicalRecordHash(table, r));
    const expectedKeys = new Set(expectedRows.map(r => getRecordKey(table, r)));
    const tableAllowlist = byTable.get(table) || new Map();

    const extraPgOnlyKeys = [];
    const approvedExtraKeys = [];
    const unapprovedExtraKeys = [];
    const hashMismatchExtraKeys = [];

    for (let i = 0; i < actualRows.length; i++) {
      const k = getRecordKey(table, actualRows[i]);
      if (!expectedKeys.has(k)) {
        extraPgOnlyKeys.push(k);
        if (allowedTables.has(table) && tableAllowlist.has(k)) {
          if (actualHashes[i] === tableAllowlist.get(k)) {
            approvedExtraKeys.push(k);
          } else {
            hashMismatchExtraKeys.push(k);
            unapprovedExtraKeys.push(k);
          }
        } else {
          unapprovedExtraKeys.push(k);
        }
      }
    }

    if (!allowExtraTargetRows) {
      if (expectedHashes.length !== actualHashes.length) {
        throw new Error(`VERIFY_HASH_COUNT_MISMATCH:${table}`);
      }
      for (let i = 0; i < expectedHashes.length; i++) {
        if (expectedHashes[i] !== actualHashes[i]) {
          throw new Error(`VERIFY_ROW_HASH_MISMATCH:${table}:index=${i}`);
        }
      }
    } else {
      const actualSet = new Set(actualHashes);
      for (let i = 0; i < expectedHashes.length; i++) {
        if (!actualSet.has(expectedHashes[i])) {
          throw new Error(`VERIFY_UPSERT_ROW_MISSING:${table}:index=${i}`);
        }
      }
      if (rejectUnapprovedExtras) {
        if (hashMismatchExtraKeys.length > 0) {
          throw new Error(`APPROVED_EXTRA_HASH_MISMATCH:${table}:keys=${hashMismatchExtraKeys.slice(0, 50).join('|')}`);
        }
        if (unapprovedExtraKeys.length > 0) {
          if (extraPgOnlyKeys.length > 0 && !allowedTables.has(table) && byTable.size > 0) {
            throw new Error(`UNEXPECTED_EXTRA_TABLE:${table}:keys=${unapprovedExtraKeys.slice(0, 50).join('|')}`);
          }
          throw new Error(`RECONCILIATION_EXTRA_PG_ROWS:${table}(extra=${unapprovedExtraKeys.length},keys=${unapprovedExtraKeys.slice(0, 50).join('|')})`);
        }
      }
    }

    const sourceParity = true;
    const exactParity = actualRows.length === expectedRows.length && extraPgOnlyKeys.length === 0;
    report[table] = {
      expectedCount: expectedRows.length,
      actualCount: actualRows.length,
      extraPgOnlyCount: extraPgOnlyKeys.length,
      extraPgOnlyKeys: extraPgOnlyKeys.slice(0, 50),
      approvedExtraCount: approvedExtraKeys.length,
      approvedExtraKeys: approvedExtraKeys.slice(0, 50),
      unapprovedExtraCount: unapprovedExtraKeys.length,
      unapprovedExtraKeys: unapprovedExtraKeys.slice(0, 50),
      sourceParity,
      exactParity,
      digest: digestRowHashes(expectedHashes),
    };
  }
  return report;
}

async function migrateSqliteToPg({
  sourcePath,
  pool = null,
  pgConfig = {},
  execute = false,
  onNonEmpty = 'refuse',
  approvedExtras = null,
  rejectUnapprovedExtras = Boolean(approvedExtras),
  pgLoader = () => require('pg'),
} = {}) {
  if (!['refuse', 'upsert'].includes(onNonEmpty)) {
    throw new Error(`INVALID_ON_NON_EMPTY_MODE:${onNonEmpty}`);
  }
  const snapshot = readSqliteSnapshot(sourcePath);
  const summary = summarizeSnapshot(snapshot);

  const ownedPool = !pool;
  const activePool = pool || createPgPool(assertLocalPgConfig(pgConfig), pgLoader);

  try {
    if (!execute) {
      let targetPreflight = null;
      if (pool || pgConfig.connectionString || pgConfig.host || pgConfig.database) {
        const client = await activePool.connect();
        try {
          const migExists = await client.query("SELECT to_regclass('schema_migrations') AS tbl");
          if (migExists.rows[0]?.tbl) {
            const counts = await getTargetCounts(client);
            const nonEmpty = Object.entries(counts).filter(([, c]) => c > 0);
            targetPreflight = { schemaReady: true, counts, nonEmptyTables: nonEmpty.map(([t]) => t) };
          } else {
            targetPreflight = { schemaReady: false, counts: null, nonEmptyTables: [] };
          }
        } finally {
          client.release();
        }
      }
      return {
        mode: 'dry-run',
        sourcePath: snapshot.sourcePath,
        userVersion: snapshot.userVersion,
        summary,
        targetPreflight,
      };
    }

    await runMigrations(activePool, MIGRATIONS);

    const client = await activePool.connect();
    try {
      await client.query('BEGIN');
      try {
        const beforeCounts = await getTargetCounts(client);
        const nonEmpty = Object.entries(beforeCounts).filter(([, c]) => c > 0);
        if (nonEmpty.length > 0 && onNonEmpty === 'refuse') {
          throw new Error(`TARGET_NOT_EMPTY:${nonEmpty.map(([t, c]) => `${t}=${c}`).join(',')}`);
        }

        await insertSnapshotIntoClient(client, snapshot);
        const verification = await verifyClientAgainstSnapshot(client, snapshot, {
          allowExtraTargetRows: onNonEmpty === 'upsert' && nonEmpty.length > 0,
          approvedExtras,
          rejectUnapprovedExtras,
        });
        await client.query('COMMIT');
        const tablesWithExtraRows = ALL_PG_TABLES.filter(t => verification[t].extraPgOnlyCount > 0);
        const tablesWithUnapprovedExtraRows = ALL_PG_TABLES.filter(t => verification[t].unapprovedExtraCount > 0);
        const totalExtraPgOnlyRows = tablesWithExtraRows.reduce((sum, t) => sum + verification[t].extraPgOnlyCount, 0);
        const approvedExtrasCount = ALL_PG_TABLES.reduce((sum, t) => sum + verification[t].approvedExtraCount, 0);
        const unapprovedExtrasCount = ALL_PG_TABLES.reduce((sum, t) => sum + verification[t].unapprovedExtraCount, 0);
        const sourceParityAllTables = ALL_PG_TABLES.every(t => verification[t].sourceParity === true);
        return {
          mode: 'execute',
          onNonEmpty,
          sourcePath: snapshot.sourcePath,
          userVersion: snapshot.userVersion,
          summary,
          verification,
          reconciliation: {
            sourceParityAllTables,
            exactParityAllTables: tablesWithExtraRows.length === 0,
            allExtrasApproved: unapprovedExtrasCount === 0,
            totalExtraPgOnlyRows,
            approvedExtrasCount,
            unapprovedExtrasCount,
            tablesWithExtraRows,
            tablesWithUnapprovedExtraRows,
          },
        };
      } catch (error) {
        try { await client.query('ROLLBACK'); } catch {}
        throw error;
      }
    } finally {
      client.release();
    }
  } finally {
    if (ownedPool && typeof activePool.end === 'function') {
      await activePool.end();
    }
  }
}

module.exports = {
  CORE_TABLES,
  SHADOW_V1_TABLES,
  SHADOW_V2_TABLES,
  ALL_PG_TABLES,
  readSqliteSnapshot,
  summarizeSnapshot,
  normalizePgRow,
  verifyClientAgainstSnapshot,
  migrateSqliteToPg,
};
