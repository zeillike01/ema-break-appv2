/**
 * ANALYTICS — runs the 4-part trade analytics pipeline on live trade data.
 *
 * Usage:
 *   bun convex run analytics:analyzeFibonacci
 *   bun convex run analytics:analyzeVolumeSpike
 *   bun convex run analytics:analyzeMain
 *   bun convex run analytics:analyze {"book":"all"}
 *
 * Fetches all closed fibonacci trades, converts them to TradeRecord[]
 * and MistakeTradeRecord[] format, then runs:
 *   1. Composite scoring (win/loss logistic regression with decile eval)
 *   2. Mistake taxonomy (BAD_ENTRY / REVERSAL / NORMAL_LOSS classification)
 *   3. Best-split rule extraction (single feature + threshold, train vs test)
 *
 * No cron cost — runs on demand, pure computation, zero API calls.
 */
import { v } from "convex/values";
import { action } from "./_generated/server";
import { api } from "./_generated/api";
import { type TradeRecord } from "../lib/analytics/01-types-and-split";
import { type MistakeTradeRecord } from "../lib/analytics/03-mistake-taxonomy";
import {
  runCompositeScoring,
  type DecileStats,
} from "../lib/analytics/02-standardize-and-scoring";
import {
  classifyMistake,
  type MistakeLabel,
} from "../lib/analytics/03-mistake-taxonomy";
import {
  runMistakePipeline,
  type MistakePipelineResult,
} from "../lib/analytics/04-rules-and-pipeline";

// ── Feature mapping: which enriched fields → numeric features ──

/** Session → numeric bucket (UTC hour midpoints) */
const SESSION_MAP: Record<string, number> = {
  asia: 3,
  london: 10,
  "ldn-ny": 15,
  ny: 19.5,
  late: 23,
};

/** Regime → numeric */
const REGIME_MAP: Record<string, number> = {
  "trend-up": 1,
  chop: 0,
  "trend-down": -1,
};

/** BTC trend → numeric */
const BTC_TREND_MAP: Record<string, number> = {
  up: 1,
  chop: 0,
  down: -1,
};

/** 1H HTF trend → numeric */
const HTF_TREND_MAP: Record<string, number> = {
  up: 1,
  flat: 0,
  down: -1,
};

/** All features the pipeline will use — must match what's in the data */
export const FEATURE_NAMES = [
  "sessionHour",
  "regime",
  "volPct",
  "spreadPct",
  "fibLevel",
  "volRatioAtEntry",
  "atrPctAtEntry",
  "btcTrend",
  "btcChange1h",
  "dayOfWeek",
  "htfEma20_4h",
  "htfEma50_4h",
  "htfTrend1h",
  "distToSwingSr",
  "fundingRate",
  "openInterestDelta",
  "bidAskImbalance",
  "consecutiveStreak",
  "rollingWr20",
  "portfolioHeat",
  "leverage",
  // Layer 2 conviction: score of the side actually taken (longScore for LONG, shortScore for SHORT)
  "entryScore",
];

function toFeatures(trade: any): Record<string, number> {
  return {
    sessionHour: SESSION_MAP[trade.session] ?? 12,
    regime: REGIME_MAP[trade.regime] ?? 0,
    volPct: trade.volPct ?? 0,
    spreadPct: trade.spreadPct ?? 0,
    fibLevel: trade.fibLevel ?? 0,
    volRatioAtEntry: trade.volRatioAtEntry ?? 0,
    atrPctAtEntry: trade.atrPctAtEntry ?? 0,
    btcTrend: BTC_TREND_MAP[trade.btcTrendAtEntry] ?? 0,
    btcChange1h: trade.btcChange1h ?? 0,
    dayOfWeek: trade.dayOfWeek ?? 0,
    htfEma20_4h: trade.htfEma20_4h ?? 0,
    htfEma50_4h: trade.htfEma50_4h ?? 0,
    htfTrend1h: HTF_TREND_MAP[trade.htfTrend1h] ?? 0,
    distToSwingSr: trade.distToSwingSr ?? 0,
    fundingRate: trade.fundingRate ?? 0,
    openInterestDelta: trade.openInterestDelta ?? 0,
    bidAskImbalance: trade.bidAskImbalance ?? 0,
    consecutiveStreak: trade.consecutiveStreak ?? 0,
    rollingWr20: trade.rollingWr20 ?? 50,
    portfolioHeat: trade.portfolioHeat ?? 0,
    leverage: trade.leverage ?? 50,
    entryScore:
      trade.type === "LONG"
        ? (trade.longScore ?? 0)
        : trade.type === "SHORT"
          ? (trade.shortScore ?? 0)
          : 0,
  };
}

// ── Internal: run analysis on any book's closed trades ──

