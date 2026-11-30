'use strict';
const { randomUUID } = require('node:crypto');
const { createPgPool } = require('../lib/health/postgres/store-pg.cjs');

const PG_TEST_ADVISORY_LOCK_ID = 88421031;
const TEST_SCHEMA_PATTERN = /^ultron_test_[0-9]+_[a-f0-9]{12}$/;

function assertSafeTestSchema(schemaName) {
  if (typeof schemaName !== 'string' || schemaName === 'public' || !TEST_SCHEMA_PATTERN.test(schemaName)) {
    throw new Error(`REFUSE_NON_TEST_SCHEMA:${String(schemaName)}`);
  }
}

function appendSearchPathOption(pgUrl, schemaName) {
  assertSafeTestSchema(schemaName);
  const parsed = new URL(pgUrl);
  parsed.searchParams.set('options', `-c search_path=${schemaName}`);
  return parsed.toString();
}

async function withIsolatedPgEnv(pgUrl, fn, { poolFactory = createPgPool } = {}) {
  const controlPool = poolFactory({ connectionString: pgUrl, max: 2 });
  const controlClient = await controlPool.connect();
  const schemaName = `ultron_test_${process.pid}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  assertSafeTestSchema(schemaName);
  let createdSchema = false;
  let locked = false;

  try {
    try {
      await controlClient.query(`CREATE SCHEMA "${schemaName}"`);
      createdSchema = true;
    } catch (err) {
      if (err && err.code === '42501') {
        await controlClient.query('SELECT pg_advisory_lock($1)', [PG_TEST_ADVISORY_LOCK_ID]);
        locked = true;
      } else {
        throw err;
      }
    }

    const activeSchema = createdSchema ? schemaName : 'public';
    const options = createdSchema ? `-c search_path=${schemaName}` : undefined;
    const pgUrlWithSchema = createdSchema ? appendSearchPathOption(pgUrl, schemaName) : pgUrl;
    const pool = poolFactory({ connectionString: pgUrl, options });
    try {
      const schemaRes = await pool.query('SELECT current_schema() AS current_schema');
      const actualSchema = schemaRes.rows[0]?.current_schema;
      if (actualSchema !== activeSchema) {
        throw new Error(`ISOLATED_SCHEMA_MISMATCH:expected=${activeSchema}:actual=${actualSchema}`);
      }
      return await fn({
        pool,
        schema: activeSchema,
        isolatedBySchema: createdSchema,
        isolatedByLock: locked,
        options,
        pgUrl: pgUrlWithSchema,
        pgConfig: options ? { connectionString: pgUrl, options } : { connectionString: pgUrl },
      });
    } finally {
      await pool.end().catch(() => {});
    }
  } finally {
    if (createdSchema) {
      assertSafeTestSchema(schemaName);
      await controlClient.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`).catch(() => {});
    }
    if (locked) {
      await controlClient.query('SELECT pg_advisory_unlock($1)', [PG_TEST_ADVISORY_LOCK_ID]).catch(() => {});
    }
    controlClient.release();
    await controlPool.end().catch(() => {});
  }
}

module.exports = {
  PG_TEST_ADVISORY_LOCK_ID,
  TEST_SCHEMA_PATTERN,
  assertSafeTestSchema,
  appendSearchPathOption,
  withIsolatedPgEnv,
};
