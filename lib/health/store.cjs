'use strict';
const { createStore } = require('./core.cjs');
const { createPgStore, assertLocalPgConfig } = require('./postgres/store-pg.cjs');

const pgStores = new Map();

// Chooses between the local SQLite database and PostgreSQL based on ULTRON_HEALTH_DB.
// Keeps SQLite working for older/local features while letting health monitoring run on PostgreSQL.
function resolveHealthDbMode(env = process.env) {
  const raw = String(env.ULTRON_HEALTH_DB || 'sqlite').trim().toLowerCase();
  if (raw !== 'sqlite' && raw !== 'postgres') {
    throw new Error(`INVALID_HEALTH_DB:${raw}`);
  }
  return raw;
}

function getPgConfigFromEnv(env = process.env) {
  if (env.ULTRON_PG_URL) {
    return assertLocalPgConfig({ connectionString: env.ULTRON_PG_URL });
  }
  return assertLocalPgConfig({
    host: env.PGHOST || '127.0.0.1',
    port: env.PGPORT || 5432,
    database: env.PGDATABASE || 'ultron_health',
    user: env.PGUSER || 'ultron_health',
    password: env.PGPASSWORD || '',
  });
}

function createHealthStore(root = process.cwd(), { env = process.env, pgConfig = null, pool = null } = {}) {
  const mode = resolveHealthDbMode(env);
  if (mode === 'sqlite') {
    return createStore(root);
  }
  const cacheKey = pool ? null : JSON.stringify(pgConfig || getPgConfigFromEnv(env));
  if (cacheKey && pgStores.has(cacheKey)) {
    return pgStores.get(cacheKey);
  }
  const store = createPgStore({ pool, config: pgConfig || getPgConfigFromEnv(env) });
  if (cacheKey) pgStores.set(cacheKey, store);
  return store;
}

module.exports = {
  resolveHealthDbMode,
  getPgConfigFromEnv,
  createHealthStore,
};
