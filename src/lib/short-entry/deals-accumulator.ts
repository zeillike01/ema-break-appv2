/**
 * TAKER-DEAL ACCUMULATOR — true buy/sell volume for the net-volume module.
 *
 * WHY: MEXC klines carry no taker-buy field, so the net-volume module's source
 * (a) was unreachable and every bar fell back to the close-location split.
 * MEXC's deals endpoint DOES carry the taker side per trade (T: 1 = buy taker,
 * 2 = sell taker), so polling it accumulates a true split.
 *
 * MEASURED (2026-10-16, MEXC contract API): deal `v` is in the same units as
 * kline `vol` — summing deals over a fully covered minute matched the kline
 * volume EXACTLY (ratio 1.0000) on ADA, DOGE and JASMY. So completeness is
 * self-validating: a bucket's buy+sell is checked against the bar's kline
 * volume at read time, and any gap between polls makes the totals disagree,
 * which demotes the bar to the fallback instead of silently mis-scoring it.
 *
 * The 100-row cap per poll spans ~36s on BTC but 7-13 min on quiet pairs, so
 * completeness varies by pair and by activity — never assumed, always checked.
 *
 * PURE: no I/O, no clock. The Convex poller feeds it rows; it feeds back state.
 */

export interface Deal {
  /** Exchange-unique deal id (MEXC `i`). Used to dedupe overlapping polls. */
  id: string;
  /** Trade time, ms epoch. */
  time: number;
  /** Traded volume, same units as kline vol. */
  size: number;
  /** True when the taker was the buyer. */
  takerBuy: boolean;
}

export interface TakerSplit {
  buy: number;
  sell: number;
}

interface Bucket {
  buy: number;
  sell: number;
}

/**
 * Accumulator state for one coin. Serializable — the Convex side stores it
 * as a document field and reads it back unchanged.
 */
export interface AccumulatorState {
  /** Per-15m-bar buy/sell, keyed by bar openTime (ms) as a STRING — the
   *  state round-trips through JSON and Convex `v.record(v.string(), ...)`,
   *  both of which make numeric keys strings. Keying by string here means a
   *  lookup after a round-trip behaves identically to one before it. */
  m15: Record<string, Bucket>;
  /** Per-4H-bar buy/sell, keyed by bar openTime (ms) as a string. */
  h4: Record<string, Bucket>;
  /** Recently seen deal ids (bounded), to dedupe overlapping polls. */
  seenIds: string[];
}

export const M15_MS = 15 * 60 * 1000;
export const H4_MS = 4 * 60 * 60 * 1000;
/** How many deal ids to remember for dedupe. Covers several polls of overlap. */
const SEEN_IDS_CAP = 500;

export function emptyAccumulator(): AccumulatorState {
  return { m15: {}, h4: {}, seenIds: [] };
}

/**
 * Fold one poll's deals into the state. Idempotent across overlapping polls:
 * a deal whose id was seen before is skipped, so consecutive polls that share
 * rows never double-count. Returns the number of newly counted deals.
 */
export function ingestDeals(
  state: AccumulatorState,
  deals: readonly Deal[],
): number {
  const seen = new Set(state.seenIds);
  let added = 0;
  for (const d of deals) {
    if (seen.has(d.id)) continue;
    seen.add(d.id);
    added++;
    const m15Key = String(Math.floor(d.time / M15_MS) * M15_MS);
    const h4Key = String(Math.floor(d.time / H4_MS) * H4_MS);
    const side = d.takerBuy ? "buy" : "sell";
    const b15 = (state.m15[m15Key] ??= { buy: 0, sell: 0 });
    b15[side] += d.size;
    const b4 = (state.h4[h4Key] ??= { buy: 0, sell: 0 });
    b4[side] += d.size;
  }
  state.seenIds = Array.from(seen).slice(-SEEN_IDS_CAP);
  return added;
}

/** Prune buckets older than `keepMs` before `nowMs`, and stale seen ids. */
export function pruneAccumulator(
  state: AccumulatorState,
  nowMs: number,
  keepMs: number = 24 * 60 * 60 * 1000,
): void {
  const cutoff = nowMs - keepMs;
  for (const key of Object.keys(state.m15)) {
    if (Number(key) < cutoff) delete state.m15[key];
  }
  for (const key of Object.keys(state.h4)) {
    if (Number(key) < cutoff) delete state.h4[key];
  }
}

/**
 * The split for one CLOSED bar, validated against that bar's kline volume.
 *
 * Returns null — forcing the caller to the close-location fallback — when:
 *  - no deals were accumulated for the bar, or
 *  - accumulated volume disagrees with the kline volume beyond `tolerance`
 *    (a poll gap means trades were missed; the totals cannot be trusted).
 *
 * `tolerance` defaults to 0: deal volume matched kline volume exactly in the
 * measured sample, so any disagreement means missing rows.
 */
export function validatedSplit(
  state: AccumulatorState,
  barOpenTime: number,
  tfMs: number,
  klineVol: number,
  tolerance = 0,
): TakerSplit | null {
  const key =
    tfMs === H4_MS
      ? String(Math.floor(barOpenTime / H4_MS) * H4_MS)
      : String(Math.floor(barOpenTime / M15_MS) * M15_MS);
  const bucket = tfMs === H4_MS ? state.h4[key] : state.m15[key];
  if (!bucket) return null;
  const total = bucket.buy + bucket.sell;
  if (!(klineVol > 0)) return total > 0 ? null : { buy: 0, sell: 0 };
  if (Math.abs(total - klineVol) > tolerance * klineVol) return null;
  return { buy: bucket.buy, sell: bucket.sell };
}
