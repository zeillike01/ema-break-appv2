/**
 * EMA DAILY CONTEXT — the one context reading the candidate log cannot get
 * from a single tick: each pair's ATR percentile over the trailing 30 days.
 *
 * WHY A CACHE. The 15-day/400-bar kline fetch a tick makes covers ~4.2 days;
 * the 30-day percentile needs 30. Reading `layer1Ticks` (one batched doc per
 * 15m tick, all pairs) for 30 days per tick would be ~2,880 documents per
 * pair. Instead this daily job reads ONE day of tick docs (≤96 docs, each
 * carrying every pair), records the day's median 1m ATR% per pair, and the
 * candidate log reads one small singleton doc per tick.
 *
 * RECORD-ONLY. Nothing here gates, scores or sizes anything. The percentile
 * is percentile-rank of the newest daily reading inside the trailing window:
 * 100 × (# days at-or-below the reading) / (# days observed). `days` says how
 * much history stands behind it — a fresh deployment reports 1..29 before the
 * first full window, and the log carries that count so no reader over-reads a
 * thin percentile.
 *
 * COST. One cron fire per day, ≤96 doc reads + ≤30 small reads + 2 writes.
 * Zero MEXC calls.
 */
import { internalMutation, internalQuery } from "./_generated/server";
import { v } from "convex/values";

export const CONTEXT_WINDOW_DAYS = 30;
const RETAIN_DAYS = 45;

export function dayKeyOf(ms: number): string {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}

/** Median of a numeric list (0 when empty). */
export function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/** Percentile rank (0..100) of `value` within `series` (inclusive). */
export function percentileRank(value: number, series: readonly number[]): number {
  const usable = series.filter((x) => Number.isFinite(x) && x > 0);
  if (usable.length === 0 || !Number.isFinite(value)) return 0;
  let below = 0;
  for (const x of usable) if (x <= value) below++;
  return +((below / usable.length) * 100).toFixed(1);
}

/** UTC start-of-day for a timestamp. */
export function utcDayStart(ms: number): number {
  const d = new Date(ms);
  d.setUTCHours(0, 0, 0, 0);
  return d.getTime();
}

/**
 * Compute one day's per-pair median 1m ATR% from the layer1Ticks series and
 * refresh the 30-day percentile cache. Idempotent: re-running for the same
 * day replaces that day's row and recomputes the cache.
 */
export const rollupDailyContext = internalMutation({
  args: { dayStart: v.optional(v.number()), now: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const now = args.now ?? Date.now();
    const yesterdayStart = args.dayStart ?? utcDayStart(now) - 24 * 60 * 60_000;
    const dayEnd = yesterdayStart + 24 * 60 * 60_000;
    const dayKey = dayKeyOf(yesterdayStart);

    // One range read over the day's batched tick docs (each carries all pairs).
    const ticks = await ctx.db
      .query("layer1Ticks")
      .withIndex("by_timestamp", (q) => q.gte("timestamp", yesterdayStart).lt("timestamp", dayEnd))
      .take(200);

    const perPair: Record<string, number[]> = {};
    for (const t of ticks) {
      for (const [pair, m] of Object.entries(t.metrics as Record<string, any>)) {
        const atr = m?.atrPct;
        if (typeof atr === "number" && Number.isFinite(atr) && atr > 0) {
          (perPair[pair] ??= []).push(atr);
        }
      }
    }
    const medians: Record<string, number> = {};
    for (const [pair, xs] of Object.entries(perPair)) medians[pair] = +median(xs).toFixed(5);

    const existing = await ctx.db
      .query("emaContextDaily")
      .withIndex("by_day", (q) => q.eq("dayKey", dayKey))
      .first();
    const doc = { dayKey, dayStart: yesterdayStart, computedAt: now, ticks: ticks.length, atr: medians };
    if (existing) await ctx.db.replace(existing._id, doc);
    else await ctx.db.insert("emaContextDaily", doc);

    // Rebuild the trailing-window percentile cache from the daily rows.
    const daily = await ctx.db
      .query("emaContextDaily")
      .withIndex("by_day", (q) => q.gte("dayKey", dayKeyOf(yesterdayStart - CONTEXT_WINDOW_DAYS * 24 * 60 * 60_000)).lte("dayKey", dayKey))
      .order("asc")
      .take(CONTEXT_WINDOW_DAYS + 5);

    const series: Record<string, number[]> = {};
    for (const d of daily) {
      for (const [pair, v] of Object.entries((d.atr ?? {}) as Record<string, number>)) {
        if (typeof v === "number" && v > 0) (series[pair] ??= []).push(v);
      }
    }
    const atrPctile30d: Record<string, number> = {};
    const atrValue: Record<string, number> = {};
    let days = 0;
    for (const [pair, xs] of Object.entries(series)) {
      if (xs.length === 0) continue;
      const latest = xs[xs.length - 1]!;
      atrPctile30d[pair] = percentileRank(latest, xs);
      atrValue[pair] = latest;
      days = Math.max(days, xs.length);
    }

    const cache = await ctx.db.query("emaContextCache").order("desc").take(1);
    const cacheDoc = {
      dayKey,
      generatedAt: now,
      days,
      atrPctile30d,
      atrValue,
    };
    if (cache[0]) await ctx.db.replace(cache[0]._id, cacheDoc);
    else await ctx.db.insert("emaContextCache", cacheDoc);

    // Bound the daily rows (45-day retention ≈ 45 small docs).
    const cutoff = dayKeyOf(now - RETAIN_DAYS * 24 * 60 * 60_000);
    const old = await ctx.db
      .query("emaContextDaily")
      .withIndex("by_day", (q) => q.lt("dayKey", cutoff))
      .take(20);
    for (const d of old) await ctx.db.delete(d._id);

    return { dayKey, ticks: ticks.length, pairs: Object.keys(medians).length, days };
  },
});

/** Newest context cache (≤1 doc; null before the first daily rollup). */
export const getContext = internalQuery({
  args: {},
  handler: async (ctx) => {
    const rows = await ctx.db.query("emaContextCache").order("desc").take(1);
    return rows[0] ?? null;
  },
});
