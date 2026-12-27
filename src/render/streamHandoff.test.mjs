/**
 * Regression tests for prerender card-handoff and high-bitrate slow-network playback fixes:
 *
 *   1. Slow network (>500ms per request, 30fps continuous playback): parallel `init` + `segment`
 *      loading prevents `init` starvation/livelock; stale in-flight segment requests behind the
 *      playhead are aborted via AbortSignal without triggering spurious manifest refreshes;
 *      playback catches up and renders frames smoothly.
 *   2. Segment prefetch decoupled from `MAX_FRAMES_PER_DECODER` (8 frames): in steady playback
 *      (`seekTarget === null`), future segments `seg + 1 .. seg + PREFETCH_AHEAD_SEGMENTS` are
 *      prefetched even when the decoder pool is full at 8 frames, while fast scrub still avoids
 *      fetching skipped intermediate segments.
 *   3. Cross-card standby pre-decode (`warm: "decode"`) → zero-wait synchronous first-beat draw
 *      on handoff + `HttpStreamSource` `manifest`/`init` memory cache & forced invalidation +
 *      `warmStreamPlanesAt` near-term decode vs far-term cache classification without altering
 *      `streamPlanesAt`.
 *
 * Run: node --experimental-test-module-mocks --test src/render/streamHandoff.test.mjs
 */
import { srcUrl } from "../testing/registerTs.mjs";
import { test, mock, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";

globalThis.window = globalThis;

let mockPlan = { segments: [] };
mock.module(srcUrl("editor/planDispatch.ts"), { exports: { currentPlan: () => mockPlan } });
mock.module(srcUrl("render/dataMirror.ts"), { exports: { mirrorKey: () => ({ session: "handoff-s", localRev: 1 }), pushWanted: () => {} } });

const {
  StreamPlayer,
  HttpStreamSource,
  frameOfTimestamp,
  SEGMENT_FRAMES,
  MAX_FRAMES_PER_DECODER,
  MAX_INFLIGHT_PER_STREAM,
  PREFETCH_AHEAD_SEGMENTS,
  MANIFEST_REFRESH_MS,
} = await import(srcUrl("render/streamPlayer.ts"));
const { buildStreamInit, buildStreamSegment } = await import(srcUrl("render/streamMux.ts"));
const { streamSegmentFrameCount, streamSegmentSpan } = await import(srcUrl("render/streamSegments.mjs"));
const { promoteWarmPlanesForBeat, reconcileIncomingStreamPlanes } = await import(srcUrl("render/stageStreamHandoff.ts"));
const feed = await import(srcUrl("editor/snapshotFeed.ts"));

const FPS = 30;
const AVCC = Uint8Array.from([1, 0x64, 0x00, 0x1f, 0xff, 0xe1, 0x00, 0x04, 0x67, 0x64, 0x00, 0x1f, 0x01, 0x00, 0x03, 0x68, 0xee, 0x3c]);
const INIT_ID = "i".repeat(16);

/* ---------------------------------------------------------------- Fake clock */

let now = 1_000_000;
let timers = [];
globalThis.__pcRealNow = () => now;
globalThis.__pcRealSetTimeout = (fn, ms = 0) => {
  const entry = { at: now + ms, fn };
  timers.push(entry);
  return timers.length;
};
const flush = async (n = 10) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
async function advance(ms) {
  const until = now + ms;
  for (;;) {
    const due = timers.filter((t) => t.at <= until).sort((a, b) => a.at - b.at)[0];
    if (!due) break;
    timers = timers.filter((t) => t !== due);
    now = Math.max(now, due.at);
    due.fn();
    await flush(3);
  }
  now = until;
}
async function until(fn, label, rounds = 400) {
  for (let i = 0; i < rounds; i++) {
    if (fn()) return;
    await new Promise((r) => setImmediate(r));
  }
  assert.fail(`Timed out waiting for: ${label}`);
}

/* ---------------------------------------------------------------- Fake decoder & canvases */

const frames = { open: 0, maxOpen: 0 };
const decoders = [];
const decoderGate = { hold: false };

class FakeDecoder {
  constructor({ output }) {
    this.output = output;
    this.state = "unconfigured";
    this.gen = 0;
    this.queue = [];
    this.draining = false;
    this.needKey = true;
    this.prev = null;
    this.chainOk = false;
    this.resets = 0;
    this.fed = [];
    decoders.push(this);
  }
  get decodeQueueSize() { return this.queue.length; }
  configure() { this.state = "configured"; this.needKey = true; this.prev = null; this.gen++; this.queue = []; }
  reset() { this.state = "unconfigured"; this.resets++; this.gen++; this.queue = []; }
  close() { this.state = "closed"; this.gen++; this.queue = []; }
  decode(chunk) {
    if (this.state !== "configured") throw new Error("not configured");
    if (this.needKey && chunk.type !== "key") throw new Error("A key frame is required after configure() or flush()");
    const f = frameOfTimestamp(chunk.timestamp, FPS);
    if (chunk.type === "key") this.chainOk = true;
    else if (this.prev === null || f !== this.prev + 1) this.chainOk = false;
    this.needKey = false;
    this.prev = f;
    this.fed.push({ frame: f, segment: chunk.data[1], sample: chunk.data[2], file: chunk.data[3], key: chunk.type === "key" });
    this.queue.push({ gen: this.gen, timestamp: chunk.timestamp, intact: this.chainOk, mark: [chunk.data[1], chunk.data[2], chunk.data[3]] });
    this.drain();
  }
  drain() {
    if (this.draining) return;
    this.draining = true;
    const step = () => {
      if (decoderGate.hold) { setImmediate(step); return; }
      const next = this.queue.shift();
      if (!next) { this.draining = false; return; }
      if (next.gen === this.gen) this.output(makeFrame(next));
      setImmediate(step);
    };
    setImmediate(step);
  }
}

function makeFrame(info) {
  const body = { timestamp: info.timestamp, intact: info.intact, mark: info.mark, displayHeight: 144, codedHeight: 144 };
  const handle = () => {
    let closed = false;
    frames.open++;
    frames.maxOpen = Math.max(frames.maxOpen, frames.open);
    return { ...body, close() { if (!closed) { closed = true; frames.open--; } }, clone() { return handle(); } };
  };
  return handle();
}

globalThis.VideoDecoder = FakeDecoder;
globalThis.EncodedVideoChunk = class {
  constructor(o) {
    this.type = o.type;
    this.timestamp = o.timestamp;
    this.duration = o.duration;
    this.data = Uint8Array.from(o.data);
  }
};
globalThis.CSS = { escape: (s) => s };

const sharedGl = { last: null };
const glProxy = (extra) => new Proxy({
  getShaderParameter: () => true, getProgramParameter: () => true, createShader: () => ({}), createProgram: () => ({}),
  createBuffer: () => ({}), createTexture: () => ({}), getAttribLocation: () => 0, getUniformLocation: () => ({}), getExtension: () => null,
  ...extra,
}, { get: (t, k) => (k in t ? t[k] : typeof k === "string" && /^[A-Z_0-9]+$/.test(k) ? 0 : () => {}) });

globalThis.OffscreenCanvas = class {
  constructor(w, h) { this.width = w; this.height = h; }
  addEventListener() {}
  getContext() { return glProxy({ isContextLost: () => false, texImage2D: (...a) => { sharedGl.last = a[a.length - 1]; } }); }
};

function fakeCanvas(clipId = "a") {
  const canvas = {
    draws: [], clears: 0, width: 0, height: 0, isConnected: true,
    parentElement: { getAttribute: (k) => (k === "data-pc-clip" ? clipId : null), querySelector: () => null },
    style: { props: {}, getPropertyValue(k) { return this.props[k] ?? ""; }, setProperty(k, v) { this.props[k] = v; } },
  };
  const ctx = glProxy({ drawImage: () => { canvas.draws.push(sharedGl.last); }, clearRect: () => { canvas.clears++; } });
  canvas.getContext = () => ctx;
  return canvas;
}

/* ---------------------------------------------------------------- Stream fixture helpers */

function buildStreamBytes(firstFrame, lastFrame, { clipId = "a", key = "K", stride = 1 } = {}) {
  const { originFrame, lastSegment } = streamSegmentSpan(firstFrame, lastFrame);
  const init = buildStreamInit({ width: 64, height: 144, fps: FPS, avcC: AVCC });
  const files = new Map();
  const segments = {};
  const countOf = (n) => streamSegmentFrameCount(n, originFrame, lastFrame);
  for (let n = 0; n <= lastSegment; n++) {
    const file = `${n}-s${stride}.m4s`;
    const samples = Array.from({ length: countOf(n) }, (_, i) => ({
      data: Uint8Array.from([0xab, n, Math.floor(i / stride) * stride, stride]),
      isSync: i === 0,
    }));
    files.set(file, buildStreamSegment({ sequence: n + 1, baseDecodeTime: n * SEGMENT_FRAMES, samples }));
    segments[n] = { init: INIT_ID, file, stride, samples: countOf(n) };
  }
  const manifest = {
    streamKey: key, kind: "card", plane: "local", clipIds: [clipId], fps: FPS, segmentFrames: SEGMENT_FRAMES, originFrame,
    bound: { x: 0, y: 0, w: 64, h: 64 }, tight: null,
    inits: { [INIT_ID]: { codec: "avc1.64001f", width: 64, height: 144, rect: { x: 0, y: 0, w: 64, h: 64 } } },
    segments,
  };
  const copy = (u8) => u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
  return {
    originFrame, lastSegment, manifest, init, files, copy,
    plane: { clipIds: [clipId], key, ranges: [[0, lastSegment]], originFrame },
    densify(n) {
      const file = `${n}-s1.m4s`;
      const samples = Array.from({ length: countOf(n) }, (_, i) => ({
        data: Uint8Array.from([0xab, n, i, 1]),
        isSync: i === 0,
      }));
      files.set(file, buildStreamSegment({ sequence: n + 1, baseDecodeTime: n * SEGMENT_FRAMES, samples }));
      this.manifest = { ...this.manifest, segments: { ...this.manifest.segments, [n]: { init: INIT_ID, file, stride: 1, samples: countOf(n) } } };
    },
  };
}

/** Delayed promise driven by the fake clock (`__pcRealSetTimeout`) and cancellable via AbortSignal */
function delayedValue(ms, valueFn, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new DOMException("Aborted", "AbortError")); return; }
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    globalThis.__pcRealSetTimeout(() => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      resolve(valueFn());
    }, ms);
  });
}

