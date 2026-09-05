/**
 * LAYER 2 — Strategy Engine
 *
 * Reads pre-computed metrics from `marketMetrics` table (Layer 1)
 * and combines with EMA momentum logic to generate trade signals.
 *
 * Fixes applied:
 *   - Uses 15m candles (400 bars) for proper EMA warming
 *   - Processes pairs in parallel batches (max 6 concurrent)
 *   - Reads balance dynamically from paper account
 *   - Enforces 1-hour cooldown between trades per pair
 *   - Logs all signals to strategySignals table for audit
 *   - Removes dead volCheckBars config
 *   - Excludes incomplete candles from EMA computation
 */

import { v } from "convex/values";
import { action, mutation, query } from "./_generated/server";
import { api } from "./_generated/api";
import type { Kline } from "../lib/types";
import { ema } from "../lib/mexc/metrics";
import { fetchKlines, fetchTickerPrice } from "../lib/mexc/mexcFetchers";
import { resolveSignalBarTime, tryAcquireLease } from "../lib/strategy-utils";
import { buildTradeEnrichment } from "./paperTrading";

// ── Constants ──

const LEVERAGE = 50;
const RISK_PCT = 0.025; // 2.5% risk per trade
// Metrics freshness gate. Was 5 min — equal to the Layer 1 cadence, so a
// single jittered tick silently excluded the whole universe (scanned: 0,
// status still "ok"). 8 min = 1.6× the cadence, so one missed/slow L1 tick
// can never blank the strategy scan.
const STALE_METRICS_MAX_AGE_MS = 8 * 60_000;
const COOLDOWN_MS = 60 * 60_000; // 1 hour cooldown between trades per pair
// strategyTick run-guard lease: max time a tick may hold the lock before a
// crashed tick's lease auto-expires (see acquireStrategyTickLock). Set above
// the 15-min cron cadence so a slow tick blocks the next fire, but a dead
// tick can never deadlock the book.
const TICK_LEASE_MS = 25 * 60_000;
const PARALLEL_BATCH_SIZE = 6; // max concurrent MEXC fetch pairs
const EMA_KLINE_BARS = 400; // 400 × 15m = ~4.2 days of data for EMA warming
const EMA_MIN_BARS = 60; // need at least 60 candles for EMA 30 to stabilize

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
  feePct: number;
  bookWeight: number;
  flowWeight: number;
  fundingWeight: number;
  // Manual side kill switches (front-end panel toggles). When a side is
  // disabled the gate in processPair returns BEFORE the price fetch, so it
  // doubles as an I/O saver while off.
  allowLong: boolean;
  allowShort: boolean;
  // Manual SESSION filters (front-end panel, 2026-09): per-side allowlists of
  // entry sessions ("asia" | "london" | "ldn-ny" | "ny" | "late"). EMPTY =
  // unrestricted (default — zero behavior change). When non-empty, a side only
  // enters during its allowed sessions. Gates on the closed-bar session the
  // trade gets tagged with — the same sessionOf label the Advanced Data
  // Session Breakdown groups by — so the filter matches the analytics exactly.
  longSessions: string[];
  shortSessions: string[];
  blocklist: string[];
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
  feePct: 0.06,
  // Sides enabled by default — existing deployments with no stored config
  // record behave exactly as before (no behavioral change until a toggle
  // is explicitly turned off from the panel).
  allowLong: true,
  allowShort: true,
  longSessions: [],
  shortSessions: [],
  bookWeight: 22,
  flowWeight: 22,
  // MINING FINDING (2026-09-03): negative-funding entries lost $-16.57 at
  // 35% WR vs neutral +$125.49, and MEXC's public ticker returns fundingRate
  // 0 for most pairs anyway. The funding bonus was noise — kill it.
  fundingWeight: 0,
  // ANALYTICS FINDING (2026-09-03, mistake taxonomy on 116 closed trades):
  // ARB + ENA are the BAD_ENTRY repeat offenders (9 + 4 of 21 BAD_ENTRY
  // classifications — MAE <= 3 bars, the taxonomy's "entry filter is wrong"
  // bucket). ARB is negative in both recent eras (-0.5R on 12 at TP=1.33R,
  // -1.06R on 4 in the live TP=2.0R era incl. 3 BAD_ENTRY) and only profits
  // in the old 0.3% SL era whose exit path was demonstrably broken (missed
  // hour-long TP windows). ENA is negative in both eras (-3.4R/8, -1.4R/6).
  blocklist: ["ARB", "ENA"],
};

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

  // 1. EMA Momentum — computed on 15m closes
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

