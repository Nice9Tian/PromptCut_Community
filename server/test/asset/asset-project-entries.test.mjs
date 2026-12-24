/**
 * Assets isolated by project: entry points not covered by `asset-project-http.test.mjs`
 * (design `docs/plan/three-versions-018-design.md` "Asset Protocol" table).
 * Actual asset service, media routing, and shot thumbnail modules run on loopback HTTP,
 * with authority residing in the injected fixture (projects A and B each have one rw ticket).
 * Same hash enters only A initially: B cannot read, enqueue, or finalize at any entry point;
 * after revoking A, stream being read by A is closed, while B is unaffected.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { startAssetProjectFixture } from '../fixtures/asset-project-service.mjs';

const bytes = Buffer.from('project owned media for the remaining entries');
const hash = crypto.createHash('sha256').update(bytes).digest('hex');
const request = (f, project, url, options = {}) => fetch(`${f.base}${url}`, { ...options, headers: { Authorization: `Bearer ${project}-rw`, ...options.headers } });
const status = async (f, project, url, options) => { const r = await request(f, project, url, options); await r.arrayBuffer(); return r.status; };
const post = (body) => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
async function upload(f, project, ns, content = bytes, ext = 'wav') {
  const key = crypto.createHash('sha256').update(content).digest('hex'), url = `/api/asset/${ns}/${key}`, chunk = 8 * 1024 * 1024;
  for (let n = 0; n * chunk < Math.max(1, content.length); n++)
    assert.equal(await status(f, project, `${url}/${n}`, { method: 'PUT', headers: { 'X-Media-Size': String(content.length), 'X-Media-Ext': ext }, body: content.subarray(n * chunk, (n + 1) * chunk) }), 200);
  assert.equal(await status(f, project, `${url}/complete`, { method: 'POST' }), 200);
  return key;
}
/** Pauses upon reading the first chunk: server stream held open by backpressure; after `resume()`, `closed` resolves to `{ complete, bytes }` */
function stalledRead(f, project, url) {
  return new Promise((resolve, reject) => {
    const req = http.get(`${f.base}${url}`, { headers: { Authorization: `Bearer ${project}-rw` }, agent: false }, res => {
      let got = 0, ended = false, stalled = true, settle;
      const closed = new Promise(done => { settle = done; });
      res.on('data', chunk => { got += chunk.length; if (stalled) res.pause(); });
      res.on('end', () => { ended = true; }); res.on('error', () => {});
      res.on('close', () => settle({ complete: ended && res.complete, bytes: got }));
      res.once('data', () => resolve({ status: res.statusCode, closed, resume() { stalled = false; res.resume(); } }));
    });
    req.on('error', reject);
  });
}

test('real HTTP: small-size backfill transcode, upload queue, prefetch, original-size check and legacy read endpoints with extensions all stay within the project', async t => {
  const f = await startAssetProjectFixture(); t.after(() => f.close());
  await upload(f, 'A', 'media');
  assert.equal(await status(f, 'A', `/@media/${hash}.wav`), 200);
  assert.equal(await status(f, 'B', `/@media/${hash}.wav`), 404);
  const backfill = project => request(f, project, '/api/media/tiers/backfill', post({ items: [{ hash, name: 'x.wav' }] })).then(r => r.json());
  assert.equal((await backfill('B')).items[hash].state, 'absent');
  assert.notEqual((await backfill('A')).items[hash].state, 'absent');
  const enqueued = await (await request(f, 'B', '/api/media/upload-queue/enqueue', post({ hashes: [hash] }))).json();
  assert.deepEqual(enqueued.queued ?? [], []); assert.ok(enqueued.ok === false || enqueued.missing.includes(hash));
  const queue = await request(f, 'B', '/api/media/upload-queue'); assert.equal(queue.status, 200); assert.ok(!(await queue.text()).includes(hash));
  assert.equal(await status(f, 'B', '/api/media/upload-queue/target', post({ base: `${f.base}/api/asset`, ticket: 'A-rw' })), 403);
  assert.equal((await (await request(f, 'B', '/api/media/prefetch', post({ items: [{ hash, name: 'x.wav' }] }))).json()).queued, 0);
  assert.equal(await status(f, 'B', `/@media/${hash}`), 404, 'still unreadable after prefetch');
  const originals = await (await request(f, 'B', '/api/media/originals', post({ hashes: [hash] }))).json();
  assert.equal(originals.remote, null); assert.deepEqual(originals.missing, [hash]);
});

test('real HTTP: A uploaded one chunk without finalizing; B can neither see it nor finalize it; read-only tickets and query-string tickets cannot write', async t => {
  const f = await startAssetProjectFixture(); t.after(() => f.close());
  for (const ns of ['media', 'snap', 'px']) {
    const url = `/api/asset/${ns}/${hash}`;
    assert.equal(await status(f, 'A', `${url}/0`, { method: 'PUT', headers: { 'X-Media-Size': String(bytes.length), 'X-Media-Ext': 'wav' }, body: bytes }), 200);
    const seen = await (await request(f, 'B', `${url}/chunks`)).json();
    assert.equal(seen.size, null); assert.deepEqual(seen.received, []);
    assert.equal(await status(f, 'B', `${url}/complete`, { method: 'POST' }), 404);
    assert.equal(await status(f, 'A', `${url}/chunks`), 200);
    assert.equal((await fetch(`${f.base}${url}/complete`, { method: 'POST', headers: { Authorization: 'Bearer A-r' } })).status, 403);
    // Query string tickets are rejected as read-only (403) in this fixture; real standalone asset service
    // acts earlier, rejecting query strings for non-GET/HEAD (401, verified in probe)
    assert.equal((await fetch(`${f.base}${url}/complete?t=A-r`, { method: 'POST' })).status, 403);
    assert.equal(await status(f, 'A', `${url}/complete`, { method: 'POST' }), 200);
    assert.equal(await status(f, 'B', url), 404);
  }
});

test('real HTTP: after revocation, A\'s streams being read on the three /api/asset namespaces and on /@media are all closed, while B\'s streams of the same hash read the whole file', { timeout: 60000 }, async t => {
  const f = await startAssetProjectFixture(); t.after(() => f.close());
  const big = Buffer.alloc(20 * 1024 * 1024); for (let i = 0; i < big.length; i += 4096) big.writeUInt32LE((i * 2654435761) >>> 0, i);
  let key;
  for (const ns of ['media', 'snap', 'px']) key = await upload(f, 'A', ns, big, 'bin');
  await upload(f, 'B', 'media', big, 'bin');
  const routes = [`/api/asset/media/${key}`, `/api/asset/snap/${key}`, `/api/asset/px/${key}`, `/@media/${key}`];
  const reads = []; for (const url of routes) reads.push(await stalledRead(f, 'A', url));
  const other = await stalledRead(f, 'B', `/@media/${key}`);
  for (const read of [...reads, other]) assert.equal(read.status, 200);
  await f.revoke('A'); // Fixture waits for each subscriber callback to return: callback waits for server stream to truly close
  for (const [n, read] of reads.entries()) {
    read.resume(); const end = await read.closed;
    assert.equal(end.complete, false, `${routes[n]} was not closed`); assert.ok(end.bytes < big.length);
  }
  for (const url of routes) assert.equal(await status(f, 'A', url, { headers: { Range: 'bytes=0-1' } }), 403);
  other.resume(); assert.deepEqual(await other.closed, { complete: true, bytes: big.length });
});
