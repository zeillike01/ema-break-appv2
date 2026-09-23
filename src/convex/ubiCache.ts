/**
 * UBI CACHE (2026-09-23) — shared Universe Breadth Index for the shadow tag.
 *
 * UBI needs the 15m EMA50 slope of EVERY tracked pair — a cross-section no
 * single pair's scan should pay for. Pattern: one `ubiCache` doc per 30-min
 * bucket (the metric moves slowly — it is a 4h slope share), computed once
 * per bucket and read by both books for free until it expires. Cost ceiling:
 * ~48 recomputes/day × ~32 pairs = ~1,536 15m fetches/day worst case, but
 * the recompute rides the SAME fetchKlines disk cache the labs use where
 * possible, and 48 writes/day vs the h4ShadowCache's 192 — the doc shape is
 * one row, not per-pair rows.
 *
 * Shadow-only: nothing gates on this number (DD_REDUCTION_JOURNAL — the
 * veto arms failed their bar; only the side-split is being accumulated).
 */

import { v } from "convex/values";
import { mutation, query } from "./_generated/server";
import { api } from "./_generated/api";
import { fetchKlines } from "../lib/mexc/mexcFetchers";
import { ema } from "../lib/layer2-signal";
import { computeUbi, type UbiState } from "../lib/h4-shadow";

const BUCKET_MS = 30 * 60_000; // recompute at most every 30 min
const RETAIN_MS = 8 * 24 * 3_600_000; // 8 days of docs (48/day × 8 = ~384 rows max)
const EMA_BARS = 160; // 60 for stability + 16 lookback + margin
const LOOKBACK = 16; // 4h of 15m bars

export const getUbi = query({
  args: {},
  handler: async (ctx) => {
    return await ctx.db.query("ubiCache").withIndex("by_computedAt").order("desc").take(1).then((r) => r[0] ?? null);
  },
});

export const putUbi = mutation({
  args: { value: v.number(), pairs: v.number(), computedAt: v.number() },
  handler: async (ctx, args) => {
    await ctx.db.insert("ubiCache", args);
    // best-effort prune of the oldest rows beyond retention
    const old = await ctx.db
      .query("ubiCache")
      .withIndex("by_computedAt")
      .order("asc")
      .take(3);
    for (const row of old) {
      if (row.computedAt < args.computedAt - RETAIN_MS) await ctx.db.delete(row._id);
    }
  },
});

/** Valid while the doc's bucket is the current one. */
export function ubiCacheValid(computedAt: number, now: number): boolean {
  return now - computedAt < BUCKET_MS;
}

/**
 * One call per engine tick: a cached UBI younger than 30 min is a hit;
 * otherwise recompute from the tracked universe's 15m closes and store.
 * Fails open (null) — the shadow tag simply doesn't fire without a reading.
 */
export async function getUbiCached(ctx: any, pairs: readonly string[]): Promise<UbiState | null> {
  const now = Date.now();
  const cached: any = await ctx.runQuery(api.ubiCache.getUbi, {}).catch(() => null);
  if (cached && ubiCacheValid(cached.computedAt, now)) {
    return { value: cached.value, pairs: cached.pairs, computedAt: cached.computedAt };
  }
  const series: { closeTimes: number[]; ema50: number[] }[] = [];
  await Promise.all(
    pairs.map(async (pair) => {
      try {
        const bars = await fetchKlines(pair, "15m", EMA_BARS);
        if (bars.length < 80) return;
        series.push({ closeTimes: bars.map((b: any) => b.closeTime), ema50: ema(bars.map((b: any) => b.close), 50) });
      } catch { /* pair excluded from this bucket's breadth */ }
    }),
  );
  const state = computeUbi(series, now, LOOKBACK);
  if (state) {
    void ctx
      .runMutation(api.ubiCache.putUbi, { value: state.value, pairs: state.pairs, computedAt: state.computedAt })
      .catch(() => {});
  }
  return state;
}
