/**
 * LAYER 2 — Strategy Engine
 *
 * Reads pre-computed metrics from `marketMetrics` table (Layer 1)
 * and combines with EMA momentum logic to generate trade signals.
 *
 * Signal Pipeline:
 *   1. Read Layer 1 metrics (book imbalance, flow bias, spread, ATR)
 *   2. Fetch 1m klines for EMA 8/21 computation
 *   3. Compute LONG/SHORT scores
 *   4. Apply quality filters (min score, spread blocker, ATR spike)
 *   5. Qualify signal and return entry details
 *
 * Runs every 15 minutes via cron (bar-aligned).
 * Only acts on closed candles.
 *
 * MEXC calls per tick: ~2 (1m klines for EMA + ticker for current price)
 * Convex calls per tick: ~3 (query marketMetrics + query account + insert trade)
 */

import { v } from "convex/values";
import { action, mutation, query } from "./_generated/server";
import { api } from "./_generated/api";
import type { Kline } from "../lib/types";
import { ema } from "../lib/mexc/metrics";

// ── Constants ──

const MEXC_BASE = "https://contract.mexc.com";
const START_SCORE = 50;
const MIN_SCORE = 64;
const MIN_GAP = 6;
const LEVERAGE = 50;
const RISK_PCT = 0.025;
const FEE_RATE = 0.0006; // 0.06% taker fee
const STALE_METRICS_MAX_AGE_MS = 5 * 60_000; // metrics older than 5min = stale

// ── MEXC Fetchers ──

