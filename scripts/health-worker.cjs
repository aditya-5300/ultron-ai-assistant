const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createStore: createSqliteStore, analyze } = require('../lib/health/core.cjs');
const createStore = process.env.ULTRON_HEALTH_DB === 'postgres'
  ? require('../lib/health/store.cjs').createHealthStore
  : createSqliteStore;
const { createCollector } = require('../lib/health/collector.cjs');
const { createShadowScheduler } = require('../lib/health/shadow/scheduler.cjs');
const { markDeterministic } = require('../lib/health/shadow/admission.cjs');
const { collectionHeartbeat } = require('../lib/health/monitor-status.cjs');
const { saveCollected, discardCapture } = require('../lib/health/collection-capture.cjs');
const { recordStartupDiagnostic, classifyStartupError, sanitizeErrorClass } = require('../lib/health/worker-diagnostics.cjs');
const scriptRoot = path.resolve(__dirname, '..');
const root = process.env.ULTRON_HEALTH_ROOT ? path.resolve(process.env.ULTRON_HEALTH_ROOT) : scriptRoot;
const dbMode = String(process.env.ULTRON_HEALTH_DB || 'sqlite').trim().toLowerCase();
const pgUrlPresent = Boolean(process.env.ULTRON_PG_URL);
const workerStartedAt = Date.now();
const lockPath = path.join(root, '.ultron', 'health-worker.lock');
const nonce = randomUUID();
let store = null;
let stopping = false;
function alive(pid) { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } }
function acquire(targetLockPath = lockPath, workerNonce = nonce) {
  // A lock prevents two collectors from recording duplicate readings for the same project.
  try { fs.writeFileSync(targetLockPath, JSON.stringify({ pid: process.pid, nonce: workerNonce }), { flag: 'wx' }); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    let previous;
    try { previous = JSON.parse(fs.readFileSync(targetLockPath, 'utf8')); } catch { throw new Error('Worker lock is unreadable. Do not start another collector until the lock is reviewed.'); }
    if (alive(previous.pid)) return false;
    fs.unlinkSync(targetLockPath);
    fs.writeFileSync(targetLockPath, JSON.stringify({ pid: process.pid, nonce: workerNonce }), { flag: 'wx' });
  }
  return true;
}
function startupOwnershipCheck(activeStore, targetLockPath = lockPath, workerNonce = nonce) {
  if (!acquire(targetLockPath, workerNonce)) return false;
  const res = expireStaleTrainingExport(activeStore, workerNonce);
  return res && typeof res.then === 'function' ? res.then(() => true) : true;
}
let heartbeatInFlight = false;
let pendingHeartbeat = null;
function flushHeartbeatQueue() {
  if (heartbeatInFlight || !pendingHeartbeat || !store) return;
  const next = pendingHeartbeat;
  pendingHeartbeat = null;
  try {
    const res = store.set('worker', next);
    if (res && typeof res.then === 'function') {
      heartbeatInFlight = true;
      res.catch(err => {
        recordStartupDiagnostic(root, {
          source: 'health-worker',
          stage: 'heartbeat_error',
          dbMode,
          pgUrlPresent,
          pid: process.pid,
          reasonCode: 'HEARTBEAT_FAILED',
          errorClass: sanitizeErrorClass(err),
        });
      }).finally(() => {
        heartbeatInFlight = false;
        flushHeartbeatQueue();
      });
    } else if (pendingHeartbeat) {
      flushHeartbeatQueue();
    }
  } catch (err) {
    recordStartupDiagnostic(root, {
      source: 'health-worker',
      stage: 'heartbeat_error',
      dbMode,
      pgUrlPresent,
      pid: process.pid,
      reasonCode: 'HEARTBEAT_FAILED',
      errorClass: sanitizeErrorClass(err),
    });
    if (!heartbeatInFlight) throw err;
  }
}
function heartbeat(status, error) {
  if (!store) return;
  pendingHeartbeat = { pid: process.pid, nonce, heartbeat: Date.now(), status, error: error || null };
  flushHeartbeatQueue();
}
const EXPORT_MIN_HEADROOM_MS = 2000;
let activeExportSession = null;
let activeExportReq = null;
let activeExportPromise = null;
let exportStepping = false;
function expireStaleTrainingExport(activeStore, workerNonce) {
  const req = activeStore.setting('trainingExport', null);
  const apply = r => {
    if (r && (r.status === 'pending' || r.status === 'running') && r.workerNonce !== workerNonce) {
      return activeStore.set('trainingExport', { ...r, status: 'failed', completedAt: new Date().toISOString(), error: 'STALE_AFTER_RESTART' });
    }
  };
  return req && typeof req.then === 'function' ? req.then(apply) : apply(req);
}
async function abortActiveTrainingExport(activeStore, reason = 'EXPORT_CANCELLED') {
  const session = activeExportSession;
  const req = activeExportReq;
  const inflight = activeExportPromise;
  activeExportSession = null;
  activeExportReq = null;
  if (session) {
    try { await session.abort(reason); } catch {}
  }
  if (inflight) {
    try { await inflight; } catch {}
  }
  if (req) {
    try { await activeStore.set('trainingExport', { ...req, status: 'failed', completedAt: new Date().toISOString(), error: reason }); } catch {}
  }
}
async function runExportTickWithDeadline(activeStore, baseRoot, intervalDeadline, shouldCancel = () => false, options = {}, expectedNonce = nonce) {
  const remainingMs = intervalDeadline - Date.now();
  if (exportStepping || activeExportPromise || remainingMs < EXPORT_MIN_HEADROOM_MS || shouldCancel()) return { stepped: false, reason: 'HEADROOM_OR_STOPPING' };
  const controller = new AbortController();
  const budgetMs = Math.max(50, remainingMs - 250);
  let timer = null;
  const stepPromise = stepTrainingExport(
    activeStore,
    baseRoot,
    remainingMs,
    () => shouldCancel() || controller.signal.aborted,
    { signal: controller.signal, ...options },
    expectedNonce,
  );
  activeExportPromise = stepPromise;
  stepPromise.finally(() => { if (activeExportPromise === stepPromise) activeExportPromise = null; }).catch(() => {});
  const deadlinePromise = new Promise(resolve => {
    timer = setTimeout(() => {
      controller.abort();
      resolve({ stepped: true, done: false, deadlineAborted: true });
    }, budgetMs);
  });
  try {
    return await Promise.race([stepPromise, deadlinePromise]);
  } finally {
    if (timer !== null) clearTimeout(timer);
    stepPromise.catch(() => {});
  }
}
async function stepTrainingExport(activeStore, baseRoot, remainingMs, shouldCancel = () => false, options = {}, expectedNonce = nonce) {
  if (exportStepping || remainingMs < EXPORT_MIN_HEADROOM_MS || shouldCancel()) return { stepped: false, reason: 'HEADROOM_OR_STOPPING' };
  exportStepping = true;
  try {
    if (!activeExportSession) {
      const req = await activeStore.setting('trainingExport', null);
      if (!req || req.status !== 'pending' || typeof req.exportId !== 'string') return null;
      if (req.workerNonce !== expectedNonce || (req.workerPid && req.workerPid !== process.pid)) {
        await activeStore.set('trainingExport', { ...req, status: 'failed', completedAt: new Date().toISOString(), error: 'STALE_WORKER_GENERATION' });
        return { stepped: false, done: true, error: 'STALE_WORKER_GENERATION' };
      }
      activeExportReq = { ...req, status: 'running', startedAt: new Date().toISOString() };
      await activeStore.set('trainingExport', activeExportReq);
      try {
        const { createTrainingExportSession } = require('../lib/health/training-export.cjs');
        activeExportSession = createTrainingExportSession({
          store: activeStore,
          outDir: path.join(baseRoot, '.ultron', 'training-datasets'),
          exportId: req.exportId,
          pageSize: 50,
          shouldCancel,
          ...options,
        });
      } catch (error) {
        await activeStore.set('trainingExport', { ...activeExportReq, status: 'failed', completedAt: new Date().toISOString(), error: String(error?.message || 'EXPORT_FAILED') });
        activeExportReq = null;
        return { stepped: true, done: true, error: String(error?.message || 'EXPORT_FAILED') };
      }
    }
    try {
      const result = await activeExportSession.step();
      if (!result.done) return { stepped: true, done: false, rowCount: result.rowCount };
      await activeStore.set('trainingExport', { ...activeExportReq, status: 'completed', completedAt: new Date().toISOString(), datasetSha256: result.manifest.dataset_sha256, rowCount: result.manifest.row_count });
      activeExportSession = null;
      activeExportReq = null;
      return { stepped: true, done: true, manifest: result.manifest };
    } catch (error) {
      await activeStore.set('trainingExport', { ...activeExportReq, status: 'failed', completedAt: new Date().toISOString(), error: String(error?.message || 'EXPORT_FAILED') });
      activeExportSession = null;
      activeExportReq = null;
      return { stepped: true, done: true, error: String(error?.message || 'EXPORT_FAILED') };
    }
  } finally {
    exportStepping = false;
  }
}
async function main(capture = null, pilotLink = null) {
  recordStartupDiagnostic(root, { source: 'health-worker', stage: 'init_start', dbMode, pgUrlPresent, pid: process.pid });
  try {
    store = createStore(root);
    if (typeof store.init === 'function') await store.init();
  } catch (err) {
    recordStartupDiagnostic(root, {
      source: 'health-worker',
      stage: 'init_error',
      dbMode,
      pgUrlPresent,
      pid: process.pid,
      elapsedMs: Date.now() - workerStartedAt,
      reasonCode: classifyStartupError(err),
      errorClass: sanitizeErrorClass(err),
    });
    throw err;
  }
  recordStartupDiagnostic(root, { source: 'health-worker', stage: 'init_ok', dbMode, pgUrlPresent, pid: process.pid, elapsedMs: Date.now() - workerStartedAt, reasonCode: 'OK' });
  // Keep collecting independently of the browser until monitoring is stopped or the session ends.
  let owned = false;
  try {
    owned = await startupOwnershipCheck(store);
  } catch (err) {
    recordStartupDiagnostic(root, { source: 'health-worker', stage: 'ownership_error', dbMode, pgUrlPresent, pid: process.pid, elapsedMs: Date.now() - workerStartedAt, reasonCode: 'OWNERSHIP_ERROR', errorClass: sanitizeErrorClass(err) });
    throw err;
  }
  if (!owned) {
    recordStartupDiagnostic(root, { source: 'health-worker', stage: 'ownership_busy', dbMode, pgUrlPresent, pid: process.pid, elapsedMs: Date.now() - workerStartedAt, reasonCode: 'LOCK_HELD' });
    console.log('ULTRON monitoring collector already running.');
    await store.close?.();
    return;
  }
  if (!process.argv.includes('--background')) {
    const cfg = await store.config();
    await store.set('config', { ...cfg, enabled: true });
  }
  const collect = createCollector(scriptRoot);
  const activity = process.env.ULTRON_INFERENCE_MODE === 'shadow' ? new SharedArrayBuffer(4) : null;
  const shadow = createShadowScheduler(root, process.env, activity);
  await store.event('lifecycle', 'Monitoring collector started. Local counters only; no desktop capture or automatic system changes.');
  const progress = collectionHeartbeat(heartbeat);
  const pulse = setInterval(() => progress.pulse(stopping), 10000);
  pulse.unref();
  progress.pulse();
  let sampleCommitted = false;
  try {
    if (pilotLink && !capture) {
      try { capture = require('../lib/health/pilot-controller.cjs').attachPilot(pilotLink, nonce); }
      catch { capture = null; }
    }
    while (!stopping && (await store.config()).enabled) {
      const started = Date.now();
      markDeterministic(activity, true);
      try {
        const config = await store.config();
        let sample;
        try { sample = await collect(config.intervalSeconds); }
        catch (error) {
          if (capture) capture = discardCapture(capture, 'collection-failure');
          throw error;
        }
        if (stopping || !(await store.config()).enabled) break;
        if (capture) {
          const session = capture;
          capture = null;
          capture = await saveCollected(sample, store, analyze, session);
        }
        else {
          sample.analysis = analyze(sample, await store.modelHistory());
          await store.saveSample(sample);
        }
        await store.set('lastSample', sample.time);
        progress.committed();
        if (!sampleCommitted) {
          sampleCommitted = true;
          recordStartupDiagnostic(root, { source: 'health-worker', stage: 'running', dbMode, pgUrlPresent, pid: process.pid, elapsedMs: Date.now() - workerStartedAt, reasonCode: 'OK' });
        }
        markDeterministic(activity, false);
        shadow?.submit(sample.id);
      } catch (error) {
        if (pilotLink && capture) capture = discardCapture(capture, 'iteration-failure');
        progress.failed();
        try { await store.event('collector-error', String(error.message || error)); } catch {}
      }
      finally { markDeterministic(activity, false); }
      while (!stopping) {
        let loopCfg;
        let resampleAt = 0;
        try {
          loopCfg = await store.config();
          resampleAt = await store.setting('resample', 0);
        } catch {
          break;
        }
        if (!loopCfg.enabled || resampleAt > started || Date.now() - started >= loopCfg.intervalSeconds * 1000) break;
        if (pilotLink && capture) {
          try { capture.poll(); } catch { capture = discardCapture(capture, 'invalid'); }
        }
        const intervalDeadline = started + loopCfg.intervalSeconds * 1000;
        await runExportTickWithDeadline(store, root, intervalDeadline, async () => {
          if (stopping) return true;
          try { return !(await store.config()).enabled; } catch { return true; }
        });
        const waitMs = Math.min(1000, Math.max(0, intervalDeadline - Date.now()));
        if (waitMs > 0) await new Promise(resolve => setTimeout(resolve, waitMs));
      }
    }
  } finally {
    if (!stopping && !sampleCommitted) {
      recordStartupDiagnostic(root, { source: 'health-worker', stage: 'early_exit', dbMode, pgUrlPresent, pid: process.pid, elapsedMs: Date.now() - workerStartedAt, reasonCode: 'CONFIG_DISABLED' });
    }
    await abortActiveTrainingExport(store, 'EXPORT_CANCELLED');
    if (capture) capture = discardCapture(capture, 'stopped');
    await shadow?.close();
    clearInterval(pulse); progress.stopped();
    try { await store.event('lifecycle', 'Monitoring collector stopped.'); } catch {}
    await store.close?.();
    try { if (JSON.parse(fs.readFileSync(lockPath, 'utf8')).nonce === nonce) fs.unlinkSync(lockPath); } catch {}
  }
}
process.on('SIGTERM', () => { stopping = true; });
process.on('SIGINT', () => { stopping = true; });
if (typeof module !== 'undefined') {
  module.exports = { expireStaleTrainingExport, abortActiveTrainingExport, stepTrainingExport, runExportTickWithDeadline, startupOwnershipCheck };
}
if (typeof module === 'undefined' || require.main === module) {
  main().catch(async error => {
    recordStartupDiagnostic(root, {
      source: 'health-worker',
      stage: 'fatal_error',
      dbMode,
      pgUrlPresent,
      pid: process.pid,
      elapsedMs: Date.now() - workerStartedAt,
      reasonCode: classifyStartupError(error),
      errorClass: sanitizeErrorClass(error),
    });
    console.error(error.message);
    try { await store?.event('collector-error', error.message); } catch {}
    heartbeat('error', error.message);
    process.exitCode = 1;
  });
}
