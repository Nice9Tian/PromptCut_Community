/**
 * M6b standalone render host: Contract tests (behaviors verifiable in a single process from
 * Sections 2 to 4 of `docs/plan/render-host-contract.md`, test cases RHC*).
 * Run: node --test server/test/render-host-contract.test.mjs
 *
 * Written strictly to contract, ignoring implementation. Host's own interfaces (configuration
 * parsing, multi-project arrangement, diagnostics) are test-side assumptions, centralized in the
 * `render-host-kit.mjs` header; node sessions, queue, document service, and authentication use
 * existing public interfaces from M5 / M6a.
 *
 * Groups:
 *   RHC1-RHC4    Configuration parsing (Section 2)
 *   RHC5-RHC8    Node-side filtering: plan skip, code versions (Sections 3 and 4), in-memory
 *                transport + real queue
 *   RHC9-RHC10   Queue side: fine-grained tasks of any member in this space claimable;
 *                handshake 401 without credentials, 0 messages received for this project (H3)
 *   RHC11-RHC19  Host arrangement: multi-project multi-connection, node.hello fields, concurrency
 *                cap, plan skip, H2, H3, exit yielding claims, diagnostics
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRenderQueue } from '../../render-queue/index.mjs';
import { createNodeSession, createLocalNode, checkClaimable } from '../../render-node/index.mjs';
import { createLoopback } from '../_helpers/fake-loopback-transport.mjs';
import { createFakeClock, makeTaskInput } from '../_helpers/fake-render-queue-env.mjs';
import { rawHandshake } from '../_helpers/fake-ws-kit.mjs';
import {
  CODE_VERSION, FINGERPRINT, PROTOCOL,
  loadHostModule, withMaxConcurrent, startHost, createGateExecutor, createFakeSink,
  sharedService, hostEntry, member, publishAs, ask, queueOf, claimedCount, statesOf, fineTask,
  recordWebSocket, waitFor, sleep, wsClient,
} from '../_helpers/render-host-kit.mjs';

const TENANT = 'sp_aaaaaaaaaaaaaaaaaaaaaaaaaa';
const HOST_NODE = Object.freeze({
  profile: 'host',
  envFingerprint: FINGERPRINT,
  capabilities: { userCards: true, graphCards: false },
  codeVersions: [CODE_VERSION],
});
const PC_NODE = Object.freeze({ ...HOST_NODE, profile: 'pc' });

const baseEntry = (over = {}) => ({
  url: 'ws://127.0.0.1:8787',
  projectId: 'sp_bbbbbbbbbbbbbbbbbbbbbbbbbb',
  username: 'rig',
  deviceId: 'render-host-device-0001',
  deviceName: 'RenderHost',
  as: 'member',
  password: 'secret-host-pw',
  role: 'render',
  ...over,
});

const isConfigError = (err) => /^bad-(host|shared)-config$/.test(String(err?.code));

// ================================================================== Configuration parsing (Section 2)

test('RHC1 config parsing: a single object → one entry; maxConcurrent defaults to 1; fields are kept as given', async () => {
  const { parseHostConfig } = await loadHostModule();
  const raw = baseEntry();
  const r = parseHostConfig(raw);
  assert.equal(r.entries.length, 1);
  assert.equal(r.maxConcurrent, 1, 'maxConcurrent defaults to 1');
  const [e] = r.entries;
  for (const k of ['url', 'projectId', 'username', 'deviceId', 'deviceName', 'as', 'role']) assert.equal(e[k], raw[k], `field ${k}`);
  assert.equal(e.role, 'render');
  // Using key (derived K) instead of passphrase also works
  const withKey = parseHostConfig(baseEntry({ password: undefined, key: 'A'.repeat(43) }));
  assert.equal(withKey.entries.length, 1);
  // Provide maxConcurrent on a single object
  assert.equal(parseHostConfig(baseEntry({ maxConcurrent: 3 })).maxConcurrent, 3);
});

test('RHC2 config parsing: array → one entry per item in order; maxConcurrent given on one item is the global value', async () => {
  const { parseHostConfig } = await loadHostModule();
  const a = baseEntry({ projectId: 'sp_cccccccccccccccccccccccccc' });
  const b = baseEntry({ projectId: 'sp_dddddddddddddddddddddddddd', url: 'ws://10.0.0.2:5190/docservice', username: 'rig2' });
  const r = parseHostConfig([a, b]);
  assert.deepEqual(r.entries.map((e) => e.projectId), [a.projectId, b.projectId]);
  assert.deepEqual(r.entries.map((e) => e.url), [a.url, b.url]);
  assert.equal(r.maxConcurrent, 1);
  assert.equal(parseHostConfig(withMaxConcurrent([a, b], 2)).maxConcurrent, 2);
  assert.equal(parseHostConfig(withMaxConcurrent([a, b], 4)).maxConcurrent, 4, 'A limit of 4 itself is accepted');
});

test('RHC3 config parsing: missing fields, empty array, role is not render, maxConcurrent over the limit → error; the error does not contain the passphrase', async () => {
  const { parseHostConfig } = await loadHostModule();
  const secret = 'secret-host-pw';
  const cases = {
    'Missing url': baseEntry({ url: undefined }),
    'url is not ws': baseEntry({ url: 'http://127.0.0.1:8787' }),
    'Missing projectId': baseEntry({ projectId: undefined }),
    'Missing username': baseEntry({ username: undefined }),
    'password and key both missing': baseEntry({ password: undefined }),
    'role is not render': baseEntry({ role: 'page' }),
    'Not an object': 'not-an-object',
    'One entry in the array is missing a field': [baseEntry(), baseEntry({ url: undefined })],
    'Empty array': [],
  };
  for (const [what, raw] of Object.entries(cases)) {
    assert.throws(() => parseHostConfig(raw), (err) => {
      assert.ok(isConfigError(err), `${what}: error code should be bad-host-config / bad-shared-config, got ${err?.code} ${err?.message}`);
      assert.ok(!String(err.message).includes(secret) && !String(err.stack ?? '').includes(secret), `${what}: the error message should not contain the passphrase`);
      return true;
    }, what);
  }
  // Cap of 4: exceeding it must either throw an error or clamp to 4; cannot accept as is
  for (const over of [5, 64]) {
    let got;
    try {
      got = parseHostConfig(baseEntry({ maxConcurrent: over })).maxConcurrent;
    } catch (err) {
      assert.ok(isConfigError(err), `maxConcurrent ${over}: when it errors, the error code should be a config error, got ${err?.code}`);
      continue;
    }
    assert.ok(got <= 4 && got >= 1, `maxConcurrent ${over} cannot be accepted as is: got ${got}`);
  }
  for (const bad of [0, -1, 1.5, '2']) {
    assert.throws(() => parseHostConfig(baseEntry({ maxConcurrent: bad })), isConfigError, `maxConcurrent ${JSON.stringify(bad)} should error`);
  }
});

test('RHC4 config file: loadHostConfig reads an array file; a file that does not exist or is not JSON throws an error', async (t) => {
  const { loadHostConfig } = await loadHostModule();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-host-cfg-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'host.json');
  const a = baseEntry({ projectId: 'sp_cccccccccccccccccccccccccc' });
  const b = baseEntry({ projectId: 'sp_dddddddddddddddddddddddddd' });
  fs.writeFileSync(file, JSON.stringify(withMaxConcurrent([a, b], 2)));
  const r = await loadHostConfig(file);
  assert.deepEqual(r.entries.map((e) => e.projectId), [a.projectId, b.projectId]);
  assert.equal(r.maxConcurrent, 2);
  const broken = path.join(dir, 'broken.json');
  fs.writeFileSync(broken, '{ not json');
  for (const f of [path.join(dir, 'missing.json'), broken]) {
    await assert.rejects(async () => loadHostConfig(f), isConfigError, f);
  }
});

// ================================================================== Node-side filtering (Sections 3 and 4)

/**
 * Real queue + in-memory transport: one publisher, multiple node sessions. Nodes complete
 * immediately upon claiming.
 * Returns { lb, q, publish, addNode, run, claimsOf }.
 */
