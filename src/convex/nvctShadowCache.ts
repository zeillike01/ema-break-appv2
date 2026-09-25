/**
 * NVCT SHADOW CACHE (2026-09-25) — one CLOSED 4h NVCT tag per pair/bar/config.
 *
 * This is deliberately NOT an advisor gate. The six-month 4h sweep cleared
 * zero arms at the pre-committed promotion bar, so NVCT is only recorded on
 * paper/live decisions and entries. The cache keeps the extra exchange work
 * bounded: one 4h fetch per pair per 4h bar, shared by both books.
 *
 * `configKey` is part of the cache identity because a threshold or smoothing
 * change must not reuse a reading classified under different settings. The
 * stored signal is a label only; no entry code calls nvctBlocksSide().
 */

import { v } from "convex/values";
import { mutation, query } from "./_generated/server";
import { api } from "./_generated/api";
import { fetchKlines } from "../lib/mexc/mexcFetchers";
import { newestClosedBarOpen } from "./htfCache";
import {
  computeNvctSeries,
  nvctConfigKey,
  nvctLookback,
  type NvctConfig,
  type NvctSignal,
} from "../lib/nvct";

const NVCT_TF = "4h" as const;
const NVCT_TF_MS = 4 * 60 * 60 * 1000;
const NVCT_EXTRA_BARS = 20;

export type NvctShadowReading = {
  barOpenTime: number;
  signal: NvctSignal | undefined;
};

/** A cached reading is usable only for the newest closed 4h candle. */
export function nvctShadowCacheValid(barOpenTime: number, now: number): boolean {
  return barOpenTime >= newestClosedBarOpen(NVCT_TF_MS, now);
}

export const getNvctShadow = query({
  args: { pair: v.string(), configKey: v.string() },
  handler: async (ctx, args) => {
    return await ctx.db
      .query("nvctShadowCache")
      .withIndex("by_pair_config", (q) => q.eq("pair", args.pair).eq("configKey", args.configKey))
      .order("desc")
      .take(1)
      .then((rows: any[]) => rows[0] ?? null);
  },
});

export const putNvctShadow = mutation({
  args: {
    pair: v.string(),
    configKey: v.string(),
    barOpenTime: v.number(),
    signal: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    await ctx.db.insert("nvctShadowCache", { ...args, fetchedAt: Date.now() });
  },
});

/**
 * One call per entry engine: cached label or one closed-bar fetch + best-effort
 * store. A missing history, failed fetch, or write failure is NO READING — not
 * a zero, and never a reason to stop an entry.
 */
export async function getNvctShadowCached(
  ctx: any,
  pair: string,
  cfg: NvctConfig,
): Promise<NvctShadowReading | null> {
  const now = Date.now();
  const configKey = nvctConfigKey(cfg);
  const cached: any = await ctx
    .runQuery(api.nvctShadowCache.getNvctShadow, { pair, configKey })
    .catch(() => null);
  if (cached && nvctShadowCacheValid(cached.barOpenTime, now)) {
    return { barOpenTime: cached.barOpenTime, signal: cached.signal as NvctSignal | undefined };
  }

  try {
    const bars = (await fetchKlines(pair, NVCT_TF, nvctLookback(cfg) + NVCT_EXTRA_BARS))
      .filter((bar) => bar.closeTime <= now)
      .slice(-nvctLookback(cfg));
    const newest = bars[bars.length - 1];
    const warmup = Math.max(cfg.normPeriod, cfg.atrPeriod);
    if (!newest || bars.length <= warmup) return null;

    const output = computeNvctSeries(bars, cfg);
    const signal = output[output.length - 1]?.signal;
    const reading: NvctShadowReading = { barOpenTime: newest.openTime, signal };
    void ctx
      .runMutation(api.nvctShadowCache.putNvctShadow, {
        pair,
        configKey,
        barOpenTime: reading.barOpenTime,
        signal: reading.signal,
      })
      .catch(() => {});
    return reading;
  } catch {
    return null;
  }
}
