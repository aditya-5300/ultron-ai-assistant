'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const http = require('node:http');
const { spawn, execFileSync } = require('node:child_process');
const { createPgStore } = require('../lib/health/postgres/store-pg.cjs');

const REPO_ROOT = path.resolve(__dirname, '..');
const NEXT_BIN = path.join(REPO_ROOT, 'node_modules', 'next', 'dist', 'bin', 'next');

function makeTempRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ultron-next-e2e-'));
  fs.mkdirSync(path.join(dir, '.ultron'), { recursive: true });
  return dir;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = addr && typeof addr === 'object' ? addr.port : 0;
      srv.close(err => {
        if (err) return reject(err);
        if (!port || port === 3000) return reject(new Error(`UNSAFE_OR_INVALID_PORT:${port}`));
        resolve(port);
      });
    });
  });
}

function postMonitor(port, action, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ action });
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: '/api/monitor',
      method: 'POST',
      headers: {
        Host: `127.0.0.1:${port}`,
        Origin: `http://127.0.0.1:${port}`,
        'Sec-Fetch-Site': 'same-origin',
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      },
      timeout: timeoutMs,
    }, res => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { raw += chunk; });
      res.on('end', () => {
        let parsed = raw;
        try { parsed = JSON.parse(raw); } catch {}
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('HTTP_TIMEOUT')));
    req.write(body);
    req.end();
  });
}

function killPidTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') {
    try { execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
  } else {
    try { process.kill(pid, 'SIGTERM'); } catch {}
  }
}

const pgUrl = process.env.ULTRON_PG_TEST_URL || '';

test('isolated Next.js server -> POST /api/monitor start -> detached PG worker -> >=2 persisted samples -> clean shutdown', {
  skip: !pgUrl ? 'ULTRON_PG_TEST_URL not set' : false,
  timeout: 150000,
}, async () => {
  const { withIsolatedPgEnv } = require('./pg-test-isolation.cjs');
  await withIsolatedPgEnv(pgUrl, async ({ pgUrl: isolatedPgUrl, pool, schema }) => {
    const tempRoot = makeTempRoot();
    assert.notEqual(path.resolve(tempRoot), path.resolve(REPO_ROOT));
    const port = await getFreePort();
    assert.notEqual(port, 3000);
    const distDir = `.next-test-${process.pid}-${Date.now()}`;
    const distDirAbs = path.join(REPO_ROOT, distDir);
    const store = createPgStore({ pool });
    let nextChild = null;
    let workerPid = null;

    try {
      await store.init();
      await store.set('config', { enabled: true, intervalSeconds: 15, retentionDays: 7 });

      nextChild = spawn(process.execPath, [NEXT_BIN, 'dev', '-p', String(port), '-H', '127.0.0.1'], {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          ULTRON_NEXT_DIST_DIR: distDir,
          ULTRON_HEALTH_ROOT: tempRoot,
          ULTRON_HEALTH_DB: 'postgres',
          ULTRON_PG_URL: isolatedPgUrl,
        },
        windowsHide: true,
        stdio: 'ignore',
      });

      const t0 = Date.now();
      let readyAt = null;
      const readyDeadline = Date.now() + 45000;
      while (Date.now() < readyDeadline) {
        try {
          const st = await postMonitor(port, 'state', 5000);
          if (st.status === 200) {
            readyAt = Date.now() - t0;
            break;
          }
        } catch {}
        await new Promise(r => setTimeout(r, 1000));
      }
      assert.ok(readyAt !== null, 'isolated Next.js server must become ready');

      const startRes = await postMonitor(port, 'start', 10000);
      assert.equal(startRes.status, 200);
      assert.equal(startRes.body?.ok, true);

      let startingAt = null;
      let runningAt = null;
      let firstHb = null;
      let advancedHb = false;
      let finalSamples = 0;

      const smokeDeadline = Date.now() + 90000;
      while (Date.now() < smokeDeadline) {
        const st = await postMonitor(port, 'state', 5000);
        const b = st.body || {};
        const w = b.worker || {};
        if (!startingAt && w.status === 'starting') startingAt = Date.now() - t0;
        if (w.status === 'running') {
          if (!runningAt) runningAt = Date.now() - t0;
          if (!workerPid && w.pid) workerPid = w.pid;
          if (firstHb === null && w.heartbeat) firstHb = Number(w.heartbeat);
          else if (firstHb !== null && Number(w.heartbeat) > firstHb) advancedHb = true;
          finalSamples = Number(b.totalSamples || 0);
          if (b.collectorAlive && advancedHb && finalSamples >= 2) break;
        }
        await new Promise(r => setTimeout(r, 2000));
      }

      assert.ok(runningAt !== null, 'PG worker must reach running status via HTTP /api/monitor');
      assert.equal(advancedHb, true, 'worker heartbeat must advance');
      assert.ok(finalSamples >= 2, `expected >= 2 persisted PG samples, got ${finalSamples}`);

      const diagFile = path.join(tempRoot, '.ultron', 'health-worker-startup.jsonl');
      assert.equal(fs.existsSync(diagFile), true);
      const rawDiag = fs.readFileSync(diagFile, 'utf8');
      assert.equal(rawDiag.includes('postgresql://'), false, 'diagnostics must not leak PG URL');
      const events = rawDiag.trim().split(/\r?\n/).map(l => JSON.parse(l));
      assert.ok(events.some(e => e.source === 'api-monitor' && e.stage === 'spawn_requested' && e.dbMode === 'postgres' && e.pgUrlPresent === true));
      assert.ok(events.some(e => e.source === 'api-monitor' && e.stage === 'spawn_ok'));
      assert.ok(events.some(e => e.source === 'health-worker' && e.stage === 'init_start' && e.dbMode === 'postgres'));
      assert.ok(events.some(e => e.source === 'health-worker' && e.stage === 'init_ok'));
      assert.ok(events.some(e => e.source === 'health-worker' && e.stage === 'running'));

      console.log(JSON.stringify({
        diag: 'isolated_nextjs_pg_e2e',
        schema,
        port,
        readyMs: readyAt,
        startingMs: startingAt,
        runningMs: runningAt,
        workerPid,
        totalSamples: finalSamples,
      }));
    } finally {
      if (workerPid) killPidTree(workerPid);
      if (nextChild?.pid) killPidTree(nextChild.pid);
      await new Promise(r => setTimeout(r, 500));
      try { fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
      try { fs.rmSync(distDirAbs, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
    }
  });
});
