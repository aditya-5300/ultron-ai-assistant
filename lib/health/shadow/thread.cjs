const { parentPort, workerData } = require('node:worker_threads');
const { writerAdmission } = require('./admission.cjs');

let job;
let closeStore = null;
const admission = workerData.activity ? writerAdmission(workerData.activity) : null;

if (workerData.dbMode === 'postgres') {
  const { createPgStore } = require('../postgres/store-pg.cjs');
  const { createPgJob } = require('./job-pg.cjs');
  const store = createPgStore({ config: workerData.pgConfig });
  closeStore = () => store.close();
  try {
    job = createPgJob(store, workerData.config, admission);
  } catch {
    job = async () => {
      try {
        await admission?.wait();
        await store.init();
        await store.shadowStatus('DEGRADED', 'INVALID_CONFIG');
        await store.shadowRecordRun('DEGRADED', 'INVALID_CONFIG', 0, {});
      } catch {}
      return { ok: false, transient: false };
    };
  }
} else {
  const { DatabaseSync } = require('node:sqlite');
  const { createJob } = require('./job.cjs');
  const { migrateObservability, recordRun, status } = require('./store.cjs');
  const database = new DatabaseSync(workerData.path);
  database.exec('PRAGMA busy_timeout=50');
  closeStore = () => database.close();
  try {
    job = createJob(database, workerData.config, admission);
  } catch {
    job = async () => {
      try {
        await admission?.wait();
        migrateObservability(database);
        status(database, 'DEGRADED', 'INVALID_CONFIG');
        recordRun(database, 'DEGRADED', 'INVALID_CONFIG', 0, {});
      } catch {}
      return { ok: false, transient: false };
    };
  }
}

parentPort.on('message', async message => {
  try { parentPort.postMessage(await (typeof message === 'string' ? job(message) : job(message.id, message.scheduler))); }
  catch { parentPort.postMessage({ ok: false, transient: true }); }
});
process.on('SIGTERM', () => { Promise.resolve(closeStore?.()).catch(() => {}); });
