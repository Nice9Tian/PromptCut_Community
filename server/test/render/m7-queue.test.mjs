/**
 * M7 "pure browser node" queue and credential side (contract `docs/plan/m7-contract.md`, per
 * Section 13 lead session ruling).
 * Run: node --experimental-test-module-mocks --test server/test/m7-queue.test.mjs
 *
 *   M7Q-D1  Splitter issues one copy for each of two fingerprints for cards the browser can do
 *           (`browserFingerprints` of `splitPlan`); browser fingerprints are determined by online
 *           browser nodes of the same user on the document service for this project (`task.claimed`
 *           of plan includes `browserFingerprints`); invalidates the other copy upon lock creation
 *           (still open tasks with different fingerprints where `input.dual` is true); previously
 *           invalidated tasks can be republished
 *   M7Q-D2  Idle lock takeover: response includes `lockIdleMs` / `lockedByProfile` (also includes
 *           `lockUndone`); lease renewal refreshes `touchedAt`; splitter re-issues with takeover
 *           only if idle for over 30 s and locking party has not finished (`idleLockTakeover`)
 *   M7Q-D9  `owner: { kind: 'browser' }` for render tickets: queue module fixes profile; nodeId
 *           binds to userId
 *   M7Q-D10 Page reports raw environment values; queue module computes fingerprint via
 *           describeEnvironment and returns node.welcome to the page
 *   M7Q-D14 Browsers with non-Chromium engines refuse to act as nodes (`not-chromium`)
 *   M7Q-D12 Layer table v3: each layer includes candidates; page reading v2 treats it as a single
 *           candidate
 *   M7Q-D11 `session.mjs` and fine-grained task scheduling (`task-runner.mjs`) do not import
 *           `node:` built-in modules or `split.mjs` / queue itself
 *
 * Result keys and fingerprints are computed independently with `node:crypto`, not borrowed from
 * implementation.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRenderQueue, clipsPlanTaskOf } from '../../render-queue/index.mjs';
import * as queueConstants from '../../render-queue/constants.mjs';
import { splitPlan, planTaskOf } from '../../render-node/split.mjs';
import * as localNodeModule from '../../render-node/local-node.mjs';
import * as fingerprintModule from '../../render-node/fingerprint.mjs';
import { renderQueueModule } from '../../docservice/modules/render-queue.mjs';
import { normalizeOwner } from '../../auth/protocol.mjs';
import * as transfer from '../../pipelines/artifact-transfer.mjs';
import { CARD_LOCK_IDLE_MS } from '../../pipelines/card-lock.mjs';
import { createQueueHarness, makeTaskInput, T0 } from '../_helpers/fake-render-queue-env.mjs';

const { createLocalNode } = localNodeModule;
const { describeEnvironment } = fingerprintModule;

const sha256 = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');
const rk = (contentKey, fp) => sha256(`${contentKey}\n${fp}`);

const P = 'pppppppppppppppp';    // Splitter's own fingerprint (pc / host)
const B = 'bbbbbbbbbbbbbbbb';    // Browser's fingerprint
const X = 'xxxxxxxxxxxxxxxx';    // Third environment
const CV = 'c0de5a';

/* ================================================================== Splitting (D1) */

const SHARED_INDEPENDENT = { frameMode: 'stateful', compositing: 'independent' };

function control({ clipId, contentKey, tier = 'shared', capabilities = SHARED_INDEPENDENT, count = 70, cardId, start = 0 }) {
  return {
    key: `png-${clipId}`, snapshotKey: rk(contentKey, P), contentKey, tier, capabilities, clipId, cardId,
    nodeId: `n:${clipId}`, start, end: start + count / 30, count,
    sampling: { firstFrame: Math.ceil(start * 30 - 1e-9), fps: { numerator: 30, denominator: 1 }, phase: { numerator: 0, denominator: 1 } },
    compositing: capabilities.compositing, envFingerprint: P,
  };
}

const PLAN = planTaskOf({ projectId: 'proj-m7', projectRev: 4 });
const weightOf = (c) => ({ class: c.capabilities?.canvasHeavy === true || c.tier === 'local' || c.compositing !== 'independent' ? 'heavy' : 'medium', estMs: null });
const splitArgs = (over = {}) => ({
  planTask: PLAN, entryKey: 'entry-1', envFingerprint: P, codeVersion: CV, weightOf, ...over,
});

test('M7Q-D1-S1 no browserFingerprints given (or an empty list): splitting is exactly the same as before, with no dual / bake / compositing added', () => {
  const a = control({ clipId: 'a', contentKey: 'ck-a' });
  const before = splitPlan(splitArgs({ cardPlan: [a] }));
  const empty = splitPlan(splitArgs({ cardPlan: [a], browserFingerprints: [] }));
  assert.deepEqual(empty, before);
  assert.equal(before.length, 2, '70 frames split into two segments');
  for (const t of before) {
    assert.equal(t.requires.envFingerprint, P);
    assert.equal(t.resultKey, rk('ck-a', P));
    assert.equal('dual' in t.input, false);
    assert.equal('bake' in t.input, false);
    assert.equal('compositing' in t.input, false);
  }
});

test('M7Q-D1-S2 a card the browser can render: its own copy is emitted first, then the browser copy; both copies carry input.dual, the browser copy additionally carries bake and compositing, and neither carries takeover', () => {
  const a = control({ clipId: 'a', contentKey: 'ck-a', count: 70, start: 1 });
  const tasks = splitPlan(splitArgs({ cardPlan: [a], browserFingerprints: [B] }));
  assert.equal(tasks.length, 4, 'Two segments × two fingerprints');
  const own = tasks.filter((t) => t.requires.envFingerprint === P);
  const browser = tasks.filter((t) => t.requires.envFingerprint === B);
  assert.equal(own.length, 2);
  assert.equal(browser.length, 2);
  assert.ok(tasks.indexOf(own[0]) < tasks.indexOf(browser[0]), 'Its own copy comes first');
  for (const t of own) {
    assert.equal(t.resultKey, rk('ck-a', P));
    assert.equal(t.input.dual, true);
    assert.equal('takeover' in t, false);
  }
  for (const t of browser) {
    assert.equal(t.resultKey, rk('ck-a', B));
    assert.equal(t.id, `snapshot:${rk('ck-a', B)}:${t.range.from}-${t.range.to}`);
    assert.equal(t.input.dual, true);
    assert.equal(t.input.compositing, 'independent');
    assert.deepEqual(t.input.bake, { start: a.start, end: a.end, count: a.count, sampling: a.sampling });
    assert.equal(t.input.contentKey, 'ck-a');
    assert.equal(t.input.clipId, 'a');
    assert.equal(t.tier, 'shared');
    assert.equal(t.weight.class, 'medium');
    assert.deepEqual(t.requires.cardSources, {});
    assert.equal(t.requires.userCards, false);
    assert.equal(t.requires.graphCards, false);
    assert.equal('takeover' in t, false);
  }
  // Both copies of the same segment have equal priority (anchor frame as usual)
  assert.deepEqual(own.map((t) => t.priority), browser.map((t) => t.priority));
});

test('M7Q-D1-S3 a card the browser cannot render gets only its own copy: local tier, non-standalone card, user card, media effect card, modified source, heavy, media that exists only on the publisher machine', () => {
  const cases = [
    ['Local tier', control({ clipId: 'l', contentKey: 'ck-l', tier: 'local', capabilities: { frameMode: 'stateful', compositing: 'belowDependent' } }), {}],
    ['Non-standalone card (sourceDependent)', control({ clipId: 's', contentKey: 'ck-s', capabilities: { frameMode: 'stateful', compositing: 'sourceDependent' } }), { weightOf: () => ({ class: 'medium', estMs: null }) }],
    ['user card', control({ clipId: 'u', contentKey: 'ck-u' }), { isUserCard: () => true }],
    ['素材效果卡', control({ clipId: 'g', contentKey: 'ck-g' }), { isGraphCard: () => true }],
    ['Modified source', control({ clipId: 'c', contentKey: 'ck-c', cardId: 'title' }), { cardSourceVersions: { title: 'user:abc' } }],
    ['Heavy', control({ clipId: 'h', contentKey: 'ck-h', capabilities: { frameMode: 'stateful', compositing: 'independent', canvasHeavy: true } }), {}],
    ['Media that exists only on the publisher machine', control({ clipId: 'm', contentKey: 'ck-m' }), { localMedia: 'pc-1', usesLocalMedia: () => true }],
  ];
  for (const [label, ctl, extra] of cases) {
    const tasks = splitPlan(splitArgs({ cardPlan: [ctl], browserFingerprints: [B], ...extra }));
    assert.ok(tasks.length > 0, label);
    assert.ok(tasks.every((t) => t.requires.envFingerprint === P), `${label}: only its own fingerprint`);
    assert.ok(tasks.every((t) => !('dual' in t.input) && !('bake' in t.input)), `${label}: no dual / bake added`);
  }
});

