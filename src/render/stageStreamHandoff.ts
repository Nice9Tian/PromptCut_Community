/**
 * Pure stage-side stream-plane handoff transitions used by `StageView.tsx`.
 *
 * Extracted out of `StageView.tsx` (following the `src/render/beatLoop.mjs` convention) so unit
 * tests under `node --test` can directly exercise the exact production logic without JSX/React:
 *   1. `promoteWarmPlanesForBeat`: synchronously promotes standby `warm: "decode"` planes whose
 *      `originFrame` the current beat just entered into `streamPlanes`, adds them to
 *      `parentSuppressed`, collects any `streamWaiting` entries to clear, and prunes exited clips
 *      from `parentSuppressed`.
 *   2. `reconcileIncomingStreamPlanes`: guards `StageView.setStreamPlanes` against a stale
 *      pre-entry RPC arriving right after `runBeatLoop` already promoted an entering `warm: "decode"`
 *      plane on the current beat.
 */
import type { StreamPlaneGroup } from "./sceneContext";
import { streamLayerHas, type StreamPlaneRequest } from "./streamPlayer";

export function streamPlaneIdentity(g: { clipIds: readonly string[]; key?: string; plane?: string }): string {
  return `${g.clipIds.join(",")}#${g.key ?? ""}${g.plane === "stage" ? "@stage" : ""}`;
}

export interface BeatWarmPromotionInput {
  frame: number;
  warmStreamPlanes: readonly StreamPlaneRequest[];
  streamPlanes: readonly StreamPlaneGroup[];
  parentSuppressed: ReadonlySet<string>;
  streamWaiting: ReadonlyMap<string, unknown>;
  isHeavyClip: (clipId: string) => boolean;
  isClipMounted: (clipId: string) => boolean;
}

export interface BeatWarmPromotionResult {
  promoted: StreamPlaneRequest[];
  warmStreamPlanes: readonly StreamPlaneRequest[];
  streamPlanes: readonly StreamPlaneGroup[];
  parentSuppressed: ReadonlySet<string>;
  clearWaiting: string[];
  suppressedChanged: boolean;
}

export function promoteWarmPlanesForBeat(input: BeatWarmPromotionInput): BeatWarmPromotionResult {
  const promoted: StreamPlaneRequest[] = [];
  const remainingWarm: StreamPlaneRequest[] = [];
  for (const wp of input.warmStreamPlanes) {
    if (streamLayerHas(wp, input.frame) && wp.clipIds.every(input.isHeavyClip)) {
      promoted.push(wp);
    } else {
      remainingWarm.push(wp);
    }
  }
  let warmStreamPlanes = input.warmStreamPlanes;
  let streamPlanes = input.streamPlanes;
  let suppressedChanged = false;
  let nextParent: Set<string> | null = null;
  const ensureParent = () => (nextParent ??= new Set(input.parentSuppressed));
  const clearWaiting: string[] = [];

  if (promoted.length) {
    warmStreamPlanes = remainingWarm;
    const existing = new Set(input.streamPlanes.map(streamPlaneIdentity));
    const addedGroups: StreamPlaneGroup[] = [];
    for (const wp of promoted) {
      const k = streamPlaneIdentity(wp);
      if (!existing.has(k)) {
        existing.add(k);
        addedGroups.push({
          clipIds: [...wp.clipIds],
          ...(wp.key ? { key: wp.key } : {}),
          ...(wp.ranges ? { ranges: wp.ranges.map((r) => [r[0], r[1]] as [number, number]) } : {}),
          ...(Number.isInteger(wp.originFrame) ? { originFrame: wp.originFrame } : {}),
          ...(wp.plane === "stage" ? { plane: "stage" as const } : {}),
        });
      }
      for (const id of wp.clipIds) {
        if (!input.parentSuppressed.has(id)) {
          ensureParent().add(id);
          suppressedChanged = true;
        }
        if (input.streamWaiting.has(id)) clearWaiting.push(id);
      }
    }
    if (addedGroups.length) streamPlanes = [...input.streamPlanes, ...addedGroups];
    if (clearWaiting.length) suppressedChanged = true;
  }

  // Prune exited clips from `parentSuppressed` so they do not linger in `traceFallback` as
  // `placeholder-delay` for 1-2 beats while waiting for the parent's `setSuppressed` RPC
  for (const id of input.parentSuppressed) {
    if (!input.isClipMounted(id)) {
      ensureParent().delete(id);
      suppressedChanged = true;
    }
  }

  return {
    promoted,
    warmStreamPlanes,
    streamPlanes,
    parentSuppressed: nextParent ?? input.parentSuppressed,
    clearWaiting,
    suppressedChanged,
  };
}

export interface IncomingStreamPlanesInput {
  incoming: readonly StreamPlaneRequest[];
  rawWarmDecode: readonly StreamPlaneRequest[];
  beatRunning: boolean;
  curFrame: number;
  parentSuppressed: ReadonlySet<string>;
  isHeavyClip: (clipId: string) => boolean;
}

export interface IncomingStreamPlanesResult {
  activeIncoming: StreamPlaneRequest[];
  warmDecode: StreamPlaneRequest[];
  promotedHere: StreamPlaneRequest[];
  parentSuppressed: ReadonlySet<string>;
  suppressedChanged: boolean;
}

export function reconcileIncomingStreamPlanes(input: IncomingStreamPlanesInput): IncomingStreamPlanesResult {
  const warmDecode: StreamPlaneRequest[] = [];
  const promotedHere: StreamPlaneRequest[] = [];
  const incomingIds = new Set(input.incoming.map(streamPlaneIdentity));
  if (input.beatRunning && input.rawWarmDecode.length) {
    for (const wp of input.rawWarmDecode) {
      const k = streamPlaneIdentity(wp);
      if (incomingIds.has(k)) continue;
      if (streamLayerHas(wp, input.curFrame) && wp.clipIds.every(input.isHeavyClip)) {
        promotedHere.push(wp);
      } else {
        warmDecode.push(wp);
      }
    }
  } else {
    warmDecode.push(...input.rawWarmDecode);
  }
  const activeIncoming = promotedHere.length ? [...input.incoming, ...promotedHere] : [...input.incoming];
  let parentSuppressed: ReadonlySet<string> = input.parentSuppressed;
  let suppressedChanged = false;
  if (promotedHere.length) {
    const nextParent = new Set(input.parentSuppressed);
    for (const wp of promotedHere) {
      for (const id of wp.clipIds) {
        if (!nextParent.has(id)) {
          nextParent.add(id);
          suppressedChanged = true;
        }
      }
    }
    if (suppressedChanged) parentSuppressed = nextParent;
  }
  return { activeIncoming, warmDecode, promotedHere, parentSuppressed, suppressedChanged };
}