let origFetch;
beforeEach(() => {
  origFetch = globalThis.fetch;
  now = 1_000_000;
  timers = [];
  frames.open = 0;
  frames.maxOpen = 0;
  decoders.length = 0;
  decoderGate.hold = false;
  sharedGl.last = null;
  mockPlan = { segments: [] };
  feed.resetSnapshotFeed();
});

afterEach(() => {
  globalThis.fetch = origFetch;
});

/* ======================================================================== *
 * Test 1: Slow network (>500ms RTT) parallel init+segment, stale abort, anti-livelock
 * ======================================================================== */

test("Test 1 (slow network >500ms RTT): init and segment load in parallel without starvation, stale behind-playhead requests abort to free slots, and 30fps playback catches up and draws", async () => {
  const fixture = buildStreamBytes(0, 149); // 10 segments (5.0s at 30fps)
  const RTT_MS = 580; // Exceeds 1 segment duration (500ms)
  const events = [];
  const abortedFiles = [];
  let manifestCalls = 0;
  let initCalls = 0;
  let maxConcurrentSegments = 0;
  let inflightSegments = 0;

  const source = {
    async manifest(_key, signal) {
      manifestCalls++;
      events.push({ at: now, kind: "manifest-start" });
      return delayedValue(RTT_MS, () => {
        events.push({ at: now, kind: "manifest-done" });
        return { ...fixture.manifest, segments: { ...fixture.manifest.segments } };
      }, signal);
    },
    async init(_key, id, signal) {
      initCalls++;
      events.push({ at: now, kind: "init-start", id });
      return delayedValue(RTT_MS, () => {
        events.push({ at: now, kind: "init-done", id });
        return fixture.copy(fixture.init);
      }, signal);
    },
    async segment(_key, file, signal) {
      let active = true;
      const finish = () => { if (active) { active = false; inflightSegments--; } };
      inflightSegments++;
      maxConcurrentSegments = Math.max(maxConcurrentSegments, inflightSegments);
      events.push({ at: now, kind: "seg-start", file });
      const onAbort = () => { abortedFiles.push(file); finish(); };
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        return await delayedValue(RTT_MS, () => {
          events.push({ at: now, kind: "seg-done", file });
          return fixture.copy(fixture.files.get(file));
        }, signal);
      } finally {
        finish();
        signal?.removeEventListener("abort", onAbort);
      }
    },
  };

  const canvas = fakeCanvas("a");
  const root = { querySelector: () => canvas, contains: (el) => el === canvas };
  const player = new StreamPlayer({ root: () => root, source });
  player.setPlanes([fixture.plane], FPS);

  // Advance playhead continuously at 30fps for 4.0s (120 frames)
  const drawnAt = [];
  for (let f = 0; f < 120; f++) {
    player.present(f / FPS);
    await flush(4);
    const t = player.diag().tracks[0];
    if (t?.lastDrawn !== null && t?.lastDrawn !== undefined) drawnAt.push({ f, drawn: t.lastDrawn });
    await advance(1000 / FPS);
  }

  // 1. init was requested immediately in parallel with the first segment (not starved behind segment downloads)
  assert.equal(initCalls, 1, "init should be fetched once");
  const firstInitStart = events.find((e) => e.kind === "init-start");
  const firstSegStart = events.find((e) => e.kind === "seg-start");
  assert.ok(firstInitStart && firstSegStart, "both init and segment fetches started");
  assert.equal(firstInitStart.at, firstSegStart.at, "init started in parallel at the exact same timestamp as the first segment");

  // 2. Stale segment(s) that fell behind the playhead were aborted to free concurrency slots,
  //    and those aborts did NOT trigger spurious manifest refreshes
  assert.ok(abortedFiles.length >= 1, `stale segment request behind playhead should be aborted, got: ${JSON.stringify(abortedFiles)}`);
  assert.equal(manifestCalls, 1, "aborted stale segment must not trigger spurious loadManifest(true)");
  assert.ok(maxConcurrentSegments <= MAX_INFLIGHT_PER_STREAM, `in-flight segments (${maxConcurrentSegments}) stay within MAX_INFLIGHT_PER_STREAM (${MAX_INFLIGHT_PER_STREAM})`);

  // 3. Playback recovered from the slow start and drew frames continuously (no livelock!)
  assert.ok(drawnAt.length >= 60, `expected continuous rendered frames after catch-up, got ${drawnAt.length}`);
  const tail = drawnAt.slice(-15);
  assert.ok(tail.every((d) => d.f - d.drawn <= 1), `steady-state playback should stay caught up (tail: ${JSON.stringify(tail.slice(-5))})`);
  assert.ok(frames.maxOpen <= MAX_FRAMES_PER_DECODER + 2, `decoder frame pool bounded (maxOpen=${frames.maxOpen})`);

  player.stop();
  assert.equal(frames.open, 0);
});