test('M7Q-D1-S4 browser fingerprint equals its own: only one copy is emitted (no duplicate, no dual); multiple browser fingerprints are deduplicated', () => {
  const a = control({ clipId: 'a', contentKey: 'ck-a', count: 30 });
  const same = splitPlan(splitArgs({ cardPlan: [a], browserFingerprints: [P] }));
  assert.equal(same.length, 1);
  assert.equal('dual' in same[0].input, false);
  const two = splitPlan(splitArgs({ cardPlan: [a], browserFingerprints: [B, B, P, '', null] }));
  assert.deepEqual(two.map((t) => t.requires.envFingerprint), [P, B]);
});

test('M7Q-D1-S5 a locked card emits one copy as the lock dictates: if the lock is on the browser fingerprint only the browser copy is emitted (with bake); if it is on its own or on a third environment, behavior is unchanged', () => {
  const a = control({ clipId: 'a', contentKey: 'ck-a', count: 30 });
  const lockKey = 'snapshot:ck-a';
  const onB = splitPlan(splitArgs({ cardPlan: [a], browserFingerprints: [B], cardLocks: { [lockKey]: B } }));
  assert.deepEqual(onB.map((t) => t.requires.envFingerprint), [B]);
  assert.equal(onB[0].input.compositing, 'independent');
  assert.ok(onB[0].input.bake, 'Lock on the browser fingerprint: that copy still carries bake');
  assert.equal('dual' in onB[0].input, false, 'Only one copy, no dual');
  const onP = splitPlan(splitArgs({ cardPlan: [a], browserFingerprints: [B], cardLocks: { [lockKey]: P } }));
  assert.deepEqual(onP.map((t) => t.requires.envFingerprint), [P]);
  const onX = splitPlan(splitArgs({ cardPlan: [a], browserFingerprints: [B], cardLocks: { [lockKey]: X } }));
  assert.deepEqual(onX.map((t) => t.requires.envFingerprint), [X]);
  // Takeover: lock is on B, takeover → only issue its own copy, with takeover
  const take = splitPlan(splitArgs({ cardPlan: [a], browserFingerprints: [B], cardLocks: { [lockKey]: B }, takeover: true }));
  assert.deepEqual(take.map((t) => [t.requires.envFingerprint, t.takeover]), [[P, true]]);
});

/* ================================================================== Queue (D1, D2, D9) */

function snap(ck, fp, from = 0, { to = from + 59, projectId = 'p1', dual = false, input, ...rest } = {}) {
  return makeTaskInput({
    projectId, kind: 'snapshot', resultKey: rk(ck, fp), range: [from, to],
    input: input ?? { clipId: `clip-${ck}`, contentKey: ck, ...(dual ? { dual: true } : {}) },
    requires: { envFingerprint: fp },
    ...rest,
  });
}

/** Publisher p (u1), splitter node pc (fingerprint P), same user's browser node bw (fingerprint B, only watches p1) */
function setup() {
  const h = createQueueHarness(createRenderQueue);
  h.publisher('p', 'pub-p');
  h.node('pc', 'node-pc', { hello: { envFingerprint: P } });
  h.node('bw', 'node-bw', { profile: 'browser', watch: ['p1'], hello: { envFingerprint: B } });
  h.bus.clear();
  return h;
}
const published = (out, conn) => out.one(conn, 'task.published').results;

test('M7Q-D1-Q1 task.claimed of a plan carries the fingerprints of the browser nodes that are online in this project, belong to the same user and are watching it; if there are none, this field is omitted', () => {
  const h = setup();
  // Browsers of other users, browsers not watching this project, and pc nodes do not count
  h.node('bw2', 'node-bw2', { profile: 'browser', userId: 'u2', watch: ['p1'], hello: { envFingerprint: X } });
  h.node('bw3', 'node-bw3', { profile: 'browser', watch: ['other'], hello: { envFingerprint: X } });
  h.node('bw4', 'node-bw4', { profile: 'browser', watch: ['p1'], hello: { envFingerprint: B } });   // Deduplicate identical fingerprints
  const plan = clipsPlanTaskOf({ projectId: 'p1', projectRev: 2, clips: ['a'], codeVersion: CV });
  h.publish('p', [plan]);
  const claimed = h.claim('pc', plan.id, 1).one('pc', 'task.claimed');
  assert.deepEqual(claimed.browserFingerprints, [B]);

  // After browser node disconnects: not included
  const h2 = setup();
  h2.disconnect('bw');
  h2.publish('p', [plan]);
  const c2 = h2.claim('pc', plan.id, 1).one('pc', 'task.claimed');
  assert.equal('browserFingerprints' in c2, false);
});

test('M7Q-D1-Q2 when both copies are open and the splitter claims its own copy and creates the lock: the browser copy (dual) is voided for the whole card as superseded, attempts is not incremented; subscribers receive task.failed', () => {
  const h = setup();
  const own0 = snap('ck1', P, 0, { dual: true }), own1 = snap('ck1', P, 60, { dual: true });
  const br0 = snap('ck1', B, 0, { dual: true }), br1 = snap('ck1', B, 60, { dual: true });
  const other = snap('ck2', B, 0, { dual: true });   // Other cards are unaffected
  h.publish('p', [own0, own1, br0, br1, other]);
  const out = h.claim('pc', own0.id, 1);
  assert.ok(out.one('pc', 'task.claimed'));
  for (const t of [br0, br1]) {
    const v = h.task(t.id);
    assert.deepEqual([v.state, v.lastError, v.attempts], ['failed', 'superseded', 0], t.id);
  }
  assert.equal(h.task(own1.id).state, 'open', 'The remaining segments of its own copy proceed as usual');
  assert.equal(h.task(other.id).state, 'open', 'other cards untouched');
  assert.deepEqual(out.of('p', 'task.failed').map((m) => [m.id, m.error]).sort(), [[br0.id, 'superseded'], [br1.id, 'superseded']].sort());
});

test('M7Q-D1-Q3 browser claims first: the splitter copy (dual) is voided; behavior of different-fingerprint tasks without dual is unchanged', () => {
  const h = setup();
  const own0 = snap('ck1', P, 0, { dual: true });
  const br0 = snap('ck1', B, 0, { dual: true });
  const legacy = snap('ck1', X, 60);   // Without dual: retained (blocked by lock, behavior identical to before change)
  h.publish('p', [own0, br0, legacy]);
  assert.ok(h.claim('bw', br0.id, 1).one('bw', 'task.claimed'));
  assert.deepEqual([h.task(own0.id).state, h.task(own0.id).lastError], ['failed', 'superseded']);
  assert.equal(h.task(legacy.id).state, 'open');
});

test('M7Q-D1-Q4 a voided task can be republished: it is recreated if the lock is back on its fingerprint (or with takeover), and answers card-locked if the lock is still elsewhere', () => {
  const h = setup();
  const own0 = snap('ck1', P, 0, { dual: true });
  const br0 = snap('ck1', B, 0, { dual: true });
  h.publish('p', [own0, br0]);
  h.claim('bw', br0.id, 1);
  assert.equal(h.task(own0.id).lastError, 'superseded');
  const r1 = published(h.publish('p', [snap('ck1', P, 0)]), 'p')[0];
  assert.equal(r1.error, 'card-locked', 'Lock on B, no takeover: creation refused');
  assert.equal(r1.lockedBy, B);
  const r2 = published(h.publish('p', [{ ...snap('ck1', P, 0), takeover: true }]), 'p')[0];
  assert.deepEqual([r2.created, r2.state], [true, 'open'], 'With takeover: the voided record is treated as nonexistent and recreated');
  assert.equal(h.describe().locks.find((l) => l.lockKey === 'snapshot:ck1').envFingerprint, P);
});

