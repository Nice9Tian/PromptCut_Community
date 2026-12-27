/**
 * Pageless render-host UI prewarm suppression and render-worker prewarm coalescing tests.
 *
 * Covers:
 *   1. `isPagelessEditorHost` detection for `PROMPTCUT_NODE_PROFILE=host` and `PROMPTCUT_RENDER_BROKER`.
 *   2. `createUiRenderer` disabled mode (explicit option and env auto-detection): zero spawned
 *      workers, `disabled: true` status, no-op `prewarm`/`stop`, immediate rejection on `run`.
 *   3. `registerEditorSide` on pageless hosts: no `listening` prewarm listener, `/api/ui-render/status`
 *      reports `disabled: true`, `/api/ui-render/bake-batch` returns HTTP 503 for POST and 405 for GET.
 *   4. `createPrewarmCoalescer` (used by `scripts/render-worker.mjs`): bursts while in flight
 *      coalesce to at most one follow-up step using the latest URL, and prewarms are skipped or
 *      cancelled around `bake` jobs; plus an IPC startup/disconnect smoke check for the forked
 *      worker entrypoint.
 */
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  createUiRenderer,
  isPagelessEditorHost,
  PAGELESS_UI_DISABLED_ERROR,
} from '../../vision/ui-renderer.ts';
import { registerEditorSide } from '../../vision/routes.ts';
import { killWorker, renderWorkers } from '../../vision/worker-pool.ts';
import { createPrewarmCoalescer } from '../../lib/render-worker-prewarm.mjs';

const ROOT = path.resolve(fileURLToPath(import.meta.url), '..', '..', '..', '..');

