/**
 * Implementer self-test for sp-routing in SP phase (contract `docs/plan/shared-project-contract.md`
 * Sections 3, 4, 5; acceptance check SP2, SP4, SP5, SP6).
 * Test case names prefixed with SPR-*:
 *   SPR-2*  Token boundaries (three roles and standalone host entering with project credentials,
 *           rejected on incorrect credentials, 401 on hosted side management endpoint without
 *           token, LAN host management endpoint unreachable from non-loopback, loopback succeeds
 *           without token; LAN host refuses to start when credential store is missing)
 *   SPR-4*  LAN discovery (pure functions: select network interface, broadcast address, receiving
 *           network interface, target, packet; simulated with two dgram sockets on local loopback:
 *           queries and responses, periodic announcements and 45 s expiration, deduplication,
 *           network interface changes; starting and stopping broadcasting in the editor)
 *   SPR-5*  Routing upon opening (four combinations, manual input, does not throw on connection
 *           failure, discovery + entry without connecting to hosted side)
 *   SPR-6*  Default hosted address (gatekeeper: appears only in hosted-default.mjs in source code;
 *           three override orders)
 *
 * The network interface list is injected as a single loopback interface, so group membership and
 * every packet sent stay on loopback. On Windows the UDP sockets also bind to 127.0.0.1 (no
 * firewall prompt); on Linux and macOS they bind to 0.0.0.0, see `UDP_BIND`.
 * Run: node --test server/test/sp-routing.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startSharedService, createProject, join, deviceId as newDeviceId, tempDir } from '../_helpers/fake-shared-env.mjs';
import { byReq, rawHandshake, randomToken, refusingPort, waitFor } from '../_helpers/fake-ws-kit.mjs';
import {
  LAN_DISCOVERY, selectInterfaces, broadcastOf, interfaceFor, interfaceSignature, queryTargets, encodePacket, parsePacket,
  buildQuery, buildAnnounce, nextAnnounceDelay, createLanHost, createLanClient, discoverLan, ipv4ToInt,
} from '../../lan/discovery.mjs';
import { findSharedProject, pickRoute, createSharedProject, wsBaseOf, manualBaseOf, candidateBaseOf } from '../../auth/route.mjs';
import { DEFAULT_HOSTED_URL, hostedUrlChoice, resolveHostedUrl } from '../../auth/hosted-default.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const LO = Object.freeze([{ name: 'lo-test', address: '127.0.0.1', netmask: '255.0.0.0', broadcast: null }]);
const lo = () => LO;
/**
 * Address the test's UDP sockets bind to.
 *
 * The discovery queries and the periodic announcements go to a multicast group. On Linux and
 * macOS a socket bound to a unicast address (127.0.0.1) is only handed datagrams addressed to that
 * address, so it never sees them, even with the group joined on the loopback interface; bound to
 * 0.0.0.0 with the same membership it does. Windows delivers them either way, and there binding
 * to 127.0.0.1 keeps the firewall from asking about a listening socket. The product binds to
 * 0.0.0.0 on every platform (`server/lan/discovery.mjs`).
 */
const UDP_BIND = process.platform === 'win32' ? '127.0.0.1' : '0.0.0.0';
const PID = 'sp_abcdefghijklmnopqrstuvwxyz';

delete process.env.PROMPTCUT_HOSTED_URL;
delete process.env.PROMPTCUT_LAN_HOST;

/* ================================================================== SPR-2 Token boundaries */

for (const mode of ['hosted', 'lan']) {
  test(`SPR-2a ${mode}: the three roles page, agent and render, and the standalone host, all join successfully from a non-loopback source with project credentials and no cluster token`, async (t) => {
    let loop = true;
    const s = await startSharedService({ mode, isLoopback: () => loop, clusterToken: mode === 'hosted' ? randomToken() : undefined });
    t.after(() => s.close());
    const p = await createProject(s.base, { password: 'pw-ok' });
    loop = false; // Subsequent connections are all treated as coming from LAN / public network
    const dev = newDeviceId('r');
    for (const [role, extra] of [['page', {}], ['agent', { conversation: 7 }], ['render', {}]]) {
      const c = await join(s.base, { projectId: p.projectId, username: 'bob', deviceId: dev, password: 'pw-ok', role, ...extra });
      await c.opened;
      assert.equal(c.ws.protocol, 'promptcut.v1', role);
      c.close();
    }
    // Standalone host: render role, profile host check in
    const hostConn = await join(s.base, { projectId: p.projectId, username: 'host-a', deviceId: newDeviceId('h'), password: 'pw-ok', role: 'render' });
    await hostConn.opened;
    hostConn.send({ type: 'node.hello', reqId: 'h1', nodeId: 'host-a', profile: 'host', capabilities: {}, codeVersions: [], maxConcurrent: 1 });
    assert.equal((await hostConn.next(byReq('h1'))).type, 'node.welcome');
    hostConn.close();
  });

  test(`SPR-2b ${mode}: wrong credentials are rejected (401)`, async (t) => {
    let loop = true;
    const s = await startSharedService({ mode, isLoopback: () => loop });
    t.after(() => s.close());
    const p = await createProject(s.base, { password: 'pw-ok' });
    loop = false;
    const c = await join(s.base, { projectId: p.projectId, username: 'bob', deviceId: newDeviceId('w'), password: 'pw-wrong' });
    await assert.rejects(c.opened);
  });
}