test('M7Q-D2-L1 publish refused by a lock: the response carries lockIdleMs, lockedByProfile and lockUndone', () => {
  const h = setup();
  const br0 = snap('ck1', B, 0), br1 = snap('ck1', B, 60);
  h.publish('p', [br0, br1]);
  h.claim('bw', br0.id, 1);
  h.clock.advance(45_000);
  const r = published(h.publish('p', [snap('ck1', P, 0)]), 'p')[0];
  assert.equal(r.error, 'card-locked');
  assert.equal(r.lockedBy, B);
  assert.equal(r.lockIdleMs, 45_000);
  assert.equal(r.lockedByProfile, 'browser');
  assert.equal(r.lockUndone, 2, 'The lock holder still has two segments of this card unfinished');
});

test('M7Q-D2-L2 claim rejected by a lock (card-locked): the response carries lockIdleMs and lockedByProfile', () => {
  const h = setup();
  const own0 = snap('ck1', P, 0), br0 = snap('ck1', B, 0);
  h.publish('p', [own0, br0]);
  h.claim('bw', br0.id, 1);
  h.clock.advance(12_000);
  // Pre-filtering hides own0 from pc, but pc may still claim with an outdated view
  const rej = h.claim('pc', own0.id, 1).one('pc', 'task.claim-rejected');
  assert.equal(rej.reason, 'card-locked');
  assert.equal(rej.lockedBy, B);
  assert.equal(rej.lockIdleMs, 12_000);
  assert.equal(rej.lockedByProfile, 'browser');
});

test('M7Q-D2-L3 lease renewal (task.progress) also refreshes touchedAt of the lock', () => {
  const h = setup();
  const br0 = snap('ck1', B, 0);
  h.publish('p', [br0]);
  const c = h.claim('bw', br0.id, 1).one('bw', 'task.claimed');
  h.clock.advance(20_000);
  h.progress('bw', br0.id, c.token, 5);
  assert.equal(h.describe().locks.find((l) => l.lockKey === 'snapshot:ck1').touchedAt, T0 + 20_000);
  h.clock.advance(7_000);
  h.progress('bw', br0.id, c.token, 5);   // Also refreshes when done has not changed
  assert.equal(h.describe().locks.find((l) => l.lockKey === 'snapshot:ck1').touchedAt, T0 + 27_000);
});

test('M7Q-D2-L4 a finished lock has lockUndone of 0', () => {
  const h = setup();
  const br0 = snap('ck1', B, 0);
  h.publish('p', [br0]);
  const c = h.claim('bw', br0.id, 1).one('bw', 'task.claimed');
  h.complete('bw', br0.id, c.token, {});
  h.clock.advance(60_000);
  const r = published(h.publish('p', [snap('ck1', P, 0)]), 'p')[0];
  assert.deepEqual([r.error, r.lockUndone], ['card-locked', 0]);
});

test('M7Q-D9-Q5 the same nodeId cannot be checked in by a different userId (answers forbidden, the original node is unaffected)', () => {
  const h = setup();
  const out = h.node('evil', 'node-bw', { profile: 'pc', userId: 'u2', watch: null, hello: { envFingerprint: B } });
  const err = out.one('evil', 'error');
  assert.equal(err.reason, 'forbidden');
  assert.equal(out.of('evil', 'node.welcome').length, 0);
  assert.equal(h.nodeInfo('node-bw').profile, 'browser');
  assert.equal(h.nodeInfo('node-bw').connected, true);
  // Same userId replacing connection still supersedes as usual
  const again = h.node('bw-new', 'node-bw', { profile: 'browser', watch: ['p1'], hello: { envFingerprint: B } });
  assert.ok(again.one('bw-new', 'node.welcome'));
});

test('M7Q-D10-Q6 node.welcome returns the fingerprint of this node', () => {
  const h = createQueueHarness(createRenderQueue);
  const out = h.node('a', 'node-a', { hello: { envFingerprint: P } });
  assert.equal(out.one('a', 'node.welcome').envFingerprint, P);
  const none = h.node('b', 'node-b');
  assert.equal(none.one('b', 'node.welcome').envFingerprint, null);
});

/* ================================================================== Queue module (D9, D10, D14) */

const UA_CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36';
const UA_EDGE = `${UA_CHROME} Edg/138.0.3351.65`;
const UA_FIREFOX = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:130.0) Gecko/20100101 Firefox/130.0';
const UA_SAFARI = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15';
const UA_IOS_CHROME = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/130.0.6723.90 Mobile/15E148 Safari/604.1';
const GL = { renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 (0x00002504) Direct3D11 vs_5_0 ps_5_0, D3D11)', vendor: 'Google Inc. (NVIDIA)' };
const envOf = (userAgent, platform = 'Win32') => ({ platform, userAgent, ...GL });
const fpOfEnv = (env) => describeEnvironment({ platform: env.platform, renderer: env.renderer, vendor: env.vendor, chromeVersion: env.userAgent }).fingerprint;

function moduleRig() {
  const sent = [];
  const send = (connId, message) => sent.push({ connId, message });
  let now = T0;
  const q = createRenderQueue({ now: () => now, send });
  const mod = renderQueueModule(q);
  const ctx = {
    send, now: () => now, log: () => {}, publish: () => 0, subscribe: () => {}, unsubscribe: () => {},
  };
  const rig = {
    q, mod, sent,
    connect(connId, principal) { mod.connect(ctx, connId, principal); },
    handle(connId, msg) { const from = sent.length; mod.handle(ctx, connId, msg); return sent.slice(from).filter((e) => e.connId === connId).map((e) => e.message); },
  };
  return rig;
}
const member = (userId, owner = { kind: 'user' }) => ({ userId, tenantId: 'proj-1', scope: 'member', role: 'render', owner, username: userId.split('@')[0], deviceId: userId.split('@')[1] });
const browserOwner = (userId) => member(userId, { kind: 'browser' });

test('M7Q-D9-M1 a connection with owner: browser can only check in as browser; checking in as pc / host answers forbidden and registers no node', () => {
  const rig = moduleRig();
  rig.connect('c1', browserOwner('alice@d1'));
  for (const profile of ['pc', 'host']) {
    const out = rig.handle('c1', { type: 'node.hello', nodeId: 'bn-1', profile, environment: envOf(UA_CHROME), reqId: profile });
    assert.equal(out.length, 1);
    assert.deepEqual([out[0].type, out[0].reason, out[0].reqId], ['error', 'forbidden', profile]);
  }
  assert.deepEqual(rig.mod.describeConn('c1').roles, []);
  assert.equal(rig.q.describe().nodes.length, 0);
  const ok = rig.handle('c1', { type: 'node.hello', nodeId: 'bn-1', profile: 'browser', environment: envOf(UA_CHROME) });
  assert.equal(ok[0].type, 'node.welcome');
});

test('M7Q-D10-M2 the page reports raw environment values: the queue module computes the fingerprint with describeEnvironment and node.welcome returns it to the page; a self-reported envFingerprint does not count', () => {
  const rig = moduleRig();
  rig.connect('c1', browserOwner('alice@d1'));
  const env = envOf(UA_EDGE);
  const out = rig.handle('c1', { type: 'node.hello', nodeId: 'bn-1', profile: 'browser', envFingerprint: 'forged-fp', environment: env });
  const welcome = out.find((m) => m.type === 'node.welcome');
  assert.ok(welcome, JSON.stringify(out));
  assert.equal(welcome.envFingerprint, fpOfEnv(env));
  assert.equal(rig.mod.describeConn('c1').node.envFingerprint, fpOfEnv(env));
  assert.equal(rig.mod.describeConn('c1').node.profile, 'browser');
});

