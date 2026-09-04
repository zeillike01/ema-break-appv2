/**
 * LAYER 1 — Market Data Engine
 *
 * Fetches live MEXC data and computes fast-moving metrics:
 *   - Order Book Imbalance (20-level depth)
 *   - Trade Flow Bias (5s aggressive buy/sell)
 *   - Spread quality
 *   - ATR(14) volatility
 *   - Candle range
 *   - Funding rate
 *   - 24h volume
 *
 * Runs every 5 min via cron. Results are stored as ONE `layer1Ticks` doc
 * per tick (all pairs in a single write — the 20-per-pair marketMetrics
 * upserts were the biggest function-call line on the free-tier meter).
 * Layer 2 (strategyEngine.ts) reads the newest layer1Ticks doc.
 *
 * Uses shared fetchers from src/lib/mexc/mexcFetchers.ts.
 */

import { v } from "convex/values";
import { action, mutation, query } from "./_generated/server";
import { api } from "./_generated/api";
import {
  fetchDepth,
  fetchRecentTrades,
  fetchKlines,
  fetchTicker,
  fetchFundingRate,
  fetchContractSize,
} from "../lib/mexc/mexcFetchers";
import {
  computeBookMetrics,
  computeFlowMetrics,
  computeAtrPct,
  computeCandleRangePct,
} from "../lib/mexc/metrics";

// Layer 1 scans 20 pairs (trimmed from 29 on 2026-09-03 — I/O + pair review).
// Removed: ARB, ENA (blocklisted — entries banned, scanning was pure I/O cost),
// PEPE, NEAR, FET, FLOKI (0-for-3 closed), OP (-1.39R/6, PF 0.66),
// GRASS (-0.69R/3), FARTCOIN (breakeven). Kept every positive-R pair from the
// Sep 2-3 closed-trade review. The blocklist config still works for any pair
// you want displayed-but-untradeable; these are gone from the universe.
const LAYER1_PAIRS = [
  "SOL", "ADA", "INJ", "JTO", "JASMY", "PYTH", "WIF", "PENDLE",
  "AVAX", "DOT", "DOGE", "LINK", "SUI", "HYPE", "XRP",
  "RENDER", "TIA", "APT", "SEI", "WLD",
];

// Batch size for MEXC API calls (avoid rate limits)
const BATCH_SIZE = 4;
const BATCH_DELAY_MS = 300;

// ── Compute Metrics for One Pair ──

async function computeMetricsForPair(coin: string): Promise<{
  pair: string;
  spreadPct: number;
  imbalance: number;
  flowBias: number;
  fundingRate: number;
  atrPct: number;
  candleRangePct: number;
  vol24h: number;
  fetchedAt: number;
} | null> {
  try {
    const [depth, trades, klines, ticker, funding, contractSize] = await Promise.all([
      fetchDepth(coin),
      fetchRecentTrades(coin),
      fetchKlines(coin, "1m", 100),
      fetchTicker(coin),
      fetchFundingRate(coin),
      fetchContractSize(coin),
    ]);

    const book = computeBookMetrics(depth.bids, depth.asks, contractSize);
    const flow = computeFlowMetrics(trades);
    const atrPctVal = computeAtrPct(klines, 14);
    const lastCandle = klines[klines.length - 1];
    const rangePct = lastCandle ? computeCandleRangePct(lastCandle) : 0;

    // Persist only what the strategy engine actually reads. The intermediate
    // fields (bestBid/ask, depths, 5s buy/sell, lastPrice, klineCount) are
    // still computed in-memory to derive spread/imbalance/flowBias, but
    // storing them just bloated every doc read+write by ~25% for zero use.
    return {
      pair: coin,
      spreadPct: book.spreadPct,
      imbalance: book.imbalance,
      flowBias: flow.bias,
      fundingRate: funding,
      atrPct: atrPctVal,
      candleRangePct: rangePct,
      vol24h: ticker.volume24,
      fetchedAt: Date.now(),
    };
  } catch {
    return null; // never block Layer 1 on a single pair failure
  }
}

// ── Queries ──
// Layer 1 single source of truth is the NEWEST layer1Ticks doc (one write per
// tick, all pairs). The old per-pair marketMetrics table is legacy — the cron
// no longer writes there; rows are drained by cleanup:pruneMarketMetrics.

export const getLatestLayer1Tick = query({
  args: {},
  handler: async (ctx) => {
    return await ctx.db
      .query("layer1Ticks")
      .withIndex("by_timestamp")
      .order("desc")
      .first();
  },
});

export const getMarketMetrics = query({
  args: { pair: v.string() },
  handler: async (ctx, args) => {
    const tick = await ctx.db
      .query("layer1Ticks")
      .withIndex("by_timestamp")
      .order("desc")
      .first();
    const m = tick?.metrics?.[args.pair];
    if (m) return { pair: args.pair, ...m, fetchedAt: tick.timestamp };
    return null;
  },
});

