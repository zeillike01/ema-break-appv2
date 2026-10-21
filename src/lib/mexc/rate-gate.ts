/**
 * MEXC REQUEST PACER (2026-10-21) — one gate in front of every MEXC read.
 *
 * WHY. The documented limits are per endpoint (futures: kline 20/2s, ticker
 * 10/2s, depth 10/2s, contract detail 10/2s); the real ceiling measured on
 * 2026-10-21 is an AGGREGATE burst budget: 40 pairs × one 15m kline at the
 * tick's 6-way concurrency (≈40 req/s, 130ms latency) drew `510 Requests are
 * too frequent` on 14 of 40, while the same 40 requests spaced to ~11.5/s all
 * succeeded. Per-endpoint budgets were never the binding constraint — the
 * burst was. With per-pair isolation a refusal no longer kills the tick, but
 * it still costs that pair the whole 15-minute slot, which is exactly the
 * "every coin, no delays" property the book is supposed to have.
 *
 * WHAT. A tiny module-level governor: at most MAX_INFLIGHT requests in flight,
 * and dispatches spaced at least MIN_GAP_MS apart (≈8 req/s). Measured limits
 * are per IP, and a Convex action's requests all leave from the same egress,
 * so one action-local gate is enough for a tick. Requests queue instead of
 * failing: a 109-request worst-case live tick costs ~14s against a 15-minute
 * slot, i.e. no trading delay at all.
 *
 * Configurable via createPacer so tests can use small numbers; the exported
 * default is what every fetcher uses.
 */
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Hard ceiling on ONE request. A slot is held until the underlying fetch
 * settles, so a connection that never answers would keep that slot forever —
 * and because the gate is module-level (it must be: MEXC's limit is per IP, not
 * per action), four stalls would wedge every later market-data read in the
 * isolate, including the next 15-minute tick. 20s is ~6× the slowest observed
 * kline call (3.1s for 400 bars) and still ends inside the tick's slot.
 */
const REQUEST_TIMEOUT_MS = 20_000;

export interface Pacer {
  /** Paced fetch: queues for a dispatch slot, then issues the request. */
  fetch(url: string, init?: RequestInit): Promise<Response>;
  /** Requests dispatched through this pacer (diagnostics/tests). */
  readonly dispatched: number;
}

export function createPacer(
  maxInflight = 4,
  minGapMs = 125,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Pacer {
  let inflight = 0;
  let nextSlot = 0;
  let dispatched = 0;

  return {
    async fetch(url: string, init?: RequestInit): Promise<Response> {
      for (;;) {
        const now = Date.now();
        // Check-and-reserve is synchronous (no await between), so two callers
        // can never take the same slot in a single tick of the event loop.
        if (inflight < maxInflight && nextSlot <= now) {
          inflight++;
          dispatched++;
          nextSlot = Math.max(now, nextSlot) + minGapMs;
          break;
        }
        await sleep(Math.max(5, Math.min(50, nextSlot - now)));
      }
      try {
        // A caller that already owns a signal keeps it; otherwise the request
        // gets the timeout so a stalled connection cannot leak its slot.
        const signal = init?.signal ?? (timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined);
        return await fetch(url, signal ? { ...init, signal } : init);
      } finally {
        inflight--;
      }
    },
    get dispatched() {
      return dispatched;
    },
  };
}

/**
 * Default gate for contract.mexc.com (futures) and api.mexc.com (spot).
 *
 * 8 req/s sustained with 4 in flight. One shared gate is deliberate: the
 * measured refusals came from the SUM of concurrent endpoints, not from any
 * one endpoint exceeding its own documented rate.
 */
export const mexcPacer = createPacer();
export const pacedFetch = mexcPacer.fetch.bind(mexcPacer);