test('M7Q-D10-M3 a connection with owner: browser that reports no environment: answers bad-message and is not registered', () => {
  const rig = moduleRig();
  rig.connect('c1', browserOwner('alice@d1'));
  const out = rig.handle('c1', { type: 'node.hello', nodeId: 'bn-1', profile: 'browser', envFingerprint: B });
  assert.deepEqual([out[0].type, out[0].reason], ['error', 'bad-message']);
  assert.equal(rig.q.describe().nodes.length, 0);
});

test('M7Q-D14-M4 a browser that is not Chromium-based is refused as a node: answers error { reason: not-chromium }', () => {
  for (const ua of [UA_FIREFOX, UA_SAFARI, UA_IOS_CHROME, '']) {
    const rig = moduleRig();
    rig.connect('c1', browserOwner('alice@d1'));
    const out = rig.handle('c1', { type: 'node.hello', nodeId: 'bn-1', profile: 'browser', environment: envOf(ua, 'MacIntel'), reqId: 7 });
    assert.deepEqual([out[0].type, out[0].reason, out[0].reqId], ['error', 'not-chromium', 7], ua);
    assert.equal(rig.q.describe().nodes.length, 0, ua);
  }
  assert.equal(fingerprintModule.isChromiumUserAgent(UA_CHROME), true);
  assert.equal(fingerprintModule.isChromiumUserAgent(UA_EDGE), true);
  assert.equal(fingerprintModule.isChromiumUserAgent(UA_FIREFOX), false);
  assert.equal(fingerprintModule.isChromiumUserAgent(UA_SAFARI), false);
});

test('M7Q-D9-M5 nodeId is bound to userId: another user checking in with the same nodeId gets forbidden; the same user on a new connection works as usual', () => {
  const rig = moduleRig();
  rig.connect('c1', browserOwner('alice@d1'));
  rig.handle('c1', { type: 'node.hello', nodeId: 'bn-1', profile: 'browser', environment: envOf(UA_CHROME) });
  rig.connect('c2', member('bob@d2'));
  const out = rig.handle('c2', { type: 'node.hello', nodeId: 'bn-1', profile: 'pc', envFingerprint: P });
  assert.deepEqual([out[0].type, out[0].reason], ['error', 'forbidden']);
  assert.deepEqual(rig.mod.describeConn('c2').roles, [], 'A rejected connection does not record node roles');
  rig.connect('c3', browserOwner('alice@d1'));
  const again = rig.handle('c3', { type: 'node.hello', nodeId: 'bn-1', profile: 'browser', environment: envOf(UA_CHROME) });
  assert.equal(again[0].type, 'node.welcome');
});

test('M7Q-D9-M6 a connection not owned by browser is unchanged: a fingerprint self-reported by pc is accepted as is; when environment is given and nothing is self-reported, the fingerprint is computed from it', () => {
  const rig = moduleRig();
  rig.connect('c1', member('carol@d3'));
  const out = rig.handle('c1', { type: 'node.hello', nodeId: 'pc-1', profile: 'pc', envFingerprint: P });
  assert.equal(out[0].type, 'node.welcome');
  assert.equal(out[0].envFingerprint, P);
  rig.connect('c2', member('dave@d4'));
  const env = envOf(UA_CHROME);
  const out2 = rig.handle('c2', { type: 'node.hello', nodeId: 'pc-2', profile: 'pc', environment: env });
  assert.equal(out2[0].envFingerprint, fpOfEnv(env));
});

test('M7Q-D9-A1 ownership gains one more kind, { kind: browser } (auth-contract sections 5 and 8)', () => {
  assert.deepEqual(normalizeOwner({ kind: 'browser' }), { kind: 'browser' });
  assert.equal(normalizeOwner({ kind: 'browser', c: 1 }), null);
  assert.deepEqual(normalizeOwner({ kind: 'user' }), { kind: 'user' });
});

/* ================================================================== Splitter (local-node): D1 wiring, D2 takeover, D12 write layer table */

/** Manually driven endpoint: sent messages are recorded; task.publish response is determined by `respond(tasks)` */
function scriptedEndpoint(respond) {
  let handler = () => {};
  const sent = [];
  return {
    sent,
    deliver: (m) => handler(m),
    send(message) {
      sent.push(message);
      if (message.type === 'task.publish') {
        const results = respond(message.tasks);
        queueMicrotask(() => handler({ type: 'task.published', reqId: message.reqId, results }));
      }
    },
    onMessage(h) { handler = h; },
  };
}

const flush = async (n = 20) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

function splitterRig({ respond, cardPlan, takeoverLocked, afterSplit }) {
  const endpoint = scriptedEndpoint(respond);
  const executor = {
    plan: async () => ({ entryKey: 'entry-1', cardPlan, weightOf, anchorFrames: [] }),
    render: async () => null,
    ...(afterSplit ? { afterSplit } : {}),
  };
  const sink = { has: async () => false, put: async () => ({ complete: true }) };
  const local = createLocalNode({
    nodeId: 'pc-1', node: { profile: 'pc', envFingerprint: P, codeVersions: [CV] }, endpoint, now: () => T0,
    codeVersion: CV, executor, sink, ...(takeoverLocked !== undefined ? { takeoverLocked } : {}),
  });
  local.start();
  return { endpoint, local, publishes: () => endpoint.sent.filter((m) => m.type === 'task.publish').map((m) => m.tasks) };
}
const listPlan = clipsPlanTaskOf({ projectId: 'proj-m7', projectRev: 4, clips: ['a'], codeVersion: CV });
const planView = { ...listPlan, source: { ...listPlan.source, userId: 'u1' }, state: 'claimed', version: 2, attempts: 0 };
const ok = (tasks) => tasks.map((t) => ({ id: t.id, state: 'open', version: 1, created: true }));

test('M7Q-D1-N1 the splitter passes the browserFingerprints from the plan claim response to the split: a card the browser can render emits two copies', async () => {
  const a = control({ clipId: 'a', contentKey: 'ck-a', count: 30 });
  const rig = splitterRig({ respond: ok, cardPlan: [a] });
  rig.endpoint.deliver({ type: 'task.claimed', id: listPlan.id, token: 2, version: 2, leaseUntil: T0 + 30_000, task: planView, browserFingerprints: [B] });
  await flush();
  const rounds = rig.publishes();
  assert.equal(rounds.length, 1);
  assert.deepEqual(rounds[0].map((t) => t.requires.envFingerprint), [P, B]);
  assert.ok(rig.endpoint.sent.some((m) => m.type === 'task.complete' && m.id === listPlan.id));
});

test('M7Q-D2-N2 idleLockTakeover: lock holder idle for more than 30 s and not finished → republish with takeover under its own fingerprint; otherwise emit keys per the lock', async () => {
  assert.equal(typeof localNodeModule.idleLockTakeover, 'function', 'local-node re-exports idleLockTakeover');
  assert.equal(queueConstants.LOCK_IDLE_TAKEOVER_MS, CARD_LOCK_IDLE_MS, 'Same number as in the local lock store');
  const a = control({ clipId: 'a', contentKey: 'ck-a', count: 30 });
  const scene = async (lockInfo) => {
    let round = 0;
    const respond = (tasks) => {
      round += 1;
      return tasks.map((t) => (round === 1 && t.requires.envFingerprint !== B
        ? { id: t.id, error: 'card-locked', lockedBy: B, ...lockInfo }
        : { id: t.id, state: 'open', version: 1, created: true }));
    };
    const rig = splitterRig({ respond, cardPlan: [a], takeoverLocked: localNodeModule.idleLockTakeover });
    rig.endpoint.deliver({ type: 'task.claimed', id: listPlan.id, token: 2, version: 2, leaseUntil: T0 + 30_000, task: planView });
    await flush();
    return rig.publishes();
  };
  const idle = await scene({ lockIdleMs: 45_000, lockedByProfile: 'browser', lockUndone: 1 });
  assert.equal(idle.length, 2);
  assert.deepEqual(idle[1].map((t) => [t.requires.envFingerprint, t.takeover === true]), [[P, true]], 'Take over');
  const busy = await scene({ lockIdleMs: 10_000, lockedByProfile: 'browser', lockUndone: 1 });
  assert.deepEqual(busy[1].map((t) => [t.requires.envFingerprint, t.takeover === true]), [[B, false]], 'Still producing: emit keys per the lock');
  const edge = await scene({ lockIdleMs: 30_000, lockedByProfile: 'browser', lockUndone: 1 });
  assert.deepEqual(edge[1].map((t) => [t.requires.envFingerprint, t.takeover === true]), [[B, false]], 'Exactly 30 s does not count as exceeding');
  const done = await scene({ lockIdleMs: 45_000, lockedByProfile: 'browser', lockUndone: 0 });
  assert.deepEqual(done[1].map((t) => [t.requires.envFingerprint, t.takeover === true]), [[B, false]], 'Lock holder finished: deliver per the lock, no re-render');
  const legacy = await scene({});
  assert.deepEqual(legacy[1].map((t) => [t.requires.envFingerprint, t.takeover === true]), [[B, false]], 'Legacy queue lacks these fields: no takeover');
});