const IV_MAP: Record<string, string> = {
  "1m": "Min1", "5m": "Min5", "15m": "Min15", "4h": "Hour4",
};
const IV_SEC: Record<string, number> = {
  "1m": 60, "5m": 300, "15m": 900, "4h": 14400,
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
        openTime: d.time[i] * 1000, open: d.open[i], high: d.high[i],
        low: d.low[i], close: d.close[i], volume: d.vol[i],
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

async function fetchTickerPrice(coin: string): Promise<number> {
  const res = await fetch(`${MEXC_BASE}/api/v1/contract/ticker?symbol=${coin}_USDT`);
  if (!res.ok) return 0;
  const json = (await res.json()) as any;
  return Number(json?.data?.lastPrice ?? 0);
}

// ── Scoring Engine ──

interface SignalResult {
  side: "LONG" | "SHORT" | null;
  longScore: number;
  shortScore: number;
  reasons: string[];
  blockers: string[];
  emaFast: number;
  emaSlow: number;
}

function computeSignal(
  closes: number[],
  imbalance: number,
  flowBias: number,
  fundingRate: number,
  atrPct: number,
  candleRangePct: number,
  spreadPct: number,
  vol24h: number,
): SignalResult {
  let longScore = START_SCORE;
  let shortScore = START_SCORE;
  const reasons: string[] = [];
  const blockers: string[] = [];

  // 1. EMA 8/21 Momentum
  const ema8Arr = ema(closes, 8);
  const ema21Arr = ema(closes, 21);
  const emaFast = ema8Arr[ema8Arr.length - 1] ?? 0;
  const emaSlow = ema21Arr[ema21Arr.length - 1] ?? 0;

  if (emaFast > emaSlow) {
    longScore += 16;
    shortScore -= 10;
    reasons.push(`EMA8 > EMA21 (bullish momentum)`);
  } else if (emaFast < emaSlow) {
    shortScore += 16;
    longScore -= 10;
    reasons.push(`EMA8 < EMA21 (bearish momentum)`);
  }

  // Strong separation
  const emaGapPct = emaSlow > 0 ? ((emaFast - emaSlow) / emaSlow) * 100 : 0;
  if (emaGapPct > 0.04) {
    longScore += 6;
    reasons.push(`Strong bullish EMA gap (${emaGapPct.toFixed(3)}%)`);
  } else if (emaGapPct < -0.04) {
    shortScore += 6;
    reasons.push(`Strong bearish EMA gap (${emaGapPct.toFixed(3)}%)`);
  }

  // 2. Order Book Imbalance (from Layer 1)
  const imbScore = imbalance * 22;
  longScore += imbScore;
  shortScore -= imbScore;
  reasons.push(`Book imbalance: ${imbalance.toFixed(2)}`);

  // 3. Trade Flow Bias (from Layer 1)
  const flowScore = flowBias * 22;
  longScore += flowScore;
  shortScore -= flowScore;
  reasons.push(`Flow bias: ${flowBias.toFixed(2)}`);

  // 4. Funding Rate (from Layer 1)
  if (fundingRate < 0) {
    longScore += 6;
    reasons.push(`Negative funding (${fundingRate.toFixed(5)})`);
  } else if (fundingRate > 0.0002) {
    shortScore += 6;
    reasons.push(`High positive funding (${fundingRate.toFixed(5)})`);
  }

  // 5. Spread Quality (from Layer 1)
  if (spreadPct < 0.04) {
    longScore += 4;
    shortScore += 4;
    reasons.push(`Tight spread (${spreadPct.toFixed(3)}%)`);
  } else if (spreadPct > 0.12) {
    longScore -= 14;
    shortScore -= 14;
    blockers.push("Spread is wide");
    reasons.push(`Wide spread (${spreadPct.toFixed(3)}%)`);
  }

  // 6. ATR Spike / Anti-FOMO (from Layer 1)
  if (atrPct > 0) {
    const spikeRatio = candleRangePct / atrPct;
    if (spikeRatio > 2.4) {
      longScore -= 28;
      shortScore -= 28;
      blockers.push("Entry bar is an ATR spike — likely a chase");
      reasons.push(`ATR spike: candle ${candleRangePct.toFixed(2)}% vs ATR ${atrPct.toFixed(2)}% (ratio: ${spikeRatio.toFixed(1)}x)`);
    }
  }

  // 7. Volume Check (from Layer 1)
  if (!vol24h || vol24h <= 0) {
    longScore -= 20;
    shortScore -= 20;
    blockers.push("Missing 24h volume");
    reasons.push("No valid 24h volume data");
  }

  // Determine side
  let side: "LONG" | "SHORT" | null = null;
  if (longScore >= MIN_SCORE && longScore >= shortScore + MIN_GAP && blockers.length === 0) {
    side = "LONG";
  } else if (shortScore >= MIN_SCORE && shortScore >= longScore + MIN_GAP && blockers.length === 0) {
    side = "SHORT";
  }

  return { side, longScore, shortScore, reasons, blockers, emaFast, emaSlow };
}

// ── Queries ──

export const getStrategyState = query({
  args: { pair: v.string() },
  handler: async (ctx, args) => {
    const metrics = await ctx.db
      .query("marketMetrics")
      .withIndex("by_pair", (q) => q.eq("pair", args.pair))
      .first();
    return metrics;
  },
});

export const getAllStrategyStates = query({
  args: {},
  handler: async (ctx) => {
    return await ctx.db.query("marketMetrics").collect();
  },
});

// ── Main Action: Layer 2 Tick ──

export const strategyTick = action({
  args: {},
  handler: async (ctx): Promise<{
    status: string;
    scanned: number;
    signals: number;
    entries: number;
    results: string[];
  }> => {
    const results: string[] = [];
    let signalCount = 0;
    let entryCount = 0;

    // Get all pairs with fresh Layer 1 metrics
    const allMetrics: any[] = await ctx.runQuery(api.strategyEngine.getAllStrategyStates);
    const now = Date.now();
    const freshMetrics = allMetrics.filter(
      (m: any) => now - m.fetchedAt < STALE_METRICS_MAX_AGE_MS,
    );

    for (const metrics of freshMetrics) {
      const pair = metrics.pair;
      try {

        // Fetch 1m klines for EMA 8/21 computation
        const klines = await fetchKlines(pair, "1m", 100);
        if (klines.length < 30) {
          results.push(`${pair}: skip (insufficient klines)`);
          continue;
        }

        const closes = klines.map((k) => k.close);

        // Run scoring engine
        const signal = computeSignal(
          closes,
          metrics.imbalance,
          metrics.flowBias,
          metrics.fundingRate,
          metrics.atrPct,
          metrics.candleRangePct,
          metrics.spreadPct,
          metrics.vol24h,
        );

        signalCount++;

        if (!signal.side) {
          results.push(`${pair}: no signal (L:${signal.longScore} S:${signal.shortScore})`);
          continue;
        }

        // Get current price for entry
        const entryPrice = await fetchTickerPrice(pair);
        if (!entryPrice || entryPrice <= 0) {
          results.push(`${pair}: skip (no price)`);
          continue;
        }

        // Calculate SL/TP
        const stopDist = entryPrice * 0.003; // 0.3% stop loss
        const slPrice = signal.side === "LONG"
          ? entryPrice - stopDist
          : entryPrice + stopDist;
        const tpPrice = signal.side === "LONG"
          ? entryPrice + stopDist * 4 // 4R take profit
          : entryPrice - stopDist * 4;

        // Position sizing
        const riskAmount = 150 * RISK_PCT; // $150 balance, 2.5% risk
        const sizeCoin = riskAmount / stopDist;
        const margin = (sizeCoin * entryPrice) / LEVERAGE;

        // Insert trade
        const inserted = await ctx.runMutation(api.paperTrading.insertTrade, {
          coin: pair,
          type: signal.side,
          entryPrice,
          slPrice,
          tpPrice,
          sizeCoin,
          leverage: LEVERAGE,
          entryTime: now,
          signalTime: now,
          variant: "layer2-v1",
          book: "layer2",
          session: sessionOf(now),
          volPct: metrics.atrPct,
          spreadPct: metrics.spreadPct,
          atrPctAtEntry: metrics.atrPct,
          fundingRate: metrics.fundingRate,
          bidAskImbalance: metrics.imbalance,
          dayOfWeek: new Date(now).getUTCDay(),
        });

        if (inserted) {
          entryCount++;
          results.push(`${pair}: ENTERED ${signal.side} @ ${entryPrice.toFixed(4)} (L:${signal.longScore} S:${signal.shortScore})`);
        } else {
          results.push(`${pair}: blocked (duplicate)`);
        }
      } catch (e: any) {
        results.push(`${String(metrics?.pair ?? "?")}: error (${e.message})`);
      }
    }

    return {
      status: "ok",
      scanned: freshMetrics.length,
      signals: signalCount,
      entries: entryCount,
      results,
    };
  },
});

// ── Helpers ──

function sessionOf(ms: number): string {
  const h = new Date(ms).getUTCHours();
  if (h < 7) return "asia";
  if (h < 13) return "london";
  if (h < 17) return "ldn-ny";
  if (h < 22) return "ny";
  return "late";
}
