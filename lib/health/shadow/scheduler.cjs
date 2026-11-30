const path = require('node:path');
const { Worker } = require('node:worker_threads');

function scheduler({ start, now = Date.now, spacingMs = 300000, instrument = false }) {
  let worker, active = false, closed = false, failures = 0, next = 0;
  let accepted = 0, skipped = 0, completed = 0, failed = 0;
  function settle(result) {
    active = false;
    failures = result.ok || !result.transient ? 0 : failures + 1;
    next = now() + (failures >= 3 ? Math.min(1800000, spacingMs * 2 ** Math.min(failures - 2, 4)) : spacingMs);
  }
  return {
    submit(id) {
      if (closed || active || now() < next) { skipped++; return false; }
      try {
        if (!worker) {
          const thread = start();
          worker = thread;
          const lost = () => {
            if (worker !== thread) return;
            worker = null;
            settle({ transient: true });
          };
          thread.on('message', result => {
            if (worker !== thread || closed) return;
            completed++;
            if (!result.ok) failed++;
            settle(result);
          });
          thread.on('error', lost);
          thread.on('exit', lost);
        }
        active = true;
        worker.postMessage(instrument ? { id, scheduler: { accepted: accepted + 1, skipped, completed, failed,
          backoffProbe: failures >= 3 } } : id);
        accepted++;
        return true;
      } catch {
        settle({ transient: true });
        return false;
      }
    },
    async close() {
      closed = true;
      if (worker) await worker.terminate().catch(() => {});
    }
  };
}

function createShadowScheduler(root, env = process.env, activity = null) {
  if (env.ULTRON_INFERENCE_MODE !== 'shadow') return null;
  const port = env.ULTRON_INFERENCE_PORT ?? '8765';
  const dbMode = String(env.ULTRON_HEALTH_DB || 'sqlite').trim().toLowerCase();
  const workerData = {
    dbMode,
    activity,
    config: {
      port: /^\d{4,5}$/.test(port) ? Number(port) : null,
      token: env.ULTRON_INFERENCE_TOKEN,
    },
  };
  if (dbMode === 'postgres') {
    const { getPgConfigFromEnv } = require('../store.cjs');
    workerData.pgConfig = getPgConfigFromEnv(env);
  } else {
    workerData.path = path.join(root, '.ultron', 'health.sqlite');
  }
  return scheduler({ instrument: true, start: () => new Worker(path.join(__dirname, 'thread.cjs'), {
    env: {},
    workerData,
  }) });
}

module.exports = { createShadowScheduler, scheduler };
