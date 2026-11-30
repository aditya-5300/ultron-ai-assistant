'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');

const TRAINING_EXPORT_SCHEMA_VERSION = '1.0.0';
const TELEMETRY_SCHEMA_VERSION = '1.0.0';
const GAP_THRESHOLD_MS = 75000;
const DEEP_CACHE_MAX_AGE_MS = 660000;
const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 1000;
const MAX_TOTAL_ROWS = 20160;
const DEFAULT_MAX_BYTES = 32 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_DURATION_MS = 15000;
const MAX_DURATION_MS = 30000;
const DEFAULT_MAX_WALL_MS = 120000;
const MAX_WALL_MS = 300000;
const APPROVED_FIELDS = Object.freeze([
  'time', 'intervalSeconds', 'durationMs', 'cpuPct', 'ramPct', 'hasC',
  'diskFreePct', 'deepTime', 'processCovered', 'nonresponding', 'acOnline', 'power',
]);
const ALLOWED_SESSION_PREFIXES = Object.freeze(['s', 'inj-s']);
let activeExport = false;

function validateSessionPrefix(sessionPrefix = 's', isolatedTestMode = false) {
  if (typeof sessionPrefix !== 'string' || !ALLOWED_SESSION_PREFIXES.includes(sessionPrefix)) {
    throw new Error('INVALID_SESSION_PREFIX');
  }
  if (sessionPrefix === 'inj-s' && isolatedTestMode !== true) {
    throw new Error('ISOLATED_TEST_MODE_REQUIRED');
  }
  return sessionPrefix;
}

function deepTimestampMs(deepTime) {
  if (typeof deepTime !== 'string') return NaN;
  const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,7}))?(?:Z|\+00:00)$/.exec(deepTime);
  if (!match) return NaN;
  const baseMs = Date.parse(match[1] + '.000Z');
  if (!Number.isFinite(baseMs)) return NaN;
  const fracMs = match[2] ? Number('0.' + match[2].slice(0, 3)) * 1000 : 0;
  return baseMs + fracMs;
}

function classifyDeepQuality(timeMs, projected) {
  if (!projected.hasC || projected.diskFreePct === null || projected.deepTime === null) return 'missing';
  const deepMs = deepTimestampMs(projected.deepTime);
  if (!Number.isFinite(deepMs) || deepMs > timeMs) return 'missing';
  const ageMs = timeMs - deepMs;
  if (ageMs === 0) return 'fresh';
  return ageMs < DEEP_CACHE_MAX_AGE_MS ? 'cached' : 'stale';
}

function validateApprovedScalar(projected) {
  if (!projected || typeof projected !== 'object' || Array.isArray(projected)) return false;
  const keys = Object.keys(projected);
  if (keys.length !== APPROVED_FIELDS.length || !APPROVED_FIELDS.every(k => Object.hasOwn(projected, k))) return false;
  for (const key of APPROVED_FIELDS) {
    const val = projected[key];
    if (val !== null && !['string', 'number', 'boolean'].includes(typeof val)) return false;
    if (typeof val === 'number' && !Number.isFinite(val)) return false;
  }
  return true;
}

async function pathExists(fsP, target) {
  try { await fsP.lstat(target); return true; }
  catch (err) { if (err && err.code === 'ENOENT') return false; throw err; }
}

async function assertSafeOutDir(fsP, outDir) {
  if (!outDir || typeof outDir !== 'string' || path.basename(outDir) === '') throw new Error('OUT_DIR_REQUIRED');
  const resolved = path.resolve(outDir);
  const root = path.parse(resolved).root;
  let current = resolved;
  const toCheck = [];
  while (current && current !== root) {
    toCheck.push(current);
    current = path.dirname(current);
  }
  for (const segment of toCheck.reverse()) {
    try {
      const st = await fsP.lstat(segment);
      if (st.isSymbolicLink()) throw new Error('SYMLINK_PATH_REJECTED');
    } catch (err) {
      if (err && err.code !== 'ENOENT') throw err;
    }
  }
  await fsP.mkdir(resolved, { recursive: true, mode: 0o700 });
  if ((await fsP.lstat(resolved)).isSymbolicLink()) throw new Error('SYMLINK_PATH_REJECTED');
  return fsP.realpath(resolved);
}