export const getAllMarketMetrics = query({
  args: {},
  handler: async (ctx) => {
    const tick = await ctx.db
      .query("layer1Ticks")
      .withIndex("by_timestamp")
      .order("desc")
      .first();
    if (!tick) return [];
    return Object.entries(tick.metrics).map(([pair, m]) => ({
      pair,
      ...m,
      fetchedAt: tick.timestamp,
    }));
  },
});

export const getStaleMetrics = query({
  args: { maxAgeMs: v.number() },
  handler: async (ctx, args) => {
    const cutoff = Date.now() - args.maxAgeMs;
    const all = await ctx.db.query("marketMetrics").collect();
    return all.filter((m) => m.fetchedAt < cutoff);
  },
});

// ── Mutations ──

/**
 * Legacy (2026-09): one row per pair, called 20× per tick — the big
 * function-call line. Kept for manual/backfill tooling; the cron no longer
 * calls it. The batched path is recordLayer1Tick below.
 */
export const upsertMarketMetrics = mutation({
  args: {
    pair: v.string(),
    spreadPct: v.number(),
    imbalance: v.number(),
    flowBias: v.number(),
    fundingRate: v.number(),
    atrPct: v.number(),
    candleRangePct: v.number(),
    vol24h: v.number(),
    fetchedAt: v.number(),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("marketMetrics")
      .withIndex("by_pair", (q) => q.eq("pair", args.pair))
      .first();
    if (existing) {
      await ctx.db.patch(existing._id, args);
    } else {
      await ctx.db.insert("marketMetrics", args);
    }
  },
});

/**
 * Layer 1 batched write (2026-09): all pairs' metrics in ONE doc per tick.
 * The strategy engine reads the newest doc, so this single insert replaces
 * the old 20-upsert loop (~5.7k writes/day → 288 writes/day).
 */
export const recordLayer1Tick = mutation({
  args: {
    timestamp: v.number(),
    metrics: v.record(
      v.string(),
      v.object({
        spreadPct: v.number(),
        imbalance: v.number(),
        flowBias: v.number(),
        fundingRate: v.number(),
        atrPct: v.number(),
        candleRangePct: v.number(),
        vol24h: v.number(),
      }),
    ),
  },
  handler: async (ctx, args) => {
    await ctx.db.insert("layer1Ticks", args);
  },
});

// ── Main Action: Layer 1 Tick ──

export const marketDataTick = action({
  args: {},
  handler: async (ctx): Promise<{ status: string; pairs: number; errors: number }> => {
    let successCount = 0;
    let errorCount = 0;

    // I/O optimization (2026-09): ONE layer1Ticks doc per 5-min tick instead
    // of 20 per-pair marketMetrics upserts. The MEXC network fetches are still
    // batched exactly the same — only the DB writes collapse from 20
    // mutations to 1, which is what the free-tier function-call meter was
    // burning through (~5.7k writes/day → 288 writes/day). No behavior change:
    // readers (strategyEngine) consume the newest tick, same fields.
    const metricsMap: Record<
      string,
      {
        spreadPct: number;
        imbalance: number;
        flowBias: number;
        fundingRate: number;
        atrPct: number;
        candleRangePct: number;
        vol24h: number;
      }
    > = {};

    // Process pairs in batches to respect MEXC rate limits
    for (let b = 0; b < LAYER1_PAIRS.length; b += BATCH_SIZE) {
      const batch = LAYER1_PAIRS.slice(b, b + BATCH_SIZE);

      const results = await Promise.all(
        batch.map(async (pair) => {
          try {
            const metrics = await computeMetricsForPair(pair);
            if (metrics) {
              metricsMap[metrics.pair] = {
                spreadPct: metrics.spreadPct,
                imbalance: metrics.imbalance,
                flowBias: metrics.flowBias,
                fundingRate: metrics.fundingRate,
                atrPct: metrics.atrPct,
                candleRangePct: metrics.candleRangePct,
                vol24h: metrics.vol24h,
              };
              return { ok: true };
            }
            return { ok: false };
          } catch {
            return { ok: false };
          }
        }),
      );

      for (const r of results) {
        if (r.ok) successCount++;
        else errorCount++;
      }

      // Delay between batches
      if (b + BATCH_SIZE < LAYER1_PAIRS.length) {
        await new Promise((r) => setTimeout(r, BATCH_DELAY_MS));
      }
    }

    // Single batched write for the whole tick (skip if every pair failed).
    if (Object.keys(metricsMap).length > 0) {
      await ctx.runMutation(api.marketData.recordLayer1Tick, {
        timestamp: Date.now(),
        metrics: metricsMap,
      });
    }

    return {
      status: errorCount === LAYER1_PAIRS.length ? "all-failed" : "ok",
      pairs: successCount,
      errors: errorCount,
    };
  },
});
