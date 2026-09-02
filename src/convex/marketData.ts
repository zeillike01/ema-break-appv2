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
 * Runs every 30s via cron. Results stored in `marketMetrics` table
 * for Layer 2 (strategyEngine.ts) to read.
 *
 * MEXC calls per tick: ~5 (depth, trades, klines, ticker, funding)
 * Convex calls per tick: ~2 (1 upsert mutation + 1 query for staleness)
 */

import { v } from "convex/values";
import { action, mutation, query } from "./_generated/server";
import { api } from "./_generated/api";
import type { Kline } from "../lib/types";
import {
  computeBookMetrics,
  computeFlowMetrics,
  computeAtrPct,
  computeCandleRangePct,
} from "../lib/mexc/metrics";

// ── Constants ──

const MEXC_BASE = "https://contract.mexc.com";
const MEXC_V3_BASE = "https://api.mexc.com";

// Layer 1 scans ALL 29 pairs
const LAYER1_PAIRS = [
  "SOL", "ADA", "PEPE", "OP", "NEAR", "INJ", "FARTCOIN", "ARB",
  "JTO", "GRASS", "JASMY", "PYTH", "WIF", "PENDLE",
  "AVAX", "DOT", "ENA", "DOGE", "LINK", "SUI", "HYPE", "XRP",
  "FET", "FLOKI", "RENDER", "TIA", "APT", "SEI", "WLD",
];

// Batch size for MEXC API calls (avoid rate limits)
const BATCH_SIZE = 4;
const BATCH_DELAY_MS = 300;

// ── MEXC Fetchers ──

const IV_MAP: Record<string, string> = {
  "1m": "Min1", "5m": "Min5", "15m": "Min15", "30m": "Min30",
  "1h": "Min60", "4h": "Hour4", "1d": "Day1",
};

const IV_SEC: Record<string, number> = {
  "1m": 60, "5m": 300, "15m": 900, "30m": 1800,
  "1h": 3600, "4h": 14400, "1d": 86400,
};

async function fetchKlines(coin: string, interval: string, bars: number): Promise<Kline[]> {
  const iv = IV_MAP[interval];
  if (!iv) throw new Error(`Unsupported interval: ${interval}`);
  const step = IV_SEC[interval];
  const collected: Kline[] = [];
  let end = Math.floor(Date.now() / 1000);
  while (collected.length < bars) {
    const start = end - 999 * step;
    const res = await fetch(
      `${MEXC_BASE}/api/v1/contract/kline/${coin}_USDT?interval=${iv}&start=${start}&end=${end}`,
    );
    if (!res.ok) throw new Error(`MEXC kline HTTP ${res.status}`);
    const json = (await res.json()) as any;
    if (!json.success) throw new Error(`MEXC kline: ${json.message}`);
    const d = json.data as any;
    const n = d.time?.length ?? 0;
    if (n === 0) break;
    for (let i = 0; i < n; i++) {
      collected.push({
        openTime: d.time[i] * 1000,
        open: d.open[i], high: d.high[i], low: d.low[i],
        close: d.close[i], volume: d.vol[i],
        closeTime: d.time[i] * 1000 + step * 1000,
        quoteVolume: d.amount?.[i] ?? 0, trades: 0, isClosed: true,
      });
    }
    end = start - 1;
    if (n < 900) break;
  }
  collected.sort((a, b) => a.openTime - b.openTime);
  return collected.slice(-bars);
}

async function fetchDepth(coin: string): Promise<{ bids: { price: number; size: number }[]; asks: { price: number; size: number }[] }> {
  const res = await fetch(`${MEXC_BASE}/api/v1/contract/depth/${coin}_USDT?limit=20`);
  if (!res.ok) throw new Error(`Depth HTTP ${res.status}`);
  const json = (await res.json()) as any;
  if (!json.success) throw new Error(`Depth error: ${json.message}`);
  const bids = (json.data?.bids ?? []).map((l: any) => ({ price: l[0], size: l[1] }));
  const asks = (json.data?.asks ?? []).map((l: any) => ({ price: l[0], size: l[1] }));
  return { bids, asks };
}

async function fetchRecentTrades(coin: string): Promise<{ price: number; size: number; time: number; isBuyerMaker: boolean }[]> {
  // MEXC v3 spot API for recent trades
  const res = await fetch(`${MEXC_V3_BASE}/api/v3/trades?symbol=${coin}USDT&limit=500`);
  if (!res.ok) return [];
  const raw = (await res.json()) as any[];
  return raw.map((t: any) => ({
    price: parseFloat(t.price),
    size: parseFloat(t.qty),
    time: t.time,
    isBuyerMaker: t.isBuyerMaker,
  }));
}

async function fetchTicker(coin: string): Promise<{ last: number; volume24: number }> {
  const res = await fetch(`${MEXC_BASE}/api/v1/contract/ticker?symbol=${coin}_USDT`);
  if (!res.ok) return { last: 0, volume24: 0 };
  const json = (await res.json()) as any;
  return {
    last: Number(json?.data?.lastPrice ?? 0),
    volume24: Number(json?.data?.amount24 ?? 0),
  };
}

async function fetchFundingRate(coin: string): Promise<number> {
  try {
    const res = await fetch(`${MEXC_V3_BASE}/api/v3/funding/fundingRate?symbol=${coin}USDT`);
    if (!res.ok) return 0;
    const raw = (await res.json()) as any;
    const rates = Array.isArray(raw) ? raw : [raw];
    return rates.length > 0 ? parseFloat(rates[0].fundingRate || "0") : 0;
  } catch {
    return 0;
  }
}

async function fetchContractSize(coin: string): Promise<number> {
  try {
    const res = await fetch(`${MEXC_BASE}/api/v1/contract/detail?symbol=${coin}_USDT`);
    if (!res.ok) return 1;
    const json = (await res.json()) as any;
    return Number(json?.data?.contSize ?? 1);
  } catch {
    return 1;
  }
}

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