function inprocQueue() {
  const clock = createFakeClock();
  const lb = createLoopback();
  const q = createRenderQueue({ now: clock.now, send: lb.queueSend });
  lb.attach(q);
  const pub = lb.connect('pub', { userId: 'alice@dev-alice-0001', tenantId: TENANT });
  pub.send({ type: 'publisher.hello', publisherId: 'P-alice' });
  lb.flush();
  const claims = new Map();
  const sessions = [];
  let reqSeq = 0;
  return {
    lb, q, clock,
    publish(tasks) {
      const reqId = `pub-${++reqSeq}`;
      let reply = null;
      pub.onMessage((m) => { if (m.reqId === reqId) reply = m; });
      pub.send({ type: 'task.publish', tasks, reqId });
      lb.flush();
      assert.equal(reply?.type, 'task.published', `Publish reply: ${JSON.stringify(reply)}`);
      for (const r of reply.results ?? []) assert.equal(r.error ?? null, null, `Publish failed: ${JSON.stringify(r)}`);
    },
    addNode(connId, nodeId, node, { userId = `${connId}@dev-${connId}-0001`, complete = true, maxConcurrent = 1 } = {}) {
      const ep = lb.connect(connId, { userId, tenantId: TENANT });
      const mine = [];
      claims.set(nodeId, mine);
      const session = createNodeSession({
        nodeId, node, now: clock.now, maxConcurrent,
        send: (m) => { if (m.type === 'task.claim') mine.push(m.id); ep.send(m); },
        onTask: (task) => { if (complete) queueMicrotask(() => { session.complete(task.id, { ranges: [[task.range?.from ?? 0, task.range?.to ?? 0]] }); lb.flush(); }); },
      });
      ep.onMessage((m) => session.receive(m));
      session.start();
      lb.flush();
      sessions.push(session);
      return session;
    },
    async run(rounds = 30) {
      for (let i = 0; i < rounds; i++) {
        for (const s of sessions) s.tick();
        lb.flush();
        await Promise.resolve();
        lb.flush();
      }
      assert.deepEqual(lb.errors(), [], 'The handler should not throw');
    },
    claimsOf: (nodeId) => claims.get(nodeId) ?? [],
    state: (id) => q.describe().tasks.find((x) => x.id === id)?.state ?? null,
  };
}

