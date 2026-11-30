'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  PG_TEST_ADVISORY_LOCK_ID,
  assertSafeTestSchema,
  appendSearchPathOption,
  withIsolatedPgEnv,
} = require('./pg-test-isolation.cjs');

test('assertSafeTestSchema rejects public and non-test schema names', () => {
  assert.throws(() => assertSafeTestSchema('public'), /REFUSE_NON_TEST_SCHEMA/);
  assert.throws(() => assertSafeTestSchema('pg_catalog'), /REFUSE_NON_TEST_SCHEMA/);
  assert.throws(() => assertSafeTestSchema('ultron_health'), /REFUSE_NON_TEST_SCHEMA/);
  assert.doesNotThrow(() => assertSafeTestSchema('ultron_test_1234_abcdef012345'));
});

test('appendSearchPathOption sets -c search_path on connection URL', () => {
  const out = appendSearchPathOption('postgresql://ultron_health:pw@127.0.0.1:5432/ultron_health_dev', 'ultron_test_1_abcdef012345');
  const parsed = new URL(out);
  assert.equal(parsed.searchParams.get('options'), '-c search_path=ultron_test_1_abcdef012345');
});

test('withIsolatedPgEnv verifies current_schema() and drops only the generated schema', async () => {
  const queries = [];
  let created = null;
  const fakeFactory = ({ options }) => {
    const schemaMatch = options && options.match(/search_path=([a-z0-9_]+)/);
    const activeSchema = schemaMatch ? schemaMatch[1] : 'public';
    const query = async (sql, params = []) => {
      queries.push({ sql, params, activeSchema });
      if (sql.startsWith('CREATE SCHEMA')) {
        created = sql.match(/"([^"]+)"/)[1];
        return { rows: [] };
      }
      if (sql.includes('current_schema()')) {
        return { rows: [{ current_schema: activeSchema }] };
      }
      return { rows: [] };
    };
    return {
      query,
      connect: async () => ({ query, release: () => {} }),
      end: async () => {},
    };
  };

  await withIsolatedPgEnv('postgresql://ultron_health:pw@127.0.0.1:5432/ultron_health_dev', async ctx => {
    assert.equal(ctx.isolatedBySchema, true);
    assert.equal(ctx.isolatedByLock, false);
    assert.equal(ctx.schema, created);
    assert.ok(ctx.pgUrl.includes(`search_path%3D${created}`));
  }, { poolFactory: fakeFactory });

  assert.ok(queries.some(q => q.sql === `DROP SCHEMA IF EXISTS "${created}" CASCADE`));
  assert.ok(!queries.some(q => q.sql.includes('"public"')));
});

test('withIsolatedPgEnv falls back to advisory lock when CREATE SCHEMA returns 42501 and unlocks on error', async () => {
  const events = [];
  const fakeFactory = () => {
    const query = async (sql, params = []) => {
      if (sql.startsWith('CREATE SCHEMA')) {
        const err = new Error('permission denied for database');
        err.code = '42501';
        throw err;
      }
      if (sql.includes('pg_advisory_lock')) events.push(['lock', params[0]]);
      if (sql.includes('pg_advisory_unlock')) events.push(['unlock', params[0]]);
      if (sql.includes('current_schema()')) return { rows: [{ current_schema: 'public' }] };
      return { rows: [] };
    };
    return {
      query,
      connect: async () => ({ query, release: () => {} }),
      end: async () => {},
    };
  };

  await assert.rejects(
    () => withIsolatedPgEnv('postgresql://ultron_health:pw@127.0.0.1:5432/ultron_health_dev', async ctx => {
      assert.equal(ctx.isolatedBySchema, false);
      assert.equal(ctx.isolatedByLock, true);
      assert.equal(ctx.schema, 'public');
      throw new Error('TEST_BOOM');
    }, { poolFactory: fakeFactory }),
    /TEST_BOOM/,
  );

  assert.deepEqual(events, [
    ['lock', PG_TEST_ADVISORY_LOCK_ID],
    ['unlock', PG_TEST_ADVISORY_LOCK_ID],
  ]);
});
