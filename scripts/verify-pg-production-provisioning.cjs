'use strict';
const { MIGRATIONS } = require('../lib/health/postgres/schema.cjs');
const { assertLocalPgConfig, createPgStore } = require('../lib/health/postgres/store-pg.cjs');
const { ALL_PG_TABLES } = require('../lib/health/postgres/migrate-sqlite.cjs');

const REQUIRED_INDEXES = Object.freeze([
  'idx_health_samples_time_id',
  'idx_health_events_time',
  'idx_health_issues_last_seen',
  'idx_health_analyses_time',
  'idx_shadow_findings_replay',
  'idx_shadow_findings_recent',
  'idx_shadow_consumed_replay',
  'idx_shadow_transitions_replay',
  'idx_shadow_transitions_finding',
  'idx_shadow_transitions_recent',
  'idx_shadow_eligibility_time',
]);

async function verifyPgProductionProvisioning({
  pgUrl = process.env.ULTRON_PG_URL || '',
  expectedDatabase = 'ultron_health',
  expectedRole = 'ultron_health',
  allowNonEmpty = false,
  pool = null,
} = {}) {
  if (!pool && !pgUrl) {
    throw new Error('MISSING_ULTRON_PG_URL: set ULTRON_PG_URL in temporary local environment');
  }
  const safeCfg = pool ? null : assertLocalPgConfig({ connectionString: pgUrl });
  const store = createPgStore({ pool, config: safeCfg || {} });

  try {
    const idRes = await store.pool.query(
      `SELECT current_database() AS db,
              current_user AS usr,
              current_schema() AS schema,
              pg_get_userbyid(d.datdba) AS owner
       FROM pg_database d
       WHERE d.datname = current_database()`,
    );
    const identity = idRes.rows[0];
    if (!identity || identity.db !== expectedDatabase) {
      throw new Error(`TARGET_DB_MISMATCH:expected=${expectedDatabase}:actual=${identity?.db}`);
    }
    if (identity.usr !== expectedRole || identity.owner !== expectedRole) {
      throw new Error(`TARGET_OWNER_MISMATCH:expected=${expectedRole}:user=${identity.usr}:owner=${identity.owner}`);
    }

    const roleRes = await store.pool.query(
      'SELECT rolsuper, rolcreatedb, rolcreaterole, rolcanlogin FROM pg_roles WHERE rolname = $1',
      [expectedRole],
    );
    const role = roleRes.rows[0];
    if (!role || !role.rolcanlogin || role.rolsuper || role.rolcreatedb || role.rolcreaterole) {
      throw new Error(`ROLE_PRIVILEGE_VIOLATION:${JSON.stringify(role || null)}`);
    }

    // Check emptiness BEFORE applying migrations if any table already exists
    const existingTablesRes = await store.pool.query(
      'SELECT tablename FROM pg_tables WHERE schemaname = current_schema()',
    );
    const existingTables = new Set(existingTablesRes.rows.map(r => r.tablename));
    for (const table of ALL_PG_TABLES) {
      if (existingTables.has(table)) {
        const cntRes = await store.pool.query(`SELECT COUNT(*)::int AS count FROM ${table}`);
        const count = Number(cntRes.rows[0]?.count || 0);
        if (!allowNonEmpty && count > 0) {
          throw new Error(`TARGET_NOT_EMPTY:${table}=${count}`);
        }
      }
    }

    const versions = await store.init();

    const migRes = await store.pool.query(
      'SELECT version, name, checksum FROM schema_migrations ORDER BY version ASC',
    );
    const expectedMigs = MIGRATIONS.map(m => ({ version: m.version, name: m.name, checksum: m.checksum }));
    if (migRes.rows.length !== expectedMigs.length) {
      throw new Error(`MIGRATION_COUNT_MISMATCH:expected=${expectedMigs.length}:actual=${migRes.rows.length}`);
    }
    for (let i = 0; i < expectedMigs.length; i++) {
      const a = migRes.rows[i];
      const e = expectedMigs[i];
      if (Number(a.version) !== e.version || a.name !== e.name || a.checksum !== e.checksum) {
        throw new Error(`MIGRATION_VERIFY_FAILED:v${e.version}`);
      }
    }

    const postTablesRes = await store.pool.query(
      'SELECT tablename FROM pg_tables WHERE schemaname = current_schema() ORDER BY tablename',
    );
    const postTables = new Set(postTablesRes.rows.map(r => r.tablename));
    for (const table of ALL_PG_TABLES) {
      if (!postTables.has(table)) {
        throw new Error(`MISSING_TABLE:${table}`);
      }
    }

    const idxRes = await store.pool.query(
      'SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() ORDER BY indexname',
    );
    const postIndexes = new Set(idxRes.rows.map(r => r.indexname));
    for (const idx of REQUIRED_INDEXES) {
      if (!postIndexes.has(idx)) {
        throw new Error(`MISSING_INDEX:${idx}`);
      }
    }

    const rowCounts = {};
    for (const table of ALL_PG_TABLES) {
      const cntRes = await store.pool.query(`SELECT COUNT(*)::int AS count FROM ${table}`);
      const count = Number(cntRes.rows[0]?.count || 0);
      if (!allowNonEmpty && count !== 0) {
        throw new Error(`NONZERO_RECORDS_AFTER_PROVISION:${table}=${count}`);
      }
      rowCounts[table] = count;
    }

    return {
      ok: true,
      database: identity.db,
      owner: identity.owner,
      role: expectedRole,
      schema: identity.schema,
      migrationVersions: versions,
      applicationTablesCount: ALL_PG_TABLES.length,
      totalSchemaTablesCount: postTables.size,
      totalIndexesCount: postIndexes.size,
      rowCounts,
    };
  } finally {
    await store.close();
  }
}

if (require.main === module) {
  verifyPgProductionProvisioning()
    .then(result => {
      console.log(JSON.stringify(result, null, 2));
    })
    .catch(err => {
      console.error(err && err.message ? err.message : String(err));
      process.exit(1);
    });
}

module.exports = { REQUIRED_INDEXES, verifyPgProductionProvisioning };
