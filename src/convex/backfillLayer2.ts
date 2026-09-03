/**
 * LAYER 2 — Historical Excursion Backfill
 *
 * `resolveLayer2Exits` (strategyEngine.ts) started recording TRUE bar-based
 * MFE/MAE + timeToMfe/timeToMae at close on 2026-09-03. Trades closed before
 * that only have snapshot excursions (and 0/115 have timeToMfe/timeToMae), so
 * the analytics mistake taxonomy (03-mistake-taxonomy.ts) can't distinguish
 * BAD_ENTRY (MAE hit within 3 bars of entry) from REVERSAL — every loser with
 * low MFE degrades to NORMAL_LOSS.
 *
 * This action backfills closed layer2 trades: it re-fetches the 15m klines
 * covering each trade's entry→exit window and computes the same bar-based
 * excursions the live exit path records, then patches the trade.
 *
 * Safe to re-run: only trades missing timeToMfe/timeToMae are touched.
 */

import { v } from "convex/values";
import { action, mutation } from "./_generated/server";
import { api } from "./_generated/api";
import type { Kline } from "../lib/types";
import { fetchKlines } from "../lib/mexc/mexcFetchers";

const BAR_MS = 900_000; // 15m
const MAX_BARS = 5000; // ~52 days of 15m bars — way beyond any trade window

/** Patch excursion fields on a single trade (kept separate so the action can write). */
export const patchExcursions = mutation({
  args: {
    tradeId: v.id("paperTrades"),
    mfeR: v.optional(v.number()),
    maeR: v.optional(v.number()),
    timeToMfe: v.optional(v.number()),
    timeToMae: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const updates: Record<string, number> = {};
    if (args.mfeR != null) updates.mfeR = args.mfeR;
    if (args.maeR != null) updates.maeR = args.maeR;
    if (args.timeToMfe != null) updates.timeToMfe = args.timeToMfe;
    if (args.timeToMae != null) updates.timeToMae = args.timeToMae;
    if (Object.keys(updates).length > 0) {
      await ctx.db.patch(args.tradeId, updates);
    }
  },
});

export const backfillLayer2Excursions = action({
  args: {
    limit: v.optional(v.number()),
    // Re-process every closed layer2 trade, even ones already patched.
    force: v.optional(v.boolean()),
  },
  handler: async (
    ctx,
    args,
  ): Promise<{
    found: number;
    patched: number;
    skipped: number;
    fetchFailed: number;
    errors: string[];
  }> => {
    const all = (await ctx.runQuery(
      api.paperTrading.getAllTradesRaw,
      {},
    )) as any[];

    const targets = all.filter(
      (t: any) =>
        t.book === "layer2" &&
        t.status === "closed" &&
        (args.force || t.timeToMfe == null || t.timeToMae == null) &&
        typeof t.entryTime === "number" &&
        typeof t.exitTime === "number" &&
        t.exitTime > t.entryTime &&
        typeof t.entryPrice === "number" &&
        typeof t.slPrice === "number" &&
        t.slPrice > 0 &&
        typeof t.exitPrice === "number" &&
        t.exitPrice > 0,
    );

    const slice = args.limit ? targets.slice(0, args.limit) : targets;

    let patched = 0;
    let skipped = 0;
    let fetchFailed = 0;
    const errors: string[] = [];

    for (const t of slice) {
      const isLong = t.type === "LONG";
      const risk = Math.abs(t.entryPrice - t.slPrice);
      if (risk <= 0) {
        skipped++;
        continue;
      }

      // fetchKlines anchors at NOW — fetch enough bars to reach back to the
      // entry window (covering the whole entry→exit span), not just the span.
      const barsNeeded = Math.min(
        MAX_BARS,
        Math.ceil((Date.now() - t.entryTime) / BAR_MS) + 5,
      );

      let k15: Kline[];
      try {
        k15 = await fetchKlines(t.coin, "15m", Math.max(20, barsNeeded));
      } catch (e: any) {
        fetchFailed++;
        errors.push(`${t.coin}:${t._id}: fetch failed (${e?.message ?? e})`);
        continue;
      }

      // Mirror resolveLayer2Exits: first bar whose closeTime is after entry,
      // stop at the first bar that opens after exit.
      //
      // IMPORTANT: the bar containing exitTime is the EXIT bar — it completed
      // after the trade exited, so its full high/low include post-exit wicks
      // that never affected the trade. Clamp it to the open→exitPrice segment
      // (the live exit path doesn't need this: it reads the forming bar at the
      // moment of exit, before any post-exit movement exists).
      let mfeR = 0;
      let maeR = 0;
      let timeToMfe: number | undefined;
      let timeToMae: number | undefined;
      let barIdx = 0;
      for (const bar of k15) {
        if (bar.closeTime <= t.entryTime) continue;
        if (bar.openTime > t.exitTime) break;
        const isExitBar = bar.closeTime > t.exitTime;
        const high = isExitBar
          ? Math.max(bar.open, t.exitPrice)
          : bar.high;
        const low = isExitBar
          ? Math.min(bar.open, t.exitPrice)
          : bar.low;
        const fav = isLong
          ? (high - t.entryPrice) / risk
          : (t.entryPrice - low) / risk;
        const adv = isLong
          ? (t.entryPrice - low) / risk
          : (high - t.entryPrice) / risk;
        if (fav > mfeR) {
          mfeR = fav;
          timeToMfe = barIdx;
        }
        if (adv > maeR) {
          maeR = adv;
          timeToMae = barIdx;
        }
        barIdx++;
      }

      mfeR = Math.max(0, mfeR);
      maeR = Math.max(0, maeR);

      if (barIdx === 0) {
        skipped++;
        errors.push(`${t.coin}:${t._id}: no closed bars in entry→exit window`);
        continue;
      }

      await ctx.runMutation(api.backfillLayer2.patchExcursions, {
        tradeId: t._id,
        mfeR: +mfeR.toFixed(4),
        maeR: +maeR.toFixed(4),
        timeToMfe,
        timeToMae,
      });
      patched++;
    }

    return { found: targets.length, patched, skipped, fetchFailed, errors };
  },
});