function withEnv(overrides, fn) {
  const saved = new Map();
  for (const [k, v] of Object.entries(overrides)) {
    saved.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  const restore = () => {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  try {
    const out = fn();
    if (out && typeof out.then === 'function') return out.finally(restore);
    restore();
    return out;
  } catch (e) {
    restore();
    throw e;
  }
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('isPagelessEditorHost detects host profile and non-empty render broker', () => {
  assert.equal(isPagelessEditorHost({}), false);
  assert.equal(isPagelessEditorHost({ PROMPTCUT_NODE_PROFILE: 'pc' }), false);
  assert.equal(isPagelessEditorHost({ PROMPTCUT_RENDER_BROKER: '' }), false);
  assert.equal(isPagelessEditorHost({ PROMPTCUT_RENDER_BROKER: '   ' }), false);

  assert.equal(isPagelessEditorHost({ PROMPTCUT_NODE_PROFILE: 'host' }), true);
  assert.equal(isPagelessEditorHost({ PROMPTCUT_RENDER_BROKER: 'http://127.0.0.1:5499' }), true);
  assert.equal(
    isPagelessEditorHost({
      PROMPTCUT_NODE_PROFILE: 'host',
      PROMPTCUT_RENDER_BROKER: 'http://127.0.0.1:5499',
    }),
    true,
  );
});

test('createUiRenderer in disabled mode spawns zero workers and rejects run()', async () => {
  const before = renderWorkers.length;

  const explicit = createUiRenderer(ROOT, () => 'http://127.0.0.1:5400', { disabled: true });
  explicit.prewarm();
  assert.equal(renderWorkers.length, before, 'explicit disabled prewarm spawns no workers');
  assert.deepEqual(explicit.status(), {
    workers: 0,
    hot: 0,
    busy: 0,
    pending: 0,
    disabled: true,
    detail: [],
  });
  await assert.rejects(
    () => explicit.run({ opts: { url: 'http://127.0.0.1:5400/?export=1', out: '', frames: '0-0', fps: 30 } }),
    (err) => err instanceof Error && err.message === PAGELESS_UI_DISABLED_ERROR,
  );
  assert.equal(renderWorkers.length, before, 'failed run on disabled renderer spawns no workers');
  explicit.stop();

  await withEnv({ PROMPTCUT_NODE_PROFILE: 'host', PROMPTCUT_RENDER_BROKER: undefined }, async () => {
    const autoHost = createUiRenderer(ROOT, () => 'http://127.0.0.1:5400');
    autoHost.prewarm();
    assert.equal(renderWorkers.length, before, 'host-profile prewarm spawns no workers');
    assert.equal(autoHost.status().disabled, true);
    assert.equal(autoHost.status().workers, 0);
    await assert.rejects(
      () => autoHost.run({ opts: { url: 'http://127.0.0.1:5400/?export=1', out: '', frames: '0-0', fps: 30 } }),
      { message: PAGELESS_UI_DISABLED_ERROR },
    );
    autoHost.stop();
  });

  await withEnv({ PROMPTCUT_NODE_PROFILE: undefined, PROMPTCUT_RENDER_BROKER: 'http://127.0.0.1:5499' }, () => {
    const autoBroker = createUiRenderer(ROOT, () => 'http://127.0.0.1:5400');
    autoBroker.prewarm();
    assert.equal(renderWorkers.length, before, 'broker-mode prewarm spawns no workers');
    assert.equal(autoBroker.status().disabled, true);
    autoBroker.stop();
  });
});

test('registerEditorSide under PROMPTCUT_NODE_PROFILE=host skips prewarm and serves disabled status + 503 bake-batch', async (t) => {
  const before = renderWorkers.length;
  const routes = [];
  const server = http.createServer((req, res) => {
    const urlPath = String(req.url || '/').split('?')[0];
    const match = routes.find((r) => urlPath === r.route || urlPath.startsWith(`${r.route}/`));
    if (match) return match.handler(req, res, () => { res.statusCode = 404; res.end(); });
    res.statusCode = 404;
    res.end();
  });

  const viteServer = {
    httpServer: server,
    middlewares: {
      use(route, handler) {
        if (typeof route === 'string') routes.push({ route, handler });
      },
    },
  };

  const listeningBefore = server.listenerCount('listening');
  withEnv({ PROMPTCUT_NODE_PROFILE: 'host', PROMPTCUT_RENDER_BROKER: undefined }, () => {
    registerEditorSide(viteServer, ROOT);
  });

  assert.equal(
    server.listenerCount('listening'),
    listeningBefore,
    'pageless host must not register a listening prewarm hook',
  );

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  }));

  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  const statusRes = await fetch(`${base}/api/ui-render/status`);
  assert.equal(statusRes.status, 200);
  const statusJson = await statusRes.json();
  assert.deepEqual(statusJson, {
    ok: true,
    workers: 0,
    hot: 0,
    busy: 0,
    pending: 0,
    disabled: true,
    detail: [],
  });

  const getBakeRes = await fetch(`${base}/api/ui-render/bake-batch`);
  assert.equal(getBakeRes.status, 405);
  assert.deepEqual(await getBakeRes.json(), { ok: false, error: 'POST only' });

  const postBakeRes = await fetch(`${base}/api/ui-render/bake-batch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ project: { tracks: [] }, clips: [{ clipId: 'c1', t: 0 }] }),
  });
  assert.equal(postBakeRes.status, 503);
  assert.deepEqual(await postBakeRes.json(), {
    ok: false,
    error: PAGELESS_UI_DISABLED_ERROR,
  });

  assert.equal(renderWorkers.length, before, 'no render workers were spawned');
});

test('registerEditorSide in non-pageless mode clears prewarmTimer on httpServer close before it fires', (t) => {
  const before = renderWorkers.length;
  t.after(() => {
    while (renderWorkers.length > before) {
      killWorker(renderWorkers[renderWorkers.length - 1], new Error('test cleanup'));
    }
  });

  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });

  const httpServer = Object.assign(new EventEmitter(), {
    address: () => ({ port: 5190, address: '127.0.0.1', family: 'IPv4' }),
  });
  const routes = new Map();
  const viteServer = {
    httpServer,
    middlewares: {
      use(route, handler) {
        if (typeof route === 'string') routes.set(route, handler);
      },
    },
  };

  withEnv({ PROMPTCUT_NODE_PROFILE: undefined, PROMPTCUT_RENDER_BROKER: undefined }, () => {
    registerEditorSide(viteServer, ROOT);
  });

  assert.equal(
    httpServer.listenerCount('listening'),
    1,
    'non-pageless mode registers the listening prewarm hook',
  );

  // Confirm the renderer is actually enabled (not disabled) via /api/ui-render/status
  let statusCode = 0;
  let statusBody = '';
  routes.get('/api/ui-render/status')(
    { method: 'GET', url: '/' },
    {
      headersSent: false,
      setHeader() {},
      end(chunk) { statusBody = String(chunk ?? ''); },
      set statusCode(code) { statusCode = code; },
      get statusCode() { return statusCode; },
    },
  );
  assert.equal(statusCode, 200);
  assert.equal(JSON.parse(statusBody).disabled, false);

  // Listening schedules the 1000ms prewarmTimer; closing before 1000ms must cancel it
  httpServer.emit('listening');
  t.mock.timers.tick(500);
  assert.equal(renderWorkers.length, before, 'prewarm has not fired before 1000ms');

  httpServer.emit('close');
  t.mock.timers.tick(5000);
  assert.equal(
    renderWorkers.length,
    before,
    'closing httpServer before 1000ms clears prewarmTimer so zero workers are spawned',
  );
});

test('createPrewarmCoalescer coalesces bursts while in flight to at most one follow-up step with the latest URL', async () => {
  let chain = Promise.resolve();
  let enqueueCount = 0;
  let jobsInHand = 0;
  const started = [];
  const gates = [];

  const coalescer = createPrewarmCoalescer({
    enqueue: (fn) => {
      enqueueCount++;
      chain = chain.then(fn);
    },
    hasJobsInHand: () => jobsInHand > 0,
    runPrewarm: async (url) => {
      started.push(url);
      const gate = deferred();
      gates.push(gate);
      await gate.promise;
    },
  });

  // Invalid / empty URLs are ignored without touching the chain
  assert.equal(coalescer.request(''), false);
  assert.equal(coalescer.request(null), false);
  assert.equal(coalescer.request(undefined), false);
  assert.equal(enqueueCount, 0);

  // Start the first prewarm and let it enter `runPrewarm`
  assert.equal(coalescer.request('http://127.0.0.1:5400/?export=1&seq=0'), true);
  assert.equal(enqueueCount, 1);
  await Promise.resolve();
  assert.deepEqual(started, ['http://127.0.0.1:5400/?export=1&seq=0']);

  // Burst 50 prewarm prompts while the first prewarm is stuck in flight
  for (let i = 1; i <= 50; i++) {
    const enqueued = coalescer.request(`http://127.0.0.1:5400/?export=1&seq=${i}`);
    assert.equal(enqueued, i === 1, `only the first in-flight follow-up (#1) should enqueue (got ${enqueued} at #${i})`);
  }
  assert.equal(enqueueCount, 2, 'burst of 50 in-flight prewarms appends at most 1 follow-up step to chain');
  assert.equal(coalescer.pendingUrl, 'http://127.0.0.1:5400/?export=1&seq=50');

  // Unblock the first prewarm; only one follow-up runs, with the latest URL
  gates[0].resolve();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(started, [
    'http://127.0.0.1:5400/?export=1&seq=0',
    'http://127.0.0.1:5400/?export=1&seq=50',
  ]);
  assert.equal(coalescer.pendingUrl, null);

  gates[1].resolve();
  await chain;
  assert.equal(started.length, 2);
  assert.equal(enqueueCount, 2);
});

