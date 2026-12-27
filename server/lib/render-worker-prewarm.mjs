/**
 * Coalesces `prewarm` requests onto the resident render worker's serial Promise chain.
 *
 * When a hot-standby controller sends periodic keep-warm prompts (e.g. every 5 seconds) while an
 * earlier prewarm is still running or timing out, blindly appending `chain = chain.then(...)` for
 * every prompt accumulates an unbounded Promise queue. This helper guarantees at most one follow-up
 * prewarm step is queued behind the currently executing step, always keeping the latest URL, and
 * skips or cancels queued prewarms whenever a real `bake` job is in hand.
 */
export function createPrewarmCoalescer({ enqueue, hasJobsInHand, runPrewarm }) {
  let pendingUrl = null;
  return {
    request(url) {
      if (typeof url !== 'string' || !url || hasJobsInHand()) return false;
      if (pendingUrl !== null) {
        pendingUrl = url;
        return false;
      }
      pendingUrl = url;
      enqueue(async () => {
        const nextUrl = pendingUrl;
        pendingUrl = null;
        if (!nextUrl || hasJobsInHand()) return;
        await runPrewarm(nextUrl);
      });
      return true;
    },
    cancelPending() {
      pendingUrl = null;
    },
    get pendingUrl() {
      return pendingUrl;
    },
  };
}
