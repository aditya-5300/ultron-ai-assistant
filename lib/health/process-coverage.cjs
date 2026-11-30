'use strict';

const kinds = Object.freeze({
  responding: ['true', 'false', 'null'], pid: ['integer', 'real'], name: ['text'],
  started: ['text', 'null'], cpuPct: ['integer', 'real', 'null'], memoryBytes: ['integer', 'real'],
  cpuSeconds: ['integer', 'real', 'null'], workingSetBytes: ['integer', 'real'],
});
const sqlList = values => values.map(value => "'" + value + "'").join(',');

const rawFields = ['pid', 'name', 'workingSetBytes', 'cpuSeconds', 'started', 'responding'];
function validRawEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry) ||
      Object.keys(entry).length !== rawFields.length || !rawFields.every(key => Object.hasOwn(entry, key))) return false;
  const name = typeof entry.name === 'string' && entry.name.slice(0, 80).trim();
  return Number.isSafeInteger(entry.pid) && entry.pid >= 0 && Boolean(name) && name !== 'undefined' &&
    Number.isFinite(entry.workingSetBytes) && entry.workingSetBytes >= 0 &&
    (entry.cpuSeconds === null || (Number.isFinite(entry.cpuSeconds) && entry.cpuSeconds >= 0)) &&
    (entry.started === null || (typeof entry.started === 'string' &&
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{7}Z$/.test(entry.started) &&
      Number.isFinite(Date.parse(entry.started)) &&
      new Date(entry.started).toISOString() === entry.started.slice(0, 23) + 'Z')) &&
    (entry.responding === null || typeof entry.responding === 'boolean');
}

function validEntry(entry, raw = false) {
  if (raw) return validRawEntry(entry);
  if (!entry || typeof entry !== 'object' || Array.isArray(entry) || !Object.hasOwn(entry, 'responding')) return false;
  return Object.entries(entry).every(([key, value]) => {
    const kind = value === null ? 'null' : typeof value === 'boolean' ? String(value) :
      typeof value === 'string' ? 'text' : Number.isFinite(value) ? 'real' : 'invalid';
    if (!Object.hasOwn(kinds, key) || !kinds[key].includes(kind)) return false;
    if (key === 'pid') return Number.isSafeInteger(value) && value >= 1;
    return true;
  });
}

const fieldCases = Object.entries(kinds).map(([key, types]) =>
  `WHEN '${key}' THEN f.type IN (${sqlList(types)})`).join(' ');
const validSelectedSql = `CASE WHEN p.type <> 'object' THEN 0 ELSE
  json_type(p.value,'$.responding') IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM json_each(p.value) f WHERE NOT (CASE f.key ${fieldCases} ELSE 0 END)
    OR (f.type IN ('integer','real') AND abs(CAST(f.atom AS REAL)) > 1.7976931348623157e308)
    OR (f.key='pid' AND (f.atom NOT BETWEEN 1 AND 9007199254740991 OR f.atom <> CAST(f.atom AS INTEGER)))
  ) END`;

module.exports = { validEntry, validRawEntry, validSelectedSql };
