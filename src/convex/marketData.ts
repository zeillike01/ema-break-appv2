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
 * Runs every 2 min via cron. Results stored in `marketMetrics` table
 * for Layer 2 (strategyEngine.ts) to read.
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
  lastPrice: number;
  bestBid: number;
  bestAsk: number;
  spreadPct: number;
  bidDepth: number;
  askDepth: number;
  imbalance: number;
  buyVol5s: number;
  sellVol5s: number;
  flowBias: number;
  fundingRate: number;
  atrPct: number;
  candleRangePct: number;
  vol24h: number;
  fetchedAt: number;
  klineCount: number;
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

    return {
      pair: coin,
      lastPrice: ticker.last,
      bestBid: book.bestBid,
      bestAsk: book.bestAsk,
      spreadPct: book.spreadPct,
      bidDepth: book.bidDepth,
      askDepth: book.askDepth,
      imbalance: book.imbalance,
      buyVol5s: flow.buyVol,
      sellVol5s: flow.sellVol,
      flowBias: flow.bias,
      fundingRate: funding,
      atrPct: atrPctVal,
      candleRangePct: rangePct,
      vol24h: ticker.volume24,
      fetchedAt: Date.now(),
      klineCount: klines.length,
    };
  } catch {
    return null; // never block Layer 1 on a single pair failure
  }
}

// ── Queries ──

export const getMarketMetrics = query({
  args: { pair: v.string() },
  handler: async (ctx, args) => {
    return await ctx.db
      .query("marketMetrics")
      .withIndex("by_pair", (q) => q.eq("pair", args.pair))
      .first();
  },
});

export const getAllMarketMetrics = query({
  args: {},
  handler: async (ctx) => {
    return await ctx.db.query("marketMetrics").collect();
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

export const upsertMarketMetrics = mutation({
  args: {
    pair: v.string(),
    lastPrice: v.number(),
    bestBid: v.number(),
    bestAsk: v.number(),
    spreadPct: v.number(),
    bidDepth: v.number(),
    askDepth: v.number(),
    imbalance: v.number(),
    buyVol5s: v.number(),
    sellVol5s: v.number(),
    flowBias: v.number(),
    fundingRate: v.number(),
    atrPct: v.number(),
    candleRangePct: v.number(),
    vol24h: v.number(),
    fetchedAt: v.number(),
    klineCount: v.number(),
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

// ── Main Action: Layer 1 Tick ──

export const marketDataTick = action({
  args: {},
  handler: async (ctx): Promise<{ status: string; pairs: number; errors: number }> => {
    let successCount = 0;
    let errorCount = 0;

    // Process pairs in batches to respect MEXC rate limits
    for (let b = 0; b < LAYER1_PAIRS.length; b += BATCH_SIZE) {
      const batch = LAYER1_PAIRS.slice(b, b + BATCH_SIZE);

      const results = await Promise.all(
        batch.map(async (pair) => {
          try {
            const metrics = await computeMetricsForPair(pair);
            if (metrics) {
              await ctx.runMutation(api.marketData.upsertMarketMetrics, metrics);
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

    return {
      status: errorCount === LAYER1_PAIRS.length ? "all-failed" : "ok",
      pairs: successCount,
      errors: errorCount,
    };
  },
});