test('M7Q-D12-N3 after splitting, the fine-grained tasks that were finally published successfully are handed to executor.afterSplit (used to write the layer table); those refused at creation do not count', async () => {
  const a = control({ clipId: 'a', contentKey: 'ck-a', count: 30 });
  const calls = [];
  let round = 0;
  const respond = (tasks) => {
    round += 1;
    return tasks.map((t) => (round === 1 && t.requires.envFingerprint === P
      ? { id: t.id, error: 'card-locked', lockedBy: B, lockIdleMs: 1_000, lockedByProfile: 'browser', lockUndone: 1 }
      : { id: t.id, state: 'open', version: 1, created: round === 1 }));
  };
  const rig = splitterRig({ respond, cardPlan: [a], afterSplit: async (planTask, info) => { calls.push({ planTask, info }); } });
  rig.endpoint.deliver({ type: 'task.claimed', id: listPlan.id, token: 2, version: 2, leaseUntil: T0 + 30_000, task: planView, browserFingerprints: [B] });
  await flush();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].planTask.id, listPlan.id);
  assert.deepEqual(calls[0].info.tasks.map((t) => [t.requires.envFingerprint, t.resultKey]), [[B, rk('ck-a', B)]]);
});

/* ================================================================== Layer table v 3 (D12) */

function entryWith(controls) {
  return { key: 'entry-1', project: { id: 'doc-1', fps: 30, width: 1920, height: 1080 }, cardPlan: controls };
}

test('M7Q-D12-T1 layer table v 3: in the shared tier each layer carries candidates; the first candidate matches the resultKey / key / envFingerprint on the layer (the v 2 way of reading still lines up)', () => {
  assert.equal(transfer.LAYER_MAP_VERSION, 3);
  const a = control({ clipId: 'a', contentKey: 'ck-a', count: 30 });
  const map = transfer.layerMapOf(entryWith([a]), { fingerprint: P, now: 0, candidatesOf: () => [P, B] });
  assert.equal(map.v, 3);
  const layer = map.layers[0];
  assert.deepEqual(layer.candidates, [
    { envFingerprint: P, resultKey: rk('ck-a', P), key: rk('ck-a', P), dirKey: rk('ck-a', P) },
    { envFingerprint: B, resultKey: rk('ck-a', B), key: rk('ck-a', B), dirKey: rk('ck-a', B) },
  ]);
  assert.deepEqual([layer.envFingerprint, layer.resultKey, layer.key, layer.dirKey, layer.contentKey], [P, rk('ck-a', P), rk('ck-a', P), rk('ck-a', P), 'ck-a']);
});

test('M7Q-D12-T2 the splitter emitted only the browser copy as the lock dictates: the primary candidate on the layer is the browser key; its own fingerprint comes after', () => {
  const a = control({ clipId: 'a', contentKey: 'ck-a', count: 30 });
  const map = transfer.layerMapOf(entryWith([a]), { fingerprint: P, now: 0, candidatesOf: () => [B] });
  const layer = map.layers[0];
  assert.deepEqual(layer.candidates.map((c) => c.envFingerprint), [B, P]);
  assert.deepEqual([layer.envFingerprint, layer.resultKey, layer.key], [B, rk('ck-a', B), rk('ck-a', B)]);
});

test('M7Q-D12-T3 no split record: only itself as candidate; the local tier also has only itself as candidate', () => {
  const a = control({ clipId: 'a', contentKey: 'ck-a', count: 30 });
  const l = control({ clipId: 'l', contentKey: 'ck-l', tier: 'local', capabilities: { frameMode: 'stateful', compositing: 'belowDependent' }, count: 30 });
  const map = transfer.layerMapOf(entryWith([a, l]), { fingerprint: P, now: 0, candidatesOf: () => [B] });
  const local = map.layers.find((x) => x.clipId === 'l');
  assert.deepEqual(local.candidates.map((c) => c.envFingerprint), [P]);
  const plain = transfer.layerMapOf(entryWith([a]), { fingerprint: P, now: 0 });
  assert.deepEqual(plain.layers[0].candidates.map((c) => c.envFingerprint), [P]);
});

test('M7Q-D12-T4 splitCandidatesOf: collects, by content key, the fingerprints that finally emitted keys (in publish order), and takes only shared-tier snapshots', () => {
  const a = control({ clipId: 'a', contentKey: 'ck-a', count: 70 });
  const l = control({ clipId: 'l', contentKey: 'ck-l', tier: 'local', capabilities: { frameMode: 'stateful', compositing: 'belowDependent' }, count: 30 });
  const tasks = splitPlan(splitArgs({ cardPlan: [a, l], browserFingerprints: [B] }));
  const got = transfer.splitCandidatesOf(tasks);
  assert.ok(got instanceof Map);
  assert.deepEqual([...got.entries()], [['ck-a', [P, B]]]);
});

/* ================================================================== D11: Node modules used by page do not pull in node: built-ins */

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SPEC = [
  /\bimport\s+(?:[\w*${}\s,]+?\s+from\s+)?['"]([^'"]+)['"]/g,
  /\bexport\s+(?:\*(?:\s+as\s+[\w$]+)?|\{[^}]*\})\s*from\s*['"]([^'"]+)['"]/g,
  /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
];
function graphOf(entry) {
  const seen = new Set();
  const builtins = [];
  const queue = [entry];
  while (queue.length) {
    const file = queue.shift();
    if (seen.has(file)) continue;
    seen.add(file);
    const text = fs.readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    for (const re of SPEC) for (const m of text.matchAll(re)) {
      const spec = m[1];
      if (spec.startsWith('node:')) builtins.push(`${path.basename(file)} → ${spec}`);
      else if (spec.startsWith('.')) queue.push(path.resolve(path.dirname(file), spec));
    }
  }
  return { files: [...seen].map((f) => path.relative(serverDir, f).replace(/\\/g, '/')), builtins };
}

test('M7Q-D11-G1 the dependency tree of session.mjs has no node: built-in modules and does not go through render-queue/index.mjs', () => {
  const g = graphOf(path.join(serverDir, 'render-node', 'session.mjs'));
  assert.deepEqual(g.builtins, []);
  assert.ok(!g.files.includes('render-queue/index.mjs'), g.files.join(', '));
  assert.ok(!g.files.includes('render-queue/queue.mjs'), g.files.join(', '));
});

test('M7Q-D11-G2 fine-grained task arrangement in task-runner.mjs: isomorphic (no node: built-in modules), does not import split.mjs, the queue itself, or fingerprint.mjs', async () => {
  const file = path.join(serverDir, 'render-node', 'task-runner.mjs');
  assert.ok(fs.existsSync(file), 'server/render-node/task-runner.mjs exists');
  const g = graphOf(file);
  assert.deepEqual(g.builtins, []);
  for (const bad of ['render-node/split.mjs', 'render-queue/index.mjs', 'render-queue/queue.mjs', 'render-node/fingerprint.mjs']) {
    assert.ok(!g.files.includes(bad), `${bad} is not in the dependency tree: ${g.files.join(', ')}`);
  }
  const mod = await import('../../render-node/task-runner.mjs');
  assert.equal(typeof mod.createTaskRunner, 'function');
});

