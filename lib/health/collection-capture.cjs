'use strict';
const { performance } = require('node:perf_hooks');

const MAX_ROWS = 1800;
const ROW_CAPACITY = 384;
const MAX_BYTES = 2 * 1024 * 1024;
const fields = ['time', 'intervalSeconds', 'durationMs', 'cpuPct', 'ramPct', 'hasC',
  'diskFreePct', 'deepTime', 'processCovered', 'nonresponding', 'acOnline', 'power'];
const prefixes = fields.map((field, index) => (index ? ',' : '{') + JSON.stringify(field) + ':');
const envelopeBytes = Buffer.byteLength('{"capturedAt":"0000-00-00T00:00:00.000Z","rows":[]}');
const plans = new Map([
  ['381b4222-f694-41f0-9685-ff5bb260df2e', 'balanced'],
  ['8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c', 'performance'],
  ['a1841308-3541-4fab-bc81-f71556f20b4a', 'saver'],
]);
function requireValue(ok) { if (!ok) throw Error('invalid'); }
function utc(value) {
  requireValue(typeof value === 'string' && value.length === 24 && /^\d{4}-/.test(value));
  const time = Date.parse(value);
  requireValue(Number.isFinite(time) && new Date(time).toISOString() === value);
  return time;
}
function percent(value) {
  requireValue(value === null || (Number.isFinite(value) && value >= 0 && value <= 100));
  return value;
}
function project(sample) {
  const time = utc(sample.time);
  const deep = sample.deepTime;
  if (deep !== null) {
    requireValue(typeof deep === 'string' && deep.length <= 33);
    const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,7}))?(?:Z|\+00:00)$/.exec(deep);
    requireValue(match && BigInt(utc(match[1] + '.000Z')) * 10000n +
      BigInt((match[2] || '').padEnd(7, '0')) <= BigInt(time) * 10000n);
  }
  requireValue([15, 30, 60, 120, 300].includes(sample.intervalSeconds) && Number.isFinite(sample.durationMs) &&
    sample.durationMs >= 0 && sample.durationMs <= 120000);
  requireValue(Array.isArray(sample.volumes) && sample.volumes.length <= 128);
  const volume = sample.volumes.find(entry => entry?.drive === 'C:' || entry?.drive === 'c:');
  const group = sample.processes;
  const covered = sample.processCoverageCurrent === true && !Object.hasOwn(sample.coverage || {}, 'windows') &&
    typeof sample.coverage?.processes === 'string' && sample.coverage.processes.startsWith('ok:') &&
    Array.isArray(group) && group.length <= 24 &&
    group.every(entry => entry && !Array.isArray(entry) && Object.hasOwn(entry, 'responding') &&
      (entry.responding === null || typeof entry.responding === 'boolean'));
  const planId = sample.powerPlan?.id;
  return { time: sample.time, intervalSeconds: sample.intervalSeconds, durationMs: sample.durationMs,
    cpuPct: percent(sample.cpuPct), ramPct: percent(sample.memory.usedPct), hasC: Boolean(volume),
    diskFreePct: percent(volume?.freePct ?? null), deepTime: deep, processCovered: covered,
    nonresponding: covered ? group.reduce((total, entry) => total + Number(entry.responding === false), 0) : null,
    acOnline: typeof sample.battery?.acOnline === 'boolean' ? sample.battery.acOnline : null,
    power: typeof planId === 'string' && planId.length === 36 ? plans.get(planId.toLowerCase()) || 'unknown' : 'unknown' };
}

// Only synthetic callers construct a session. No configuration or worker startup path enables it.
function createSession({ clock = () => performance.now(), byteLimit = MAX_BYTES } = {}) {
  requireValue(Number.isInteger(byteLimit) && byteLimit >= envelopeBytes && byteLimit <= MAX_BYTES);
  let storage = Buffer.alloc(MAX_ROWS * ROW_CAPACITY), used = 0, rows = 0, firstTime, lastTime, reason;
  let pendingSize = 0, pendingTime = 0, pendingCost = 0;
  function end(code = 'cancelled') {
    if (!storage) return;
    storage = null;
    pendingSize = pendingTime = pendingCost = 0;
    rows = used = 0;
    firstTime = lastTime = undefined;
    reason = ['cancelled','collection-failure','not-committed','stopped','latency','byte-limit',
      'discontinuity','overflow-or-dropped','dropped','invalid'].includes(code) ? code : 'cancelled';
  }
  function prepare(sample) {
    if (!storage) return;
    try {
      const start = clock();
      if (pendingSize || rows >= MAX_ROWS) return end('overflow-or-dropped');
      const row = project(sample);
      const time = Date.parse(row.time);
      if (rows && (time <= lastTime || time - lastTime > 600000)) return end('discontinuity');
      let offset = used;
      if (rows) storage.writeUInt8(44, offset++);
      for (let index = 0; index < fields.length; index++) {
        const prefix = prefixes[index];
        const token = JSON.stringify(row[fields[index]]);
        requireValue(storage.write(prefix, offset, prefix.length, 'utf8') === prefix.length);
        offset += prefix.length;
        requireValue(storage.write(token, offset, token.length, 'utf8') === token.length);
        offset += token.length;
      }
      storage.writeUInt8(125, offset++);
      if (envelopeBytes + offset > byteLimit) return end('byte-limit');
      pendingSize = offset - used;
      pendingTime = time;
      pendingCost = clock() - start;
      if (pendingCost > 2) end('latency');
    } catch { end('invalid'); }
  }
  function committed() {
    if (!storage) return;
    try {
      const start = clock();
      if (!pendingSize) return end('dropped');
      if (!rows) firstTime = pendingTime;
      rows++; used += pendingSize; lastTime = pendingTime; pendingSize = 0;
      if (pendingCost + clock() - start > 2) end('latency');
    } catch { end('invalid'); }
  }
  return { prepare, committed, end, status: () => ({ rows, bytes: rows ? used + envelopeBytes : 0,
    backingBytes: storage?.length || 0, ready: rows > 0 && lastTime - firstTime >= 5400000, reason }) };
}

function discardCapture(session, reason) {
  try { session?.end(reason); } catch {}
  return null;
}

function saveCollected(sample, store, analyze, session) {
  try { session?.prepare(sample); }
  catch { session = discardCapture(session, 'invalid'); }
  const finalize = () => {
    try { session?.committed(); }
    catch { return discardCapture(session, 'invalid'); }
    return session;
  };
  try {
    const history = store.modelHistory();
    if (history && typeof history.then === 'function') {
      return history.then(async rows => {
        sample.analysis = analyze(sample, rows);
        await store.saveSample(sample);
        return finalize();
      }).catch(error => {
        discardCapture(session, 'not-committed');
        throw error;
      });
    }
    sample.analysis = analyze(sample, history);
    const saved = store.saveSample(sample);
    if (saved && typeof saved.then === 'function') {
      return saved.then(() => finalize()).catch(error => {
        discardCapture(session, 'not-committed');
        throw error;
      });
    }
  } catch (error) {
    discardCapture(session, 'not-committed');
    throw error;
  }
  return finalize();
}
module.exports = { createSession, project, saveCollected, discardCapture };
