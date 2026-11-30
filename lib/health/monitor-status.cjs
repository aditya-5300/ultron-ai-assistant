function freshness(latest, intervalSeconds, now = Date.now()) {
  if (!latest) return 'missing';
  const time = typeof latest.time === 'string' ? Date.parse(latest.time) : NaN;
  if (!Number.isFinite(time) || new Date(time).toISOString() !== latest.time) return 'invalid';
  if (time > now) return 'future';
  return now - time > Math.max(90000, intervalSeconds * 3000) ? 'stale' : 'fresh';
}

function recentHeartbeat(time, now = Date.now()) {
  return Number.isFinite(time) && time > 0 && time <= now && now - time <= 45000;
}

function collectionHeartbeat(write) {
  let status = 'starting', error = null;
  return {
    pulse(stopping = false) { write(stopping ? 'stopping' : status, error); },
    failed() { status = 'collection-error'; error = 'Telemetry collection failed; old samples are not current.'; write(status, error); },
    committed() { status = 'running'; error = null; write(status, error); },
    stopped() { write('stopped', error); },
  };
}

module.exports = { freshness, recentHeartbeat, collectionHeartbeat };