test('M7Q-D11-G3 local-node arranges fine-grained tasks with task-runner (the desktop app keeps using it)', () => {
  const text = fs.readFileSync(path.join(serverDir, 'render-node', 'local-node.mjs'), 'utf8');
  assert.match(text, /from '\.\/task-runner\.mjs'/);
});

/* ================================================================== In-process: real queue + real splitter (pc's local-node) */

/** Synchronous direct connection: queue send delivers to registered recipient function by connId */
function inproc() {
  let t = T0;
  const routes = new Map();
  const log = [];
  const q = createRenderQueue({ now: () => t, send: (connId, message) => { const m = JSON.parse(JSON.stringify(message)); log.push({ connId, m }); routes.get(connId)?.(m); } });
  const endpointOf = (connId, principal) => {
    q.connect(connId, principal);
    return { send: (m) => q.handle(connId, JSON.parse(JSON.stringify(m))), onMessage: (h) => routes.set(connId, h) };
  };
  return { q, log, now: () => t, advance(ms) { t += ms; q.tick(); }, endpointOf, of: (connId, type) => log.filter((e) => e.connId === connId && e.m.type === type).map((e) => e.m) };
}

function pcSplitter(env, { cardPlan, afterSplit, cardLocks } = {}) {
  const endpoint = env.endpointOf('pc', { userId: 'rig@pc', tenantId: 't1' });
  const executor = {
    // cardLocks: locks known to executor (local lock store); splitting issues keys accordingly (contract F.2)
    plan: async () => ({ entryKey: 'entry-1', cardPlan, weightOf, anchorFrames: [], ...(cardLocks ? { cardLocks } : {}) }),
    render: async () => null,
    ...(afterSplit ? { afterSplit } : {}),
  };
  // Fine-grained tasks not given to pc (isIdle true only when plan in view); test controls browser copy and lock progression
  const local = createLocalNode({
    nodeId: 'pc-1', node: { profile: 'pc', envFingerprint: P, codeVersions: [CV] }, endpoint, now: env.now, codeVersion: CV,
    executor, sink: { has: async () => false, put: async () => ({ complete: true }) },
    isIdle: () => local.session.known().some((t) => t.kind === 'plan'), takeoverLocked: localNodeModule.idleLockTakeover,
  });
  local.start();
  return local;
}

function pageAndBrowser(env) {
  const page = env.endpointOf('page', { userId: 'zoe@devA', tenantId: 't1' });
  page.send({ type: 'publisher.hello', publisherId: 'pub-page' });
  const br = env.endpointOf('br', { userId: 'zoe@devA', tenantId: 't1' });
  br.send({ type: 'node.hello', nodeId: 'n-br', profile: 'browser', envFingerprint: B });
  br.send({ type: 'queue.watch', projects: ['p1'] });
  return { page, br };
}

test('M7Q-A10 in-process: the browser claims a segment and then goes away; at the next split after the lock has been idle for more than 30 s, pc takes over the whole card with takeover and the browser copy is voided', async () => {
  const env = inproc();
  const a = control({ clipId: 'a', contentKey: 'ck-a', count: 120 });
  const pc = pcSplitter(env, { cardPlan: [a] });
  const { page, br } = pageAndBrowser(env);

  const plan1 = clipsPlanTaskOf({ projectId: 'p1', projectRev: 1, clips: ['a'], codeVersion: CV });
  page.send({ type: 'task.publish', tasks: [plan1] });
  pc.tick();
  await flush();
  const claimed = env.of('pc', 'task.claimed').find((m) => m.id === plan1.id);
  assert.deepEqual(claimed?.browserFingerprints, [B], 'The claim response carries the fingerprints of the online browsers of the same user');
  const d1 = env.q.describe();
  const brTasks = d1.tasks.filter((t) => t.id.startsWith(`snapshot:${rk('ck-a', B)}`));
  const pcTasks = d1.tasks.filter((t) => t.id.startsWith(`snapshot:${rk('ck-a', P)}`));
  assert.equal(brTasks.length, 2, JSON.stringify(d1.tasks.map((t) => t.id)));
  assert.equal(pcTasks.length, 2);

  // Browser claims first segment first: lock moves to B, splitter's copy is invalidated
  br.send({ type: 'task.claim', id: brTasks[0].id, expectVersion: 1 });
  assert.ok(env.of('br', 'task.claimed').some((m) => m.id === brTasks[0].id));
  for (const t of pcTasks) assert.equal(env.q.describe().tasks.find((x) => x.id === t.id).lastError, 'superseded');

  // Browser leaves: its segment returns to open after grace period; lock remains on B
  env.q.disconnect('br');
  env.advance(11_000);
  env.advance(5_000);
  assert.equal(env.q.describe().tasks.find((x) => x.id === brTasks[0].id).state, 'open');
  // Over 30 s since browser's last output; page publishes next version of plan
  env.advance(20_000);
  const plan2 = clipsPlanTaskOf({ projectId: 'p1', projectRev: 2, clips: ['a'], codeVersion: CV });
  page.send({ type: 'task.publish', tasks: [plan2] });
  pc.tick();
  await flush();
  const claimed2 = env.of('pc', 'task.claimed').find((m) => m.id === plan2.id);
  assert.ok(claimed2, 'The second version of the plan is claimed by pc');
  assert.equal('browserFingerprints' in claimed2, false, 'The browser is no longer online: only its own copy is emitted');
  const d2 = env.q.describe();
  assert.equal(d2.locks.find((l) => l.lockKey === 'snapshot:ck-a').envFingerprint, P, 'The lock was handed to the splitter');
  for (const t of brTasks) assert.equal(d2.tasks.find((x) => x.id === t.id).lastError, 'superseded', `${t.id} invalidated`);
  for (const t of pcTasks) assert.equal(d2.tasks.find((x) => x.id === t.id).state, 'open', `${t.id} recreated`);
  const results = env.log.filter((e) => e.connId === 'pc' && e.m.type === 'task.published').map((e) => e.m.results);
  assert.ok(results.some((rs) => rs.some((r) => r.error === 'card-locked' && r.lockIdleMs > 30_000 && r.lockUndone > 0)), JSON.stringify(results));
  pc.stop();
  await pc.settled();
});

test('M7Q-A10b in-process: the lock is on the browser but it is still producing (idle for less than 30 s): the splitter emits keys per the lock and does not take over', async () => {
  const env = inproc();
  const a = control({ clipId: 'a', contentKey: 'ck-a', count: 120 });
  const pc = pcSplitter(env, { cardPlan: [a] });
  const { page, br } = pageAndBrowser(env);
  const plan1 = clipsPlanTaskOf({ projectId: 'p1', projectRev: 1, clips: ['a'], codeVersion: CV });
  page.send({ type: 'task.publish', tasks: [plan1] });
  pc.tick();
  await flush();
  const brId = env.q.describe().tasks.find((t) => t.id.startsWith(`snapshot:${rk('ck-a', B)}`)).id;
  br.send({ type: 'task.claim', id: brId, expectVersion: 1 });
  const token = env.of('br', 'task.claimed').find((m) => m.id === brId).token;
  for (let i = 0; i < 5; i++) { env.advance(9_000); br.send({ type: 'task.progress', id: brId, token, done: i + 1 }); }
  const plan2 = clipsPlanTaskOf({ projectId: 'p1', projectRev: 2, clips: ['a'], codeVersion: CV });
  page.send({ type: 'task.publish', tasks: [plan2] });
  pc.tick();
  await flush();
  const d = env.q.describe();
  assert.ok(env.of('pc', 'task.claimed').some((m) => m.id === plan2.id), 'The second version of the plan was claimed and split by pc');
  assert.equal(d.locks.find((l) => l.lockKey === 'snapshot:ck-a').envFingerprint, B, 'The lock is still on the browser');
  assert.equal(d.tasks.find((x) => x.id === brId).state, 'claimed', 'The segment held by the browser is unaffected');
  pc.stop();
  await pc.settled();
});