const planTask = (rev = 1) => makeTaskInput({ kind: 'plan', projectId: 'demo', projectRev: rev, requires: { codeVersion: CODE_VERSION } });
const snapTask = (from, codeVersion = CODE_VERSION) => makeTaskInput({
  kind: 'snapshot', projectId: 'demo', projectRev: 1, range: [from, from + 29], resultKey: 'rk-demo-1',
  requires: { codeVersion, envFingerprint: FINGERPRINT }, weight: { class: 'light', estMs: null, frames: 30 },
});

test('RHC5 filtering: a node with profile host is judged unclaimable for plan tasks; a pc node can claim them; host can still claim fine-grained tasks as usual', () => {
  const plan = planTask();
  assert.equal(checkClaimable(plan, HOST_NODE).ok, false, `host does not claim plan: ${JSON.stringify(checkClaimable(plan, HOST_NODE))}`);
  assert.equal(checkClaimable(plan, PC_NODE).ok, true, 'Control: pc node claims plan');
  assert.equal(checkClaimable(snapTask(0), HOST_NODE).ok, true, 'host claims snapshot fine-grained task');
});

test('RHC6 queue + node session (in-memory transport): a host node that receives a plan sends no claim and claims only fine-grained tasks; the plan is left to the pc node', async () => {
  const env = inprocQueue();
  const plan = planTask();
  const snaps = [snapTask(0), snapTask(30), snapTask(60)];
  env.publish([plan, ...snaps]);
  env.addNode('host', 'node-host', HOST_NODE);
  await env.run(40);
  const claims = env.claimsOf('node-host');
  assert.ok(!claims.includes(plan.id), `host should not send task.claim for plan: ${JSON.stringify(claims)}`);
  assert.deepEqual([...new Set(claims)].sort(), snaps.map((x) => x.id).sort(), 'host claimed all fine-grained tasks');
  for (const s of snaps) assert.equal(env.state(s.id), 'done', s.id);
  assert.equal(env.state(plan.id), 'open', 'plan is still open');

  // Queue with only plan: 0 claims no matter how many ticks
  const only = inprocQueue();
  only.publish([planTask(2)]);
  only.addNode('host', 'node-host', HOST_NODE);
  await only.run(40);
  assert.deepEqual(only.claimsOf('node-host'), [], 'host made 0 claims on plan');

  // Control: pc node claims this plan
  env.addNode('pc', 'node-pc', PC_NODE, { complete: false });
  await env.run(5);
  assert.deepEqual(env.claimsOf('node-pc'), [plan.id], 'pc node claims plan');
  assert.equal(env.state(plan.id), 'claimed');
});

test('RHC7 local node arrangement (createLocalNode, in-memory transport): with profile host, executor.plan is never called and fine-grained tasks complete as usual', async () => {
  const clock = createFakeClock();
  const lb = createLoopback();
  const q = createRenderQueue({ now: clock.now, send: lb.queueSend });
  lb.attach(q);
  const pub = lb.connect('pub', { userId: 'alice@dev-alice-0001', tenantId: TENANT });
  pub.send({ type: 'publisher.hello', publisherId: 'P-alice' });
  const plan = planTask();
  const snap = snapTask(0);
  pub.send({ type: 'task.publish', tasks: [plan, snap], reqId: 'p1' });
  lb.flush();
  const ep = lb.connect('host', { userId: 'rig@dev-rig-0001', tenantId: TENANT });
  const sent = [];
  const endpoint = { send: (m) => { sent.push(m); ep.send(m); }, onMessage: (h) => ep.onMessage(h) };
  let planCalls = 0;
  const node = createLocalNode({
    nodeId: 'host-local', node: HOST_NODE, endpoint, now: clock.now, codeVersion: CODE_VERSION,
    executor: { plan: async () => { planCalls += 1; return { entryKey: 'x', cardPlan: [] }; }, render: async () => ({}) },
    sink: createFakeSink(),
  });
  node.start();
  lb.flush();
  for (let i = 0; i < 40; i++) {
    node.tick();
    lb.flush();
    await sleep(0);
    lb.flush();
  }
  await node.settled();
  lb.flush();
  node.stop();
  assert.equal(planCalls, 0, 'executor.plan should not be called');
  assert.ok(!sent.some((m) => m.type === 'task.claim' && m.id === plan.id), 'No claim is sent for plan');
  assert.equal(q.describe().tasks.find((x) => x.id === snap.id)?.state, 'done', 'Fine-grained task completed');
  assert.equal(q.describe().tasks.find((x) => x.id === plan.id)?.state, 'open', 'plan is still open');
});

