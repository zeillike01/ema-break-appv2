"use node";

/**
 * TAKER-DEAL ACCUMULATOR — poll ACTIONS (Node runtime).
 *
 * Polls MEXC's deals endpoint (which carries the taker side per trade, unlike
 * klines) and folds the rows into per-bar buy/sell buckets stored per coin.
 * The net-volume module (src/lib/short-entry/net-volume.ts) reads these via
 * `shortTakerVolumeStore.getSplits`, preferring a VALIDATED taker split
 * (source a, quality high) and falling back to the close-location split when
 * a bar's bucket totals disagree with its kline volume — i.e. when a poll
 * was missed.
 *
 * WHY `"use node"` (2026-10-16): MEXC's WAF blocks the default Convex
 * runtime's fetch fingerprint — contract.mexc.com returns 403 HTML to every
 * default-runtime fetch (deals, depth, klines, ticker) while the Node
 * runtime's undici fetch gets clean JSON from the same deployment. Headers
 * (User-Agent, Accept) do not change the verdict, so it is a TLS/HTTP
 * fingerprint rule, not IP or header based. Node modules may only define
 * actions, so the ingest mutation and getSplits query live in
 * shortTakerVolumeStore.ts (default runtime — DB-only, no outbound fetch).
 *
 * Poll cadence and completeness rationale are documented in
 * src/lib/short-entry/deals-accumulator.ts (deal v sums to kline vol exactly
 * on a fully covered bar, so the comparison is an honest completeness check).
 */
import { v } from "convex/values";
import { internalAction } from "./_generated/server";
import { internal } from "./_generated/api";
import { fetchDeals } from "../lib/mexc/mexcFetchers";
import { LAYER1_PAIRS } from "../lib/tracked-pairs";
import type { Deal } from "../lib/short-entry/deals-accumulator";

/**
 * Fetch MEXC deals for one coin and fold them into its stored accumulator.
 * Uses `fetchDeals`, which preserves the exchange deal id — the accumulator's
 * dedupe depends on it to avoid double-counting overlapping polls.
 */
export const pollOne = internalAction({
  args: { coin: v.string() },
  handler: async (ctx, args) => {
    const deals: Deal[] = await fetchDeals(args.coin);
    await ctx.runMutation(internal.shortTakerVolumeStore.ingest, {
      coin: args.coin,
      deals,
    });
    return { coin: args.coin, fetched: deals.length };
  },
});

/**
 * Cron entry: poll every tracked pair. GATED BY `SHORT_TAKER_POLL = "1"`.
 *
 * The consumer now EXISTS (convex/shortEntry.ts reads the splits on every 4H
 * close), so the gate is no longer about unused data — it is about quota. 31
 * pairs × 288 fires/day ≈ 8.9K requests/day ≈ 267K/month, about as much as the
 * whole 15-min L1 grid. Off, the engine still works: validatedSplit sees the
 * missing buckets and demotes those bars to the 15m close-location split
 * (nv_quality medium) rather than trusting them. Turn it on when the extra
 * nv_quality is worth the requests.
 *
 * Pairs are polled sequentially with no parallel fan-out: 31 requests per
 * fire, and a slow pair only delays its own fold. A failed fetch is skipped
 * (the accumulator's kline-volume check catches the resulting gap at read
 * time), so one bad pair cannot fail the whole run.
 */
export const pollAll = internalAction({
  args: {},
  handler: async (ctx) => {
    // Beat FIRST (see src/lib/heartbeat.ts): the stamp means the CRON fired,
    // and a gated-off run is still a cron that fired on time. Swallowed —
    // observability must never break a tick.
    await ctx
      .runMutation(internal.heartbeat.record, { job: "short-taker-volume" })
      .catch(() => {});
    if (process.env.SHORT_TAKER_POLL !== "1") {
      return { polled: 0, skipped: "SHORT_TAKER_POLL != 1" };
    }
    let polled = 0;
    const errors: string[] = [];
    for (const coin of LAYER1_PAIRS) {
      try {
        await ctx.runAction(internal.shortTakerVolume.pollOne, { coin });
        polled++;
      } catch (e) {
        errors.push(`${coin}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return { polled, errors: errors.slice(0, 5) };
  },
});