test('M7Q-D12-E1 executor afterSplit: records split candidates; a plan with a clip manifest writes the layer table once after splitting completes (the host uses the publishLayerMap option)', async () => {
  const { createPrerenderExecutor } = await import('../../pipelines/prerender-executor.mjs');
  const a = control({ clipId: 'a', contentKey: 'ck-a', count: 30 });
  const entry = entryWith([a]);
  const recorded = [];
  const written = [];
  const pipeline = {
    planForQueue: async () => ({ entry, context: { cardPlan: [a] } }),
    recordSplitCandidates: (m) => recorded.push(m),
    queueHandles: () => true,
  };
  const exec = createPrerenderExecutor({ pipeline, projects: { get: async () => ({ tracks: [], duration: 1 }) }, publishLayerMap: (e) => written.push(e.key) });
  await exec.plan(listPlan);
  assert.deepEqual(written, [], 'The layer table is not written before splitting');
  const tasks = splitPlan(splitArgs({ cardPlan: [a], browserFingerprints: [B] }));
  await exec.afterSplit(listPlan, { tasks });
  assert.deepEqual([...recorded[0].entries()], [['ck-a', [P, B]]]);
  assert.deepEqual(written, ['entry-1'], 'Written once after splitting completes');
  // Plan without clip manifest: records candidates only, does not write layer table
  await exec.afterSplit(planTaskOf({ projectId: 'proj-m7', projectRev: 4 }), { tasks });
  assert.equal(recorded.length, 2);
  assert.deepEqual(written, ['entry-1']);
});

/* ================================================================== M7-A10 Bug found on real page: splitter knows lock, never takes over when issuing keys per lock */

test('M7Q-A10c queue: when a splitting node publishes per a lock on another fingerprint (merging into the task of the lock holder), the response also carries lockIdleMs / lockedByProfile / lockUndone, but not lockedBy', () => {
  const h = setup();
  const br0 = snap('ck1', B, 0), br1 = snap('ck1', B, 60);
  h.publish('p', [br0, br1]);
  h.claim('bw', br0.id, 1);
  h.clock.advance(40_000);
  // pc (fingerprint P) publishes B's copy per lock under its own publisher identity
  h.handle('pc', { type: 'publisher.hello', publisherId: 'pub-pc' });
  const r = published(h.publish('pc', [br0, br1]), 'pc');
  for (const x of r) {
    assert.equal(x.error, undefined, JSON.stringify(x));
    assert.equal('lockedBy' in x, false, 'The lock is on the fingerprint of this copy, so lockedBy is not carried');
    assert.deepEqual([x.lockIdleMs, x.lockedByProfile, x.lockUndone], [40_000, 'browser', 2], JSON.stringify(x));
  }
  // Publisher is not a node, or node fingerprint matches lock: shape unchanged
  const plain = published(h.publish('p', [br0]), 'p')[0];
  assert.equal('lockIdleMs' in plain, false, JSON.stringify(plain));
});

test('M7Q-A10d the splitter knows from the executor that the lock is on the browser fingerprint and emits keys per the lock: when the response says the lock holder has been idle for more than 30 s and is unfinished → republish with takeover under its own fingerprint; no republish when idle for less than 30 s', async () => {
  const a = control({ clipId: 'a', contentKey: 'ck-a', count: 30 });
  const scene = async (info) => {
    const respond = (tasks) => tasks.map((t) => (t.requires.envFingerprint === B
      ? { id: t.id, state: 'open', version: 1, created: false, ...info }
      : { id: t.id, state: 'open', version: 1, created: true }));
    const endpoint = scriptedEndpoint(respond);
    const executor = { plan: async () => ({ entryKey: 'entry-1', cardPlan: [a], weightOf, anchorFrames: [], cardLocks: { 'snapshot:ck-a': B } }), render: async () => null };
    const local = createLocalNode({
      nodeId: 'pc-1', node: { profile: 'pc', envFingerprint: P, codeVersions: [CV] }, endpoint, now: () => T0, codeVersion: CV,
      executor, sink: { has: async () => false, put: async () => ({ complete: true }) }, takeoverLocked: localNodeModule.idleLockTakeover,
    });
    local.start();
    endpoint.deliver({ type: 'task.claimed', id: listPlan.id, token: 2, version: 2, leaseUntil: T0 + 30_000, task: planView, browserFingerprints: [B] });
    await flush();
    const rounds = endpoint.sent.filter((m) => m.type === 'task.publish').map((m) => m.tasks);
    const done = endpoint.sent.find((m) => m.type === 'task.complete' && m.id === listPlan.id);
    return { rounds, done };
  };
  const idle = await scene({ lockIdleMs: 45_000, lockedByProfile: 'browser', lockUndone: 1 });
  assert.equal(idle.rounds.length, 2, JSON.stringify(idle.rounds.map((r) => r.map((t) => t.requires.envFingerprint))));
  assert.deepEqual(idle.rounds[0].map((t) => t.requires.envFingerprint), [B], 'First round emits keys per the lock');
  assert.deepEqual(idle.rounds[1].map((t) => [t.requires.envFingerprint, t.takeover === true]), [[P, true]], 'Second round takes over');
  assert.deepEqual(idle.done.result.derived, [idle.rounds[1][0].id], 'derived lists only the copy after the takeover');
  const busy = await scene({ lockIdleMs: 10_000, lockedByProfile: 'browser', lockUndone: 1 });
  assert.equal(busy.rounds.length, 1, 'Still producing: no republish');
  const done = await scene({ lockIdleMs: 45_000, lockedByProfile: 'browser', lockUndone: 0 });
  assert.equal(done.rounds.length, 1, 'Lock holder finished: deliver per the lock');
});

test('M7Q-A10e in-process (a scenario from the real page): b1 goes away while holding a segment and the lock stays idle for more than 30 s; another user b2 with the same fingerprint is online and publishes a plan, and the splitter knows from the local lock store that the lock is on B; pc still takes over the whole card', async () => {
  const env = inproc();
  const a = control({ clipId: 'a', contentKey: 'ck-a', count: 120 });
  const pc = pcSplitter(env, { cardPlan: [a] });
  const { page, br } = pageAndBrowser(env);
  const plan1 = clipsPlanTaskOf({ projectId: 'p1', projectRev: 1, clips: ['a'], codeVersion: CV });
  page.send({ type: 'task.publish', tasks: [plan1] });
  pc.tick();
  await flush();
  const brTasks = env.q.describe().tasks.filter((t) => t.id.startsWith(`snapshot:${rk('ck-a', B)}`));
  br.send({ type: 'task.claim', id: brTasks[0].id, expectVersion: 1 });
  const token = env.of('br', 'task.claimed').find((m) => m.id === brTasks[0].id).token;
  br.send({ type: 'task.progress', id: brTasks[0].id, token, done: 3 });
  env.q.disconnect('br');
  pc.stop();
  env.q.disconnect('pc');
  env.advance(11_000); env.advance(5_000); env.advance(20_000);
  assert.equal(env.q.describe().tasks.find((x) => x.id === brTasks[0].id).state, 'open');

  // pc restarts: local lock store knows this card is locked on B (issues keys per lock)
  const pc2 = pcSplitter(env, { cardPlan: [a], cardLocks: { 'snapshot:ck-a': B } });
  // Page b2 of another user, with same fingerprint B, online, watching this project, publishes plan
  const page2 = env.endpointOf('page2', { userId: 'yan@devB', tenantId: 't1' });
  page2.send({ type: 'publisher.hello', publisherId: 'pub-page2' });
  const b2 = env.endpointOf('b2', { userId: 'yan@devB', tenantId: 't1' });
  b2.send({ type: 'node.hello', nodeId: 'n-b2', profile: 'browser', envFingerprint: B });
  b2.send({ type: 'queue.watch', projects: ['p1'] });
  const plan2 = clipsPlanTaskOf({ projectId: 'p1', projectRev: 2, clips: ['a'], codeVersion: CV });
  page2.send({ type: 'task.publish', tasks: [plan2] });
  pc2.tick();
  await flush();
  assert.ok(env.of('pc', 'task.claimed').some((m) => m.id === plan2.id), 'pc claimed the second version of the plan');
  const d = env.q.describe();
  assert.equal(d.locks.find((l) => l.lockKey === 'snapshot:ck-a').envFingerprint, P, `The lock should be handed to pc: ${JSON.stringify(d.locks)}`);
  for (const t of brTasks) assert.equal(d.tasks.find((x) => x.id === t.id).lastError, 'superseded', `${t.id} invalidated`);
  const pcIds = d.tasks.filter((t) => t.id.startsWith(`snapshot:${rk('ck-a', P)}`) && t.state === 'open');
  assert.equal(pcIds.length, 2, 'The pc copy has its two segments recreated and open');
  pc2.stop();
  await pc2.settled();
});