async function analyzeBook(ctx: any, bookFilter: (t: any) => boolean, bookLabel: string) {
    // 1. Fetch all paper trades, filter to this book
    const all = (await ctx.runQuery(
      api.paperTrading.getAllTradesRaw,
    )) as any[];
    const bookTrades = all.filter(bookFilter);
    const closed = bookTrades.filter(
      (t: any) => t.status === "closed" && typeof t.realizedR === "number",
    );

    if (closed.length === 0) {
      return {
        error: `No closed ${bookLabel} trades with realizedR found`,
        totalTrades: bookTrades.length,
        closedWithR: 0,
      };
    }

    // 2. Convert to TradeRecord[] and MistakeTradeRecord[]
    const tradeRecords: TradeRecord[] = closed.map((t: any) => ({
      id: String(t._id),
      timestamp: t.entryTime,
      features: toFeatures(t),
      forwardR: t.realizedR,
    }));

    const mistakeRecords: MistakeTradeRecord[] = closed.map((t: any) => ({
      id: String(t._id),
      timestamp: t.entryTime,
      features: toFeatures(t),
      forwardR: t.realizedR,
      mfeR: t.mfeR ?? 0,
      maeR: t.maeR ?? 0,
      barsToMAE: t.timeToMae ?? undefined,
      barsToMFE: t.timeToMfe ?? undefined,
    }));

    // 3. Run composite scoring (win/loss model)
    const scoring = runCompositeScoring(tradeRecords, FEATURE_NAMES);

    // 4. Run mistake pipeline
    const mistakes = runMistakePipeline(mistakeRecords, FEATURE_NAMES);

    // 5. Build loss breakdown
    const lossBreakdown: Record<MistakeLabel, number> = {
      WIN: 0,
      BAD_ENTRY: 0,
      REVERSAL: 0,
      NORMAL_LOSS: 0,
    };
    for (const t of mistakeRecords) {
      lossBreakdown[classifyMistake(t)]++;
    }

    // 6. Overall stats for context
    const wins = closed.filter((t: any) => t.realizedR > 0);
    const losses = closed.filter((t: any) => t.realizedR <= 0);
    const grossWin = wins.reduce(
      (s: number, t: any) => s + t.realizedR,
      0,
    );
    const grossLoss = Math.abs(
      losses.reduce((s: number, t: any) => s + t.realizedR, 0),
    );

    return {
      // Context
      book: bookLabel,
      totalTrades: bookTrades.length,
      closedWithR: closed.length,
      overallWinRate: +((wins.length / closed.length) * 100).toFixed(1),
      overallAvgR: +(
        closed.reduce((s: number, t: any) => s + t.realizedR, 0) /
        closed.length
      ).toFixed(3),
      overallProfitFactor:
        grossLoss > 0 ? +(grossWin / grossLoss).toFixed(2) : null,

      // Loss breakdown
      lossBreakdown,

      // Composite scoring (does the model find real structure?)
      compositeScoring: {
        trainCount: scoring.trainCount,
        testCount: scoring.testCount,
        droppedForMissingFeatures: scoring.droppedForMissingFeatures,
        testDeciles: scoring.testDeciles,
      },

      // Mistake pipeline (BAD_ENTRY vs REVERSAL detection)
      mistakePipeline: {
        tally: mistakes.tally,
        trainCount: mistakes.trainCount,
        testCount: mistakes.testCount,
        testDeciles: mistakes.testDeciles,
        candidateRule: mistakes.candidateRule,
        droppedForMissingFeatures: mistakes.droppedForMissingFeatures,
      },
    };
}

// ── Public actions: one per book + one for all ──

export const analyzeFibonacci = action({
  args: {},
  handler: async (ctx) =>
    analyzeBook(ctx, (t: any) => t.book === "fibonacci", "fibonacci"),
});

export const analyzeMain = action({
  args: {},
  handler: async (ctx) =>
    analyzeBook(ctx, (t: any) => t.book === "main" || t.book === undefined, "main"),
});

export const analyzeLayer2 = action({
  args: {},
  handler: async (ctx) =>
    analyzeBook(ctx, (t: any) => t.book === "layer2", "layer2"),
});

/** Analyze a specific book by name, or "all" for every book at once. */
export const analyze = action({
  args: { book: v.string() },
  handler: async (ctx, args) => {
    if (args.book === "all") {
      const books = ["fibonacci", "main", "layer2"];
      const results: Record<string, any> = {};
      for (const b of books) {
        const filter =
          b === "main"
            ? (t: any) => t.book === "main" || t.book === undefined
            : (t: any) => t.book === b;
        results[b] = await analyzeBook(ctx, filter, b);
      }
      return results;
    }
    const filter =
      args.book === "main"
        ? (t: any) => t.book === "main" || t.book === undefined
        : (t: any) => t.book === args.book;
    return analyzeBook(ctx, filter, args.book);
  },
});
