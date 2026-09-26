/**
 * D1 SHADOW CACHE (2026-09-26) — bar-guarded per-pair DAILY shadow panel.
 *
 * The 1D shadow advisor (src/lib/d1-shadow.ts) needs the newest CLOSED 1d
 * bar's tide/flow/range reading. That value only changes when a daily bar
 * closes (1×/day), so fetching it per pair per tick would be ~1,900 wasted
 * MEXC requests/day. This is the h4ShadowCache pattern at daily granularity:
 *
 *   1. Caller asks via `getD1ShadowCached(ctx, pair)`.
 *   2. Cached row whose `barOpenTime` is the newest CLOSED 1d bar → hit.
 *      The reading is a pure function of the closed 1d series, identical for
 *      every tick inside a UTC day → hit equals fetch, byte for byte.
 *   3. Miss/stale → one 1d fetch (60 bars), compute, best-effort store.
 *      A write failure is swallowed: worst case refetch next tick, never a
 *      changed tag.
 *
 * Cost ceiling: one 1d fetch per pair per UTC day ≈ 30 pairs × 1/day =
 * ~30 fetches/day TOTAL, shared across BOTH books — the cheapest shadow
 * cache in the stack. Tags are record-only; a failed fetch leaves the tags
 * off for that day (fail-open), the journal treats missing as "no reading",
 * never as zero.
 */

import { v } from "convex/values";
import { mutation, query } from "./_generated/server";
import { api } from "./_generated/api";
import { fetchKlines } from "../lib/mexc/mexcFetchers";
import { d1StructFromKlines, type D1Struct } from "../lib/d1-shadow";

const D1_BARS = 60; // EMA-50 warm-up (55) + margin
const D1_TF_MS = 24 * 60 * 60 * 1000;

/** Valid while `barOpenTime` is the newest CLOSED 1d bar relative to `now`. */
export function d1CacheValid(barOpenTime: number, now: number): boolean {
  const newestClosed = Math.floor(now / D1_TF_MS) * D1_TF_MS - D1_TF_MS;
  return barOpenTime >= newestClosed;
}

export const getD1Shadow = query({
  args: { pair: v.string() },
  handler: async (ctx, args) => {
    return await ctx.db
      .query("d1ShadowCache")
      .withIndex("by_pair", (q) => q.eq("pair", args.pair))
      .order("desc")
      .take(1)
      .then((rows: any[]) => rows[0] ?? null);
  },
});

export const putD1Shadow = mutation({
  args: {
    pair: v.string(),
    barOpenTime: v.number(),
    ddFromHighPct: v.number(),
    daysSinceHigh: v.number(),
    rangeFrac: v.optional(v.number()),
    atrPct: v.number(),
    atrPctl: v.number(),
    volLog2: v.number(),
  },
  handler: async (ctx, args) => {
    await ctx.db.insert("d1ShadowCache", { ...args, fetchedAt: Date.now() });
  },
});

/** One call per entry engine: cached reading or one fetch + best-effort store. */
export async function getD1ShadowCached(ctx: any, pair: string): Promise<D1Struct | null> {
  const now = Date.now();
  const cached: any = await ctx
    .runQuery(api.d1ShadowCache.getD1Shadow, { pair })
    .catch(() => null);
  if (
    cached &&
    d1CacheValid(cached.barOpenTime, now) &&
    cached.ddFromHighPct != null &&
    cached.atrPctl != null
  ) {
    return {
      barOpenTime: cached.barOpenTime,
      ddFromHighPct: cached.ddFromHighPct,
      daysSinceHigh: cached.daysSinceHigh,
      rangeFrac: cached.rangeFrac ?? null,
      atrPct: cached.atrPct,
      atrPctl: cached.atrPctl,
      volLog2: cached.volLog2,
    };
  }
  try {
    const klines = await fetchKlines(pair, "1d", D1_BARS);
    const panel = d1StructFromKlines(klines, Date.now());
    if (!panel) return null;
    // Fire-and-forget store; retention handled by the daily prune (8 days).
    void ctx
      .runMutation(api.d1ShadowCache.putD1Shadow, {
        pair,
        barOpenTime: panel.barOpenTime,
        ddFromHighPct: panel.ddFromHighPct,
        daysSinceHigh: panel.daysSinceHigh,
        ...(panel.rangeFrac != null ? { rangeFrac: panel.rangeFrac } : {}),
        atrPct: panel.atrPct,
        atrPctl: panel.atrPctl,
        volLog2: panel.volLog2,
      })
      .catch(() => {});
    return panel;
  } catch {
    return null;
  }
}