test('SPR-2c hosted side: the admin endpoint gets 401 without a token and 401 with a wrong token, and the correct token can register; a member registering a service address gets forbidden', async (t) => {
  const token = randomToken();
  const s = await startSharedService({ mode: 'hosted', isLoopback: () => false, clusterToken: token });
  t.after(() => s.close());
  const none = await rawHandshake(s.port, { protocols: ['promptcut.v1'] });
  none.sock.destroy();
  assert.equal(none.status, 401, 'no auth items attached');
  const wrong = await rawHandshake(s.port, { protocols: ['promptcut.v1', `promptcut.token.${randomToken()}`] });
  wrong.sock.destroy();
  assert.equal(wrong.status, 401, 'wrong token');
  const { wsClient } = await import('../_helpers/fake-ws-kit.mjs');
  const admin = wsClient(s.url, ['promptcut.v1', `promptcut.token.${token}`]);
  await admin.opened;
  admin.send({ type: 'service.announce', reqId: 'a1', announcerId: 'asset-1', kind: 'asset', urls: ['http://203.0.113.5:8788/api/asset'] });
  assert.equal((await admin.next(byReq('a1'))).type, 'service.announced');
  admin.close();
  const p = await createProject(s.base);
  const m = await join(s.base, { projectId: p.projectId, username: 'bob', deviceId: newDeviceId('m'), password: 'project-pw' });
  await m.opened;
  m.send({ type: 'service.announce', reqId: 'a2', announcerId: 'x', kind: 'asset', urls: ['http://203.0.113.6/api/asset'] });
  const r = await m.next(byReq('a2'));
  assert.equal(r.type, 'error');
  assert.equal(r.reason, 'forbidden');
  m.close();
});

test('SPR-2d LAN host: the admin endpoint is unreachable from non-loopback sources (401 with no credentials or with a token), and local loopback can register without a token', async (t) => {
  let loop = false;
  const token = randomToken();
  const s = await startSharedService({ mode: 'lan', isLoopback: () => loop, clusterToken: token });
  t.after(() => s.close());
  for (const protocols of [undefined, ['promptcut.v1'], ['promptcut.v1', `promptcut.token.${token}`]]) {
    const hs = await rawHandshake(s.port, { protocols, path: '/docservice' });
    hs.sock.destroy();
    assert.equal(hs.status, 401, JSON.stringify(protocols));
  }
  loop = true;
  const { wsClient } = await import('../_helpers/fake-ws-kit.mjs');
  const local = wsClient(s.url);
  await local.opened;
  local.send({ type: 'service.announce', reqId: 'a1', announcerId: 'asset-local', kind: 'asset', urls: ['http://192.168.1.5:5190/api/asset'] });
  assert.equal((await local.next(byReq('a1'))).type, 'service.announced');
  local.close();
});

/* ---------------------------------------------------------------- Editor plugin (TS transpilation, same approach as asset-store-http.test.mjs) */

