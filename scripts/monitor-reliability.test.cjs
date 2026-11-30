const { test } = require('node:test');
const assert = require('node:assert/strict');
const { monitorRequest, latestRefresh } = require('../lib/health/monitor-client.ts');
const { freshness, recentHeartbeat, collectionHeartbeat } = require('../lib/health/monitor-status.cjs');
const { publicFailure } = require('../lib/health/monitor-errors.cjs');

function emptyState() {
  return { config: { enabled: false, intervalSeconds: 30, retentionDays: 7 }, worker: {}, collectorAlive: false,
    freshness: 'missing', stale: true, latest: null, history: [], issues: [], kb: [], events: [], analyses: [], totalSamples: 0 };
}

test('monitor requests require JSON and preserve structured API errors only', async () => {
  const payload = { action: 'state' };
  const data = await monitorRequest(payload, async (url, options) => {
    assert.equal(url, '/api/monitor');
    assert.equal(options.redirect, 'manual');
    assert.equal(options.headers.Accept, 'application/json');
    return Response.json(emptyState());
  });
  assert.deepEqual(data, emptyState());
  for (const [reply, message] of [
    [publicFailure('COLLECTOR_REQUIRED'), /state .*400.*Start the collector first/],
    [new Response('<private>', { status: 404, headers: { 'content-type': 'text/html' } }), /state .*404.*text\/html.*expected JSON/],
    [new Response('<private>', { headers: { 'content-type': 'application/json' } }), /invalid JSON/],
    [new Response(null, { status: 307 }), /unexpected redirect/],
    [{ headers: new Headers(), status: 0, type: 'opaqueredirect' }, /unexpected redirect/],
    [{ headers: new Headers(), status: 200, redirected: true }, /unexpected redirect/],
  ]) {
    await assert.rejects(monitorRequest(payload, async () => reply),
      error => message.test(error.message) && !error.message.includes('private'));
  }
});

test('only the latest refresh publishes either state or error; recovery clears the poll error', async () => {
  const pending = [], results = [], errors = [];
  const poll = latestRefresh(() => new Promise((resolve, reject) => pending.push({ resolve, reject })),
    value => results.push(value), value => errors.push(value));
  const oldSuccess = poll.run(), oldError = poll.run(), current = poll.run();
  pending[2].reject(new Error('offline'));
  await current;
  pending[0].resolve('obsolete');
  pending[1].reject(new Error('obsolete'));
  await Promise.all([oldSuccess, oldError]);
  assert.deepEqual(results, []);
  assert.deepEqual(errors, ['offline']);
  const recovered = poll.run();
  pending[3].resolve('new');
  await recovered;
  const disposed = poll.run();
  poll.invalidate();
  pending[4].resolve('after unmount');
  await disposed;
  assert.deepEqual(results, ['new']);
  assert.deepEqual(errors, ['offline', '']);
});

test('sample freshness is independent of worker liveness and respects exact age limits', () => {
  const now = Date.UTC(2026, 0, 1);
  const sample = age => ({ time: new Date(now - age).toISOString() });
  assert.equal(freshness(null, 30, now), 'missing');
  for (const time of [null, '', 'not-a-date', '2026-02-30T00:00:00.000Z']) {
    assert.equal(freshness({ time }, 30, now), 'invalid');
  }
  assert.equal(freshness(sample(-1), 30, now), 'future');
  assert.equal(recentHeartbeat(now - 45000, now), true);
  for (const heartbeat of [undefined, NaN, 'invalid', now + 1, now - 45001]) assert.equal(recentHeartbeat(heartbeat, now), false);
  for (const [cadence, limit] of [[15, 90000], [30, 90000], [120, 360000]]) {
    assert.equal(freshness(sample(limit), cadence, now), 'fresh');
    assert.equal(freshness(sample(limit + 1), cadence, now), 'stale');
  }
});

test('periodic pulses do not clear a failed collection before commit', () => {
  const writes = [];
  const beat = collectionHeartbeat((status, error) => writes.push({ status, error }));
  beat.pulse();
  beat.failed();
  beat.pulse();
  beat.pulse();
  assert.equal(writes[0].status, 'starting');
  assert.equal(writes[1].status, 'collection-error');
  assert.ok(writes[1].error);
  assert.deepEqual(writes[2], writes[1]);
  assert.deepEqual(writes[3], writes[1]);
  beat.committed();
  beat.pulse();
  assert.deepEqual(writes.at(-1), { status: 'running', error: null });
});

test('malformed HTTP 200 states never replace the last valid snapshot', async () => {
  let next = emptyState();
  const published = [], errors = [];
  const poll = latestRefresh(() => monitorRequest({ action: 'state' }, async () => Response.json(next)),
    value => published.push(value), message => errors.push(message));
  await poll.run();
  for (const invalid of [{}, { ...emptyState(), history: [{}] }, { ...emptyState(), latest: {} },
    { ...emptyState(), issues: [null] }, { ...emptyState(), config: { enabled: false } },
    { ...emptyState(), kb: [{}] }, { ...emptyState(), events: [{}] }, { ...emptyState(), stale: false }]) {
    next = invalid;
    await poll.run();
    assert.match(errors.at(-1), /invalid monitoring state/);
    assert.deepEqual(published, [emptyState()]);
  }
  next = emptyState();
  await poll.run();
  assert.equal(errors.at(-1), '');
  assert.equal(published.length, 2);
});

test('error responses contain only known codes; UI never copies exception text', async () => {
  const secret = 'privateToken123';
  assert.deepEqual(await publicFailure(secret).json(), { code: 'ACTION_FAILED' });
  for (const code of [undefined, secret, '__proto__', 'toString', { code: 'REQUEST_DENIED' }]) {
    await assert.rejects(monitorRequest({ action: 'state' }, async () =>
      Response.json({ code, error: secret }, { status: 400 })),
    { message: 'Monitoring state (HTTP 400, application/json): Monitoring request failed.' });
  }
  await assert.rejects(monitorRequest({ action: 'state' }, async () => publicFailure('REQUEST_DENIED', 403)),
    { message: 'Monitoring state (HTTP 403, application/json): Monitoring request not permitted.' });
});

test('slow periodic poll survives multiple ticks; an explicit refresh still takes precedence', async context => {
  context.mock.timers.enable({ apis: ['setInterval'] });
  const pending = [], published = [];
  const poll = latestRefresh(() => new Promise(resolve => pending.push(resolve)),
    value => published.push(value), () => {});
  const first = poll.run(true);
  const timer = setInterval(() => { void poll.run(true); }, 15000);
  try {
    context.mock.timers.tick(15000);
    context.mock.timers.tick(15000);
    assert.equal(pending.length, 1);
    pending[0]('slow but current');
    await first;
    const next = poll.run(true);
    const explicit = poll.run();
    assert.equal(pending.length, 3);
    pending[1]('obsolete');
    await next;
    context.mock.timers.tick(15000);
    assert.equal(pending.length, 3);
    pending[2]('explicit');
    await explicit;
    assert.deepEqual(published, ['slow but current', 'explicit']);
  } finally { clearInterval(timer); }
});