test('RHC8 filtering: tasks whose requires.codeVersion is not in codeVersions get 0 claims; tasks with the same version are claimed as usual', async () => {
  const env = inprocQueue();
  const other = [snapTask(0, 'cv-other-version'), snapTask(30, 'cv-other-version')];
  env.publish(other);
  env.addNode('host', 'node-host', HOST_NODE);
  await env.run(40);
  assert.deepEqual(env.claimsOf('node-host'), [], `Different code version: 0 claims, got ${JSON.stringify(env.claimsOf('node-host'))}`);
  for (const x of other) assert.equal(env.state(x.id), 'open');
  const same = snapTask(90);
  env.publish([same]);
  await env.run(10);
  assert.deepEqual(env.claimsOf('node-host'), [same.id], 'Control: a same-version task is claimed');
});

// ================================================================== Queue side (Section 4, via real document service)

test('RHC9 queue side: a render connection that checks in with profile host can claim fine-grained tasks published by any member of this space; a host of another project cannot claim them', async (t) => {
  const { s, projects: [P, Q] } = await sharedService(t, { projects: 2 });
  const fromBob = fineTask({ tag: `bob-${Date.now()}` });
  const fromCarol = fineTask({ tag: `carol-${Date.now()}` });
  const bob = await publishAs(s, P, 'bob', [fromBob]);
  const carol = await publishAs(s, P, 'carol', [fromCarol]);
  t.after(() => { bob.conn.close(); carol.conn.close(); });

  const host = await member(s, P, { username: 'rig', role: 'render' });
  t.after(() => host.close());
  const hello = await ask(host, { type: 'node.hello', nodeId: 'rhc9-host', ...HOST_NODE, maxConcurrent: 2 }, 'node.welcome');
  assert.equal(hello.type, 'node.welcome', JSON.stringify(hello));
  for (const task of [fromBob, fromCarol]) {
    const r = await ask(host, { type: 'task.claim', id: task.id, expectVersion: 1 }, ['task.claimed', 'task.claim-rejected']);
    assert.equal(r.type, 'task.claimed', `${task.id}: ${JSON.stringify(r)}`);
  }
  const claimed = queueOf(s, P.projectId).tasks.filter((x) => x.state === 'claimed').map((x) => x.claim?.nodeId);
  assert.deepEqual(claimed, ['rhc9-host', 'rhc9-host']);

  const other = await member(s, Q, { username: 'rig', role: 'render' });
  t.after(() => other.close());
  await ask(other, { type: 'node.hello', nodeId: 'rhc9-other', ...HOST_NODE }, 'node.welcome');
  const task = fineTask({ tag: `bob2-${Date.now()}` });
  await publishAs(s, P, 'bob2', [task]).then((x) => t.after(() => x.conn.close()));
  const r = await ask(other, { type: 'task.claim', id: task.id, expectVersion: 1 }, ['task.claimed', 'task.claim-rejected']);
  assert.equal(r.type, 'task.claim-rejected', `A host of another project cannot claim it: ${JSON.stringify(r)}`);
});

