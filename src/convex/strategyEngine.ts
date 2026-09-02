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

// ── Defaults (used when no config record exists) ──

const MEXC_BASE = "https://contract.mexc.com";
const LEVERAGE = 50;
const RISK_PCT = 0.025;
const STALE_METRICS_MAX_AGE_MS = 5 * 60_000; // metrics older than 5min = stale

export interface StrategyConfig {
  emaFast: number;
  emaSlow: number;
  gapThreshold: number;
  minScore: number;
  minGap: number;
  stopLossPct: number;
  takeProfitPct: number;
  spreadTight: number;
  spreadWide: number;
  atrSpikeMult: number;
  volCheckBars: number;
  feePct: number;
  bookWeight: number;
  flowWeight: number;
  fundingWeight: number;
}

const DEFAULT_CONFIG: StrategyConfig = {
  emaFast: 7,
  emaSlow: 30,
  gapThreshold: 0.02,
  minScore: 8,
  minGap: 2,
  stopLossPct: 1.5,
  takeProfitPct: 2.0,
  spreadTight: 0.04,
  spreadWide: 0.12,
  atrSpikeMult: 2.0,
  volCheckBars: 3,
  feePct: 0.06,
  bookWeight: 22,
  flowWeight: 22,
  fundingWeight: 6,
};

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
  cfg: StrategyConfig,
): SignalResult {
  let longScore = 0;
  let shortScore = 0;
  const reasons: string[] = [];
  const blockers: string[] = [];

  // 1. EMA Momentum
  const emaFastArr = ema(closes, cfg.emaFast);
  const emaSlowArr = ema(closes, cfg.emaSlow);
  const emaFastVal = emaFastArr[emaFastArr.length - 1] ?? 0;
  const emaSlowVal = emaSlowArr[emaSlowArr.length - 1] ?? 0;

  if (emaFastVal > emaSlowVal) {
    longScore += 16;
    shortScore -= 10;
    reasons.push(`EMA${cfg.emaFast} > EMA${cfg.emaSlow} (bullish momentum)`);
  } else if (emaFastVal < emaSlowVal) {
    shortScore += 16;
    longScore -= 10;
    reasons.push(`EMA${cfg.emaFast} < EMA${cfg.emaSlow} (bearish momentum)`);
  }

  // Strong separation
  const emaGapPct = emaSlowVal > 0 ? ((emaFastVal - emaSlowVal) / emaSlowVal) * 100 : 0;
  if (emaGapPct > cfg.gapThreshold) {
    longScore += 6;
    reasons.push(`Strong bullish EMA gap (${emaGapPct.toFixed(3)}%)`);
  } else if (emaGapPct < -cfg.gapThreshold) {
    shortScore += 6;
    reasons.push(`Strong bearish EMA gap (${emaGapPct.toFixed(3)}%)`);
  }

  // 2. Order Book Imbalance (from Layer 1)
  const imbScore = imbalance * cfg.bookWeight;
  longScore += imbScore;
  shortScore -= imbScore;
  reasons.push(`Book imbalance: ${imbalance.toFixed(2)}`);

  // 3. Trade Flow Bias (from Layer 1)
  const flowScore = flowBias * cfg.flowWeight;
  longScore += flowScore;
  shortScore -= flowScore;
  reasons.push(`Flow bias: ${flowBias.toFixed(2)}`);

  // 4. Funding Rate (from Layer 1)
  if (fundingRate < 0) {
    longScore += cfg.fundingWeight;
    reasons.push(`Negative funding (${fundingRate.toFixed(5)})`);
  } else if (fundingRate > 0.0002) {
    shortScore += cfg.fundingWeight;
    reasons.push(`High positive funding (${fundingRate.toFixed(5)})`);
  }

  // 5. Spread Quality (from Layer 1)
  if (spreadPct < cfg.spreadTight) {
    longScore += 4;
    shortScore += 4;
    reasons.push(`Tight spread (${spreadPct.toFixed(3)}%)`);
  } else if (spreadPct > cfg.spreadWide) {
    longScore -= 14;
    shortScore -= 14;
    blockers.push("Spread is wide");
    reasons.push(`Wide spread (${spreadPct.toFixed(3)}%)`);
  }

  // 6. ATR Spike / Anti-FOMO (from Layer 1)
  if (atrPct > 0) {
    const spikeRatio = candleRangePct / atrPct;
    if (spikeRatio > cfg.atrSpikeMult) {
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
  if (longScore >= cfg.minScore && longScore >= shortScore + cfg.minGap && blockers.length === 0) {
    side = "LONG";
  } else if (shortScore >= cfg.minScore && shortScore >= longScore + cfg.minGap && blockers.length === 0) {
    side = "SHORT";
  }

  return { side, longScore, shortScore, reasons, blockers, emaFast: emaFastVal, emaSlow: emaSlowVal };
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

// ── Config Endpoints ──

export const getConfig = query({
  args: {},
  handler: async (ctx) => {
    const existing = await ctx.db
      .query("strategyConfig")
      .withIndex("by_name", (q) => q.eq("name", "ema-momentum"))
      .first();
    if (existing) return existing;
    // Return defaults if no config exists
    return { ...DEFAULT_CONFIG, name: "ema-momentum", updatedAt: 0 };
  },
});

export const updateConfig = mutation({
  args: {
    emaFast: v.optional(v.number()),
    emaSlow: v.optional(v.number()),
    gapThreshold: v.optional(v.number()),
    minScore: v.optional(v.number()),
    minGap: v.optional(v.number()),
    stopLossPct: v.optional(v.number()),
    takeProfitPct: v.optional(v.number()),
    spreadTight: v.optional(v.number()),
    spreadWide: v.optional(v.number()),
    atrSpikeMult: v.optional(v.number()),
    volCheckBars: v.optional(v.number()),
    feePct: v.optional(v.number()),
    bookWeight: v.optional(v.number()),
    flowWeight: v.optional(v.number()),
    fundingWeight: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("strategyConfig")
      .withIndex("by_name", (q) => q.eq("name", "ema-momentum"))
      .first();

    const updates: Record<string, any> = { updatedAt: Date.now() };
    for (const [key, val] of Object.entries(args)) {
      if (val != null) updates[key] = val;
    }

    if (existing) {
      await ctx.db.patch(existing._id, updates);
    } else {
      await ctx.db.insert("strategyConfig", {
        name: "ema-momentum",
        ...DEFAULT_CONFIG,
        updatedAt: Date.now(),
        ...updates,
      });
    }
    return { ok: true };
  },
});

export const resetConfig = mutation({
  args: {},
  handler: async (ctx) => {
    const existing = await ctx.db
      .query("strategyConfig")
      .withIndex("by_name", (q) => q.eq("name", "ema-momentum"))
      .first();
    if (existing) {
      await ctx.db.patch(existing._id, { ...DEFAULT_CONFIG, updatedAt: Date.now() });
    } else {
      await ctx.db.insert("strategyConfig", {
        name: "ema-momentum",
        ...DEFAULT_CONFIG,
        updatedAt: Date.now(),
      });
    }
    return { ok: true, config: DEFAULT_CONFIG };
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

    // Load strategy config
    const configRecord: any = await ctx.runQuery(api.strategyEngine.getConfig, {});
    const cfg: StrategyConfig = {
      emaFast: configRecord.emaFast ?? DEFAULT_CONFIG.emaFast,
      emaSlow: configRecord.emaSlow ?? DEFAULT_CONFIG.emaSlow,
      gapThreshold: configRecord.gapThreshold ?? DEFAULT_CONFIG.gapThreshold,
      minScore: configRecord.minScore ?? DEFAULT_CONFIG.minScore,
      minGap: configRecord.minGap ?? DEFAULT_CONFIG.minGap,
      stopLossPct: configRecord.stopLossPct ?? DEFAULT_CONFIG.stopLossPct,
      takeProfitPct: configRecord.takeProfitPct ?? DEFAULT_CONFIG.takeProfitPct,
      spreadTight: configRecord.spreadTight ?? DEFAULT_CONFIG.spreadTight,
      spreadWide: configRecord.spreadWide ?? DEFAULT_CONFIG.spreadWide,
      atrSpikeMult: configRecord.atrSpikeMult ?? DEFAULT_CONFIG.atrSpikeMult,
      volCheckBars: configRecord.volCheckBars ?? DEFAULT_CONFIG.volCheckBars,
      feePct: configRecord.feePct ?? DEFAULT_CONFIG.feePct,
      bookWeight: configRecord.bookWeight ?? DEFAULT_CONFIG.bookWeight,
      flowWeight: configRecord.flowWeight ?? DEFAULT_CONFIG.flowWeight,
      fundingWeight: configRecord.fundingWeight ?? DEFAULT_CONFIG.fundingWeight,
    };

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
          cfg,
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

        // Calculate SL/TP from config
        const slPct = cfg.stopLossPct / 100;
        const tpPct = cfg.takeProfitPct / 100;
        const slPrice = signal.side === "LONG"
          ? entryPrice * (1 - slPct)
          : entryPrice * (1 + slPct);
        const tpPrice = signal.side === "LONG"
          ? entryPrice * (1 + tpPct)
          : entryPrice * (1 - tpPct);

        // Position sizing
        const stopDistPrice = entryPrice * slPct;
        const riskAmount = 150 * RISK_PCT; // $150 balance, 2.5% risk
        const sizeCoin = riskAmount / stopDistPrice;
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
