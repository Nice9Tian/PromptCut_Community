/**
 * Unit tests for `c10-fake-idb.mjs` (the custom in-memory IndexedDB stub for C10 contract tests):
 * if the stub is incorrect, L2 test cases are meaningless.
 * Run: node --test server/test/c10-fake-idb.test.mjs
 *
 * Pins down browser behaviors that L2 test cases rely on: creating stores on upgrade, reads/writes,
 * cursors and indexes, transaction auto-commit, throwing errors when issuing requests on inactive
 * transactions, event ordering for the two quota errors (request error → transaction error →
 * transaction abort; abort only), abort rollback, and `forceQuota`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeIDBFactory, FakeIDBKeyRange, MiB } from '../_helpers/c10-fake-idb.mjs';

const reqP = (req) => new Promise((resolve, reject) => {
  req.onsuccess = () => resolve(req.result);
  req.onerror = (e) => { e.preventDefault?.(); reject(req.error); };
});
const txDone = (tx) => new Promise((resolve) => {
  const events = [];
  tx.addEventListener('error', () => events.push('error'));
  tx.addEventListener('complete', () => { events.push('complete'); resolve(events); });
  tx.addEventListener('abort', () => { events.push('abort'); resolve(events); });
});

async function openDb(factory, stores = ['a']) {
  const req = factory.open('db', 1);
  req.onupgradeneeded = () => {
    const db = req.result;
    for (const s of stores) {
      const os = db.createObjectStore(s);
      if (s === 'a') os.createIndex('byAt', 'at');
    }
  };
  return reqP(req);
}

test('FIDB-01 object stores created on upgrade, read and write, getAll sorted by key, count', async () => {
  const f = new FakeIDBFactory();
  const db = await openDb(f, ['a', 'b']);
  assert.deepEqual([...db.objectStoreNames], ['a', 'b']);
  const tx = db.transaction(['a'], 'readwrite');
  const os = tx.objectStore('a');
  os.put({ at: 3, v: 'z' }, 'k3');
  os.put({ at: 1, v: 'x' }, 'k1');
  os.put({ at: 2, v: 'y' }, 'k2');
  assert.deepEqual(await txDone(tx), ['complete']);
  const r = db.transaction('a').objectStore('a');
  assert.deepEqual((await reqP(r.getAll())).map((x) => x.v), ['x', 'y', 'z']);
  assert.equal(await reqP(db.transaction('a').objectStore('a').count()), 3);
  assert.deepEqual(await reqP(db.transaction('a').objectStore('a').get('k2')), { at: 2, v: 'y' });
  assert.deepEqual(f.storeNamesOf('db'), ['a', 'b']);
  assert.deepEqual(f.dbNames(), ['db']);
});

test('FIDB-02 index cursor in ascending order of at, deleting inside the cursor; requests can still be issued in the same transaction after awaiting a microtask', async () => {
  const f = new FakeIDBFactory();
  const db = await openDb(f);
  const tx = db.transaction('a', 'readwrite');
  for (let i = 5; i >= 1; i--) tx.objectStore('a').put({ at: i }, `k${i}`);
  await txDone(tx);
  const tx2 = db.transaction('a', 'readwrite');
  const seen = [];
  const cur = tx2.objectStore('a').index('byAt').openCursor();
  cur.onsuccess = () => {
    const c = cur.result;
    if (!c) return;
    seen.push(c.value.at);
    if (c.value.at <= 2) c.delete();
    c.continue();
  };
  await txDone(tx2);
  assert.deepEqual(seen, [1, 2, 3, 4, 5]);
  const keys = await reqP(db.transaction('a').objectStore('a').getAllKeys());
  assert.deepEqual(keys, ['k3', 'k4', 'k5']);
  // Continuing to issue requests in a microtask: transaction remains active (browser behavior that wrappers like idb rely on)
  const tx3 = db.transaction('a', 'readwrite');
  const os3 = tx3.objectStore('a');
  await reqP(os3.get('k3'));
  await Promise.resolve();
  os3.put({ at: 9 }, 'k9');
  assert.deepEqual(await txDone(tx3), ['complete']);
});

test('FIDB-03 issuing a request after the transaction has committed throws TransactionInactiveError', async () => {
  const f = new FakeIDBFactory();
  const db = await openDb(f);
  const tx = db.transaction('a', 'readwrite');
  const os = tx.objectStore('a');
  await txDone(tx);
  assert.throws(() => os.put({ at: 1 }, 'x'), (e) => e.name === 'TransactionInactiveError');
});

test('FIDB-04 quota request mode: request error → transaction error → transaction abort, writes are rolled back', async () => {
  const f = new FakeIDBFactory({ quotaBytes: 3 * MiB, quotaMode: 'request' });
  const db = await openDb(f);
  const buf = new ArrayBuffer(4 * MiB);
  const t1 = db.transaction('a', 'readwrite');
  t1.objectStore('a').put(new Uint8Array(buf, 0, 2 * MiB), 'one');
  assert.deepEqual(await txDone(t1), ['complete']);
  const t2 = db.transaction('a', 'readwrite');
  t2.objectStore('a').put(new Uint8Array(buf, 0, MiB / 2), 'small');
  const r = t2.objectStore('a').put(new Uint8Array(buf, 0, 2 * MiB), 'two');
  const reqEvents = [];
  r.onerror = () => reqEvents.push(r.error.name);
  assert.deepEqual(await txDone(t2), ['error', 'abort']);
  assert.deepEqual(reqEvents, ['QuotaExceededError']);
  assert.equal(t2.error.name, 'QuotaExceededError');
  // The earlier successful request in the same transaction is also rolled back
  assert.deepEqual(await reqP(db.transaction('a').objectStore('a').getAllKeys()), ['one']);
  assert.equal(f.log.at(-2).outcome, 'abort');
});

test('FIDB-05 quota abort mode: only the transaction abort fires (tx.error is QuotaExceededError), with no error event', async () => {
  const f = new FakeIDBFactory({ quotaBytes: 3 * MiB, quotaMode: 'abort' });
  const db = await openDb(f);
  const buf = new ArrayBuffer(4 * MiB);
  const t = db.transaction('a', 'readwrite');
  const r = t.objectStore('a').put(new Uint8Array(buf, 0, 4 * MiB), 'big');
  let reqOk = false;
  r.onsuccess = () => { reqOk = true; };
  assert.deepEqual(await txDone(t), ['abort']);
  assert.equal(reqOk, true);
  assert.equal(t.error.name, 'QuotaExceededError');
  assert.equal(f.usage(), 0);
});

test('FIDB-06 forceQuota: transactions containing writes fail, delete-only transactions commit as usual', async () => {
  for (const quotaMode of ['request', 'abort']) {
    const f = new FakeIDBFactory({ quotaMode });
    const db = await openDb(f);
    const t = db.transaction('a', 'readwrite');
    t.objectStore('a').put({ at: 1 }, 'x');
    await txDone(t);
    f.forceQuota = true;
    const t2 = db.transaction('a', 'readwrite');
    t2.objectStore('a').put({ at: 2 }, 'y');
    assert.ok((await txDone(t2)).includes('abort'), quotaMode);
    const t3 = db.transaction('a', 'readwrite');
    t3.objectStore('a').delete('x');
    assert.deepEqual(await txDone(t3), ['complete'], quotaMode);
    assert.equal(f.usage(), 0);
  }
});

test('FIDB-07 key ranges and read-only transactions cannot write', async () => {
  const f = new FakeIDBFactory();
  const db = await openDb(f);
  const t = db.transaction('a', 'readwrite');
  for (const k of ['a1', 'a2', 'b1']) t.objectStore('a').put({ at: 0 }, k);
  await txDone(t);
  const keys = await reqP(db.transaction('a').objectStore('a').getAllKeys(FakeIDBKeyRange.bound('a', 'a￿')));
  assert.deepEqual(keys, ['a1', 'a2']);
  assert.throws(() => db.transaction('a').objectStore('a').put({}, 'z'), (e) => e.name === 'ReadOnlyError');
});
