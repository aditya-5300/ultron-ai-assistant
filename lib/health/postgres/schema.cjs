'use strict';
const { createHash } = require('node:crypto');

// Versioned PostgreSQL schema for ULTRON health telemetry, settings, events, issues, and shadow runs.
// Uses TIMESTAMPTZ for exact UTC ordering and JSONB so existing telemetry payloads stay compatible.
const SCHEMA_VERSION = 2;

const MIGRATIONS = Object.freeze([
  {
    version: 1,
    name: 'core-health-v1',
    statements: [
      `CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        checksum TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`,
      `CREATE TABLE IF NOT EXISTS health_samples (
        id TEXT PRIMARY KEY,
        time TIMESTAMPTZ NOT NULL,
        data JSONB NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_health_samples_time_id ON health_samples (time, id)`,
      `CREATE TABLE IF NOT EXISTS health_settings (
        key TEXT PRIMARY KEY,
        value JSONB NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS health_events (
        id TEXT PRIMARY KEY,
        time TIMESTAMPTZ NOT NULL,
        kind TEXT NOT NULL,
        detail TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_health_events_time ON health_events (time DESC)`,
      `CREATE TABLE IF NOT EXISTS health_issues (
        key TEXT PRIMARY KEY,
        last_seen TIMESTAMPTZ NOT NULL,
        data JSONB NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_health_issues_last_seen ON health_issues (last_seen DESC)`,
      `CREATE TABLE IF NOT EXISTS health_analyses (
        id TEXT PRIMARY KEY,
        time TIMESTAMPTZ NOT NULL,
        text TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_health_analyses_time ON health_analyses (time DESC)`,
    ],
  },
  {
    version: 2,
    name: 'shadow-observability-v2',
    statements: [
      `CREATE TABLE IF NOT EXISTS shadow_status (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        state TEXT NOT NULL,
        code TEXT NOT NULL,
        at BIGINT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS shadow_attempts (
        id BIGSERIAL PRIMARY KEY,
        at BIGINT NOT NULL,
        state TEXT NOT NULL,
        code TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS shadow_checkpoint (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        installation TEXT NOT NULL,
        start_id TEXT,
        replay TEXT,
        asof DOUBLE PRECISION,
        cursor TEXT,
        policy TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS shadow_findings (
        id TEXT PRIMARY KEY,
        replay TEXT NOT NULL,
        subsystem TEXT NOT NULL,
        state TEXT NOT NULL,
        last_at DOUBLE PRECISION NOT NULL,
        created_at BIGINT NOT NULL,
        updated_at BIGINT NOT NULL,
        origin TEXT NOT NULL,
        policy TEXT NOT NULL,
        data JSONB NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_shadow_findings_replay ON shadow_findings (replay, state)`,
      `CREATE INDEX IF NOT EXISTS idx_shadow_findings_recent ON shadow_findings (last_at, id)`,
      `CREATE TABLE IF NOT EXISTS shadow_consumed (
        id TEXT PRIMARY KEY,
        replay TEXT NOT NULL,
        at DOUBLE PRECISION NOT NULL,
        digest TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_shadow_consumed_replay ON shadow_consumed (replay, at)`,
      `CREATE TABLE IF NOT EXISTS shadow_transitions (
        id TEXT PRIMARY KEY,
        replay TEXT NOT NULL,
        finding TEXT NOT NULL,
        at DOUBLE PRECISION NOT NULL,
        data JSONB NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_shadow_transitions_replay ON shadow_transitions (replay, at)`,
      `CREATE INDEX IF NOT EXISTS idx_shadow_transitions_finding ON shadow_transitions (finding, at, id)`,
      `CREATE INDEX IF NOT EXISTS idx_shadow_transitions_recent ON shadow_transitions (at, id)`,
      `CREATE TABLE IF NOT EXISTS shadow_runs (
        id BIGSERIAL PRIMARY KEY,
        at BIGINT NOT NULL,
        state TEXT NOT NULL,
        code TEXT NOT NULL,
        duration DOUBLE PRECISION NOT NULL,
        metrics JSONB NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS shadow_eligibility (
        finding TEXT PRIMARY KEY,
        event TEXT UNIQUE NOT NULL,
        replay TEXT NOT NULL,
        at DOUBLE PRECISION NOT NULL,
        policy TEXT NOT NULL,
        reason TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_shadow_eligibility_time ON shadow_eligibility (at)`,
      `CREATE TABLE IF NOT EXISTS shadow_rebase_guard (
        subsystem TEXT PRIMARY KEY,
        last_at DOUBLE PRECISION NOT NULL
      )`,
    ],
  },
].map(m => ({
  ...m,
  checksum: createHash('sha256').update(m.statements.join('\n'), 'utf8').digest('hex'),
})));

function canonicalize(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalize);
  const out = {};
  for (const key of Object.keys(value).sort()) {
    out[key] = canonicalize(value[key]);
  }
  return out;
}

function canonicalRecordHash(table, record) {
  const normalized = canonicalize({ table, record });
  return createHash('sha256').update(JSON.stringify(normalized), 'utf8').digest('hex');
}

module.exports = {
  SCHEMA_VERSION,
  MIGRATIONS,
  canonicalize,
  canonicalRecordHash,
};