test('createPrewarmCoalescer cancels queued prewarm ahead of bake and ignores prewarms while bake is in hand', async () => {
  let chain = Promise.resolve();
  let enqueueCount = 0;
  let jobsInHand = 0;
  const events = [];
  const firstGate = deferred();

  const coalescer = createPrewarmCoalescer({
    enqueue: (fn) => {
      enqueueCount++;
      chain = chain.then(fn);
    },
    hasJobsInHand: () => jobsInHand > 0,
    runPrewarm: async (url) => {
      events.push(`prewarm:${url}`);
      if (url === 'u0') await firstGate.promise;
    },
  });

  // Start u0 and queue u1 behind it
  assert.equal(coalescer.request('u0'), true);
  await Promise.resolve();
  assert.deepEqual(events, ['prewarm:u0']);
  assert.equal(coalescer.request('u1'), true);
  assert.equal(coalescer.pendingUrl, 'u1');

  // A bake job arrives: increment jobsInHand, cancel pending prewarm, append bake
  jobsInHand++;
  coalescer.cancelPending();
  assert.equal(coalescer.pendingUrl, null);
  chain = chain.then(async () => {
    events.push('bake:1');
    jobsInHand--;
  });

  // Additional prewarm prompts while bake is in hand must be ignored
  const beforeEnqueue = enqueueCount;
  assert.equal(coalescer.request('u2'), false);
  assert.equal(coalescer.request('u3'), false);
  assert.equal(enqueueCount, beforeEnqueue);

  firstGate.resolve();
  await chain;

  // u1 was never executed before bake:1
  assert.deepEqual(events, ['prewarm:u0', 'bake:1']);

  // Once bake completes (jobsInHand === 0), subsequent prewarms work normally again
  assert.equal(coalescer.request('u4'), true);
  await chain;
  assert.deepEqual(events, ['prewarm:u0', 'bake:1', 'prewarm:u4']);
});

test('render-worker entrypoint emits ready over IPC and exits cleanly on disconnect', async () => {
  const workerPath = path.join(ROOT, 'scripts', 'render-worker.mjs');
  const child = fork(workerPath, [], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    windowsHide: true,
    env: { ...process.env, PROMPTCUT_WORKER_IDLE_MS: '0' },
  });

  try {
    const ready = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for render-worker ready message')), 15_000);
      child.once('message', (msg) => { clearTimeout(timer); resolve(msg); });
      child.once('error', (err) => { clearTimeout(timer); reject(err); });
      child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`render-worker exited before ready (code ${code})`)); });
    });
    assert.deepEqual(ready, { type: 'ready' });

    const exitCode = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for render-worker to exit after disconnect')), 15_000);
      child.once('exit', (code) => { clearTimeout(timer); resolve(code); });
      child.disconnect();
    });
    assert.equal(exitCode, 0);
  } finally {
    if (child.exitCode === null && !child.killed) child.kill('SIGKILL');
  }
});