/* ======================================================================== *
 * Test 2: Segment prefetch decoupled from 8-frame decoder pool cap + fast scrub preserved
 * ======================================================================== */

test("Test 2 (prefetch decoupled from 8-frame decoder cap): prefetches seg+1..seg+K while decoder holds MAX_FRAMES_PER_DECODER=8, without breaking fast scrub", async () => {
  const fixture = buildStreamBytes(0, 149); // 10 segments (0..9)
  const asked = [];
  const source = {
    manifest: async () => ({ ...fixture.manifest, segments: { ...fixture.manifest.segments } }),
    init: async () => fixture.copy(fixture.init),
    segment: async (_key, file) => { asked.push(file); return fixture.copy(fixture.files.get(file)); },
  };
  const canvas = fakeCanvas("a");
  const root = { querySelector: () => canvas, contains: (el) => el === canvas };
  const player = new StreamPlayer({ root: () => root, source });
  player.setPlanes([fixture.plane], FPS);

  // Enter steady forward playback at frame 0 -> frame 1 (still 14 frames away from segment 1 boundary!)
  player.present(0 / FPS);
  await until(() => player.diag().tracks[0]?.lastDrawn === 0, "frame 0 drawn");
  player.present(1 / FPS);
  await until(() => player.diag().tracks[0]?.lastDrawn === 1, "frame 1 drawn");
  await flush(20);

  const track = player.diag().tracks[0];
  assert.equal(track.seekTarget, null, "steady playback state (seekTarget === null)");
  assert.equal(track.held, MAX_FRAMES_PER_DECODER, "decoder pool is full at MAX_FRAMES_PER_DECODER (8 frames)");
  assert.ok(track.nextFeed < SEGMENT_FRAMES, `decoder is still inside segment 0 (nextFeed=${track.nextFeed}), yet network prefetch already ran ahead`);
  for (let d = 1; d <= PREFETCH_AHEAD_SEGMENTS; d++) {
    assert.ok(asked.includes(`${d}-s1.m4s`), `segment ${d} should be prefetched ahead of time (asked=${JSON.stringify(asked)})`);
    assert.ok(track.segments.includes(d), `prefetched segment ${d} should remain retained in track.segments (${JSON.stringify(track.segments)})`);
  }

  // Now verify fast scrub still skips intermediate segments while decoder is holding an in-flight seek
  asked.length = 0;
  decoderGate.hold = true;
  player.present(100 / FPS); // segment 6
  await until(() => decoders[0].fed.some((c) => c.segment === 6), "segment 6 fed");
  player.present(115 / FPS); // segment 7 (passed over)
  player.present(138 / FPS); // segment 9 (final target)
  await flush(6);
  decoderGate.hold = false;
  await until(() => player.diag().tracks[0]?.lastDrawn === 138, "frame 138 drawn");
  assert.ok(!asked.includes("7-s1.m4s"), `skipped intermediate segment 7 must not be fetched during fast drag (asked=${JSON.stringify(asked)})`);
  assert.ok(asked.includes("6-s1.m4s") && asked.includes("9-s1.m4s"));

  player.stop();
  assert.equal(frames.open, 0);
});

/* ======================================================================== *
 * Test 3A: Standby warm: "decode" pre-decode → synchronous first-beat draw on handoff
 * ======================================================================== */

test("Test 3A (standby warm: 'decode' → synchronous entry handoff): pre-decodes originFrame without DOM canvas, stays hidden from showingClips, then draws synchronously on the entry beat", async () => {
  const fixture = buildStreamBytes(120, 209, { clipId: "cardB", key: "KB" }); // starts at 4.0s (frame 120)
  const asked = [];
  const source = {
    manifest: async () => ({ ...fixture.manifest, segments: { ...fixture.manifest.segments } }),
    init: async () => fixture.copy(fixture.init),
    segment: async (_key, file) => { asked.push(file); return fixture.copy(fixture.files.get(file)); },
  };

  let mountedCanvas = null;
  const root = {
    querySelector: (sel) => (mountedCanvas && sel.includes("cardB") ? mountedCanvas : null),
    contains: (el) => el === mountedCanvas,
  };
  let showingChanges = 0;
  const player = new StreamPlayer({ root: () => root, source, onShowingChange: () => { showingChanges++; } });

  // At t = 1.0s (before clip.start = 4.0s): no DOM <canvas> exists yet, parent sends warm: "decode"
  const warmPlane = { ...fixture.plane, warm: "decode" };
  player.setPlanes([], FPS, [], [warmPlane]);
  assert.equal(player.hasWarm, true);
  player.present(1.0);

  // Wait for standby StreamTrack to fetch manifest + init + seg/0 and pre-decode originFrame (120)
  await until(() => player.diag().tracks[0]?.held >= 1 && player.diag().tracks[0]?.seekTarget === null, "standby track pre-decoded originFrame");
  await flush(10);

  const standby = player.diag().tracks[0];
  assert.equal(standby.lastDrawn, null, "standby track must not draw while no canvas is mounted");
  assert.deepEqual([...player.showingClips()], [], "showingClips() must not include unentered warm card");
  assert.equal(showingChanges, 0, "standby pre-decode must not trigger onShowingChange");
  assert.ok(asked.includes("0-s1.m4s"), "standby track fetched seg/0");
  assert.ok(asked.includes("1-s1.m4s"), "standby track prefetched seg/1");
  assert.ok(player.heldBytes() > 0, "standby decoded frames count toward heldBytes() budget");

  // Entry beat t = 4.0s (frame 120): hold decoder so NO async decode can happen, mount canvas, promote warm → active
  decoderGate.hold = true;
  mountedCanvas = fakeCanvas("cardB");
  player.promoteWarm([warmPlane]);
  player.present(4.0); // SYNCHRONOUS! No await!

  assert.equal(player.diag().tracks[0].lastDrawn, 120, "originFrame drawn synchronously in the exact same tick (0 async wait)");
  assert.equal(mountedCanvas.draws.length, 1);
  assert.equal(frameOfTimestamp(mountedCanvas.draws[0].timestamp, FPS), 120);
  assert.deepEqual([...player.showingClips()], ["cardB"], "showingClips() immediately includes cardB on the entry beat");

  decoderGate.hold = false;
  player.stop();
  assert.equal(frames.open, 0);
});

/* ======================================================================== *
 * Test 3B: HttpStreamSource manifest/init memory cache, dedup, and force invalidation
 * ======================================================================== */