test('RHC10 H3: a connection without project credentials gets handshake 401 and receives 0 messages of this project; a wrong passphrase also gets 401; members of another project receive 0', async (t) => {
  const { s, projects: [P, Q] } = await sharedService(t, { projects: 2 });
  // Only with promptcut.v1 (non-loopback source): 401
  const bare = await rawHandshake(s.port, { protocols: [PROTOCOL], path: '/' });
  bare.sock.destroy();
  assert.equal(bare.status, 401, '401 without credentials');
  // With nothing provided: 401
  const none = await rawHandshake(s.port, { path: '/' });
  none.sock.destroy();
  assert.equal(none.status, 401, '401 with nothing at all');

  // Wrong passphrase: 401 (assembling proof via client.mjs)
  const { buildAuthProtocols } = await import('../../auth/client.mjs');
  const wrong = await buildAuthProtocols({
    base: s.base, projectId: P.projectId, username: 'rig', deviceId: 'render-host-device-0009', deviceName: 'RH', as: 'member', password: 'wrong-pw', role: 'render',
  });
  const wr = await rawHandshake(s.port, { protocols: wrong, path: '/' });
  wr.sock.destroy();
  assert.equal(wr.status, 401, '401 on a wrong passphrase');

  // Clients that cannot connect and members of other projects receive 0 messages from this
  // project throughout its publishing, claiming, and completion
  const outsider = wsClient(s.url, [PROTOCOL]);
  await assert.rejects(outsider.opened, 'A connection without credentials cannot open');
  const q = await member(s, Q, { username: 'quinn', role: 'render' });
  t.after(() => q.close());
  await ask(q, { type: 'node.hello', nodeId: 'rhc10-q', ...HOST_NODE }, 'node.welcome');
  await ask(q, { type: 'queue.watch', projects: 'all' }, 'queue.snapshot');
  const qBefore = q.all.length;
  const task = fineTask({ tag: `h3-${Date.now()}` });
  const pub = await publishAs(s, P, 'bob', [task]);
  t.after(() => pub.conn.close());
  const node = await member(s, P, { username: 'rig', role: 'render' });
  t.after(() => node.close());
  await ask(node, { type: 'node.hello', nodeId: 'rhc10-p', ...HOST_NODE }, 'node.welcome');
  const c = await ask(node, { type: 'task.claim', id: task.id, expectVersion: 1 }, ['task.claimed', 'task.claim-rejected']);
  assert.equal(c.type, 'task.claimed', JSON.stringify(c));
  await sleep(200);
  assert.equal(outsider.all.length, 0, `A connection without credentials receives 0 messages: ${JSON.stringify(outsider.all)}`);
  const leaked = q.all.slice(qBefore).filter((m) => JSON.stringify(m).includes(task.id) || JSON.stringify(m).includes(P.projectId));
  assert.deepEqual(leaked, [], 'Members of another project receive 0 messages of this project');
});

// ================================================================== Host arrangement (Sections 2 and 3)

test('RHC11 multiple projects: two configs → two render connections, each with one node.hello and each in its own space; the local space has no host node', async (t) => {
  const { s, projects: [P, Q] } = await sharedService(t, { projects: 2 });
  const rec = recordWebSocket(t);
  const executor = createGateExecutor({ autoMs: 5 });
  await startHost(t, { entries: [hostEntry(s, P), hostEntry(s, Q)], executor });

  for (const proj of [P, Q]) {
    await waitFor(() => queueOf(s, proj.projectId).nodes.some((n) => n.connected), 10000, `Host node of ${proj.projectId} checks in`);
  }
  await sleep(200);
  const renderSockets = rec.sockets.filter((x) => x.proof?.r === 'render');
  assert.deepEqual(renderSockets.map((x) => x.proof.p).sort(), [P.projectId, Q.projectId].sort(), 'One render connection per project');
  for (const proj of [P, Q]) {
    const hellos = rec.sentBy('render').filter((x) => x.projectId === proj.projectId && x.message.type === 'node.hello');
    assert.equal(hellos.length, 1, `${proj.projectId}: exactly one node.hello`);
    const nodes = queueOf(s, proj.projectId).nodes.filter((n) => n.connected);
    assert.equal(nodes.length, 1, `Exactly one node in the space of ${proj.projectId}: ${JSON.stringify(nodes)}`);
    assert.equal(nodes[0].profile, 'host');
  }
  const [nP] = queueOf(s, P.projectId).nodes;
  const [nQ] = queueOf(s, Q.projectId).nodes;
  assert.notEqual(nP.nodeId, nQ.nodeId, 'The two nodes have different identities');
  const local = s.service.describe().modules['render-queue'];
  assert.ok(!(local.nodes ?? []).some((n) => n.profile === 'host' && n.connected), 'No host node in the local space');
});