// Layer 1 metrics now live in the NEWEST layer1Ticks doc (one write per tick,
// all pairs — see marketData.recordLayer1Tick). These queries flatten it back
// to the old per-pair shape so the strategy tick and any panel consume
// identical data; the legacy marketMetrics table is only a fallback for the
// window before the first batched tick exists.
export const getStrategyState = query({
  args: { pair: v.string() },
  handler: async (ctx, args) => {
    const tick = await ctx.db
      .query("layer1Ticks")
      .withIndex("by_timestamp")
      .order("desc")
      .first();
    const m = tick?.metrics?.[args.pair];
    if (m) return { pair: args.pair, ...m, fetchedAt: tick.timestamp };
    // Legacy fallback (pre-migration rows)
    return await ctx.db
      .query("marketMetrics")
      .withIndex("by_pair", (q) => q.eq("pair", args.pair))
      .first();
  },
});

export const getAllStrategyStates = query({
  args: {},
  handler: async (ctx) => {
    const tick = await ctx.db
      .query("layer1Ticks")
      .withIndex("by_timestamp")
      .order("desc")
      .first();
    if (tick) {
      return Object.entries(tick.metrics).map(([pair, m]) => ({
        pair,
        ...m,
        fetchedAt: tick.timestamp,
      }));
    }
    // Legacy fallback (pre-migration rows)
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
    feePct: v.optional(v.number()),
    allowLong: v.optional(v.boolean()),
    allowShort: v.optional(v.boolean()),
    longSessions: v.optional(v.array(v.string())),
    shortSessions: v.optional(v.array(v.string())),
    bookWeight: v.optional(v.number()),
    flowWeight: v.optional(v.number()),
    fundingWeight: v.optional(v.number()),
    blocklist: v.optional(v.array(v.string())),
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

// ── Signal Logging Query ──

export const getRecentSignals = query({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const limit = args.limit ?? 50;
    const signals = await ctx.db
      .query("strategySignals")
      .order("desc")
      .take(limit);
    return signals;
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

/** Process a single pair: fetch klines, compute signal, optionally enter trade. */
async function processPair(
  pair: string,
  metrics: any,
  cfg: StrategyConfig,
  balance: number,
  now: number,
  recentTrades: Map<string, number>,
  ctx: any,
): Promise<{ pair: string; result: string }> {
  try {
    // Check cooldown — was there a recent trade on this pair?
    const lastTradeTime = recentTrades.get(pair);
    if (lastTradeTime && now - lastTradeTime < COOLDOWN_MS) {
      const cooldownLeft = Math.round((COOLDOWN_MS - (now - lastTradeTime)) / 60_000);
      return { pair, result: `${pair}: cooldown (${cooldownLeft}m left)` };
    }

    // Fetch 15m candles for EMA computation (400 bars ≈ 4.2 days)
    const klines = await fetchKlines(pair, "15m", EMA_KLINE_BARS);
    if (klines.length < EMA_MIN_BARS) {
      return { pair, result: `${pair}: skip (only ${klines.length}/${EMA_MIN_BARS} candles)` };
    }

    // Use only completed candles (already handled by shared fetcher, but double-check)
    const closes = klines.map((k) => k.close);

    // Deterministic signal identity = the newest CLOSED 15m bar. fetchKlines
    // excludes the live candle and the EMA_MIN_BARS guard above guarantees a
    // last element, so this cannot be empty in practice — but resolveSignalBarTime
    // deliberately has NO wall-clock fallback: two ticks that see the same
    // closed bars must derive the identical signalTime, or insertTrade's keyed
    // dedupe is silently bypassed and duplicate entries come back. Fail the
    // pair loudly instead of degrading silently. Rule is unit-tested in
    // src/lib/__tests__/strategy-utils.test.ts. Computed early so the manual
    // session filter (below) can gate on the exact session the trade would be
    // tagged with.
    const signalBarTime = resolveSignalBarTime(klines);
    if (signalBarTime == null) {
      return { pair, result: `${pair}: skip (no valid closed signal bar for idempotency key)` };
    }
    const entrySession = sessionOf(signalBarTime);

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

    if (!signal.side) {
      return { pair, result: `${pair}: no signal (L:${signal.longScore.toFixed(1)} S:${signal.shortScore.toFixed(1)})` };
    }

    // Side kill switch (manual, from the front-end panel). Checked BEFORE any
    // extra MEXC call — disabling a side skips the price fetch + enrichment
    // for it, so the switch doubles as an I/O saver while it is off.
    if (signal.side === "LONG" && !cfg.allowLong) {
      return { pair, result: `${pair}: no LONG entry — long side disabled (manual switch)` };
    }
    if (signal.side === "SHORT" && !cfg.allowShort) {
      return { pair, result: `${pair}: no SHORT entry — short side disabled (manual switch)` };
    }

    // Manual SESSION filter (panel toggles, 2026-09): per-side allowlist of
    // entry sessions. EMPTY list = unrestricted (default). Checked BEFORE the
    // price fetch so a blocked session also skips that MEXC call. Gates on
    // entrySession — the closed-bar session the trade gets tagged with and the
    // same label the Advanced Data Session Breakdown groups by, so a bucket
    // you see losing there (e.g. ldn-ny shorts) is exactly what this blocks.
    const allowedSessions = signal.side === "LONG" ? cfg.longSessions : cfg.shortSessions;
    if (allowedSessions.length > 0 && !allowedSessions.includes(entrySession)) {
      return {
        pair,
        result: `${pair}: no ${signal.side} entry — ${entrySession} session blocked (manual session filter)`,
      };
    }

    // Get current price for entry
    const entryPrice = await fetchTickerPrice(pair);
    if (!entryPrice || entryPrice <= 0) {
      return { pair, result: `${pair}: skip (no price)` };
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

    // Position sizing — read actual balance, risk RISK_PCT of it
    const riskAmount = balance * RISK_PCT;
    const stopDistPrice = entryPrice * slPct;
    const sizeCoin = riskAmount / stopDistPrice;

    const enrich = await buildTradeEnrichment(pair, klines, signalBarTime);

    // MINING FILTER (2026-09-03, backtested on 115 closed trades): shorts
    // taken while the 1H trend is UP collapse to 19% WR / PF 0.27 / -$39.
    // Blocking only that bucket lifts book PnL +$101 → +$141 (PF 1.63,
    // WR 49%). Missing/flat HTF data stays allowed — the all-or-nothing
    // version cut 52/53 shorts for $0 net gain, so don't block on absence.
    if (signal.side === "SHORT" && enrich.htfTrend1h === "up") {
      return {
        pair,
        result: `${pair}: SHORT blocked — 1H HTF trend is UP (short vs up-trend: 19% WR historically)`,
      };
    }

    // ANALYTICS FINDING (2026-09-03): blocklisted pairs (ENA) are negative in
    // both config eras and BAD_ENTRY-concentrated. Tunable via updateConfig.
    if ((cfg.blocklist ?? []).includes(pair)) {
      return {
        pair,
        result: `${pair}: blocked — on config blocklist (${(cfg.blocklist ?? []).join(", ")})`,
      };
    }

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
      signalTime: signalBarTime, // deterministic signal key → idempotent entry
      signalPrice: entryPrice,
      variant: "layer2-v1",
      book: "layer2",
      ...enrich,
      dayOfWeek: new Date(now).getUTCDay(),
      longScore: signal.longScore,
      shortScore: signal.shortScore,
    });

    // Log the signal
    await ctx.runMutation(api.strategyEngine.logSignal, {
      pair,
      side: signal.side,
      entryPrice,
      longScore: signal.longScore,
      shortScore: signal.shortScore,
      reasons: signal.reasons,
      blockers: signal.blockers,
      emaFast: signal.emaFast,
      emaSlow: signal.emaSlow,
      imbalance: metrics.imbalance,
      flowBias: metrics.flowBias,
      fundingRate: metrics.fundingRate,
      spreadPct: metrics.spreadPct,
      atrPct: metrics.atrPct,
      entered: inserted,
      timestamp: now,
    });

    if (inserted) {
      return { pair, result: `${pair}: ENTERED ${signal.side} @ ${entryPrice.toFixed(4)} (L:${signal.longScore.toFixed(1)} S:${signal.shortScore.toFixed(1)})` };
    } else {
      return { pair, result: `${pair}: blocked (duplicate open trade)` };
    }
  } catch (e: any) {
    return { pair, result: `${pair}: error (${e.message})` };
  }
}

// ── Tick run-guard lease ──
// Overlapping strategyTick executions (a cron fire while the previous tick is
// still running, or the panel's manual "Run Layer 2" while the cron tick is
// in flight) are what make two insertTrade calls race for the same pair: both
// dup-checks read "no open trade", both insert, and Convex retries the write
// conflicts on paperTrades. Exactly one tick at a time is allowed via the
// layer2 account's scanLockUntil field; the loser aborts before any entry.

export const acquireStrategyTickLock = mutation({
  args: { leaseMs: v.number() },
  handler: async (ctx, args): Promise<{ locked: boolean; reason?: string }> => {
    const acc = await ctx.db
      .query("paperAccount")
      .withIndex("by_name", (q) => q.eq("name", "layer2"))
      .first();
    if (!acc) return { locked: false, reason: "no-account" };
    // Pure lease rule (tested in src/lib/__tests__/strategy-utils.test.ts):
    // null = in-flight (another tick holds the lease), number = new expiry.
    const expiry = tryAcquireLease(acc.scanLockUntil, Date.now(), args.leaseMs);
    if (expiry == null) return { locked: false, reason: "in-flight" };
    await ctx.db.patch(acc._id, { scanLockUntil: expiry });
    return { locked: true };
  },
});

/** Release the strategyTick run-guard lease (see acquireStrategyTickLock). */
export const releaseStrategyTickLock = mutation({
  args: {},
  handler: async (ctx) => {
    const acc = await ctx.db
      .query("paperAccount")
      .withIndex("by_name", (q) => q.eq("name", "layer2"))
      .first();
    if (acc) await ctx.db.patch(acc._id, { scanLockUntil: 0 });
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
      feePct: configRecord.feePct ?? DEFAULT_CONFIG.feePct,
      allowLong: configRecord.allowLong ?? DEFAULT_CONFIG.allowLong,
      allowShort: configRecord.allowShort ?? DEFAULT_CONFIG.allowShort,
      longSessions: configRecord.longSessions ?? DEFAULT_CONFIG.longSessions,
      shortSessions: configRecord.shortSessions ?? DEFAULT_CONFIG.shortSessions,
      bookWeight: configRecord.bookWeight ?? DEFAULT_CONFIG.bookWeight,
      flowWeight: configRecord.flowWeight ?? DEFAULT_CONFIG.flowWeight,
      fundingWeight: configRecord.fundingWeight ?? DEFAULT_CONFIG.fundingWeight,
      blocklist: configRecord.blocklist ?? DEFAULT_CONFIG.blocklist,
    };

    // Layer 2 book has its OWN paperAccount (created on first use, seeded with
    // the book's accumulated closed P&L) — size off that, never the main book.
    // (Previously this read the main account, and layer2 closes had no
    // "layer2" account to credit, so layer2 P&L was silently dropped.)
    const account: any = await ctx.runMutation(api.paperTrading.ensureLayer2Account, {});
    const balance = account?.balance ?? 150; // fallback to $150 if no account exists

    // Run-guard lease (2026-09): strategyTick (15-min cron) and the panel's
    // manual "Run Layer 2" can overlap when a tick runs past the next cron
    // fire. Two overlapping ticks both pass processPair's checks and race
    // identical insertTrade calls for the same pair — each dup-check reads
    // "no open trade", then both insert → Convex write conflicts on
    // paperTrades. Convex auto-retries them (surfacing as the "Retried due to
    // write conflicts in table paperTrades" insight, each retry re-running
    // the whole mutation and inflating entry-path I/O). The lease below
    // serializes ticks: the second entrant aborts here before any entry work.
    // Released on success; if a tick crashes mid-run the lease auto-expires
    // after TICK_LEASE_MS (25 min), so at most one cron fire is skipped.
    const lease: any = await ctx.runMutation(api.strategyEngine.acquireStrategyTickLock, {
      leaseMs: TICK_LEASE_MS,
    });
    if (!lease.locked) {
      return {
        status: "skip",
        scanned: 0,
        signals: 0,
        entries: 0,
        results: [
          "skip: another strategy tick is in flight — lease held (duplicate-entry race prevented)",
        ],
      };
    }

    // Get all pairs with fresh Layer 1 metrics
    const allMetrics: any[] = await ctx.runQuery(api.strategyEngine.getAllStrategyStates);
    const now = Date.now();
    const freshMetrics = allMetrics.filter(
      (m: any) => now - m.fetchedAt < STALE_METRICS_MAX_AGE_MS,
    );

    // Get recent trade times per pair for cooldown check — scoped to the
    // LAYER 2 book. getTrades reads the MAIN book only, so using it here made
    // the 1h per-pair cooldown a permanent no-op for layer2 pairs.
    const cooldownRows = await ctx.runQuery(api.paperTrading.getLayer2Cooldowns, {});
    const recentTrades = new Map<string, number>();
    for (const row of cooldownRows) recentTrades.set(row.coin, row.time);

    // Process pairs in parallel batches (max PARALLEL_BATCH_SIZE concurrent)
    for (let b = 0; b < freshMetrics.length; b += PARALLEL_BATCH_SIZE) {
      const batch = freshMetrics.slice(b, b + PARALLEL_BATCH_SIZE);
      const batchResults = await Promise.all(
        batch.map((metrics: any) =>
          processPair(metrics.pair, metrics, cfg, balance, now, recentTrades, ctx)
        ),
      );
      for (const r of batchResults) {
        results.push(r.result);
        if (r.result.includes("ENTERED")) entryCount++;
        if (r.result.includes("no signal")) signalCount++;
      }
    }

    // Release the run-guard lease so the next cron fire can proceed. (On a
    // hard crash mid-tick this is skipped; the lease auto-expires after
    // TICK_LEASE_MS and the following fire steals it.)
    await ctx.runMutation(api.strategyEngine.releaseStrategyTickLock, {}).catch(() => {});
    return {
      status: "ok",
      scanned: freshMetrics.length,
      signals: signalCount,
      entries: entryCount,
      results,
    };
  },
});

// ── Signal Logging Mutation ──

export const logSignal = mutation({
  args: {
    pair: v.string(),
    side: v.string(),
    entryPrice: v.number(),
    longScore: v.number(),
    shortScore: v.number(),
    reasons: v.array(v.string()),
    blockers: v.array(v.string()),
    emaFast: v.number(),
    emaSlow: v.number(),
    imbalance: v.number(),
    flowBias: v.number(),
    fundingRate: v.number(),
    spreadPct: v.number(),
    atrPct: v.number(),
    entered: v.boolean(),
    timestamp: v.number(),
  },
  handler: async (ctx, args) => {
    await ctx.db.insert("strategySignals", args);
  },
});

// ── Exit Resolution: Check SL/TP for all open Layer 2 trades ──
// This runs on a separate 2-min cron so exits are resolved quickly.
// strategyTick (15 min) handles entries; this handles exits.

export const resolveLayer2Exits = action({
  args: {},
  handler: async (ctx): Promise<{
    status: string;
    checked: number;
    closed: number;
    results: string[];
  }> => {
    const results: string[] = [];
    let closedCount = 0;

    // Get all open Layer 2 trades (index-scoped read: book=layer2, status=open).
    // The old full-table getLayer2Trades collect() re-read all 400+ paperTrades
    // every 2 minutes — the single biggest driver of the Database I/O meter.
    const openTrades: any[] = await ctx.runQuery(api.paperTrading.getOpenLayer2Trades);

    if (openTrades.length === 0) {
      return { status: "ok", checked: 0, closed: 0, results: ["No open Layer 2 trades"] };
    }

    // Ensure the Layer 2 account exists before any close can hit closeTrade.
    // strategyTick (entries) does this too, but this exit cron is independent
    // and may be the first to fire on a fresh deployment — without it a close
    // would find no "layer2" account and its P&L would be dropped.
    await ctx.runMutation(api.paperTrading.ensureLayer2Account, {});

    // Fetch current prices + 15m bars for all open trades in parallel.
    // Bars are needed to record TRUE MFE/MAE (peak excursion since entry)
    // and timeToMfe/timeToMae — the analytics mistake taxonomy requires
    // barsToMAE/barsToMFE to distinguish BAD_ENTRY from REVERSAL, and the
    // old snapshot-only excursions hid that (every loser looked like it
    // died at -1R with zero favorable move).
    const pairs = [...new Set(openTrades.map((t: any) => t.coin))];
    const priceMap = new Map<string, number>();
    const klineMap = new Map<string, Kline[]>();
    await Promise.all(
      pairs.map(async (pair) => {
        try {
          const price = await fetchTickerPrice(pair);
          if (price && price > 0) priceMap.set(pair, price);
        } catch { /* skip */ }
        try {
          const k15 = await fetchKlines(pair, "15m", 120);
          if (k15.length > 0) klineMap.set(pair, k15);
        } catch { /* skip */ }
      }),
    );

    const now = Date.now();
    const TAKER_FEE = 0.0006; // 0.06% taker fee
    const MAKER_FEE = 0.0002; // 0.02% maker fee
    const EXIT_SLIP_BPS = 3; // 3 bps exit slippage on SL

    for (const trade of openTrades) {
      const price = priceMap.get(trade.coin);
      if (!price) {
        results.push(`${trade.coin}: skip (no price)`);
        continue;
      }

      const isLong = trade.type === "LONG";
      const slPrice = trade.slPrice;
      const tpPrice = trade.tpPrice;
      let exitReason: string | null = null;
      let exitPrice = price;

      // Check SL and TP using current price
      if (isLong) {
        if (price <= slPrice) {
          exitReason = "Stop Loss";
          // SL exits get slippage: price moves against you past the SL level
          exitPrice = slPrice * (1 - EXIT_SLIP_BPS / 10_000);
        } else if (tpPrice && price >= tpPrice) {
          exitReason = "Take Profit";
          exitPrice = tpPrice; // TP limit fill — no slippage
        }
      } else {
        if (price >= slPrice) {
          exitReason = "Stop Loss";
          exitPrice = slPrice * (1 + EXIT_SLIP_BPS / 10_000);
        } else if (tpPrice && price <= tpPrice) {
          exitReason = "Take Profit";
          exitPrice = tpPrice;
        }
      }

      // True excursion profile since entry — bar-based, not a ticker
      // snapshot. Records peak favorable/adverse R plus the bar index each
      // occurred at (timeToMfe/timeToMae) for the analytics taxonomy.
      const risk = Math.abs(trade.entryPrice - trade.slPrice);
      let mfeR = 0;
      let maeR = 0;
      let timeToMfe: number | undefined;
      let timeToMae: number | undefined;
      const k15 = klineMap.get(trade.coin);
      if (risk > 0 && k15 && k15.length > 0) {
        let barIdx = 0;
        for (const bar of k15) {
          if (bar.closeTime <= trade.entryTime) continue;
          const fav = isLong
            ? (bar.high - trade.entryPrice) / risk
            : (trade.entryPrice - bar.low) / risk;
          const adv = isLong
            ? (trade.entryPrice - bar.low) / risk
            : (bar.high - trade.entryPrice) / risk;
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
      } else if (risk > 0) {
        // Fallback: snapshot excursion if klines are unavailable
        const favMove = isLong
          ? (price - trade.entryPrice) / risk
          : (trade.entryPrice - price) / risk;
        const advMove = isLong
          ? (trade.entryPrice - price) / risk
          : (price - trade.entryPrice) / risk;
        mfeR = Math.max(0, favMove);
        maeR = Math.max(0, advMove);
      }

      if (exitReason) {
        // Calculate PnL with fees
        const side = isLong ? 1 : -1;
        const notional = trade.entryPrice * trade.sizeCoin;
        const entryFee = notional * TAKER_FEE; // entry was market (taker)
        const exitFeePct = exitReason === "Take Profit" ? MAKER_FEE : TAKER_FEE;
        const exitFee = notional * exitFeePct;
        const totalFees = entryFee + exitFee;
        const grossPnl = (exitPrice - trade.entryPrice) * trade.sizeCoin * side;
        const pnlUsd = grossPnl - totalFees;
        const marginUsd = notional / (trade.leverage || 50);
        const pnlPercent = (pnlUsd / marginUsd) * 100;

        // Compute realized R
        const move = isLong ? exitPrice - trade.entryPrice : trade.entryPrice - exitPrice;
        const realizedR = risk > 0 ? move / risk : 0;
        const barsHeld = Math.round((now - trade.entryTime) / 900_000);
        const durationBucket = barsHeld <= 4 ? "fast" : barsHeld <= 16 ? "medium" : "slow";

        // MFE capture ratio: how much of the max favorable move did we capture?
        const mfeCaptureRatio = mfeR > 0 ? +(realizedR / mfeR).toFixed(4) : undefined;

        // Entry slippage: difference between signal price and fill price
        const entrySlippageBps = trade.signalPrice && trade.signalPrice > 0
          ? Math.abs(trade.entryPrice - trade.signalPrice) / trade.entryPrice * 10_000
          : undefined;

        // Tier 5: vol at exit (ATR% at close time)
        let volAtExit: number | undefined;
        try {
          const kExit = await fetchKlines(trade.coin, "15m", 20);
          if (kExit.length >= 14) {
            let atrSum = 0;
            for (let i = kExit.length - 14; i < kExit.length; i++) {
              const prev = kExit[i - 1]?.close ?? kExit[i].open;
              atrSum += Math.max(
                kExit[i].high - kExit[i].low,
                Math.abs(kExit[i].high - prev),
                Math.abs(kExit[i].low - prev),
              );
            }
            volAtExit = +(atrSum / 14 / (kExit[kExit.length - 1]?.close || 1) * 100).toFixed(4);
          }
        } catch { /* optional */ }
        const volAtEntry = trade.volPct ?? undefined;
        const volDelta = volAtEntry != null && volAtExit != null ? +(volAtExit - volAtEntry).toFixed(4) : undefined;

        // Tier 6: BTC/ETH move during trade
        let btcMoveDuringTrade: number | undefined;
        let ethMoveDuringTrade: number | undefined;
        try {
          const tradeHours = Math.max(2, Math.ceil((now - trade.entryTime) / 3_600_000));
          const btcBars = Math.min(tradeHours + 2, 100);
          const btcK = await fetchKlines("BTC", "1h", btcBars);
          if (btcK.length >= 2) btcMoveDuringTrade = +((btcK[btcK.length - 1].close - btcK[0].close) / btcK[0].close * 100).toFixed(4);
        } catch { /* optional */ }
        try {
          const tradeHours = Math.max(2, Math.ceil((now - trade.entryTime) / 3_600_000));
          const ethBars = Math.min(tradeHours + 2, 100);
          const ethK = await fetchKlines("ETH", "1h", ethBars);
          if (ethK.length >= 2) ethMoveDuringTrade = +((ethK[ethK.length - 1].close - ethK[0].close) / ethK[0].close * 100).toFixed(4);
        } catch { /* optional */ }

        // Funding cost (8h windows)
        const held8hWindows = Math.floor((now - trade.entryTime) / (8 * 3_600_000));
        const FUNDING_COST_PER_8H = 0.0001; // 0.01% per 8h
        const fundingCostUsd = held8hWindows * FUNDING_COST_PER_8H * notional;

        await ctx.runMutation(api.paperTrading.closeTrade, {
          id: trade._id,
          exitPrice,
          exitTime: now,
          reason: exitReason,
          pnlUsd,
          pnlPercent,
          realizedR,
          barsHeld,
          durationBucket,
          mfeR,
          maeR,
          timeToMfe,
          timeToMae,
          mfeCaptureRatio,
          entrySlippageBps,
          totalFeesUsd: +totalFees.toFixed(6),
          fundingCostUsd: +fundingCostUsd.toFixed(6),
          volAtEntry,
          volAtExit,
          volDelta,
          btcMoveDuringTrade,
          ethMoveDuringTrade,
        });

        closedCount++;
        results.push(`${trade.coin}: CLOSED ${exitReason} @ ${exitPrice.toFixed(4)} (PnL: $${pnlUsd.toFixed(2)}, R: ${realizedR.toFixed(2)}, MFE: ${mfeR.toFixed(1)}R, MAE: ${maeR.toFixed(1)}R)`);
      } else {
        results.push(`${trade.coin}: holding (price: ${price.toFixed(4)}, SL: ${slPrice.toFixed(4)}, TP: ${tpPrice?.toFixed(4) ?? "N/A"})`);
      }
    }

    return {
      status: "ok",
      checked: openTrades.length,
      closed: closedCount,
      results,
    };
  },
});