test('M7Q-D1-Q5 the splitter copy was first built as a single copy and a later version arrives as dual copies: dual is added on merge; the browser copy claims first and is voided all the same', () => {
  const h = setup();
  const own0 = snap('ck1', P, 0);                     // Version before page checked in: single copy
  h.publish('p', [own0]);
  const r = published(h.publish('p', [snap('ck1', P, 0, { dual: true }), snap('ck1', B, 0, { dual: true })]), 'p');
  assert.deepEqual(r.map((x) => [x.created, x.error]), [[false, undefined], [true, undefined]]);
  assert.equal(h.bus.of('pc', 'task.opened').filter((m) => m.task.id === own0.id).at(-1)?.task.input.dual, true, 'task.opened is re-sent after dual is added');
  h.claim('bw', snap('ck1', B, 0).id, 1);
  assert.deepEqual([h.task(own0.id).state, h.task(own0.id).lastError], ['failed', 'superseded']);
});

test('M7Q-D1-Q6 when the lock is already on another fingerprint, the dual copy being merged in is voided on the spot (response state failed), leaving no dead task', () => {
  const h = setup();
  const own0 = snap('ck1', P, 0);
  const br0 = snap('ck1', B, 0, { dual: true });
  h.publish('p', [own0, br0]);
  h.claim('bw', br0.id, 1);                          // Lock moves to B; own0 lacks dual, not invalidated
  assert.equal(h.task(own0.id).state, 'open');
  const r = published(h.publish('p', [snap('ck1', P, 0, { dual: true })]), 'p')[0];
  assert.deepEqual([r.state, r.lockedBy], ['failed', B], JSON.stringify(r));
  assert.equal(h.task(own0.id).lastError, 'superseded');
});

test('M7Q-A10f the splitter copy already exists and the merge response carries lockedBy and an idle description: idle for more than 30 s and unfinished → republish with takeover', async () => {
  const a = control({ clipId: 'a', contentKey: 'ck-a', count: 30 });
  let round = 0;
  const respond = (tasks) => { round += 1; return tasks.map((t) => (round === 1
    ? { id: t.id, state: 'open', version: 1, created: false, lockedBy: B, lockIdleMs: 50_000, lockedByProfile: 'browser', lockUndone: 1 }
    : { id: t.id, state: 'open', version: 1, created: true })); };
  const rig = splitterRig({ respond, cardPlan: [a], takeoverLocked: localNodeModule.idleLockTakeover });
  rig.endpoint.deliver({ type: 'task.claimed', id: listPlan.id, token: 2, version: 2, leaseUntil: T0 + 30_000, task: planView });
  await flush();
  const rounds = rig.publishes();
  assert.equal(rounds.length, 2);
  assert.deepEqual(rounds[1].map((t) => [t.requires.envFingerprint, t.takeover === true]), [[P, true]]);
});

test('M7Q-D12-P1 the split candidates of the pipeline are persisted to disk: after a restart (new FramePipeline, same store root) candidates are still listed from them', async () => {
  const os = await import('node:os');
  const { FramePipeline } = await import('../../pipelines/frame-pipeline.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'm7q-split-cand-'));
  try {
    const p1 = Object.create(FramePipeline.prototype);
    p1.root = root;
    assert.equal(p1.splitCandidatesFor('ck-a'), null);
    p1.recordSplitCandidates(new Map([['ck-a', [P, B]]]));
    assert.deepEqual(p1.splitCandidatesFor('ck-a'), [P, B]);
    const p2 = Object.create(FramePipeline.prototype);
    p2.root = root;
    assert.deepEqual(p2.splitCandidatesFor('ck-a'), [P, B], 'Can be read back after a restart');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

/* ================================================================== Anchor frame segment claimed first (found on laptop M7-A4, lead session [ruling] amended contract B.3) */

test('M7Q-PICK-1 an anchor-frame segment (50) and a normal segment (10) are claimable at the same time: pickCandidate always hands out the anchor-frame segment first, and within the same tier the pick is still random', async () => {
  const { pickCandidate } = await import('../../render-node/pick.mjs');
  const t = (id, priority, publishedAt) => ({ id, priority, source: { projectId: 'p1', publishedAt } });
  // Regular segments were published earlier; top 4 positions mix two tiers
  const tasks = [t('h1:60', 10, 1), t('h2:120', 10, 2), t('h1:0', 50, 3), t('h2:0', 50, 4), t('h3:60', 10, 5)];
  for (const r of [0, 0.3, 0.6, 0.99]) {
    const got = pickCandidate(tasks, { k: 4, random: () => r });
    assert.equal(got.priority, 50, `random=${r} picked ${got.id}`);
  }
  assert.deepEqual(new Set([0, 0.99].map((r) => pickCandidate(tasks, { k: 4, random: () => r }).id)), new Set(['h1:0', 'h2:0']), 'Still random within the same tier');
  // All anchor frame segments claimed: regular segments pick randomly from top k as usual
  const rest = tasks.filter((x) => x.priority === 10);
  assert.equal(pickCandidate(rest, { k: 4, random: () => 0.99 }).id, 'h3:60');
});

test('M7Q-PICK-2 within the same tier, plans come before fine-grained tasks (AGENT-m7-race): backlogged anchor-frame and normal segments all rank after a manifest plan published later; prerender retry plans still rank after all normal ones', async () => {
  const { pickCandidate, rankCandidates } = await import('../../render-node/pick.mjs');
  const t = (id, priority, publishedAt, kind = 'snapshot') => ({ id, kind, priority, source: { projectId: 'p1', publishedAt } });
  // pc holds a backlog of heavy card segments taken over (50, 10); then page publishes manifest plan
  // for newly added cards ('normal', rank 0), plus a prerender retry plan
  const backlog = [t('z1:0', 50, 1), t('h1:60', 10, 2), t('h2:120', 10, 3), t('h3:180', 10, 4), t('z1:60', 10, 5)];
  const plan = t('plan:p@5#clips:w', 'normal', 9, 'plan');
  const backfillPlan = t('plan:p@5#backfill:w', 'backfill', 8, 'plan');
  const backfillFine = t('lite:0', 'backfill', 0);
  const all = [...backlog, backfillFine, backfillPlan, plan];
  for (const r of [0, 0.3, 0.6, 0.99]) assert.equal(pickCandidate(all, { k: 4, random: () => r }).id, plan.id, `random=${r}`);
  assert.deepEqual(rankCandidates(all).map((x) => x.id), [plan.id, 'z1:0', 'h1:60', 'h2:120', 'h3:180', 'z1:60', backfillPlan.id, 'lite:0']);
  // Plans have been claimed: fine-grained tasks still prioritize anchor frame segments as usual
  assert.equal(pickCandidate([...backlog, backfillPlan], { k: 4, random: () => 0.99 }).id, 'z1:0');
  // Two normal plans: by publication order; chosen only among plans, not mixed with fine-grained tasks
  const plan4 = t('plan:p@4#clips:x', 'normal', 7, 'plan');
  assert.deepEqual(new Set([0, 0.99].map((r) => pickCandidate([...backlog, plan, plan4], { k: 4, random: () => r }).id)), new Set([plan4.id, plan.id]));
  // Only turns to prerender retry once all normal are gone: prerender retry plan precedes prerender retry fine-grained tasks
  assert.equal(pickCandidate([backfillFine, backfillPlan], { k: 4, random: () => 0.99 }).id, backfillPlan.id);
});