test('RHC12 node.hello: profile host, capabilities { userCards: true, graphCards: false }, codeVersions only has the local frameCode, envFingerprint as given', async (t) => {
  const { s, projects: [P] } = await sharedService(t);
  const rec = recordWebSocket(t);
  const { logs } = await startHost(t, { entries: [hostEntry(s, P)], executor: createGateExecutor({ autoMs: 5 }), codeVersion: 'cv-rhc12', envFingerprint: 'fp-rhc12' });
  // "Will eventually emit node.hello": wait with a 20 s deadline (when running several npm test
  // instances in parallel, 10 s once timed out here for unknown reasons); if timed out, include host
  // and connection layer logs in error. Assertion on emitted hello content remains unchanged.
  const hello = await waitFor(() => rec.sentBy('render').find((x) => x.message.type === 'node.hello')?.message, 20_000, 'node.hello')
    .catch((err) => { throw new Error(`${err.message}; host logs: ${JSON.stringify(logs).slice(0, 3000)}; recorded connections: ${JSON.stringify(rec.sockets.map((x) => ({ url: x.url, r: x.proof?.r, sent: x.sent.length })))}`); });
  assert.equal(hello.profile, 'host');
  assert.deepEqual(hello.capabilities, { userCards: true, graphCards: false });
  assert.deepEqual(hello.codeVersions, ['cv-rhc12']);
  assert.equal(hello.envFingerprint, 'fp-rhc12');
  // Host does not publish plan on behalf of any page
  await sleep(200);
  const plans = rec.sentBy('render').filter((x) => x.message.type === 'task.publish');
  assert.deepEqual(plans, [], 'The host publishes no tasks');
});

test('RHC13 multiple projects: the fine-grained tasks of each project (from different members) are all completed by the host, each recorded in its own space, with diagnostics counted separately per project', async (t) => {
  const { s, projects: [P, Q] } = await sharedService(t, { projects: 2 });
  const tag = Date.now();
  const pTasks = [fineTask({ tag: `p1-${tag}` }), fineTask({ tag: `p2-${tag}` })];
  const qTasks = [fineTask({ tag: `q1-${tag}` }), fineTask({ tag: `q2-${tag}` }), fineTask({ tag: `q3-${tag}` })];
  for (const [proj, who, tasks] of [[P, 'bob', [pTasks[0]]], [P, 'carol', [pTasks[1]]], [Q, 'dave', qTasks]]) {
    const r = await publishAs(s, proj, who, tasks);
    t.after(() => r.conn.close());
  }
  const sinks = new Map();
  const executor = createGateExecutor({ autoMs: 5 });
  const { host } = await startHost(t, {
    entries: [hostEntry(s, P), hostEntry(s, Q)], executor, maxConcurrent: 2,
    sinkFor: ({ projectId }) => { const sk = createFakeSink(); sinks.set(projectId, sk); return sk; },
  });
  await waitFor(() => statesOf(s, P.projectId).done === 2 && statesOf(s, Q.projectId).done === 3, 15000, 'All five tasks completed');
  assert.deepEqual(statesOf(s, P.projectId), { done: 2 });
  assert.deepEqual(statesOf(s, Q.projectId), { done: 3 });
  assert.deepEqual([...sinks.keys()].sort(), [P.projectId, Q.projectId].sort(), 'One output store per project');
  assert.deepEqual(sinks.get(P.projectId).puts.sort(), pTasks.map((x) => x.id).sort(), 'Outputs of P are pushed to the output store of P');
  assert.deepEqual(sinks.get(Q.projectId).puts.sort(), qTasks.map((x) => x.id).sort(), 'Outputs of Q are pushed to the output store of Q');
  const d = host.describe();
  const byProject = Object.fromEntries(d.nodes.map((n) => [n.projectId, n]));
  assert.equal(byProject[P.projectId]?.completed, 2);
  assert.equal(byProject[Q.projectId]?.completed, 3);
  assert.equal(byProject[P.projectId]?.claimed, 2);
  assert.equal(byProject[Q.projectId]?.claimed, 3);
});

/** Run a round of concurrency experiments: sample while releasing; returns { maxClaimed, maxRunning } */
async function concurrencyRun(t, { maxConcurrent, perProject = 4 }) {
  const { s, projects } = await sharedService(t, { projects: 2 });
  const tag = Date.now();
  for (const [i, proj] of projects.entries()) {
    const tasks = Array.from({ length: perProject }, (_, k) => fineTask({ tag: `c${i}-${k}-${tag}` }));
    const r = await publishAs(s, proj, `pub${i}`, tasks);
    t.after(() => r.conn.close());
  }
  const executor = createGateExecutor();
  await startHost(t, { entries: projects.map((p) => hostEntry(s, p)), executor, maxConcurrent });
  const ids = projects.map((p) => p.projectId);
  const limit = maxConcurrent ?? 1;
  const total = perProject * projects.length;
  let maxClaimed = 0;
  const doneCount = () => ids.reduce((n, pid) => n + (statesOf(s, pid).done ?? 0), 0);
  const until = Date.now() + 30000;
  while (doneCount() < total) {
    assert.ok(Date.now() < until, `Concurrency experiment timed out: ${JSON.stringify(ids.map((pid) => statesOf(s, pid)))}`);
    maxClaimed = Math.max(maxClaimed, claimedCount(s, ids));
    // Wait until all slots are occupied (or no tasks remain) before releasing one, so any breach
    // of the cap will definitely be sampled
    const open = ids.reduce((n, pid) => n + (statesOf(s, pid).open ?? 0), 0);
    if (executor.waiting.length >= limit || (open === 0 && executor.waiting.length > 0)) {
      await sleep(60);
      maxClaimed = Math.max(maxClaimed, claimedCount(s, ids));
      executor.releaseOne();
    }
    await sleep(5);
  }
  return { maxClaimed, maxRunning: executor.stats.maxRunning };
}