test("Test 3B (HttpStreamSource cache & sparse force-invalidation): caches manifest/init across re-entries and invalidates manifest on forced refresh", async () => {
  const fixture = buildStreamBytes(0, 44, { clipId: "a", key: "KC", stride: SEGMENT_FRAMES });
  const hits = { manifest: 0, init: 0, seg: 0 };

  globalThis.fetch = async (url, initOpts) => {
    const u = String(url);
    if (u.endsWith("/manifest")) {
      hits.manifest++;
      return { ok: true, status: 200, json: async () => ({ ...fixture.manifest, segments: { ...fixture.manifest.segments } }) };
    }
    if (u.includes("/init/")) {
      hits.init++;
      return { ok: true, status: 200, arrayBuffer: async () => fixture.copy(fixture.init) };
    }
    if (u.includes("/seg/")) {
      hits.seg++;
      assert.equal(initOpts?.cache, "force-cache", "segment fetch uses force-cache");
      const file = decodeURIComponent(u.split("/seg/")[1]);
      return { ok: true, status: 200, arrayBuffer: async () => fixture.copy(fixture.files.get(file)) };
    }
    return { ok: false, status: 404 };
  };

  const http = new HttpStreamSource(async () => "http://prerender.test");

  // 1. In-flight deduplication + cache hit on re-entry
  const [m1, m2] = await Promise.all([http.manifest("KC"), http.manifest("KC")]);
  assert.equal(hits.manifest, 1, "concurrent manifest requests deduplicate into 1 fetch");
  assert.equal(m1.streamKey, "KC");
  assert.equal(m2.streamKey, "KC");
  await http.manifest("KC");
  assert.equal(hits.manifest, 1, "re-entering stream hits manifest memory cache (0 network RTT)");

  const [i1, i2] = await Promise.all([http.init("KC", INIT_ID), http.init("KC", INIT_ID)]);
  assert.equal(hits.init, 1, "concurrent init requests deduplicate into 1 fetch");
  assert.equal(i1.byteLength, i2.byteLength);
  await http.init("KC", INIT_ID);
  assert.equal(hits.init, 1, "re-entering stream hits init memory cache (0 network RTT)");

  // 2. Forced refresh via StreamTrack on sparse → dense upgrade invalidates HttpStreamSource manifest cache
  const canvas = fakeCanvas("a");
  const root = { querySelector: () => canvas, contains: (el) => el === canvas };
  const player = new StreamPlayer({ root: () => root, source: http });
  player.setPlanes([fixture.plane], FPS);
  player.present(5 / FPS);
  await until(() => player.diag().tracks[0]?.lastDrawn === 5, "sparse frame 5 drawn");
  assert.equal(hits.manifest, 1, "first track load reused cached manifest");
  assert.equal(hits.init, 1, "first track load reused cached init");

  // Upgrade segment 0 to full density on server, advance past MANIFEST_REFRESH_MS
  fixture.densify(0);
  await advance(MANIFEST_REFRESH_MS + 100);
  await advance(MANIFEST_REFRESH_MS + 100);
  await until(() => player.diag().tracks[0]?.level === "dense" && canvas.draws.at(-1)?.mark[2] === 1, "upgraded to dense after forced manifest invalidation");
  assert.ok(hits.manifest >= 2, `forced refresh invalidated manifest cache and refetched (manifest hits=${hits.manifest})`);
  assert.equal(hits.init, 1, "immutable init remained cached across manifest refresh");

  // 3. warmSegment uses force-cache and returns byte count
  const segHitsBefore = hits.seg;
  const warmedBytes = await http.warmSegment("KC", "1-s15.m4s");
  assert.ok(warmedBytes > 0);
  assert.equal(hits.seg, segHitsBefore + 1);

  player.stop();
  assert.equal(frames.open, 0);
});

/* ======================================================================== *
 * Test 3C: warmStreamPlanesAt classification without altering streamPlanesAt
 * ======================================================================== */

test("Test 3C (warmStreamPlanesAt): selects near-term warm:'decode' and far-term warm:'cache' without changing streamPlanesAt", () => {
  let pushReady = null;
  feed.setSnapshotSource({
    subscribeReady(_s, _r, cb) { pushReady = cb; return () => {}; },
    async fetchSnapshot() { return ""; },
  });
  feed.syncSnapshotSubscription(() => {});

  const project = {
    version: 1, name: "handoff", width: 1920, height: 1080, fps: FPS, duration: 50, media: [],
    tracks: [{
      id: "t1", name: "t1",
      clips: [
        { id: "clipA", cardId: "heavy-a", start: 0, end: 4, params: {} },
        { id: "clipB", cardId: "heavy-b", start: 4, end: 7, params: {} },
        { id: "clipC", cardId: "heavy-c", start: 10, end: 14, params: {} },
        { id: "clipD", cardId: "heavy-d", start: 40, end: 44, params: {} },
        { id: "clipLight", cardId: "light-l", start: 4, end: 7, params: {} },
      ],
    }],
  };
  mockPlan = {
    segments: [{ fromSec: 0, toSec: 50, heavy: new Set(["clipA", "clipB", "clipC", "clipD"]), light: new Set(["clipLight"]) }],
  };

  pushReady({ type: "layer", clipId: "clipA", kind: "stream", key: "kA", originFrame: 0, ranges: [[0, 7]] });
  pushReady({ type: "layer", clipId: "clipB", kind: "stream", key: "kB", originFrame: 120, ranges: [[0, 5]] });
  pushReady({ type: "layer", clipId: "clipC", kind: "stream", key: "kC", originFrame: 300, ranges: [[0, 7]] });
  pushReady({ type: "layer", clipId: "clipD", kind: "stream", key: "kD", originFrame: 1200, ranges: [[0, 7]] });
  pushReady({ type: "layer", clipId: "clipLight", kind: "stream", key: "kL", originFrame: 120, ranges: [[0, 5]] });

  const head = { project, t: 1.0, playing: true };

  // streamPlanesAt contract stays 100% unchanged: returns only active clipA, without warm field
  const active = feed.streamPlanesAt(head);
  assert.deepEqual(active, [{ clipIds: ["clipA"], key: "kA", ranges: [[0, 7]], originFrame: 0 }]);

  // warmStreamPlanesAt identifies clipB as warm:"decode" (3.0s ahead <= 4.5s) and clipC as warm:"cache" (9.0s ahead <= 25s)
  const warm = feed.warmStreamPlanesAt(head, active);
  assert.deepEqual(warm, [
    { clipIds: ["clipB"], key: "kB", ranges: [[0, 5]], originFrame: 120, warm: "decode" },
    { clipIds: ["clipC"], key: "kC", ranges: [[0, 7]], originFrame: 300, warm: "cache" },
  ]);

  // sparseOnly attaches first: true to warm:"decode" planes (leaving warm:"cache" untouched)
  const warmSparse = feed.warmStreamPlanesAt({ ...head, sparseOnly: true }, active);
  assert.equal(warmSparse[0].warm, "decode");
  assert.equal(warmSparse[0].first, true);
  assert.equal(warmSparse[1].warm, "cache");
  assert.equal(warmSparse[1].first, undefined);
});

/* ======================================================================== *
 * Test 4: Pass 1 sparse → Pass 2 full-density (`denseRanges`) upgrade while paused
 * ======================================================================== */