let pluginPromise = null;
function loadPlugin() {
  pluginPromise ??= (() => {
    const ts = createRequire(import.meta.url)('typescript');
    const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-sp-routing-'));
    process.on('exit', () => { try { fs.rmSync(OUT, { recursive: true, force: true }); } catch { /* Ignore */ } });
    const compiled = new Map();
    const resolveRel = (fromFile, spec) => {
      const base = path.resolve(path.dirname(fromFile), spec);
      for (const c of [base, `${base}.ts`, `${base}.mjs`, `${base}.js`]) if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
      return null;
    };
    const compileTs = (absFile) => {
      if (compiled.has(absFile)) return compiled.get(absFile);
      const outFile = path.join(OUT, `${path.relative(ROOT, absFile).replace(/[\\/]/g, '__').replace(/\.ts$/, '')}.mjs`);
      const url = pathToFileURL(outFile).href;
      compiled.set(absFile, url);
      let src = fs.readFileSync(absFile, 'utf8');
      const rewrite = (spec) => {
        const hit = resolveRel(absFile, spec);
        if (!hit) return spec;
        return hit.endsWith('.ts') ? compileTs(hit) : pathToFileURL(hit).href;
      };
      src = src.replace(/(\bfrom\s*)(["'])(\.\.?\/[^"']+)\2/g, (_, a, q, spec) => `${a}${q}${rewrite(spec)}${q}`);
      src = src.replace(/(\bimport\s*\(\s*)(["'])(\.\.?\/[^"']+)\2/g, (_, a, q, spec) => `${a}${q}${rewrite(spec)}${q}`);
      const js = ts.transpileModule(src, { compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext } }).outputText;
      fs.writeFileSync(outFile, js);
      return url;
    };
    return import(compileTs(path.join(ROOT, 'server', 'vite-plugins', 'vite-plugin-docservice.ts')));
  })();
  return pluginPromise;
}

/** Minimal vite server stand-in needed by plugin configureServer */
function fakeVite(root) {
  const httpServer = http.createServer();
  return {
    httpServer,
    config: { root },
    middlewares: { stack: [], use(fn) { this.stack.push({ route: '', handle: fn }); } },
  };
}

test('SPR-2e LAN host (PROMPTCUT_LAN_HOST=1) refuses to start if the credential store cannot be read; when it is not set, it mounts as usual (everything coming from the LAN gets 401)', async (t) => {
  const { docservicePlugin } = await loadPlugin();
  const logs = [];
  const origInfo = console.info;
  console.info = (...a) => logs.push(a.join(' '));
  t.after(() => { console.info = origInfo; delete process.env.PROMPTCUT_LAN_HOST; });
  const mkRoot = () => {
    const root = tempDir('pc-spr-root-');
    fs.mkdirSync(path.join(root, 'out', 'docservice'), { recursive: true });
    fs.writeFileSync(path.join(root, 'out', 'docservice', 'auth'), 'not a directory');
    return root;
  };
  process.env.PROMPTCUT_LAN_HOST = '1';
  const a = fakeVite(mkRoot());
  await assert.rejects(docservicePlugin().configureServer(a), /PROMPTCUT_LAN_HOST/);
  a.httpServer.emit('close');
  assert.ok(logs.some((l) => l.includes('config.error') && l.includes('auth-store')));
  delete process.env.PROMPTCUT_LAN_HOST;
  const b = fakeVite(mkRoot());
  await docservicePlugin().configureServer(b);
  b.httpServer.emit('close');
});

/* ================================================================== SPR-4 LAN discovery */

test('SPR-4a parameters match section 4 of the contract', () => {
  assert.equal(LAN_DISCOVERY.GROUP, '239.255.42.99');
  assert.equal(LAN_DISCOVERY.PORT, 54887);
  assert.equal(LAN_DISCOVERY.TTL, 1);
  assert.equal(LAN_DISCOVERY.QUERY_INTERVAL_MS, 500);
  assert.equal(LAN_DISCOVERY.QUERY_COUNT, 3);
  assert.equal(LAN_DISCOVERY.ANNOUNCE_PERIOD_MS, 15_000);
  assert.equal(LAN_DISCOVERY.ANNOUNCE_JITTER_MS, 3_000);
  assert.equal(LAN_DISCOVERY.EXPIRE_MS, 45_000);
  assert.equal(LAN_DISCOVERY.MAX_PACKET_BYTES, 1024);
  assert.equal(LAN_DISCOVERY.RESCAN_MS, 10_000);
  assert.equal(LAN_DISCOVERY.DISCOVER_TIMEOUT_MS, 3_000);
  for (let i = 0; i < 200; i++) {
    const d = nextAnnounceDelay();
    assert.ok(d >= 12_000 && d <= 18_000, String(d));
  }
  assert.equal(nextAnnounceDelay(() => 0), 12_000);
  assert.equal(nextAnnounceDelay(() => 0.5), 15_000);
});

test('SPR-4b selecting among multiple network interfaces (pure function): only interfaces that are enabled, non-loopback, non-link-local and have IPv4; broadcast address; receiving interface; target', () => {
  const nics = {
    'Wi-Fi': [
      { address: 'fe80::1', netmask: 'ffff:ffff:ffff:ffff::', family: 'IPv6', internal: false },
      { address: '192.168.50.96', netmask: '255.255.255.0', family: 'IPv4', internal: false },
    ],
    'Loopback Pseudo-Interface 1': [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', internal: true }],
    'Ethernet 2': [{ address: '169.254.10.20', netmask: '255.255.0.0', family: 'IPv4', internal: false }],
    'vEthernet (WSL)': [{ address: '172.20.16.1', netmask: '255.255.240.0', family: 4, internal: false }],
    ppp: [{ address: '10.8.0.6', netmask: '255.255.255.255', family: 'IPv4', internal: false }],
  };
  const list = selectInterfaces(nics);
  // Sorted by network interface name (code point order), stable fingerprint
  assert.deepEqual(list.map((i) => i.address), ['192.168.50.96', '10.8.0.6', '172.20.16.1']);
  assert.deepEqual(list.map((i) => i.broadcast), ['192.168.50.255', null, '172.20.31.255']);
  assert.equal(broadcastOf('10.0.3.7', '255.0.0.0'), '10.255.255.255');
  assert.equal(broadcastOf('192.168.1.9', '255.255.255.254'), null);
  assert.equal(broadcastOf('x', '255.0.0.0'), null);
  assert.equal(ipv4ToInt('256.1.1.1'), null);

  // Receiving network interface: identical address > same subnet > none
  assert.equal(interfaceFor('192.168.50.96', list)?.address, '192.168.50.96', 'the machine queries itself');
  assert.equal(interfaceFor('192.168.50.23', list)?.address, '192.168.50.96');
  assert.equal(interfaceFor('::ffff:172.20.20.9', list)?.address, '172.20.16.1', 'IPv4-mapped address');
  assert.equal(interfaceFor('172.20.32.1', list), null, 'outside the subnet');
  assert.equal(interfaceFor('fe80::2', list), null);

  const targets = queryTargets(list, { group: LAN_DISCOVERY.GROUP, port: 54887 });
  assert.deepEqual(targets.map((x) => `${x.iface.address}->${x.address}:${x.port}:${x.multicast ? 'm' : 'b'}`), [
    '192.168.50.96->239.255.42.99:54887:m', '192.168.50.96->192.168.50.255:54887:b',
    '10.8.0.6->239.255.42.99:54887:m',
    '172.20.16.1->239.255.42.99:54887:m', '172.20.16.1->172.20.31.255:54887:b',
  ]);

  // Network interface changes are determined by fingerprint
  const a = interfaceSignature(list);
  assert.equal(interfaceSignature(selectInterfaces(nics)), a);
  assert.notEqual(interfaceSignature(selectInterfaces({ ...nics, ppp: [] })), a);
});

test('SPR-4c packets: shape of queries and announcements, ≤ 1 KiB, anything unrecognized is dropped', () => {
  const q = buildQuery({ nonce: 'abcdefgh12345678', name: 'Demo' });
  assert.deepEqual(q, { magic: 'promptcut-lan', v: 1, type: 'query', nonce: 'abcdefgh12345678', name: 'Demo' });
  assert.deepEqual(parsePacket(encodePacket(q)), { type: 'query', nonce: 'abcdefgh12345678', name: 'Demo' });
  const iface = { address: '192.168.50.96' };
  const ann = buildAnnounce({ project: { projectId: PID, name: 'Demo', mode: 'free' }, iface, hostDeviceName: 'PC-1', servicePort: 5190, nonce: 'abcdefgh12345678' });
  assert.deepEqual(ann, {
    magic: 'promptcut-lan', v: 1, type: 'announce', nonce: 'abcdefgh12345678', projectId: PID, name: 'Demo', mode: 'free',
    hostDeviceName: 'PC-1', docservice: 'ws://192.168.50.96:5190/docservice', asset: 'http://192.168.50.96:5190/api/asset', ttlMs: 45000,
  });
  const parsed = parsePacket(encodePacket(ann));
  assert.equal(parsed.docservice, ann.docservice);
  assert.equal(parsed.ttlMs, 45000);
  // The longest valid fields (name and device name of 64 4-byte characters) are also within 1 KiB
  const big = buildAnnounce({ project: { projectId: PID, name: '😀'.repeat(64), mode: 'restricted' }, iface: { address: '255.255.255.255' }, hostDeviceName: '😀'.repeat(64), servicePort: 65535, nonce: 'x'.repeat(64) });
  assert.ok(encodePacket(big).length <= 1024);
  assert.ok(parsePacket(encodePacket(big)));
  // Do not send if exceeding, do not receive if oversized
  assert.equal(encodePacket({ pad: 'x'.repeat(1100) }), null);
  assert.equal(parsePacket(Buffer.alloc(1025, 0x20)), null);
  for (const bad of [
    'not json', '[]', JSON.stringify({ ...q, magic: 'other' }), JSON.stringify({ ...q, v: 2 }), JSON.stringify({ ...q, nonce: 'has space' }), JSON.stringify({ ...q, nonce: 'n'.repeat(65) }),
    JSON.stringify({ ...q, name: 'a/b' }), JSON.stringify({ ...ann, projectId: 'p1' }), JSON.stringify({ ...ann, mode: 'open' }),
    JSON.stringify({ ...ann, docservice: 'http://x/docservice' }), JSON.stringify({ ...ann, asset: 'ftp://x' }), JSON.stringify({ ...ann, type: 'hello' }),
  ]) assert.equal(parsePacket(Buffer.from(bad)), null, bad.slice(0, 60));
});

/** A host side on local loopback; projects is mutable */
async function loHost(t, { projects = [{ projectId: PID, name: 'Demo', mode: 'free' }], ...opts } = {}) {
  const state = { projects };
  const logs = [];
  const host = createLanHost({
    projects: () => state.projects, hostDeviceName: 'PC-1', servicePort: 5190, port: 0, bindAddress: UDP_BIND, interfaces: lo,
    log: (e, f) => logs.push({ e, ...f }), ...opts,
  });
  await host.start();
  t.after(() => host.stop());
  return { host, state, logs };
}

test('SPR-4d two dgram sockets: query (500 ms × 3) → unicast reply, filtered by name, discovery time ≤ 5 s', async (t) => {
  const { host } = await loHost(t, { projects: [{ projectId: PID, name: 'Demo', mode: 'free' }, { projectId: 'sp_bbbbbbbbbbbbbbbbbbbbbbbbbb', name: 'Other', mode: 'restricted' }] });
  const t0 = Date.now();
  const r = await discoverLan({ name: 'DEMO', port: host.port(), bindAddress: UDP_BIND, interfaces: lo });
  const took = Date.now() - t0;
  assert.ok(took <= 5000, `discovery took ${took} ms`);
  assert.ok(r.elapsedMs >= 1000 && r.elapsedMs <= 3000, `collection window ${r.elapsedMs} ms (3 queries, 500 ms apart, then wait another 500 ms)`);
  assert.equal(r.sent, 3, 'one multicast per network interface per round (the loopback interface has no broadcast address)');
  assert.equal(r.hosts.length, 1);
  const h = r.hosts[0];
  assert.equal(h.projectId, PID);
  assert.equal(h.hostDeviceName, 'PC-1');
  assert.equal(h.docservice, 'ws://127.0.0.1:5190/docservice', 'the address is taken from the network interface that received the query');
  assert.ok(h.firstSeenMs < 500, `the first query already gets a reply: ${h.firstSeenMs} ms`);
  assert.equal(host.stats().queries, 3);
  assert.equal(host.stats().replies, 3, 'every query is answered (the resends are there to offset packet loss)');
  const all = await discoverLan({ port: host.port(), bindAddress: UDP_BIND, interfaces: lo, count: 1, graceMs: 200 });
  assert.deepEqual(all.hosts.map((x) => x.name).sort(), ['Demo', 'Other'], 'no name: all projects');
  const none = await discoverLan({ name: 'nope', port: host.port(), bindAddress: UDP_BIND, interfaces: lo, count: 1, graceMs: 200 });
  assert.deepEqual(none.hosts, []);
});

test('SPR-4e when the same query round arrives twice via multicast and broadcast, it is answered only once; a stopped host cannot be found; no throw when there are no network interfaces', async (t) => {
  const { host } = await loHost(t);
  const c = await createLanClient({ port: host.port(), bindAddress: UDP_BIND, interfaces: lo });
  t.after(() => c.close());
  await c.query({ name: 'Demo', count: 2, intervalMs: 0, nonce: 'same-nonce-0001' });
  await waitFor(() => host.stats().queries === 2, 2000, 'two queries');
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(host.stats().replies, 1);
  assert.equal(c.list().length, 1);
  const port = host.port();
  await host.stop();
  assert.equal(host.running(), false);
  const r = await discoverLan({ name: 'Demo', port, bindAddress: UDP_BIND, interfaces: lo, count: 1, graceMs: 200 });
  assert.deepEqual(r.hosts, []);
  const empty = await discoverLan({ name: 'Demo', port, bindAddress: UDP_BIND, interfaces: () => [] });
  assert.deepEqual(empty.errors, [{ reason: 'no-interface' }]);
});

test('SPR-4f periodic announcements (15 s ± 3 s, shortened here) reach the resident client; removed if not seen for 45 s; no more announcements after the project is deleted', async (t) => {
  let skew = 0;
  const changes = [];
  const c = await createLanClient({ listen: true, port: 0, bindAddress: UDP_BIND, interfaces: lo, now: () => Date.now() + skew, onChange: (l) => changes.push(l.length) });
  t.after(() => c.close());
  const { host, state } = await loHost(t, { announcePort: c.port(), periodMs: 80, jitterMs: 20 });
  await waitFor(() => c.list().length === 1, 2000, 'periodic announcement');
  assert.equal(c.list()[0].hostDeviceName, 'PC-1');
  const before = host.stats().announces;
  await waitFor(() => host.stats().announces >= before + 2, 2000, 'announced two more times');
  // Delete project: absent from subsequent announcements; client still remembers it, expires after 45 s
  state.projects = [];
  await host.refresh();
  const n = host.stats().announces;
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(host.stats().announces, n, 'nothing is sent when there are no projects');
  skew = 44_000;
  assert.equal(c.sweep(), false);
  assert.equal(c.list().length, 1, 'still there at 44 s');
  skew = 46_000;
  assert.equal(c.sweep(), true);
  assert.equal(c.list().length, 0, 'removed if not seen for 45 s');
  assert.deepEqual(changes, [1, 0]);
});

test('SPR-4g network interface changes: re-checking adds or drops membership and announces immediately', async (t) => {
  let list = LO;
  const { host, logs } = await loHost(t, { interfaces: () => list });
  assert.deepEqual(host.interfaces().map((i) => i.address), ['127.0.0.1']);
  assert.equal(host.rescan(), false, 'unchanged');
  list = [];
  assert.equal(host.rescan(), true);
  assert.deepEqual(host.interfaces(), []);
  const r = await discoverLan({ name: 'Demo', port: host.port(), bindAddress: UDP_BIND, interfaces: lo, count: 1, graceMs: 200 });
  assert.deepEqual(r.hosts, [], 'the host has no network interface: it does not reply even when a query arrives (it does not know which interface\'s address to use)');
  list = LO;
  const n = host.stats().announces;
  assert.equal(host.rescan(), true);
  await waitFor(() => host.stats().announces > n, 2000, 'announces immediately once the network interface is back');
  assert.ok(logs.some((l) => l.e === 'lan.interfaces'));
  const back = await discoverLan({ name: 'Demo', port: host.port(), bindAddress: UDP_BIND, interfaces: lo, count: 1, graceMs: 200 });
  assert.equal(back.hosts.length, 1);
});

test('SPR-4h broadcast in the editor: starts only when bound to a non-loopback address and a project exists, stops when all projects are deleted, restarts when one is created again, stops when the editor exits; does not start when bound to loopback only', async () => {
  const { createLanHosting, isLoopbackListen } = await loadPlugin();
  assert.equal(isLoopbackListen('127.0.0.1'), true);
  assert.equal(isLoopbackListen('::1'), true);
  assert.equal(isLoopbackListen('localhost'), true);
  assert.equal(isLoopbackListen('0.0.0.0'), false);
  assert.equal(isLoopbackListen('::'), false);
  assert.equal(isLoopbackListen('192.168.50.96'), false);

  const made = [];
  const createHost = (o) => {
    const h = { o, started: 0, stopped: 0, refreshed: 0, running: () => h.started > h.stopped, async start() { h.started += 1; }, async stop() { h.stopped += 1; }, async refresh() { h.refreshed += 1; } };
    made.push(h);
    return h;
  };
  const projects = [];
  const store = { list: () => projects.slice() };
  const fake = Object.assign(new EventEmitter(), { listening: false, addr: null, address() { return this.addr; } });
  const hosting = createLanHosting(fake, { createHost, log: () => {} });
  hosting.attach({ store, hostDeviceName: 'PC-1' });
  await hosting.sync();
  assert.equal(made.length, 0, 'not listening yet');
  fake.addr = { address: '0.0.0.0', port: 5480, family: 'IPv4' };
  fake.listening = true;
  fake.emit('listening');
  await hosting.sync();
  assert.equal(made.length, 0, 'no broadcast without projects');
  projects.push({ projectId: PID, name: 'Demo', mode: 'free' });
  await hosting.sync();
  assert.equal(made.length, 1);
  assert.equal(made[0].o.servicePort, 5480);
  assert.equal(made[0].o.hostDeviceName, 'PC-1');
  assert.deepEqual(made[0].o.projects(), projects);
  assert.equal(made[0].started, 1);
  projects.push({ projectId: 'sp_bbbbbbbbbbbbbbbbbbbbbbbbbb', name: 'Two', mode: 'free' });
  await hosting.sync();
  assert.equal(made[0].refreshed, 1, 'create another one: announces immediately');
  projects.length = 0;
  await hosting.sync();
  assert.equal(made[0].stopped, 1, 'stops once all are deleted');
  projects.push({ projectId: PID, name: 'Demo', mode: 'free' });
  await hosting.sync();
  assert.equal(made.length, 2, 'restarts when created again');
  fake.emit('close');
  await hosting.sync();
  assert.equal(made[1].stopped, 1, 'stops when the editor exits');

  const loopOnly = Object.assign(new EventEmitter(), { listening: true, addr: { address: '127.0.0.1', port: 5481 }, address() { return this.addr; } });
  const made2 = [];
  const h2 = createLanHosting(loopOnly, { createHost: (o) => { made2.push(o); return createHost(o); }, log: () => {} });
  h2.attach({ store: { list: () => [{ projectId: PID, name: 'Demo', mode: 'free' }] }, hostDeviceName: 'PC-1' });
  await new Promise((r) => setTimeout(r, 20));
  await h2.sync();
  assert.equal(made2.length, 0, 'bound to loopback only: others cannot connect, no broadcast');
});

test('SPR-4i after discovery, join with project credentials (document service mount mode + real dgram), never connecting to the hosted side (its connection count is unchanged)', async (t) => {
  let loop = true;
  const lan = await startSharedService({ mode: 'lan', isLoopback: () => loop });
  t.after(() => lan.close());
  const hosted = await startSharedService({ mode: 'hosted' });
  t.after(() => hosted.close());
  const p = await createProject(lan.base, { name: 'LanDemo', password: 'lan-pw' });
  loop = false;
  const host = createLanHost({
    projects: () => lan.store.list(), hostDeviceName: 'PC-host', servicePort: lan.port, port: 0, bindAddress: UDP_BIND, interfaces: lo,
  });
  await host.start();
  t.after(() => host.stop());
  const connsBefore = hosted.service.describe().conns.length;
  const t0 = Date.now();
  const found = await findSharedProject({
    name: 'landemo', hostedUrl: null,
    lan: { discover: (o) => discoverLan({ ...o, port: host.port(), bindAddress: UDP_BIND, interfaces: lo }) },
  });
  const tookMs = Date.now() - t0;
  assert.ok(tookMs <= 5000, `discovery ${tookMs} ms`);
  const route = pickRoute(found);
  assert.equal(route.action, 'enter', JSON.stringify(found));
  assert.equal(route.candidate.where, 'lan');
  assert.equal(route.candidate.projectId, p.projectId);
  assert.equal(route.candidate.hostDeviceName, 'PC-host');
  assert.equal(route.candidate.base, `http://127.0.0.1:${lan.port}/docservice/`);
  const c = await join(wsBaseOf(route.candidate.base), { projectId: route.candidate.projectId, username: 'bob', deviceId: newDeviceId('l'), password: 'lan-pw', role: 'render' });
  await c.opened;
  c.close();
  assert.equal(hosted.service.describe().conns.length, connsBefore);
  assert.deepEqual(found.errors, []);
});

/* ================================================================== SPR-5 Routing upon opening */

/** Fake discovery: returns the given host table */
const fakeDiscover = (hosts) => async () => ({ hosts, errors: [] });
const lanEntry = (base, p, device = 'PC-1') => ({ projectId: p.projectId, name: p.name, mode: p.mode, hostDeviceName: device, docservice: base, asset: base.replace(/^ws/, 'http').replace(/\/docservice$/, '/api/asset'), firstSeenMs: 3 });

test('SPR-5a four combinations: LAN only → join directly; hosted only → join directly; both → listed side by side to choose from; neither → not found', async (t) => {
  const hosted = await startSharedService({ mode: 'hosted' });
  t.after(() => hosted.close());
  let loop = true;
  const lan = await startSharedService({ mode: 'lan', isLoopback: () => loop });
  t.after(() => lan.close());
  const onlyLan = await createProject(lan.base, { name: 'only-lan' });
  const onlyHosted = await createProject(hosted.base, { name: 'only-hosted' });
  const bothL = await createProject(lan.base, { name: 'both' });
  const bothH = await createProject(hosted.base, { name: 'both' });
  loop = false;
  const discoverOf = (...ps) => fakeDiscover(ps.map((p) => lanEntry(lan.url, p)));

  // 1. LAN only
  let r = await findSharedProject({ name: 'only-lan', hostedUrl: hosted.url, lan: { discover: discoverOf(onlyLan) } });
  let route = pickRoute(r);
  assert.equal(route.action, 'enter');
  assert.deepEqual({ ...route.candidate, firstSeenMs: undefined, asset: undefined }, {
    where: 'lan', base: candidateBaseOf(lan.url), projectId: onlyLan.projectId, name: 'only-lan', mode: 'free', hostDeviceName: 'PC-1', via: 'discover', firstSeenMs: undefined, asset: undefined,
  });
  assert.deepEqual(r.errors, [], 'a 404 from the hosted side is not an error');

  // 2. Hosted only (no LAN response from anyone: record timeout, do not throw)
  r = await findSharedProject({ name: 'only-hosted', hostedUrl: hosted.url, lan: { discover: fakeDiscover([]) } });
  route = pickRoute(r);
  assert.equal(route.action, 'enter');
  assert.deepEqual(route.candidate, { where: 'hosted', base: candidateBaseOf(hosted.url), projectId: onlyHosted.projectId, name: 'only-hosted', mode: 'free' });
  assert.deepEqual(r.errors, [{ where: 'lan', reason: 'timeout' }]);

  // 3. Both present: list both, LAN first, neither is chosen
  r = await findSharedProject({ name: 'BOTH', hostedUrl: hosted.url, lan: { discover: discoverOf(bothL) } });
  route = pickRoute(r);
  assert.equal(route.action, 'choose');
  assert.deepEqual(route.candidates.map((c) => [c.where, c.projectId]), [['lan', bothL.projectId], ['hosted', bothH.projectId]]);

  // 4. Neither exists
  r = await findSharedProject({ name: 'nothing', hostedUrl: hosted.url, lan: { discover: fakeDiscover([]) } });
  route = pickRoute(r);
  assert.equal(route.action, 'not-found');
  assert.deepEqual(route.errors, [{ where: 'lan', reason: 'timeout' }]);
});

test('SPR-5b two same-named hosts on the LAN are listed side by side (with the host device name), and the same project on multiple network interfaces is listed only once', async () => {
  const a = { projectId: PID, name: 'Demo', mode: 'free' };
  const b = { projectId: 'sp_bbbbbbbbbbbbbbbbbbbbbbbbbb', name: 'demo', mode: 'restricted' };
  const r = await findSharedProject({
    name: 'Demo', hostedUrl: null,
    lan: { discover: fakeDiscover([lanEntry('ws://192.168.1.2:5190/docservice', a, 'PC-A'), lanEntry('ws://10.0.0.2:5190/docservice', a, 'PC-A'), lanEntry('ws://192.168.1.3:5190/docservice', b, 'PC-B'), { ...lanEntry('ws://192.168.1.4:5190/docservice', b, 'PC-C'), name: 'other' }]) },
  });
  const route = pickRoute(r);
  assert.equal(route.action, 'choose');
  assert.deepEqual(route.candidates.map((c) => [c.hostDeviceName, c.base]), [['PC-A', 'http://192.168.1.2:5190/docservice/'], ['PC-B', 'http://192.168.1.3:5190/docservice/']]);
});

test('SPR-5c manual-entry fallback (the only route available to the browser): queries /docservice/shared/lookup directly; an unreachable target, or an unreachable hosted side, goes into errors without a throw', async (t) => {
  let loop = true;
  const lan = await startSharedService({ mode: 'lan', isLoopback: () => loop });
  t.after(() => lan.close());
  const p = await createProject(lan.base, { name: 'manual-demo' });
  loop = false;
  const dead = await refusingPort();
  t.after(() => dead.close());
  const r = await findSharedProject({
    name: 'manual-demo', hostedUrl: `http://127.0.0.1:${dead.port}`,
    lan: { manual: [`http://127.0.0.1:${lan.port}`, `127.0.0.1:${dead.port}`, 'http://[::1'] },
  });
  assert.deepEqual(r.candidates, [{ where: 'lan', base: `http://127.0.0.1:${lan.port}/docservice/`, projectId: p.projectId, name: 'manual-demo', mode: 'free', via: 'manual' }]);
  const reasons = r.errors.map((e) => `${e.where}:${e.reason}`).sort();
  assert.deepEqual(reasons, ['hosted:unreachable', 'lan:bad-address', 'lan:unreachable']);
  assert.equal(pickRoute(r).action, 'enter');
  // Does not throw even if discovery throws an error
  const r2 = await findSharedProject({ name: 'x', hostedUrl: null, lan: { discover: async () => { throw new Error('boom'); } } });
  assert.deepEqual(r2.errors.map((e) => e.reason), ['discover-failed']);
  assert.equal(pickRoute(r2).action, 'not-found');
});

test('SPR-5f manual entries and discovered ones are deduplicated by base (settled in section 11 of the contract): the same address is listed once, discovered ones first; base is http://<ip>:<port>/docservice/', async (t) => {
  let loop = true;
  const lan = await startSharedService({ mode: 'lan', isLoopback: () => loop });
  t.after(() => lan.close());
  const p = await createProject(lan.base, { name: 'dedupe-demo' });
  loop = false;
  const r = await findSharedProject({
    name: 'dedupe-demo', hostedUrl: null,
    lan: { discover: fakeDiscover([lanEntry(lan.url, p)]), manual: [`http://127.0.0.1:${lan.port}`] },
  });
  assert.deepEqual(r.candidates.map((c) => [c.where, c.via, c.base]), [['lan', 'discover', `http://127.0.0.1:${lan.port}/docservice/`]]);
  assert.equal(candidateBaseOf('ws://h:1/docservice'), 'http://h:1/docservice/');
  assert.equal(candidateBaseOf('http://h:8787'), 'http://h:8787/');
  assert.equal(candidateBaseOf('wss://h/x/'), 'https://h/x/');
});

test('SPR-5d address formats: wsBaseOf, manualBaseOf', () => {
  assert.equal(wsBaseOf('http://8.8.8.8:8787'), 'ws://8.8.8.8:8787');
  assert.equal(wsBaseOf('https://h/x/'), 'wss://h/x');
  assert.equal(wsBaseOf('ws://h:1/docservice'), 'ws://h:1/docservice');
  assert.throws(() => wsBaseOf('ftp://h'));
  assert.equal(manualBaseOf('http://192.168.1.5:5190'), 'ws://192.168.1.5:5190/docservice');
  assert.equal(manualBaseOf('http://192.168.1.5:5190/'), 'ws://192.168.1.5:5190/docservice');
  assert.equal(manualBaseOf('192.168.1.5:5190'), 'ws://192.168.1.5:5190/docservice');
  assert.equal(manualBaseOf('ws://192.168.1.5:5190/docservice'), 'ws://192.168.1.5:5190/docservice');
  assert.throws(() => manualBaseOf('  '));
});

test('SPR-5e create: the hosted side POSTs shared/create to the hosted address; the LAN goes to the local editor, and only loopback can create', async (t) => {
  const hosted = await startSharedService({ mode: 'hosted' });
  t.after(() => hosted.close());
  let loop = true;
  const lan = await startSharedService({ mode: 'lan', isLoopback: () => loop });
  t.after(() => lan.close());
  const creator = { username: 'alice', password: 'c-pw' };
  const kdf = { alg: 'pbkdf2-sha256', iter: 100000 };
  const h = await createSharedProject({ where: 'hosted', hostedUrl: `http://127.0.0.1:${hosted.port}`, name: 'H1', mode: 'free', creator, password: 'p', kdf });
  assert.equal(h.where, 'hosted');
  assert.equal(h.base, candidateBaseOf(hosted.url));
  assert.ok(hosted.store.peek(h.projectId));
  const l = await createSharedProject({ where: 'lan', lanBase: lan.url, name: 'L1', mode: 'restricted', creator, list: [], kdf });
  assert.equal(l.base, candidateBaseOf(lan.url));
  assert.ok(lan.store.peek(l.projectId));
  loop = false;
  await assert.rejects(createSharedProject({ where: 'lan', lanBase: lan.url, name: 'L2', mode: 'free', creator, password: 'p', kdf }), (err) => err.status === 403 && err.reason === 'forbidden');
  await assert.rejects(createSharedProject({ where: 'lan', name: 'L3', mode: 'free', creator, password: 'p', kdf }), TypeError, 'LAN mode in Node requires lanBase');
  await assert.rejects(createSharedProject({ where: 'moon', name: 'L4' }), TypeError);
});

/* ================================================================== SPR-6 Default hosted address */

test('SPR-6b override order: UI value → PROMPTCUT_HOSTED_URL → default; empty values fall through to the next; a malformed address throws and does not fall back', () => {
  assert.deepEqual(hostedUrlChoice({ env: {} }), { url: DEFAULT_HOSTED_URL, from: 'default' });
  assert.deepEqual(hostedUrlChoice({ env: { PROMPTCUT_HOSTED_URL: 'http://10.0.0.5:9000/' } }), { url: 'http://10.0.0.5:9000', from: 'env' });
  assert.deepEqual(hostedUrlChoice({ ui: 'ws://ui.example:1', env: { PROMPTCUT_HOSTED_URL: 'http://10.0.0.5:9000' } }), { url: 'ws://ui.example:1', from: 'ui' });
  assert.deepEqual(hostedUrlChoice({ ui: '  ', env: { PROMPTCUT_HOSTED_URL: '' } }), { url: DEFAULT_HOSTED_URL, from: 'default' });
  assert.deepEqual(hostedUrlChoice({ ui: null, env: { PROMPTCUT_HOSTED_URL: ' http://e:1 ' } }), { url: 'http://e:1', from: 'env' });
  assert.throws(() => hostedUrlChoice({ ui: 'not a url', env: {} }), TypeError);
  assert.throws(() => hostedUrlChoice({ env: { PROMPTCUT_HOSTED_URL: 'ftp://x' } }), TypeError);
  // By default reads process.env
  process.env.PROMPTCUT_HOSTED_URL = 'http://127.0.0.9:1';
  try {
    assert.equal(resolveHostedUrl(), 'http://127.0.0.9:1');
    assert.equal(resolveHostedUrl({ ui: 'http://u:2' }), 'http://u:2');
  } finally {
    delete process.env.PROMPTCUT_HOSTED_URL;
  }
  assert.equal(resolveHostedUrl(), DEFAULT_HOSTED_URL);
});

test('SPR-6c routing connects to the hosted side in override order: with no override it connects to the default, with the environment variable set it connects to that, and when changed in the UI it connects to the UI value', async (t) => {
  const envSvc = await startSharedService({ mode: 'hosted' });
  t.after(() => envSvc.close());
  const uiSvc = await startSharedService({ mode: 'hosted' });
  t.after(() => uiSvc.close());
  const pe = await createProject(envSvc.base, { name: 'same' });
  const pu = await createProject(uiSvc.base, { name: 'same' });
  // By default: do not actually connect to external network, only check where it sends.
  // Public edition has no default hosted side, sends nothing
  const seen = [];
  const spy = async (url) => { seen.push(String(url)); throw new TypeError('fetch failed'); };
  const d = await findSharedProject({ name: 'same', fetch: spy });
  if (DEFAULT_HOSTED_URL) {
    assert.equal(new URL(seen[0]).origin, new URL(DEFAULT_HOSTED_URL).origin);
    assert.deepEqual(d.errors, [{ where: 'hosted', reason: 'unreachable' }]);
  } else {
    assert.deepEqual(seen, []);
  }

  process.env.PROMPTCUT_HOSTED_URL = `http://127.0.0.1:${envSvc.port}`;
  t.after(() => { delete process.env.PROMPTCUT_HOSTED_URL; });
  let r = await findSharedProject({ name: 'same' });
  assert.deepEqual(r.candidates.map((c) => c.projectId), [pe.projectId]);
  r = await findSharedProject({ name: 'same', uiHostedUrl: `http://127.0.0.1:${uiSvc.port}` });
  assert.deepEqual(r.candidates.map((c) => c.projectId), [pu.projectId]);
  const created = await createSharedProject({ where: 'hosted', name: 'via-env', mode: 'free', creator: { username: 'a', password: 'b' }, password: 'c', kdf: { alg: 'pbkdf2-sha256', iter: 100000 } });
  assert.ok(envSvc.store.peek(created.projectId), 'creation also follows the override order');
});