test('RHC14 concurrency limit: two projects, maxConcurrent 2 → claims held at the same time by all nodes in total ≤ 2, and free slots get used', async (t) => {
  const { maxClaimed, maxRunning } = await concurrencyRun(t, { maxConcurrent: 2 });
  assert.ok(maxClaimed <= 2, `Total held at the same time ${maxClaimed} > 2`);
  assert.ok(maxRunning <= 2, `Executor running ${maxRunning} at the same time > 2`);
  assert.equal(maxRunning, 2, 'Claims as soon as a slot is free: all 2 should be used');
});

test('RHC15 concurrency limit: without maxConcurrent (default 1) → two projects hold only 1 claim in total at the same time', async (t) => {
  const { maxClaimed, maxRunning } = await concurrencyRun(t, { maxConcurrent: undefined, perProject: 3 });
  assert.ok(maxClaimed <= 1, `Total held at the same time ${maxClaimed} > 1`);
  assert.equal(maxRunning, 1);
});

test('RHC16 host does not claim plan: with a plan and fine-grained tasks in the same project, the host completes only the fine-grained tasks, plan stays open, executor.plan called 0 times', async (t) => {
  const { s, projects: [P] } = await sharedService(t);
  const tag = Date.now();
  const plan = {
    id: `plan:demo@${tag}`, kind: 'plan', resultKey: `demo@${tag}`, range: null,
    source: { projectId: 'demo', projectRev: tag }, input: {}, weight: { class: 'light', estMs: null, frames: null },
    requires: { codeVersion: CODE_VERSION }, priority: 0,
  };
  const snap = fineTask({ tag: `s-${tag}` });
  const r = await publishAs(s, P, 'bob', [plan, snap]);
  t.after(() => r.conn.close());
  const executor = createGateExecutor({ autoMs: 5 });
  await startHost(t, { entries: [hostEntry(s, P)], executor });
  await waitFor(() => queueOf(s, P.projectId).tasks.find((x) => x.id === snap.id)?.state === 'done', 10000, 'Fine-grained task completed');
  await sleep(300);
  assert.equal(queueOf(s, P.projectId).tasks.find((x) => x.id === plan.id)?.state, 'open', 'plan is still open');
  assert.equal(executor.stats.planCalls, 0);
});

test('RHC17 H2: the code version of the host is not in the requires.codeVersion of the task → 0 claims, diagnostics claimed = 0', async (t) => {
  const { s, projects: [P] } = await sharedService(t);
  const tag = Date.now();
  const tasks = [fineTask({ tag: `h2a-${tag}` }), fineTask({ tag: `h2b-${tag}` })];
  const r = await publishAs(s, P, 'bob', tasks);
  t.after(() => r.conn.close());
  const executor = createGateExecutor({ autoMs: 5 });
  const { host } = await startHost(t, { entries: [hostEntry(s, P)], executor, codeVersion: 'cv-some-other-build' });
  await waitFor(() => queueOf(s, P.projectId).nodes.some((n) => n.connected), 10000, 'Host node checks in');
  await sleep(600);
  assert.deepEqual(statesOf(s, P.projectId), { open: 2 }, 'Tasks are all still open');
  assert.equal(executor.stats.rendered.length, 0);
  const [n] = host.describe().nodes;
  assert.equal(n.projectId, P.projectId);
  assert.equal(n.connected, true);
  assert.equal(n.claimed, 0);
});

test('RHC18 H3: a host instance with a wrong passphrase cannot connect (handshake 401), claimed = 0, and its node is not in the space', async (t) => {
  const { s, projects: [P] } = await sharedService(t);
  const task = fineTask({ tag: `h3h-${Date.now()}` });
  const r = await publishAs(s, P, 'bob', [task]);
  t.after(() => r.conn.close());
  const executor = createGateExecutor({ autoMs: 5 });
  const { host } = await startHost(t, { entries: [hostEntry(s, P, { password: 'not-the-project-pw' })], executor });
  await sleep(800);
  const [n] = host.describe().nodes;
  assert.equal(n.projectId, P.projectId);
  assert.equal(n.connected, false);
  assert.equal(n.claimed, 0);
  assert.equal(executor.stats.rendered.length, 0);
  assert.deepEqual(queueOf(s, P.projectId).nodes.filter((x) => x.connected), [], 'No connected nodes in the space');
  assert.deepEqual(statesOf(s, P.projectId), { open: 1 });
  assert.ok(s.logs.some((l) => l.event === 'auth.reject'), 'The server logged auth.reject');
});