test("Test 4 (Pass 1 sparse → Pass 2 denseRanges upgrade): immediately invalidates cached manifest, upgrades standby StreamTrack and HTTP cache warm to full-density, and draws dense first frame synchronously on handoff", async () => {
  // 1. Verify snapshotFeed denseRanges helpers keep streamPlanesAt unchanged while exposing denseRanges delta
  let pushReady = null;
  feed.setSnapshotSource({
    subscribeReady(_s, _r, cb) { pushReady = cb; return () => {}; },
    async fetchSnapshot() { return ""; },
  });
  feed.syncSnapshotSubscription(() => {});

  const project = {
    version: 1, name: "pass12", width: 1920, height: 1080, fps: FPS, duration: 10, media: [],
    tracks: [{
      id: "t1", name: "t1",
      clips: [
        { id: "cardA", cardId: "heavy-a", start: 0, end: 4, params: {} },
        { id: "cardB", cardId: "heavy-b", start: 4, end: 7, params: {} },
      ],
    }],
  };
  mockPlan = {
    segments: [{ fromSec: 0, toSec: 10, heavy: new Set(["cardA", "cardB"]), light: new Set() }],
  };

  pushReady({ type: "layer", clipId: "cardA", kind: "stream", key: "KA", originFrame: 0, ranges: [[0, 7]], denseRanges: [] });
  pushReady({ type: "layer", clipId: "cardB", kind: "stream", key: "KB", originFrame: 120, ranges: [[0, 5]], denseRanges: [] });

  const head = { project, t: 0, playing: false };
  const activePass1 = feed.streamPlanesAt(head);
  assert.deepEqual(activePass1, [{ clipIds: ["cardA"], key: "KA", ranges: [[0, 7]], originFrame: 0 }], "streamPlanesAt remains unchanged without denseRanges");
  const digestPass1 = feed.activeStreamDenseDigest(project, activePass1);
  const warmPass1 = feed.warmStreamPlanesAt(head, activePass1);
  assert.deepEqual(warmPass1[0].denseRanges, []);

  // Pass 2 completes: ranges unchanged, only denseRanges advances
  pushReady({ type: "layer", clipId: "cardA", kind: "stream", key: "KA", originFrame: 0, ranges: [[0, 7]], denseRanges: [[0, 7]] });
  pushReady({ type: "layer", clipId: "cardB", kind: "stream", key: "KB", originFrame: 120, ranges: [[0, 5]], denseRanges: [[0, 5]] });

  const activePass2 = feed.streamPlanesAt(head);
  assert.deepEqual(activePass2, activePass1, "streamPlanesAt return value stays 100% unchanged");
  const digestPass2 = feed.activeStreamDenseDigest(project, activePass2);
  assert.notEqual(digestPass2, digestPass1, "activeStreamDenseDigest detects Pass 2 upgrade even when ranges did not change");
  const attached = feed.attachDenseRanges(project, activePass2);
  assert.deepEqual(attached[0].denseRanges, [[0, 7]]);
  const warmPass2 = feed.warmStreamPlanesAt(head, activePass2);
  assert.deepEqual(warmPass2[0].denseRanges, [[0, 5]]);

  // 2. End-to-end HttpStreamSource + StreamPlayer standby warm + runCacheWarm Pass 1 → Pass 2 upgrade
  const fixture = buildStreamBytes(120, 209, { clipId: "cardB", key: "KB", stride: SEGMENT_FRAMES }); // 6 segments (0..5)
  const fetchedFiles = [];
  let manifestFetches = 0;

  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.endsWith("/manifest")) {
      manifestFetches++;
      return { ok: true, status: 200, json: async () => ({ ...fixture.manifest, segments: { ...fixture.manifest.segments } }) };
    }
    if (u.includes("/init/")) {
      return { ok: true, status: 200, arrayBuffer: async () => fixture.copy(fixture.init) };
    }
    if (u.includes("/seg/")) {
      const file = decodeURIComponent(u.split("/seg/")[1]);
      fetchedFiles.push(file);
      return { ok: true, status: 200, arrayBuffer: async () => fixture.copy(fixture.files.get(file)) };
    }
    return { ok: false, status: 404 };
  };

  const http = new HttpStreamSource(async () => "http://prerender.test");
  let mountedCanvas = null;
  const root = {
    querySelector: (sel) => (mountedCanvas && sel.includes("cardB") ? mountedCanvas : null),
    contains: (el) => el === mountedCanvas,
  };
  const player = new StreamPlayer({ root: () => root, source: http });

  // Pass 1 complete while paused at t = 0s: standby track & background warm fetch sparse segments
  const planePass1 = { ...fixture.plane, denseRanges: [], warm: "decode" };
  player.setPlanes([], FPS, [], [planePass1]);
  player.present(0);
  await until(() => player.diag().tracks[0]?.held >= 1 && player.diag().tracks[0]?.seekTarget === null, "Pass 1 standby decoded sparse seg 0");
  // Let runCacheWarm warm all 6 sparse segments
  for (let i = 0; i < 10; i++) await advance(60);
  assert.equal(manifestFetches, 1);
  assert.ok(fetchedFiles.includes("0-s15.m4s") && fetchedFiles.includes("5-s15.m4s"), `Pass 1 warmed sparse segments: ${JSON.stringify(fetchedFiles)}`);

  // Pass 2 completes immediately (do NOT advance past MANIFEST_REFRESH_MS!)
  const manifestBeforePass2 = manifestFetches;
  for (let s = 0; s <= 5; s++) fixture.densify(s);
  const planePass2 = { ...fixture.plane, denseRanges: [[0, 5]], warm: "decode" };
  player.setPlanes([], FPS, [], [planePass2]);
  player.present(0);

  // Standby StreamTrack immediately invalidates old manifest, fetches dense 0-s1.m4s, and re-decodes full-density originFrame
  await until(() => fetchedFiles.includes("0-s1.m4s") && player.diag().tracks[0]?.held >= 1 && player.diag().tracks[0]?.seekTarget === null, "Pass 2 standby upgraded to dense 0-s1.m4s without waiting 2s");
  assert.ok(manifestFetches > manifestBeforePass2, "Pass 2 denseRanges invalidated cached Pass 1 manifest immediately");
  // Let runCacheWarm warm remaining dense segments into browser HTTP cache
  for (let i = 0; i < 12; i++) await advance(60);
  for (let s = 0; s <= 5; s++) {
    assert.ok(fetchedFiles.includes(`${s}-s1.m4s`), `Pass 2 full-density segment ${s}-s1.m4s should be warmed into HTTP cache (got ${JSON.stringify(fetchedFiles)})`);
  }

  // Play enters Card B at t = 4.0s (frame 120) with decoder held: synchronously draws FULL-DENSITY frame (mark[2] === 1)!
  decoderGate.hold = true;
  mountedCanvas = fakeCanvas("cardB");
  player.promoteWarm([planePass2]);
  player.present(4.0);
  assert.equal(player.diag().tracks[0].lastDrawn, 120);
  assert.equal(player.diag().tracks[0].level, "dense");
  assert.equal(mountedCanvas.draws.length, 1);
  assert.deepEqual(mountedCanvas.draws[0].mark, [0, 0, 1], "entry beat synchronously drew full-density (version 1) first frame");
  decoderGate.hold = false;

  // 3. Also verify HttpStreamSource.manifest auto-expires sparse cached manifests after MANIFEST_REFRESH_MS
  const sparseFixture = buildStreamBytes(0, 14, { clipId: "s", key: "KS", stride: SEGMENT_FRAMES });
  let ksFetches = 0;
  globalThis.fetch = async () => {
    ksFetches++;
    return { ok: true, status: 200, json: async () => ({ ...sparseFixture.manifest, segments: { ...sparseFixture.manifest.segments } }) };
  };
  const http2 = new HttpStreamSource(async () => "http://prerender.test");
  await http2.manifest("KS");
  await http2.manifest("KS");
  assert.equal(ksFetches, 1, "sparse manifest hits cache within MANIFEST_REFRESH_MS");
  now += MANIFEST_REFRESH_MS + 10;
  await http2.manifest("KS");
  assert.equal(ksFetches, 2, "sparse manifest auto-expires after MANIFEST_REFRESH_MS");

  player.stop();
  assert.equal(frames.open, 0);
});

