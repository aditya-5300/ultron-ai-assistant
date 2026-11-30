'use strict';
const fs = require('node:fs');
const path = require('node:path');

// Reads and validates the SSD SMART snapshot written by the optional elevated Scheduled Task.
// Keeps ULTRON's main collector unprivileged while rejecting symlinks, tampering, and stale data.
const DEFAULT_SNAPSHOT_PATH = 'C:\\ProgramData\\UltronSmart\\ssd-smart-snapshot.json';
const MAX_SNAPSHOT_BYTES = 65536;
const DEFAULT_MAX_AGE_MS = 120000;
const EXPECTED_SOURCE = 'MSFT_PhysicalDisk / MSFT_StorageReliabilityCounter';

function readSsdSmartSnapshot({
  snapshotPath = DEFAULT_SNAPSHOT_PATH,
  nowMs = Date.now(),
  maxAgeMs = DEFAULT_MAX_AGE_MS,
} = {}) {
  try {
    if (!snapshotPath || typeof snapshotPath !== 'string' || snapshotPath.split(/[\\/]/).includes('..')) {
      return { ok: false, reason: 'INVALID_SNAPSHOT_PATH', disks: null };
    }
    const dir = path.dirname(snapshotPath);
    if (!fs.existsSync(dir) || !fs.existsSync(snapshotPath)) {
      return { ok: false, reason: 'SNAPSHOT_MISSING', disks: null };
    }
    if (fs.lstatSync(dir).isSymbolicLink() || fs.lstatSync(snapshotPath).isSymbolicLink()) {
      return { ok: false, reason: 'SYMLINK_REJECTED', disks: null };
    }
    const stat = fs.statSync(snapshotPath);
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_SNAPSHOT_BYTES) {
      return { ok: false, reason: 'SNAPSHOT_INVALID_SIZE', disks: null };
    }
    const parsed = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, reason: 'SNAPSHOT_INVALID_JSON', disks: null };
    }
    if (parsed.schemaVersion !== '1.0.0' || parsed.source !== EXPECTED_SOURCE) {
      return { ok: false, reason: 'SNAPSHOT_INVALID_CONTRACT', disks: null };
    }
    const obsMs = Date.parse(parsed.observedAtUtc);
    if (!Number.isFinite(obsMs) || obsMs > nowMs + 5000) {
      return { ok: false, reason: 'INVALID_TIMESTAMP', disks: null };
    }
    if (nowMs - obsMs > maxAgeMs) {
      return { ok: false, reason: 'STALE_SNAPSHOT', observedAtUtc: parsed.observedAtUtc, disks: null };
    }
    if (!Array.isArray(parsed.disks)) {
      return { ok: false, reason: 'SNAPSHOT_INVALID_DISKS', disks: null };
    }

    const disks = [];
    for (const d of parsed.disks) {
      if (!d || typeof d !== 'object' || typeof d.id !== 'string' || !d.id.trim()) continue;
      const temp = typeof d.temperatureC === 'number' && Number.isFinite(d.temperatureC) && d.temperatureC > 0 && d.temperatureC < 150
        ? d.temperatureC
        : null;
      const wear = typeof d.wearPct === 'number' && Number.isFinite(d.wearPct) && d.wearPct >= 0 && d.wearPct <= 100
        ? d.wearPct
        : null;
      const errs = typeof d.uncorrectedErrors === 'number' && Number.isFinite(d.uncorrectedErrors) && d.uncorrectedErrors >= 0
        ? d.uncorrectedErrors
        : null;
      disks.push({
        id: d.id,
        model: typeof d.model === 'string' && d.model.trim() ? d.model.trim() : null,
        health: typeof d.health === 'string' ? d.health : 'Unknown',
        media: typeof d.media === 'string' ? d.media : 'Unknown',
        temperatureC: temp,
        wearPct: wear,
        uncorrectedErrors: errs,
        source: EXPECTED_SOURCE,
        observedAt: parsed.observedAtUtc,
      });
    }
    return { ok: true, reason: 'OK', observedAtUtc: parsed.observedAtUtc, disks };
  } catch {
    return { ok: false, reason: 'SNAPSHOT_READ_ERROR', disks: null };
  }
}

// Combines live 30-second disk metadata with the elevated SMART snapshot when fresh and valid.
// Falls back to explicit permission_denied or stale status instead of inventing numbers.
function mergeSsdSmartSnapshot(liveDisks, snapshotResult) {
  if (!Array.isArray(liveDisks) || !liveDisks.length) return [];
  if (!snapshotResult) return liveDisks;
  if (!snapshotResult.ok) {
    if (snapshotResult.reason === 'STALE_SNAPSHOT') {
      return liveDisks.map(d => ({
        ...d,
        temperatureC: d.temperatureStatus === 'ok' ? d.temperatureC : null,
        wearPct: d.wearStatus === 'ok' ? d.wearPct : null,
        temperatureStatus: d.temperatureStatus === 'ok' ? 'ok' : 'stale',
        wearStatus: d.wearStatus === 'ok' ? 'ok' : 'stale',
      }));
    }
    return liveDisks;
  }

  const byId = new Map(snapshotResult.disks.map(d => [d.id, d]));
  return liveDisks.map(live => {
    const snap = byId.get(live.id);
    if (!snap) return live;
    // Verify device identity: if both live and snapshot carry model, they must match
    if (live.model && snap.model && live.model !== snap.model) return live;
    const tempOk = snap.temperatureC !== null;
    const wearOk = snap.wearPct !== null;
    return {
      ...live,
      temperatureC: live.temperatureStatus === 'ok' ? live.temperatureC : snap.temperatureC,
      temperatureStatus: live.temperatureStatus === 'ok' ? 'ok' : (tempOk ? 'ok' : live.temperatureStatus),
      wearPct: live.wearStatus === 'ok' ? live.wearPct : snap.wearPct,
      wearStatus: live.wearStatus === 'ok' ? 'ok' : (wearOk ? 'ok' : live.wearStatus),
      uncorrectedErrors: live.uncorrectedErrors ?? snap.uncorrectedErrors,
      source: snap.source,
      observedAt: snap.observedAt,
    };
  });
}

module.exports = {
  DEFAULT_SNAPSHOT_PATH,
  DEFAULT_MAX_AGE_MS,
  EXPECTED_SOURCE,
  readSsdSmartSnapshot,
  mergeSsdSmartSnapshot,
};
