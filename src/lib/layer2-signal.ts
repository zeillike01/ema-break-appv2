/**
 * LAYER 2 — Shared strategy configuration + scoring (PURE module).
 *
 * Single source of truth for the EMA Momentum + Order Flow + Order Book
 * scoring used by BOTH engines:
 *   - paper book "layer2"  → convex/strategyEngine.ts (cron strategyTick)
 *   - LIVE MEXC book        → convex/liveBroker.ts    (cron liveEntryTick)
 *
 * Keeping this module pure (no Convex imports, no I/O) means the live engine
 * can import it from a "use node" action file, and any change to scoring or
 * defaults lands on paper + live together. The live book intentionally runs
 * the exact same config doc (strategyConfig "ema-momentum") that the paper
 * Layer 2 panel edits, so a live entry is what paper would have printed if
 * orders were real.
 */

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
  // disabled the gate returns BEFORE any order is placed.
  allowLong: boolean;
  allowShort: boolean;
  // Manual SESSION filters (front-end panel, 2026-09): per-side allowlists of
  // entry sessions ("asia" | "london" | "ldn-ny" | "ny" | "late"). EMPTY =
  // unrestricted (default). Same labels as sessionOf().
  longSessions: string[];
  shortSessions: string[];
  blocklist: string[];
  // 1H HTF trend gates (2026-09-06, shared paper + live via this doc): veto
  // entries that trade against the coin's 1H trend — SHORT while the 1H EMA
  // reads "up", LONG while it reads "down" (the mirror). The EMA period is
  // per side. EMA-period sweep over the closed layer2 book (run-htf-gate-sweep.ts)
  // put the SHORT sweet spot at 15 (blocked bucket 20.5% WR / PF 0.45 → book
  // short PnL -$48 → +$37). The LONG mirror was measured too and FAILED: at
  // every period 5-100 the 1H-down longs were the most profitable long bucket
  // (WR ~58-64%, PF >= 1.74), so the mirror ships behind htfGateLong=false —
  // flipping it on loses money on that sample.
  htfShortEma: number;
  htfLongEma: number;
  htfGateShort: boolean;
  htfGateLong: boolean;
}

export const DEFAULT_CONFIG: StrategyConfig = {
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
  // 1H HTF gates: see interface comment. Short gate = the 2026-09-03 mining
  // finding (SHORT vs up-1H: 19-22% WR) retuned to EMA 15 by the 09-06 sweep.
  // Long mirror default OFF — measured to destroy long PnL at every period.
  htfShortEma: 15,
  htfLongEma: 20,
  htfGateShort: true,
  htfGateLong: false,
};

/** Load a stored config record (any shape) with the shared defaults applied. */
export function resolveConfig(record: Record<string, any> | null | undefined): StrategyConfig {
  const c = record ?? {};
  return {
    emaFast: c.emaFast ?? DEFAULT_CONFIG.emaFast,
    emaSlow: c.emaSlow ?? DEFAULT_CONFIG.emaSlow,
    gapThreshold: c.gapThreshold ?? DEFAULT_CONFIG.gapThreshold,
    minScore: c.minScore ?? DEFAULT_CONFIG.minScore,
    minGap: c.minGap ?? DEFAULT_CONFIG.minGap,
    stopLossPct: c.stopLossPct ?? DEFAULT_CONFIG.stopLossPct,
    takeProfitPct: c.takeProfitPct ?? DEFAULT_CONFIG.takeProfitPct,
    spreadTight: c.spreadTight ?? DEFAULT_CONFIG.spreadTight,
    spreadWide: c.spreadWide ?? DEFAULT_CONFIG.spreadWide,
    atrSpikeMult: c.atrSpikeMult ?? DEFAULT_CONFIG.atrSpikeMult,
    feePct: c.feePct ?? DEFAULT_CONFIG.feePct,
    allowLong: c.allowLong ?? DEFAULT_CONFIG.allowLong,
    allowShort: c.allowShort ?? DEFAULT_CONFIG.allowShort,
    longSessions: c.longSessions ?? DEFAULT_CONFIG.longSessions,
    shortSessions: c.shortSessions ?? DEFAULT_CONFIG.shortSessions,
    bookWeight: c.bookWeight ?? DEFAULT_CONFIG.bookWeight,
    flowWeight: c.flowWeight ?? DEFAULT_CONFIG.flowWeight,
    fundingWeight: c.fundingWeight ?? DEFAULT_CONFIG.fundingWeight,
    blocklist: c.blocklist ?? DEFAULT_CONFIG.blocklist,
    htfShortEma: c.htfShortEma ?? DEFAULT_CONFIG.htfShortEma,
    htfLongEma: c.htfLongEma ?? DEFAULT_CONFIG.htfLongEma,
    htfGateShort: c.htfGateShort ?? DEFAULT_CONFIG.htfGateShort,
    htfGateLong: c.htfGateLong ?? DEFAULT_CONFIG.htfGateLong,
  };
}

/**
 * 1H trend classification for the HTF gates, computed the way the engines
 * read it at decision time: EMA(period) over the most recent <=60 CLOSED 1h
 * closes vs the prior bar's close. Returns undefined when there is not
 * enough history (callers treat undefined as "allow" — fail-open).
 */
export function htfTrendFromCloses(closes: number[], period: number): "up" | "down" | "flat" | undefined {
  const win = closes.length > 60 ? closes.slice(-60) : closes;
  if (win.length < 20) return undefined;
  const k = 2 / (period + 1);
  let value = win[0];
  for (let i = 1; i < win.length; i++) value = win[i] * k + value * (1 - k);
  const prevClose = win[win.length - 2];
  if (prevClose == null) return undefined;
  return value > prevClose ? "up" : value < prevClose ? "down" : "flat";
}

// ── EMA (kept local so this module is fully self-contained) ──

export function ema(data: number[], period: number): number[] {
  const result: number[] = [];
  const k = 2 / (period + 1);
  let prev = data[0];
  for (let i = 0; i < data.length; i++) {
    if (i === 0) {
      result.push(data[0]);
    } else {
      prev = data[i] * k + prev * (1 - k);
      result.push(prev);
    }
  }
  return result;
}

// ── Scoring ──

export interface SignalResult {
  side: "LONG" | "SHORT" | null;
  longScore: number;
  shortScore: number;
  reasons: string[];
  blockers: string[];
  emaFast: number;
  emaSlow: number;
}

export function computeLayer2Signal(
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