/* ======================================================================== *
 * Test 5: prefetchAhead does not replace an in-use next segment mid-segment
 * ======================================================================== */

test("Test 5 (prefetchAhead mid-segment safety): does not delete or refetch segment s=curSeg+1 once pump() has already started feeding past segmentStart(s)", async () => {
  // Start sparse (stride: 4 -> 0-s4.m4s, 1-s4.m4s, 2-s4.m4s) so fixture.densify(1) genuinely
  // changes segment 1's filename to 1-s1.m4s (making held.file !== meta.file true).
  const fixture = buildStreamBytes(0, 44, { clipId: "c5", key: "K5", stride: 4 }); // 3 segments: 0, 1, 2
  const segFetches = [];
  const source = {
    async manifest() {
      return { ...fixture.manifest, segments: { ...fixture.manifest.segments } };
    },
    async init() { return fixture.copy(fixture.init); },
    async segment(_k, file) {
      segFetches.push(file);
      return fixture.copy(fixture.files.get(file));
    },
  };

  const canvas = fakeCanvas("c5");
  const root = { querySelector: () => canvas, contains: (el) => el === canvas };
  const player = new StreamPlayer({ root: () => root, source });
  player.setPlanes([fixture.plane], FPS);

  // Advance forward playback through segment 0 until frame 10 so pump() has already fed into segment 1 (nextFeed > 15)
  player.present(0);
  await until(() => player.diag().tracks[0]?.lastDrawn === 0, "drew frame 0");
  for (let f = 1; f <= 10; f++) {
    player.present(f / FPS);
    await flush();
  }
  assert.equal(player.diag().tracks[0].lastDrawn, 10);
  assert.ok(
    decoders.at(-1).fed.some((entry) => entry.segment === 1 && entry.file === 4),
    "decoder has already started feeding sparse segment 1 (1-s4.m4s)",
  );
  assert.deepEqual(
    segFetches.filter((file) => file.startsWith("1-")),
    ["1-s4.m4s"],
    "segment 1 initially fetched sparse file 1-s4.m4s",
  );

  // Simulate Pass 2 replacing both segment 1 (in-use) and segment 2 (not yet fed) with dense files
  // while playhead is still in segment 0 (frame 10..12)
  fixture.densify(1);
  fixture.densify(2);
  assert.equal(fixture.manifest.segments[1].file, "1-s1.m4s", "segment 1 manifest target changed to dense file");
  assert.equal(fixture.manifest.segments[2].file, "2-s1.m4s", "segment 2 manifest target changed to dense file");

  // Force a manifest refresh so track.manifest points to the dense files for segments 1 and 2
  const densePlane = { ...fixture.plane, denseRanges: [[1, 2]] };
  player.setPlanes([densePlane], FPS);
  player.present(11 / FPS);
  await flush();
  player.present(12 / FPS);
  await flush();

  // Because nextFeed is already > segmentStart(1), prefetchAhead must NOT delete/refetch segment 1
  // mid-segment even though held.file ("1-s4.m4s") !== meta.file ("1-s1.m4s").
  assert.deepEqual(
    segFetches.filter((file) => file.startsWith("1-")),
    ["1-s4.m4s"],
    `in-use segment 1 must not be replaced mid-segment (fetches: ${JSON.stringify(segFetches)})`,
  );
  // Positive control: segment 2 is NOT in use yet, so the same manifest refresh upgrades it to 2-s1.m4s.
  assert.ok(
    segFetches.includes("2-s1.m4s"),
    `non-in-use segment 2 must upgrade to 2-s1.m4s after manifest refresh (fetches: ${JSON.stringify(segFetches)})`,
  );

  // Playback across the boundary into segment 1 continues cleanly with zero decode errors
  for (let f = 13; f <= 20; f++) {
    player.present(f / FPS);
    await flush();
  }
  assert.equal(player.diag().tracks[0].errors, 0, "zero decode errors across segment 1 boundary");
  assert.equal(player.diag().tracks[0].lastDrawn, 20, "played cleanly through segment 1");

  player.stop();
  assert.equal(frames.open, 0);
});

/* ======================================================================== *
 * Test 6: runCacheWarm yield to foregroundBusy() reschedules after finally
 * ======================================================================== */

test("Test 6 (runCacheWarm yield rescheduling): yielding to foregroundBusy() mid-run schedules a retry after clearing cacheWarmRunning and completes without stalling", async () => {
  const fgFixture = buildStreamBytes(0, 29, { clipId: "fg", key: "KFG", stride: 1 });
  const bgFixture = buildStreamBytes(300, 329, { clipId: "bg", key: "KBG", stride: 1 }); // 2 segments

  let releaseFgSeg = null;
  let fgBlockedOnce = false;
  const warmedBg = [];

  globalThis.fetch = async (url, opts) => {
    const u = String(url);
    if (opts?.signal?.aborted) throw Object.assign(new Error("Aborted"), { name: "AbortError" });
    if (u.includes("/KFG/manifest")) {
      return { ok: true, status: 200, json: async () => ({ ...fgFixture.manifest, segments: { ...fgFixture.manifest.segments } }) };
    }
    if (u.includes("/KBG/manifest")) {
      return { ok: true, status: 200, json: async () => ({ ...bgFixture.manifest, segments: { ...bgFixture.manifest.segments } }) };
    }
    if (u.includes("/KFG/init/")) {
      return { ok: true, status: 200, arrayBuffer: async () => fgFixture.copy(fgFixture.init) };
    }
    if (u.includes("/KBG/init/")) {
      // Right as runCacheWarm finishes KBG's init fetch, expose seg 1 on fg and trigger a foreground
      // segment fetch so the next `if (this.foregroundBusy())` yield branch inside runCacheWarm's try block fires
      if (!fgBlockedOnce) {
        fgBlockedOnce = true;
        player.setPlanes([fgPlane01], FPS, [], [], [bgCachePlane]);
        player.present(15 / FPS);
      }
      return { ok: true, status: 200, arrayBuffer: async () => bgFixture.copy(bgFixture.init) };
    }
    if (u.includes("/KFG/seg/")) {
      const file = decodeURIComponent(u.split("/seg/")[1]);
      if (file === "1-s1.m4s" && !releaseFgSeg) {
        await new Promise((resolve) => { releaseFgSeg = resolve; });
      }
      return { ok: true, status: 200, arrayBuffer: async () => fgFixture.copy(fgFixture.files.get(file)) };
    }
    if (u.includes("/KBG/seg/")) {
      const file = decodeURIComponent(u.split("/seg/")[1]);
      warmedBg.push(file);
      return { ok: true, status: 200, arrayBuffer: async () => bgFixture.copy(bgFixture.files.get(file)) };
    }
    return { ok: false, status: 404 };
  };

  const http = new HttpStreamSource(async () => "http://prerender.test");
  const fgCanvas = fakeCanvas("fg");
  const root = {
    querySelector: (sel) => (sel.includes("fg") ? fgCanvas : null),
    contains: (el) => el === fgCanvas,
  };
  const player = new StreamPlayer({ root: () => root, source: http });

  // Active plane only exposes seg 0 initially; warmCache has KBG
  const fgPlane0 = { ...fgFixture.plane, ranges: [[0, 0]] };
  const fgPlane01 = { ...fgFixture.plane, ranges: [[0, 1]] };
  const bgCachePlane = { ...bgFixture.plane, warm: "cache" };
  player.setPlanes([fgPlane0], FPS, [], [], [bgCachePlane]);
  player.present(0);
  await until(() => player.diag().tracks[0]?.lastDrawn === 0, "fg drew seg 0");

  // First cache-warm tick warms KFG seg 0 (40ms delay), then polite-pacing (30ms) moves on to KBG
  await advance(50);
  await advance(40);
  await flush();
  assert.ok(fgBlockedOnce, "foreground fetch started while runCacheWarm was running");
  assert.ok(releaseFgSeg, "foreground seg 1 fetch is in-flight");
  assert.equal(warmedBg.length, 0, "background cache warm yielded before warming KBG seg 0");

  // Finish foreground fetch without calling player.present() again; the rescheduled 150ms timer alone must resume warming
  releaseFgSeg();
  await flush();
  for (let i = 0; i < 8; i++) await advance(160);

  assert.ok(
    warmedBg.includes("0-s1.m4s") && warmedBg.includes("1-s1.m4s"),
    `background cache warm resumed after yield without another present() call (got ${JSON.stringify(warmedBg)})`,
  );

  player.stop();
  assert.equal(frames.open, 0);
});

