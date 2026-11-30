'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createCollector } = require('../lib/health/collector.cjs');
const { createPgStore } = require('../lib/health/postgres/store-pg.cjs');

const WORKER_SCRIPT = path.join(__dirname, '..', 'scripts', 'health-worker.cjs');
const REPO_ROOT = path.resolve(__dirname, '..');

function makeTempRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ultron-p8-diag-'));
  fs.mkdirSync(path.join(dir, '.ultron'), { recursive: true });
  return dir;
}

test('measures real Windows collect-health.ps1 startup timing vs 40s/90s smoke windows', async () => {
  const collect = createCollector(REPO_ROOT);
  const t0 = Date.now();
  const sample = await collect(30);
  const collectMs = Date.now() - t0;
  assert.ok(sample && typeof sample.id === 'string' && typeof sample.time === 'string');
  assert.ok(collectMs < 46000, `collect(30) exceeded 46s: ${collectMs}ms`);
  console.log(JSON.stringify({ diag: 'collect30_first_deep_ms', collectMs }));
});

test('isolated health-worker.cjs handles PG outage cleanly (exitCode=1, lockfile cleaned, zero production impact)', async () => {
  const tempRoot = makeTempRoot();
  try {
    const t0 = Date.now();
    const res = await new Promise(resolve => {
      const child = spawn(process.execPath, [WORKER_SCRIPT, '--background'], {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          ULTRON_HEALTH_ROOT: tempRoot,
          ULTRON_HEALTH_DB: 'postgres',
          ULTRON_PG_URL: 'postgresql://ultron_health:x@127.0.0.1:54399/ultron_health_dev',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', d => { stdout += d; });
      child.stderr.on('data', d => { stderr += d; });
      child.on('exit', code => resolve({ code, stdout, stderr, elapsedMs: Date.now() - t0 }));
    });
    assert.equal(res.code, 1);
    assert.match(res.stderr, /ECONNREFUSED|timeout/i);
    assert.equal(fs.existsSync(path.join(tempRoot, '.ultron', 'health-worker.lock')), false);
    console.log(JSON.stringify({ diag: 'pg_outage_startup', elapsedMs: res.elapsedMs, code: res.code }));
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('isolated health-worker.cjs foreground & detached SQLite startup + duplicate-worker refusal in temp root', async () => {
  const tempRoot = makeTempRoot();
  let child1 = null;
  try {
    const t0 = Date.now();
    child1 = spawn(process.execPath, [WORKER_SCRIPT], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        ULTRON_HEALTH_ROOT: tempRoot,
        ULTRON_HEALTH_DB: 'sqlite',
      },
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
    });

    const lockPath = path.join(tempRoot, '.ultron', 'health-worker.lock');
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline && !fs.existsSync(lockPath)) {
      await new Promise(r => setTimeout(r, 100));
    }
    assert.equal(fs.existsSync(lockPath), true, 'lockfile must be created in isolated tempRoot');
    const lockMs = Date.now() - t0;

    // Duplicate worker in same tempRoot must refuse immediately and exit 0
    const dup = await new Promise(resolve => {
      const c2 = spawn(process.execPath, [WORKER_SCRIPT, '--background'], {
        cwd: REPO_ROOT,
        env: { ...process.env, ULTRON_HEALTH_ROOT: tempRoot, ULTRON_HEALTH_DB: 'sqlite' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      c2.stdout.on('data', d => { out += d; });
      c2.on('exit', code => resolve({ code, out }));
    });
    assert.equal(dup.code, 0);
    assert.match(dup.out, /already running/i);
    console.log(JSON.stringify({ diag: 'isolated_detached_lock_ms', lockMs }));
  } finally {
    if (child1?.pid) { try { process.kill(child1.pid, 'SIGTERM'); } catch {} }
    await new Promise(r => setTimeout(r, 300));
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

const pgUrl = process.env.ULTRON_PG_TEST_URL || '';
test('isolated dev-PG worker startup timing (store.init -> starting -> collect -> running)', { skip: !pgUrl ? 'ULTRON_PG_TEST_URL not set' : false }, async () => {
  const { withIsolatedPgEnv } = require('./pg-test-isolation.cjs');
  await withIsolatedPgEnv(pgUrl, async ({ pgUrl: isolatedPgUrl, pool }) => {
    const tempRoot = makeTempRoot();
    const store = createPgStore({ pool });
    let child = null;
    try {
      await store.init();
      await store.set('config', { enabled: true, intervalSeconds: 30, retentionDays: 7 });

      const t0 = Date.now();
      child = spawn(process.execPath, [WORKER_SCRIPT, '--background'], {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          ULTRON_HEALTH_ROOT: tempRoot,
          ULTRON_HEALTH_DB: 'postgres',
          ULTRON_PG_URL: isolatedPgUrl,
        },
        detached: true,
        windowsHide: true,
        stdio: 'ignore',
      });

      let startingAt = null;
      let runningAt = null;
      const deadline = Date.now() + 85000;
      while (Date.now() < deadline) {
        const w = await store.setting('worker', {});
        if (!startingAt && w.status === 'starting') startingAt = Date.now() - t0;
        if (w.status === 'running') { runningAt = Date.now() - t0; break; }
        await new Promise(r => setTimeout(r, 500));
      }
      assert.ok(startingAt !== null, 'worker must reach starting status');
      assert.ok(runningAt !== null, 'worker must reach running status within 85s');
      assert.ok((await store.historyBounds()).count >= 1, 'at least 1 sample must be persisted');
      const diagPath = path.join(tempRoot, '.ultron', 'health-worker-startup.jsonl');
      assert.equal(fs.existsSync(diagPath), true, 'startup diagnostic log must be written');
      const diagText = fs.readFileSync(diagPath, 'utf8');
      assert.equal(diagText.includes('postgresql://'), false, 'diagnostic log must never contain connection URL');
      console.log(JSON.stringify({ diag: 'isolated_pg_worker_startup', startingMs: startingAt, runningMs: runningAt }));
    } finally {
      if (child?.pid) { try { process.kill(child.pid, 'SIGTERM'); } catch {} }
      await new Promise(r => setTimeout(r, 300));
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});

test('worker-diagnostics allowlists fields, redacts URLs, and enforces bounded retention', () => {
  const { allowlistDiagnostic, recordStartupDiagnostic } = require('../lib/health/worker-diagnostics.cjs');
  const tempRoot = makeTempRoot();
  try {
    const filtered = allowlistDiagnostic({
      source: 'health-worker',
      stage: 'init_error',
      dbMode: 'postgres',
      pgUrlPresent: true,
      pid: 1234,
      reasonCode: 'PG_AUTH_FAILED',
      errorClass: 'postgresql://ultron_health:SECRET_PW@127.0.0.1:5432/ultron_health',
      rawStderr: 'SHOULD_NOT_APPEAR',
      stack: 'SHOULD_NOT_APPEAR',
      telemetry: { cpu: 99 },
    });
    assert.equal(filtered.rawStderr, undefined);
    assert.equal(filtered.stack, undefined);
    assert.equal(filtered.telemetry, undefined);
    assert.equal(filtered.errorClass.includes('SECRET_PW'), false);

    for (let i = 0; i < 12; i++) {
      recordStartupDiagnostic(tempRoot, { source: 'health-worker', stage: 'init_start', pid: i }, { maxLines: 5 });
    }
    const lines = fs.readFileSync(path.join(tempRoot, '.ultron', 'health-worker-startup.jsonl'), 'utf8').trim().split(/\r?\n/);
    assert.equal(lines.length, 5);
    assert.equal(JSON.parse(lines[4]).pid, 11);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

function spawnWorkerWait(tempRoot, extraEnv = {}, args = []) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, ULTRON_HEALTH_ROOT: tempRoot, ...extraEnv };
    if (!Object.hasOwn(extraEnv, 'ULTRON_PG_URL')) delete env.ULTRON_PG_URL;
    if (!Object.hasOwn(extraEnv, 'PGPASSWORD')) delete env.PGPASSWORD;
    const child = spawn(process.execPath, [WORKER_SCRIPT, ...args], {
      cwd: REPO_ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', c => { stdout += c; });
    child.stderr.on('data', c => { stderr += c; });
    child.on('error', reject);
    child.on('close', code => resolve({ code, stdout, stderr }));
  });
}

test('isolated health-worker.cjs records allowlisted diagnostics for absent PG URL, PG outage, early exit, and duplicate worker without secrets', async () => {
  // 1. PG outage / invalid unreachable URL with embedded secret -> secret never persisted
  const tempRoot1 = makeTempRoot();
  try {
    const res1 = await spawnWorkerWait(tempRoot1, {
      ULTRON_HEALTH_DB: 'postgres',
      ULTRON_PG_URL: 'postgresql://ultron_health:TOP_SECRET_999@127.0.0.1:59998/ultron_health',
    });
    assert.equal(res1.code, 1);
    const diagRaw1 = fs.readFileSync(path.join(tempRoot1, '.ultron', 'health-worker-startup.jsonl'), 'utf8');
    assert.equal(diagRaw1.includes('TOP_SECRET_999'), false);
    assert.equal(diagRaw1.includes('postgresql://'), false);
    const events1 = diagRaw1.trim().split(/\r?\n/).map(l => JSON.parse(l));
    assert.ok(events1.some(e => e.stage === 'init_error' && e.pgUrlPresent === true && e.reasonCode === 'PG_UNREACHABLE'));
  } finally {
    fs.rmSync(tempRoot1, { recursive: true, force: true });
  }

  // 2. Absent PG URL -> pgUrlPresent=false recorded
  const tempRoot2 = makeTempRoot();
  try {
    const env2 = { ...process.env, ULTRON_HEALTH_ROOT: tempRoot2, ULTRON_HEALTH_DB: 'postgres' };
    delete env2.ULTRON_PG_URL;
    delete env2.PGPASSWORD;
    const res2 = await spawnWorkerWait(tempRoot2, { ULTRON_HEALTH_DB: 'postgres', PGPORT: '59997' });
    assert.equal(res2.code, 1);
    const events2 = fs.readFileSync(path.join(tempRoot2, '.ultron', 'health-worker-startup.jsonl'), 'utf8')
      .trim().split(/\r?\n/).map(l => JSON.parse(l));
    assert.ok(events2.some(e => e.stage === 'init_error' && e.pgUrlPresent === false));
  } finally {
    fs.rmSync(tempRoot2, { recursive: true, force: true });
  }

  // 3. Early exit (--background with disabled config in SQLite) -> early_exit CONFIG_DISABLED
  const tempRoot3 = makeTempRoot();
  try {
    const { createStore } = require('../lib/health/core.cjs');
    const st3 = createStore(tempRoot3);
    st3.set('config', { enabled: false, intervalSeconds: 30, retentionDays: 7 });
    st3.close?.();
    const res3 = await spawnWorkerWait(tempRoot3, { ULTRON_HEALTH_DB: 'sqlite' }, ['--background']);
    assert.equal(res3.code, 0);
    const events3 = fs.readFileSync(path.join(tempRoot3, '.ultron', 'health-worker-startup.jsonl'), 'utf8')
      .trim().split(/\r?\n/).map(l => JSON.parse(l));
    assert.ok(events3.some(e => e.stage === 'early_exit' && e.reasonCode === 'CONFIG_DISABLED'));
  } finally {
    try { fs.rmSync(tempRoot3, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
  }

  // 4. Duplicate worker lock -> ownership_busy LOCK_HELD
  const tempRoot4 = makeTempRoot();
  try {
    fs.writeFileSync(path.join(tempRoot4, '.ultron', 'health-worker.lock'), JSON.stringify({ pid: process.pid, nonce: 'busy-nonce' }));
    const res4 = await spawnWorkerWait(tempRoot4, { ULTRON_HEALTH_DB: 'sqlite' }, ['--background']);
    assert.equal(res4.code, 0);
    const events4 = fs.readFileSync(path.join(tempRoot4, '.ultron', 'health-worker-startup.jsonl'), 'utf8')
      .trim().split(/\r?\n/).map(l => JSON.parse(l));
    assert.ok(events4.some(e => e.stage === 'ownership_busy' && e.reasonCode === 'LOCK_HELD'));
  } finally {
    fs.rmSync(tempRoot4, { recursive: true, force: true });
  }
});

test('API /api/monitor start spawns detached health-worker in isolated temp root and records diagnostics', async () => {
  const ts = require('typescript');
  const Module = require('node:module');
  const tempRoot = makeTempRoot();
  const prevRoot = process.env.ULTRON_HEALTH_ROOT;
  const prevDb = process.env.ULTRON_HEALTH_DB;
  let workerPid = null;
  const origResolve = Module._resolveFilename;
  const origTsExt = Module._extensions['.ts'];
  try {
    process.env.ULTRON_HEALTH_ROOT = tempRoot;
    process.env.ULTRON_HEALTH_DB = 'sqlite';

    Module._resolveFilename = function (request, parent, isMain, options) {
      if (request.startsWith('@/')) {
        return origResolve.call(this, path.join(REPO_ROOT, request.slice(2)), parent, isMain, options);
      }
      return origResolve.call(this, request, parent, isMain, options);
    };
    Module._extensions['.ts'] = function (module, filename) {
      const src = fs.readFileSync(filename, 'utf8');
      const transpiled = ts.transpileModule(src, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
      }).outputText;
      return module._compile(transpiled, filename);
    };

    const routePath = path.join(REPO_ROOT, 'app', 'api', 'monitor', 'route.ts');
    delete require.cache[routePath];
    const routeMod = require(routePath);

    const req = new Request('http://127.0.0.1:3000/api/monitor', {
      method: 'POST',
      headers: {
        Host: '127.0.0.1:3000',
        Origin: 'http://127.0.0.1:3000',
        'Sec-Fetch-Site': 'same-origin',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ action: 'start' }),
    });
    const res = await routeMod.POST(req);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);

    const deadline = Date.now() + 15000;
    let events = [];
    while (Date.now() < deadline) {
      const diagFile = path.join(tempRoot, '.ultron', 'health-worker-startup.jsonl');
      if (fs.existsSync(diagFile)) {
        events = fs.readFileSync(diagFile, 'utf8').trim().split(/\r?\n/).map(l => JSON.parse(l));
        const running = events.find(e => e.stage === 'running');
        if (running) {
          workerPid = running.pid;
          break;
        }
      }
      await new Promise(r => setTimeout(r, 250));
    }
    assert.ok(events.some(e => e.source === 'api-monitor' && e.stage === 'spawn_ok'));
    assert.ok(events.some(e => e.source === 'health-worker' && e.stage === 'running'), 'detached worker must reach running');
  } finally {
    Module._resolveFilename = origResolve;
    if (origTsExt) Module._extensions['.ts'] = origTsExt;
    else delete Module._extensions['.ts'];
    if (prevRoot === undefined) delete process.env.ULTRON_HEALTH_ROOT;
    else process.env.ULTRON_HEALTH_ROOT = prevRoot;
    if (prevDb === undefined) delete process.env.ULTRON_HEALTH_DB;
    else process.env.ULTRON_HEALTH_DB = prevDb;
    if (workerPid) { try { process.kill(workerPid, 'SIGTERM'); } catch {} }
    await new Promise(r => setTimeout(r, 300));
    try { fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
  }
});

test('API /api/monitor start spawns detached health-worker into isolated dev-PG schema and reaches running', {
  skip: !pgUrl ? 'ULTRON_PG_TEST_URL not set' : false,
}, async () => {
  const ts = require('typescript');
  const Module = require('node:module');
  const { withIsolatedPgEnv } = require('./pg-test-isolation.cjs');
  await withIsolatedPgEnv(pgUrl, async ({ pgUrl: isolatedPgUrl, pool }) => {
    const tempRoot = makeTempRoot();
    const store = createPgStore({ pool });
    const prevRoot = process.env.ULTRON_HEALTH_ROOT;
    const prevDb = process.env.ULTRON_HEALTH_DB;
    const prevPgUrl = process.env.ULTRON_PG_URL;
    let workerPid = null;
    const origResolve = Module._resolveFilename;
    const origTsExt = Module._extensions['.ts'];
    try {
      await store.init();
      process.env.ULTRON_HEALTH_ROOT = tempRoot;
      process.env.ULTRON_HEALTH_DB = 'postgres';
      process.env.ULTRON_PG_URL = isolatedPgUrl;

      Module._resolveFilename = function (request, parent, isMain, options) {
        if (request.startsWith('@/')) {
          return origResolve.call(this, path.join(REPO_ROOT, request.slice(2)), parent, isMain, options);
        }
        return origResolve.call(this, request, parent, isMain, options);
      };
      Module._extensions['.ts'] = function (module, filename) {
        const src = fs.readFileSync(filename, 'utf8');
        const transpiled = ts.transpileModule(src, {
          compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
        }).outputText;
        return module._compile(transpiled, filename);
      };

      const routePath = path.join(REPO_ROOT, 'app', 'api', 'monitor', 'route.ts');
      delete require.cache[routePath];
      const routeMod = require(routePath);

      const req = new Request('http://127.0.0.1:3000/api/monitor', {
        method: 'POST',
        headers: {
          Host: '127.0.0.1:3000',
          Origin: 'http://127.0.0.1:3000',
          'Sec-Fetch-Site': 'same-origin',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ action: 'start' }),
      });
      const res = await routeMod.POST(req);
      assert.equal(res.status, 200);

      const deadline = Date.now() + 85000;
      let events = [];
      while (Date.now() < deadline) {
        const w = await store.setting('worker', {});
        const diagFile = path.join(tempRoot, '.ultron', 'health-worker-startup.jsonl');
        if (fs.existsSync(diagFile)) {
          events = fs.readFileSync(diagFile, 'utf8').trim().split(/\r?\n/).map(l => JSON.parse(l));
        }
        if (w.status === 'running' && events.some(e => e.source === 'health-worker' && e.stage === 'running')) {
          workerPid = w.pid;
          break;
        }
        await new Promise(r => setTimeout(r, 500));
      }
      assert.ok(events.some(e => e.source === 'api-monitor' && e.stage === 'spawn_ok' && e.dbMode === 'postgres' && e.pgUrlPresent === true));
      assert.ok(events.some(e => e.source === 'health-worker' && e.stage === 'running' && e.dbMode === 'postgres'));
      const rawDiag = fs.readFileSync(path.join(tempRoot, '.ultron', 'health-worker-startup.jsonl'), 'utf8');
      assert.equal(rawDiag.includes('postgresql://'), false);
    } finally {
      Module._resolveFilename = origResolve;
      if (origTsExt) Module._extensions['.ts'] = origTsExt;
      else delete Module._extensions['.ts'];
      if (prevRoot === undefined) delete process.env.ULTRON_HEALTH_ROOT;
      else process.env.ULTRON_HEALTH_ROOT = prevRoot;
      if (prevDb === undefined) delete process.env.ULTRON_HEALTH_DB;
      else process.env.ULTRON_HEALTH_DB = prevDb;
      if (prevPgUrl === undefined) delete process.env.ULTRON_PG_URL;
      else process.env.ULTRON_PG_URL = prevPgUrl;
      if (workerPid) { try { process.kill(workerPid, 'SIGTERM'); } catch {} }
      await new Promise(r => setTimeout(r, 300));
      try { fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
    }
  });
});