test('RHC19 exit: stop() releases the claims it holds (without waiting for the lease to expire, tasks return to open immediately and other nodes can claim them), and the connections are closed', async (t) => {
  const { s, projects: [P, Q] } = await sharedService(t, { projects: 2 });
  const tag = Date.now();
  const pt = fineTask({ tag: `stop-p-${tag}` });
  const qt = fineTask({ tag: `stop-q-${tag}` });
  for (const [proj, task] of [[P, pt], [Q, qt]]) {
    const r = await publishAs(s, proj, 'bob', [task]);
    t.after(() => r.conn.close());
  }
  const executor = createGateExecutor();
  const { stop } = await startHost(t, { entries: [hostEntry(s, P), hostEntry(s, Q)], executor, maxConcurrent: 2 });
  await waitFor(() => claimedCount(s, [P.projectId, Q.projectId]) === 2 && executor.waiting.length === 2, 10000, 'Host holds two claims');
  await stop();
  // Document service autoTick is off: leases will not expire; tasks returning to open can only be
  // yielded by the host (or reclaimed by the queue upon disconnect)
  await waitFor(() => statesOf(s, P.projectId).open === 1 && statesOf(s, Q.projectId).open === 1, 3000, 'Both tasks return to open');
  await waitFor(() => [P, Q].every((p) => !queueOf(s, p.projectId).nodes.some((n) => n.connected)), 3000, 'All host connections are closed');
  assert.equal(executor.waiting.length, 0, 'Work waiting in the executor is aborted');
  const other = await member(s, P, { username: 'rig2', role: 'render' });
  t.after(() => other.close());
  await ask(other, { type: 'node.hello', nodeId: 'rhc19-other', ...HOST_NODE }, 'node.welcome');
  const c = await ask(other, { type: 'task.claim', id: pt.id, expectVersion: queueOf(s, P.projectId).tasks.find((x) => x.id === pt.id).version }, ['task.claimed', 'task.claim-rejected']);
  assert.equal(c.type, 'task.claimed', `Another node can claim it: ${JSON.stringify(c)}`);
});

test('RHC20 diagnostics: describe() shape { nodes: [{ projectId, connected, claimed, completed, dedup, failed, lost }], codeVersion, envFingerprint, maxConcurrent }; completions via dedup count toward dedup', async (t) => {
  const { s, projects: [P] } = await sharedService(t);
  const tag = Date.now();
  const fresh = fineTask({ tag: `fresh-${tag}` });
  const dup = fineTask({ tag: `dup-${tag}` });
  const r = await publishAs(s, P, 'bob', [fresh, dup]);
  t.after(() => r.conn.close());
  const executor = createGateExecutor({ autoMs: 5 });
  const { host } = await startHost(t, {
    entries: [hostEntry(s, P)], executor, maxConcurrent: 3, codeVersion: CODE_VERSION, envFingerprint: FINGERPRINT,
    sinkFor: () => createFakeSink({ dedupKeys: new Set([dup.resultKey]) }),
  });
  await waitFor(() => statesOf(s, P.projectId).done === 2, 10000, 'Both tasks completed');
  const d = host.describe();
  assert.equal(d.codeVersion, CODE_VERSION);
  assert.equal(d.envFingerprint, FINGERPRINT);
  assert.equal(d.maxConcurrent, 3);
  assert.equal(d.nodes.length, 1);
  const [n] = d.nodes;
  for (const k of ['projectId', 'connected', 'claimed', 'completed', 'dedup', 'failed', 'lost']) assert.ok(k in n, `nodes[0] is missing ${k}`);
  assert.equal(n.projectId, P.projectId);
  assert.equal(n.connected, true);
  assert.equal(n.claimed, 2);
  assert.equal(n.dedup, 1, '1 completion via dedup');
  assert.equal(n.completed + n.dedup >= 2, true, `Completion counts: ${JSON.stringify(n)}`);
  assert.equal(n.failed, 0);
  assert.equal(n.lost, 0);
  assert.deepEqual(executor.stats.rendered, [fresh.id], 'Deduplicated tasks are not rendered');
  // Diagnostics can pass JSON (HTTP diagnostic endpoint returns it as is)
  assert.deepEqual(JSON.parse(JSON.stringify(d)), d);
});