/* ======================================================================== *
 * Test 7: StageView beat-loop warm promotion, exited-clip pruning, and
 *         stale pre-entry setStreamPlanes RPC race guard
 * ======================================================================== */

test("Test 7 (StageView stageStreamHandoff): promoteWarmPlanesForBeat promotes entering warm:decode planes, updates parentSuppressed/streamWaiting, prunes exited clips, and reconcileIncomingStreamPlanes guards against stale pre-entry RPCs", async () => {
  const planeA = { clipIds: ["clipA"], key: "KA", ranges: [[0, 7]], originFrame: 0 };
  const warmB = { clipIds: ["clipB"], key: "KB", ranges: [[0, 5]], originFrame: 120, warm: "decode" };
  const warmC = { clipIds: ["clipC"], key: "KC", ranges: [[0, 5]], originFrame: 300, warm: "decode" };
  const warmLight = { clipIds: ["clipLight"], key: "KL", ranges: [[0, 5]], originFrame: 120, warm: "decode" };

  // 1. Entry beat at frame 120: warmB enters, warmC is still future, warmLight is not heavy,
  //    and clipExited has already left the timeline.
  const promotedRes = promoteWarmPlanesForBeat({
    frame: 120,
    warmStreamPlanes: [warmB, warmC, warmLight],
    streamPlanes: [planeA],
    parentSuppressed: new Set(["clipA", "clipExited"]),
    streamWaiting: new Map([["clipB", 1], ["clipOther", 2]]),
    isHeavyClip: (id) => id !== "clipLight",
    isClipMounted: (id) => id !== "clipExited",
  });

  assert.deepEqual(promotedRes.promoted, [warmB], "only the entering heavy warm:decode plane is promoted");
  assert.deepEqual(promotedRes.warmStreamPlanes, [warmC, warmLight], "future and non-heavy warm planes stay queued");
  assert.deepEqual(
    promotedRes.streamPlanes.map((g) => ({ clipIds: g.clipIds, key: g.key, originFrame: g.originFrame })),
    [
      { clipIds: ["clipA"], key: "KA", originFrame: 0 },
      { clipIds: ["clipB"], key: "KB", originFrame: 120 },
    ],
    "promoted warmB is added to streamPlanes without warm flag",
  );
  assert.deepEqual([...promotedRes.parentSuppressed].sort(), ["clipA", "clipB"], "clipB added to parentSuppressed and clipExited pruned");
  assert.deepEqual(promotedRes.clearWaiting, ["clipB"], "streamWaiting cleared for promoted clipB");
  assert.equal(promotedRes.suppressedChanged, true);

  // Verify end-to-end synchronous draw when the promoted list is handed to StreamPlayer
  const fixB = buildStreamBytes(120, 149, { clipId: "clipB", key: "KB", stride: 1 });
  let canvasB = null;
  const source = {
    async manifest() { return { ...fixB.manifest, segments: { ...fixB.manifest.segments } }; },
    async init() { return fixB.copy(fixB.init); },
    async segment(_k, file) { return fixB.copy(fixB.files.get(file)); },
  };
  const root = {
    querySelector: (sel) => (canvasB && sel.includes("clipB") ? canvasB : null),
    contains: (el) => el === canvasB,
  };
  const player = new StreamPlayer({ root: () => root, source });
  player.setPlanes([], FPS, [], [warmB]);
  player.present(1.0);
  await until(() => player.diag().tracks[0]?.held >= 1 && player.diag().tracks[0]?.seekTarget === null, "standby warmB pre-decoded frame 120");
  decoderGate.hold = true;
  canvasB = fakeCanvas("clipB");
  player.promoteWarm(promotedRes.promoted);
  player.present(4.0);
  assert.equal(player.diag().tracks[0].lastDrawn, 120);
  assert.equal(canvasB.draws.length, 1, "promoted plane painted frame 120 synchronously on entry beat");
  decoderGate.hold = false;
  player.stop();
  assert.equal(frames.open, 0);

  // 2. Exited-clip pruning still runs even when no warm plane is promoted on this beat
  const pruneOnly = promoteWarmPlanesForBeat({
    frame: 121,
    warmStreamPlanes: [warmC],
    streamPlanes: promotedRes.streamPlanes,
    parentSuppressed: new Set(["clipB", "clipOld"]),
    streamWaiting: new Map(),
    isHeavyClip: () => true,
    isClipMounted: (id) => id !== "clipOld",
  });
  assert.deepEqual(pruneOnly.promoted, []);
  assert.deepEqual([...pruneOnly.parentSuppressed], ["clipB"]);
  assert.equal(pruneOnly.suppressedChanged, true);

  // 3. Stale pre-entry setStreamPlanes RPC arriving while beatRunning=true at frame 120:
  //    parent still sent clipB in rawWarmDecode (not yet in incoming) — race guard keeps it active.
  const staleRpc = reconcileIncomingStreamPlanes({
    incoming: [planeA],
    rawWarmDecode: [warmB, warmC, warmLight],
    beatRunning: true,
    curFrame: 120,
    parentSuppressed: new Set(["clipA"]),
    isHeavyClip: (id) => id !== "clipLight",
  });
  assert.deepEqual(staleRpc.promotedHere, [warmB], "stale pre-entry RPC promotes entering warmB instead of demoting it");
  assert.deepEqual(staleRpc.activeIncoming.map((g) => g.key), ["KA", "KB"]);
  assert.deepEqual(staleRpc.warmDecode.map((g) => g.key), ["KC", "KL"]);
  assert.deepEqual([...staleRpc.parentSuppressed].sort(), ["clipA", "clipB"]);
  assert.equal(staleRpc.suppressedChanged, true);

  // 4. Fresh post-entry RPC where clipB is ALREADY in incoming: deduplicated, not promoted twice
  const freshRpc = reconcileIncomingStreamPlanes({
    incoming: [planeA, { clipIds: ["clipB"], key: "KB", ranges: [[0, 5]], originFrame: 120 }],
    rawWarmDecode: [warmB, warmC],
    beatRunning: true,
    curFrame: 120,
    parentSuppressed: new Set(["clipA", "clipB"]),
    isHeavyClip: () => true,
  });
  assert.deepEqual(freshRpc.promotedHere, []);
  assert.deepEqual(freshRpc.activeIncoming.map((g) => g.key), ["KA", "KB"]);
  assert.deepEqual(freshRpc.warmDecode.map((g) => g.key), ["KC"]);
  assert.equal(freshRpc.suppressedChanged, false);

  // 5. When beatRunning is false (paused), rawWarmDecode stays warm and is not promoted
  const pausedRpc = reconcileIncomingStreamPlanes({
    incoming: [planeA],
    rawWarmDecode: [warmB],
    beatRunning: false,
    curFrame: 120,
    parentSuppressed: new Set(["clipA"]),
    isHeavyClip: () => true,
  });
  assert.deepEqual(pausedRpc.promotedHere, []);
  assert.deepEqual(pausedRpc.activeIncoming.map((g) => g.key), ["KA"]);
  assert.deepEqual(pausedRpc.warmDecode.map((g) => g.key), ["KB"]);
  assert.equal(pausedRpc.suppressedChanged, false);
});