async function assertSafeDestination(fsP, realOutDir, exportId) {
  if (typeof exportId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(exportId) ||
      exportId === '.' || exportId === '..' || exportId.includes('..')) {
    throw new Error('INVALID_EXPORT_ID');
  }
  const finalDir = path.join(realOutDir, exportId);
  const rel = path.relative(realOutDir, finalDir);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || rel.includes(path.sep)) {
    throw new Error('PATH_CONTAINMENT_VIOLATION');
  }
  if (await pathExists(fsP, finalDir)) throw new Error('DESTINATION_EXISTS');
  return finalDir;
}

async function writeAllUtf8(fh, text) {
  const buf = Buffer.from(text, 'utf8');
  let written = 0;
  let attempts = 0;
  while (written < buf.length) {
    if (++attempts > 16) throw new Error('SHORT_WRITE_LIMIT');
    const { bytesWritten } = await fh.write(buf, written, buf.length - written, null);
    if (!Number.isInteger(bytesWritten) || bytesWritten <= 0) throw new Error('WRITE_FAILED');
    written += bytesWritten;
  }
  return buf.length;
}

async function writeFileDurable(fsP, filePath, content) {
  const fh = await fsP.open(filePath, 'wx', 0o600);
  try {
    await writeAllUtf8(fh, content);
    await fh.sync();
  } finally {
    await fh.close();
  }
}

