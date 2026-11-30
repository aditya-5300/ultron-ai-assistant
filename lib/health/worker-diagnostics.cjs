'use strict';
const fs = require('node:fs');
const path = require('node:path');

const MAX_DIAGNOSTIC_LINES = 100;
const ALLOWED_FIELDS = Object.freeze([
  'ts',
  'source',
  'stage',
  'dbMode',
  'pgUrlPresent',
  'pid',
  'exitCode',
  'signal',
  'elapsedMs',
  'reasonCode',
  'errorClass',
]);

function sanitizeErrorClass(err) {
  if (!err) return null;
  if (typeof err.code === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(err.code)) {
    return err.code;
  }
  const msg = String(err.message || err || '');
  const token = msg.split(/[:\s]/)[0] || '';
  if (/^[A-Za-z0-9_]{2,48}$/.test(token)) {
    return token;
  }
  if (typeof err.name === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(err.name)) {
    return err.name;
  }
  return 'UNKNOWN_ERROR';
}

function classifyStartupError(err) {
  const code = String(err?.code || '');
  const msg = String(err?.message || err || '');
  if (code === '28P01' || code === '28000') return 'PG_AUTH_FAILED';
  if (['ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'ECONNRESET', '57P03'].includes(code)) return 'PG_UNREACHABLE';
  if (/MISSING_PG_URL|INVALID_PG_CONNECTION_STRING|INVALID_PG_PROTOCOL/i.test(msg)) return 'MISSING_OR_INVALID_PG_URL';
  if (/INVALID_HEALTH_DB/i.test(msg)) return 'INVALID_HEALTH_DB';
  if (/MIGRATION|SCHEMA/i.test(msg)) return 'STORE_INIT_FAILED';
  return 'STARTUP_ERROR';
}

function allowlistDiagnostic(entry = {}) {
  const out = { ts: new Date().toISOString() };
  for (const key of ALLOWED_FIELDS) {
    if (key === 'ts') continue;
    if (!Object.hasOwn(entry, key) || entry[key] === undefined) continue;
    const val = entry[key];
    if (key === 'pgUrlPresent') {
      out[key] = Boolean(val);
    } else if (key === 'pid' || key === 'exitCode' || key === 'elapsedMs') {
      out[key] = val === null ? null : (Number.isFinite(Number(val)) ? Math.trunc(Number(val)) : null);
    } else if (val === null) {
      out[key] = null;
    } else {
      out[key] = String(val)
        .replace(/postgresql?:\/\/[^\s]+/gi, '[REDACTED]')
        .slice(0, 64);
    }
  }
  return out;
}

function recordStartupDiagnostic(root, entry, { maxLines = MAX_DIAGNOSTIC_LINES } = {}) {
  try {
    const ultronDir = path.join(root, '.ultron');
    fs.mkdirSync(ultronDir, { recursive: true, mode: 0o700 });
    const logPath = path.join(ultronDir, 'health-worker-startup.jsonl');
    const safe = allowlistDiagnostic(entry);
    const line = JSON.stringify(safe);
    let lines = [];
    if (fs.existsSync(logPath)) {
      lines = fs.readFileSync(logPath, 'utf8').split(/\r?\n/).filter(Boolean);
    }
    lines.push(line);
    if (lines.length > maxLines) {
      lines = lines.slice(lines.length - maxLines);
    }
    const tmpPath = `${logPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, lines.join('\n') + '\n', { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, logPath);
    return safe;
  } catch {
    return null;
  }
}

module.exports = {
  MAX_DIAGNOSTIC_LINES,
  ALLOWED_FIELDS,
  sanitizeErrorClass,
  classifyStartupError,
  allowlistDiagnostic,
  recordStartupDiagnostic,
};