/* ======================================================================== *
 * Test 8: Preview.tsx syncPlanes (!ONLINE) merges warmStreamPlanesAt,
 *         attaches denseRanges, and resends on activeStreamDenseDigest change
 * ======================================================================== */

test("Test 8 (Preview syncStagePlanes): local/embed mode (!ONLINE) merges warmStreamPlanesAt, attaches denseRanges, and re-sends setStreamPlanes when activeStreamDenseDigest changes", () => {
  let pushReady = null;
  feed.setSnapshotSource({
    subscribeReady(_s, _r, cb) { pushReady = cb; return () => {}; },
    async fetchSnapshot() { return ""; },
  });
  feed.syncSnapshotSubscription(() => {});

  const project = {
    version: 1, name: "sync-planes", width: 1920, height: 1080, fps: FPS, duration: 20, media: [],
    tracks: [{
      id: "t1", name: "t1",
      clips: [
        { id: "cardA", cardId: "heavy-a", start: 0, end: 4, params: {} },
        { id: "cardB", cardId: "heavy-b", start: 4, end: 7, params: {} },
        { id: "cardC", cardId: "heavy-c", start: 10, end: 14, params: {} },
      ],
    }],
  };
  mockPlan = {
    segments: [{ fromSec: 0, toSec: 20, heavy: new Set(["cardA", "cardB", "cardC"]), light: new Set() }],
  };

  pushReady({ type: "layer", clipId: "cardA", kind: "stream", key: "KA", originFrame: 0, ranges: [[0, 7]], denseRanges: [] });
  pushReady({ type: "layer", clipId: "cardB", kind: "stream", key: "KB", originFrame: 120, ranges: [[0, 5]], denseRanges: [] });
  pushReady({ type: "layer", clipId: "cardC", kind: "stream", key: "KC", originFrame: 300, ranges: [[0, 7]], denseRanges: [] });

  const makeTarget = () => {
    const planeCalls = [];
    const suppressedCalls = [];
    return {
      planeCalls,
      suppressedCalls,
      async setStreamPlanes(planes) { planeCalls.push(planes); },
      async setSuppressed(ids) { suppressedCalls.push(ids); },
    };
  };

  const head = { project, t: 1.0, playing: true, single: false, sparseOnly: false };

  // 1. Local/embed mode (!ONLINE): merges active + warm:"decode" + warm:"cache" and attaches denseRanges
  const localTarget = makeTarget();
  const localState = { planesKey: "[]", planesStage: null, suppressedKey: "" };
  const first = feed.syncStagePlanes(localTarget, head, localState, { online: false });
  assert.equal(first.sentPlanes, true);
  assert.equal(first.sentSuppressed, true);
  assert.equal(localTarget.planeCalls.length, 1);
  assert.deepEqual(localTarget.planeCalls[0], [
    { clipIds: ["cardA"], key: "KA", ranges: [[0, 7]], originFrame: 0, denseRanges: [] },
    { clipIds: ["cardB"], key: "KB", ranges: [[0, 5]], denseRanges: [], originFrame: 120, warm: "decode" },
    { clipIds: ["cardC"], key: "KC", ranges: [[0, 7]], denseRanges: [], originFrame: 300, warm: "cache" },
  ]);
  assert.deepEqual(localTarget.suppressedCalls, [["cardA"]]);
  assert.match(localState.planesKey, /#d:KA:\[\];$/);

  // 2. Unchanged ready index does not re-send setStreamPlanes or setSuppressed
  const unchanged = feed.syncStagePlanes(localTarget, head, localState, { online: false });
  assert.equal(unchanged.sentPlanes, false);
  assert.equal(unchanged.sentSuppressed, false);
  assert.equal(localTarget.planeCalls.length, 1);

  // 3. Pass 2 completes for cardA: ranges stays [[0, 7]], only denseRanges advances to [[0, 7]].
  //    syncStagePlanes must re-send setStreamPlanes because activeStreamDenseDigest & denseRanges changed.
  pushReady({ type: "layer", clipId: "cardA", kind: "stream", key: "KA", originFrame: 0, ranges: [[0, 7]], denseRanges: [[0, 7]] });
  const pass2 = feed.syncStagePlanes(localTarget, head, localState, { online: false });
  assert.equal(pass2.sentPlanes, true, "Pass 2 denseRanges upgrade triggers setStreamPlanes re-delivery");
  assert.equal(pass2.sentSuppressed, false);
  assert.equal(localTarget.planeCalls.length, 2);
  assert.deepEqual(localTarget.planeCalls[1][0].denseRanges, [[0, 7]]);
  assert.match(localState.planesKey, /#d:KA:\[\[0,7\]\];$/);

  // 4. Online mode control (ONLINE=true): does NOT merge warm planes or attach local denseRanges,
  //    and re-sends on streamRev bump or stage swap.
  const onlineTargetA = makeTarget();
  const onlineTargetB = makeTarget();
  const onlineState = { planesKey: "[]", planesStage: null, suppressedKey: "" };
  const on1 = feed.syncStagePlanes(onlineTargetA, head, onlineState, { online: true, streamRev: 1 });
  assert.equal(on1.sentPlanes, true);
  assert.deepEqual(onlineTargetA.planeCalls[0], [
    { clipIds: ["cardA"], key: "KA", ranges: [[0, 7]], originFrame: 0 },
  ]);
  const onSame = feed.syncStagePlanes(onlineTargetA, head, onlineState, { online: true, streamRev: 1 });
  assert.equal(onSame.sentPlanes, false);
  const onRev = feed.syncStagePlanes(onlineTargetA, head, onlineState, { online: true, streamRev: 2 });
  assert.equal(onRev.sentPlanes, true);
  const onSwap = feed.syncStagePlanes(onlineTargetB, head, onlineState, { online: true, streamRev: 2 });
  assert.equal(onSwap.sentPlanes, true);
  assert.equal(onlineTargetB.planeCalls.length, 1);
});