function createTrainingExportSession({
  store,
  outDir,
  exportId = `export-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`,
  sessionPrefix = 's',
  isolatedTestMode = false,
  pageSize = DEFAULT_PAGE_SIZE,
  maxRows = MAX_TOTAL_ROWS,
  maxBytes = DEFAULT_MAX_BYTES,
  maxDurationMs = DEFAULT_MAX_DURATION_MS,
  maxWallMs = DEFAULT_MAX_WALL_MS,
  signal = null,
  shouldCancel = null,
  clock = () => Date.now(),
  fsPromises = fs.promises,
} = {}) {
  if (!store || typeof store.historyPage !== 'function') throw new Error('OWNER_STORE_REQUIRED');
  if (store.db?.isTransaction) throw new Error('TRANSACTION_ACTIVE');
  const safeSessionPrefix = validateSessionPrefix(sessionPrefix, isolatedTestMode);
  if (activeExport) throw new Error('EXPORT_IN_PROGRESS');
  activeExport = true;

  const safePageSize = Math.max(1, Math.min(MAX_PAGE_SIZE, Math.trunc(Number(pageSize) || DEFAULT_PAGE_SIZE)));
  const safeMaxRows = Math.max(1, Math.min(MAX_TOTAL_ROWS, Math.trunc(Number(maxRows) || MAX_TOTAL_ROWS)));
  const safeMaxBytes = Math.max(256, Math.min(MAX_OUTPUT_BYTES, Math.trunc(Number(maxBytes) || DEFAULT_MAX_BYTES)));
  const safeMaxDuration = Math.max(50, Math.min(MAX_DURATION_MS, Math.trunc(Number(maxDurationMs) || DEFAULT_MAX_DURATION_MS)));
  const safeMaxWall = Math.max(1000, Math.min(MAX_WALL_MS, Math.trunc(Number(maxWallMs) || DEFAULT_MAX_WALL_MS)));

  let stagingDir = null;
  let finalDir = null;
  let stagingJsonl = null;
  let stagingManifest = null;
  let fh = null;
  let initialized = false;
  let closed = false;
  let inStep = false;
  const startedAtMs = clock();
  let activeMs = 0;
  let currentStepStartMs = startedAtMs;
  let asOfTime = null;
  let boundsBefore = null;
  const datasetHash = createHash('sha256');
  let cursor = { afterTime: null, afterId: null };
  let hasMore = true;
  let prevTimeMs = -Infinity;
  let rowCount = 0;
  let bytesWritten = 0;
  let invalidRowCount = 0;
  let duplicateRowCount = 0;
  let sessionCount = 0;
  let minTime = null;
  let maxTime = null;

  async function release(error = null) {
    if (closed) return;
    closed = true;
    activeExport = false;
    if (fh !== null) {
      const handle = fh;
      fh = null;
      try { await handle.close(); } catch {}
    }
    if (error && stagingDir) {
      try { await fsPromises.rm(stagingDir, { recursive: true, force: true }); }
      catch (cleanupError) { error.cleanupError = cleanupError; }
    }
  }

  function checkGuards() {
    const now = clock();
    if (signal?.aborted || shouldCancel?.()) throw new Error('EXPORT_CANCELLED');
    if (activeMs + Math.max(0, now - currentStepStartMs) > safeMaxDuration) throw new Error('EXPORT_DURATION_EXCEEDED');
    if (now - startedAtMs > safeMaxWall) throw new Error('EXPORT_WALL_TIMEOUT');
  }

  async function ensureInit() {
    if (initialized) return;
    initialized = true;
    const latestSample = typeof store.latest === 'function' ? await store.latest() : null;
    asOfTime = latestSample?.time || new Date(startedAtMs).toISOString();
    boundsBefore = typeof store.historyBounds === 'function' ? await store.historyBounds(asOfTime) : null;
    const realOutDir = await assertSafeOutDir(fsPromises, outDir);
    finalDir = await assertSafeDestination(fsPromises, realOutDir, exportId);
    stagingDir = path.join(realOutDir, `.staging-${randomUUID()}`);
    await fsPromises.mkdir(stagingDir, { recursive: true, mode: 0o700 });
    stagingJsonl = path.join(stagingDir, 'telemetry.jsonl');
    stagingManifest = path.join(stagingDir, 'manifest.json');
    checkGuards();
    fh = await fsPromises.open(stagingJsonl, 'wx', 0o600);
  }

  async function step() {
    if (closed) throw new Error('EXPORT_CLOSED');
    if (inStep) throw new Error('EXPORT_STEP_IN_PROGRESS');
    inStep = true;
    currentStepStartMs = clock();
    try {
      await ensureInit();
      checkGuards();

      if (hasMore) {
        const page = await store.historyPage({
          afterTime: cursor.afterTime,
          afterId: cursor.afterId,
          asOfTime,
          limit: safePageSize,
        });

        let batchText = '';
        let batchRows = 0;
        for (const entry of page.rows) {
          checkGuards();
          if (!entry || entry.valid !== true || !validateApprovedScalar(entry.projected)) {
            invalidRowCount++;
            continue;
          }
          const projected = entry.projected;
          const timeMs = Date.parse(projected.time);
          if (!Number.isFinite(timeMs)) {
            invalidRowCount++;
            continue;
          }
          if (timeMs === prevTimeMs) {
            duplicateRowCount++;
            continue;
          }
          if (timeMs < prevTimeMs) {
            invalidRowCount++;
            continue;
          }
          if (rowCount + batchRows >= safeMaxRows) throw new Error('EXPORT_ROW_LIMIT_EXCEEDED');

          const isNewSession = (rowCount + batchRows) === 0 || (timeMs - prevTimeMs > GAP_THRESHOLD_MS);
          if (isNewSession) sessionCount++;
          const elapsedSeconds = isNewSession ? null : (timeMs - prevTimeMs) / 1000;
          const diskQuality = classifyDeepQuality(timeMs, projected);

          const record = {
            telemetry_schema_version: TELEMETRY_SCHEMA_VERSION,
            session_id: safeSessionPrefix + String(sessionCount).padStart(4, '0'),
            elapsed_seconds: elapsedSeconds,
            ...projected,
            cpu_quality: projected.cpuPct === null ? 'missing' : 'fresh',
            ram_quality: projected.ramPct === null ? 'missing' : 'fresh',
            disk_quality: diskQuality,
            process_quality: projected.processCovered ? 'fresh' : 'missing',
          };

          const line = JSON.stringify(record) + '\n';
          const lineBytes = Buffer.byteLength(line, 'utf8');
          if (bytesWritten + lineBytes > safeMaxBytes) throw new Error('EXPORT_BYTE_LIMIT_EXCEEDED');

          batchText += line;
          datasetHash.update(line, 'utf8');
          bytesWritten += lineBytes;

          if (!minTime) minTime = projected.time;
          maxTime = projected.time;
          prevTimeMs = timeMs;
          batchRows++;
        }

        if (batchText.length > 0) {
          await writeAllUtf8(fh, batchText);
          rowCount += batchRows;
        }

        hasMore = page.hasMore;
        if (page.nextCursor) {
          cursor = { afterTime: page.nextCursor.time, afterId: page.nextCursor.id };
        } else {
          hasMore = false;
        }
      }

      if (hasMore) {
        activeMs += Math.max(0, clock() - currentStepStartMs);
        return { done: false, rowCount, bytesWritten, sessionCount, activeMs, hasMore: true };
      }

      checkGuards();
      if (boundsBefore && typeof store.historyBounds === 'function') {
        const boundsAfter = await store.historyBounds(asOfTime);
        const accounted = rowCount + invalidRowCount + duplicateRowCount;
        if (boundsAfter.count !== boundsBefore.count || boundsAfter.minTime !== boundsBefore.minTime ||
            boundsAfter.maxTime !== boundsBefore.maxTime || accounted !== boundsBefore.count) {
          throw new Error('EXPORT_INCONSISTENT_SNAPSHOT');
        }
      }

      await fh.sync();
      const handle = fh;
      fh = null;
      await handle.close();

      const finishedAtMs = clock();
      const totalActiveMs = activeMs + Math.max(0, finishedAtMs - currentStepStartMs);
      const manifest = {
        training_export_schema_version: TRAINING_EXPORT_SCHEMA_VERSION,
        telemetry_schema_version: TELEMETRY_SCHEMA_VERSION,
        export_id: exportId,
        as_of_time: asOfTime,
        created_at: new Date(finishedAtMs).toISOString(),
        active_duration_ms: totalActiveMs,
        elapsed_wall_ms: Math.max(0, finishedAtMs - startedAtMs),
        duration_scope: 'pre_manifest_write_and_rename',
        consistency_model: 'best_effort_bounded_recheck',
        immutable_snapshot: false,
        bounds_recheck_passed: true,
        dataset_file: 'telemetry.jsonl',
        dataset_sha256: datasetHash.digest('hex'),
        dataset_bytes: bytesWritten,
        row_count: rowCount,
        invalid_row_count: invalidRowCount,
        duplicate_row_count: duplicateRowCount,
        session_count: sessionCount,
        min_time: minTime,
        max_time: maxTime,
        gap_threshold_seconds: GAP_THRESHOLD_MS / 1000,
        deep_cache_max_age_seconds: DEEP_CACHE_MAX_AGE_MS / 1000,
        privacy_redacted: true,
        advisory_only: true,
        training_only: true,
        does_not_bypass_replay_limits: true,
      };

      await writeFileDurable(fsPromises, stagingManifest, JSON.stringify(manifest, null, 2) + '\n');
      checkGuards();
      if (await pathExists(fsPromises, finalDir)) throw new Error('DESTINATION_EXISTS');
      await fsPromises.rename(stagingDir, finalDir);
      const completedAtMs = clock();
      const totalExportActiveMs = activeMs + Math.max(0, completedAtMs - currentStepStartMs);
      const totalExportWallMs = Math.max(0, completedAtMs - startedAtMs);
      await release(null);
      return { done: true, exportDir: finalDir, manifest, totalActiveMs: totalExportActiveMs, totalWallMs: totalExportWallMs };
    } catch (error) {
      await release(error);
      throw error;
    } finally {
      inStep = false;
    }
  }

  async function abort(reason = 'EXPORT_CANCELLED') {
    const err = new Error(reason);
    await release(err);
  }

  return { step, abort };
}

async function exportTrainingHistory({ onPage = null, ...options } = {}) {
  const session = createTrainingExportSession(options);
  while (true) {
    const result = await session.step();
    if (result.done) {
      if (onPage) await onPage({ rowCount: result.manifest.row_count, bytesWritten: result.manifest.dataset_bytes, sessionCount: result.manifest.session_count, hasMore: false });
      return { exportDir: result.exportDir, manifest: result.manifest };
    }
    if (onPage) {
      try {
        await onPage({ rowCount: result.rowCount, bytesWritten: result.bytesWritten, sessionCount: result.sessionCount, hasMore: true });
      } catch (error) {
        await session.abort(error?.message || 'EXPORT_CANCELLED');
        throw error;
      }
    }
  }
}

module.exports = {
  TRAINING_EXPORT_SCHEMA_VERSION,
  TELEMETRY_SCHEMA_VERSION,
  GAP_THRESHOLD_MS,
  DEEP_CACHE_MAX_AGE_MS,
  MAX_TOTAL_ROWS,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_DURATION_MS,
  DEFAULT_MAX_WALL_MS,
  ALLOWED_SESSION_PREFIXES,
  validateSessionPrefix,
  createTrainingExportSession,
  exportTrainingHistory,
};
