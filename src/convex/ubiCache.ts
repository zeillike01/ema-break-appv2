/**
 * UBI + LOCKSTEP CACHE (2026-09-23/24) — shared universe shadow readings.
 *
 * Two record-only drawdown indicators, ONE cache pass:
 *   - UBI  (src/lib/h4-shadow.ts): the universe's DIRECTION — share of
 *     tracked pairs whose 15m EMA50 rose over the last 4h minus the falling
 *     share.
 *   - LSI  (src/lib/lockstep.ts, 2026-09-24): the universe's STRUCTURE —
 *     mean pairwise 15m-return correlation over the last 4h. The drawdown
 *     axis UBI cannot see: lockstep markets turn the book's concurrent
 *     positions into one clustered bet.
 *
 * Both need EVERY tracked pair's 15m closes — a cross-section no single
 * pair's scan should pay for. Pattern: one `ubiCache` doc per 30-min bucket
 * (both metrics move slowly on a 4h scale), computed once per bucket from a
 * single 15m fetch per pair and read by both books for free until it
 * expires. Cost ceiling: ~48 recomputes/day × ~32 pairs = ~1,536 15m
 * fetches/day worst case (UNCHANGED by LSI — the same bars feed both).
 * Both fail open (null) — a missing reading just means the shadow tag
 * doesn't fire; nothing gates on either number (DD_REDUCTION_JOURNAL).
 */

import { v } from "convex/values";
import { mutation, query } from "./_generated/server";
import { api } from "./_generated/api";
import { fetchKlines } from "../lib/mexc/mexcFetchers";
import { ema } from "../lib/layer2-signal";
import { computeUbi, type UbiState } from "../lib/h4-shadow";
import { computeLockstep, type LockstepState, LSI_3H_WIN_BARS } from "../lib/lockstep";

const BUCKET_MS = 30 * 60_000; // recompute at most every 30 min
const RETAIN_MS = 8 * 24 * 3_600_000; // 8 days of docs (48/day × 8 = ~384 rows max)
const EMA_BARS = 160; // 60 for stability + 16 lookback + margin
const LOOKBACK = 16; // 4h of 15m bars
const LSI_WIN_BARS = 16; // same 4h window — one causal horizon for both readings
const LSI_3H_CACHE_BARS = LSI_3H_WIN_BARS; // candidate 3h lookback, same cache pass

export const getUbi = query({
  args: {},
  handler: async (ctx) => {
    return await ctx.db.query("ubiCache").withIndex("by_computedAt").order("desc").take(1).then((r) => r[0] ?? null);
  },
});

export const putUbi = mutation({
  // Both readings optional (2026-09-24): a bucket can carry either alone —
  // e.g. UBI needs ≥1 pair with 60 bars of EMA history, LSI needs ≥2 pairs
  // with a 16-bar window; a fresh universe can satisfy neither or just one.
  args: {
    value: v.optional(v.number()), // UBI in [-1, +1]
    pairs: v.optional(v.number()),
    lockstep: v.optional(v.number()), // 4h LSI in [-1, +1]
    lockstepPairs: v.optional(v.number()),
    lockstep3h: v.optional(v.number()), // candidate 3h LSI in [-1, +1]
    lockstep3hPairs: v.optional(v.number()),
    computedAt: v.number(),
  },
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

/** Both shared readings from one cache doc. Either side may be null (fail-open). */
export type UniverseShadow = { ubi: UbiState | null; lsi: LockstepState | null; lsi3h: LockstepState | null };

/**
 * The TICK'S ONE CALL (2026-09-24): `getUniverseShadowCached` returns the two
 * readings side by side, but the engines' tick loops thread ONE value through
 * their per-pair scan, so this wrapper hands back the UBI reading with the LSI
 * half ATTACHED to it. `universeLsi()` (src/lib/lockstep.ts) reads that half
 * back at the decision site. Both halves stay record-only shadow data —
 * nothing gates on either.
 *
 * Fail-open edge, stated plainly: with no UBI reading for the bucket there is
 * nothing to attach LSI to, so this returns null and that bucket's LSI tags are
 * skipped. That needs ≥2 pairs with a 16-bar window and NO pair with 60 bars of
 * EMA history — a universe-thin bucket, not a normal one (a mature universe
 * yields both readings or neither).
 */
export type UniverseShadowTick = UbiState & { lsi: LockstepState | null; lsi3h: LockstepState | null };

export async function getUbiCached(
  ctx: any,
  pairs: readonly string[],
): Promise<UniverseShadowTick | null> {
  const { ubi, lsi, lsi3h } = await getUniverseShadowCached(ctx, pairs);
  return ubi ? { ...ubi, lsi, lsi3h } : null;
}

/**
 * One call per engine tick: a cached bucket younger than 30 min is a hit;
 * otherwise recompute BOTH indicators from the tracked universe's 15m
 * closes — one fetch per pair, shared — and store. This is the full return
 * (both readings); the tick's single-argument shape lives in `getUbiCached`
 * above, which attaches LSI to the UBI object. Retention is unchanged.
 */
export async function getUniverseShadowCached(ctx: any, pairs: readonly string[]): Promise<UniverseShadow> {
  const now = Date.now();
  const cached: any = await ctx.runQuery(api.ubiCache.getUbi, {}).catch(() => null);
  if (cached && ubiCacheValid(cached.computedAt, now)) {
    return {
      ubi:
        cached.value != null
          ? { value: cached.value, pairs: cached.pairs, computedAt: cached.computedAt }
          : null,
      // Pre-2026-09-24 docs carry UBI only — LSI reads null until the next
      // recompute, which is exactly the fail-open contract.
      lsi:
        cached.lockstep != null
          ? { value: cached.lockstep, pairs: cached.lockstepPairs ?? 0, computedAt: cached.computedAt }
          : null,
      lsi3h:
        cached.lockstep3h != null
          ? { value: cached.lockstep3h, pairs: cached.lockstep3hPairs ?? 0, computedAt: cached.computedAt }
          : null,
    };
  }
  // ONE 15m fetch per pair feeds BOTH indicators (the marginal cost of LSI
  // is the two derived series below, not a second pass over the universe).
  const ubiSeries: { closeTimes: number[]; ema50: number[] }[] = [];
  const lsiSeries: { closeTimes: number[]; closes: number[] }[] = [];
  await Promise.all(
    pairs.map(async (pair) => {
      try {
        const bars = await fetchKlines(pair, "15m", EMA_BARS);
        if (bars.length < 80) return;
        const closeTimes = bars.map((b: any) => b.closeTime);
        const closes = bars.map((b: any) => b.close);
        ubiSeries.push({ closeTimes, ema50: ema(closes, 50) });
        lsiSeries.push({ closeTimes, closes });
      } catch { /* pair excluded from this bucket's readings */ }
    }),
  );
  const ubi = computeUbi(ubiSeries, now, LOOKBACK);
  const lsi = computeLockstep(lsiSeries, now, LSI_WIN_BARS);
  const lsi3h = computeLockstep(lsiSeries, now, LSI_3H_CACHE_BARS);
  if (ubi || lsi || lsi3h) {
    void ctx
      .runMutation(api.ubiCache.putUbi, {
        ...(ubi ? { value: ubi.value, pairs: ubi.pairs } : {}),
        ...(lsi ? { lockstep: lsi.value, lockstepPairs: lsi.pairs } : {}),
        ...(lsi3h ? { lockstep3h: lsi3h.value, lockstep3hPairs: lsi3h.pairs } : {}),
        computedAt: now,
      })
      .catch(() => {});
  }
  return { ubi, lsi, lsi3h };
}
