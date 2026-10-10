/**
 * WOLFE ANALYTICS — pure logic for the Wolfe logging + tuning layer.
 *
 * Nothing here decides entries or exits. It (a) describes a detected Wolfe
 * pattern with features, (b) measures post-signal excursions, (c) turns closed
 * paper trades into the report metrics, and (d) applies the tuning gates.
 * The Convex layer (src/convex/wolfeLog.ts, wolfeOutcomes.ts) only stores and
 * reads these results. Field-by-field meaning: WOLFE_ANALYTICS_README.md.
 *
 * ASSUMPTIONS (no spec supplied — defaults, change here and bump CODE_VERSION):
 *   - ts = bar OPEN time in UTC ms (the bar the detector read).
 *   - R = the stop distance = 1 ATR(14) at entry (STOP_ATRS = 1).
 *   - EPA = the 1-4 line projected to the signal bar (classic Wolfe target).
 *   - Sweet zone = point 5 undercuts the 1-3 line by 0..1 ATR.
 *   - Session buckets by UTC hour of the signal bar's open.
 */
import { ema } from "./luxphase2/indicators";
import type { Bars } from "./luxphase2/indicators";
import type { Cache } from "./luxphase2/engine";

export const CODE_VERSION = "wolfe-analytics-v2";
export const WOLFE_CONFIG = {
  swingLength: "multi-length zigzag 2-100 (LuxAlgo Detector default), right=1",
  symmetryRule: "LuxAlgo margin 0.70 (leg-duration ratio) + angle 0.70 (channel)",
  stopRule: "beyond the point-5 sweet-zone extreme (1xATR fallback)",
  targetRule: "1-4 EPA line touch (2R fallback when EPA unfavourable)",
  exitRule: "EPA touch at bar close (backtest) / shared 5-min exit tick on stored EPA bracket (live); 400-bar pattern-kill proxy",
  riskPerTrade: 0.01,
  confirmationRule: "zone-end close back inside the 1-3 line after a recorded 1-3 break (point 5)",
  codeVersion: CODE_VERSION,
  backtestExpectancyR: 0.15, // WOLFE_BOOK_JOURNAL.md: R/trade ≈ +0.1–0.2R
};

/** Deterministic FNV-1a hash of a JSON object with sorted keys. */
export function configHash(obj: Record<string, unknown>): string {
  const canon = JSON.stringify(obj, Object.keys(obj).sort());
  let h = 0x811c9dc5;
  for (let k = 0; k < canon.length; k++) {
    h ^= canon.charCodeAt(k);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

export type Direction = "long" | "short";
export interface Point { ts: number; price: number }
export type ConfirmationType = "hammer" | "engulfing" | "pin" | "none";

export interface SignalFeatures {
  direction: Direction;
  ts: number;
  p1: Point; p2: Point; p3: Point; p4: Point; p5: Point;
  waveBars: number[];          // bars for legs 1→2, 2→3, 3→4, 4→5
  waveSlopesAtr: number[];     // (price change / bars) / ATR, per leg
  symmetryRatio: number | undefined; // |p3-p1| / |p4-p2|
  channelWidthAtr: number | undefined;
  overshootAtr: number | undefined;  // positive = p5 undercut the 1-3 line (ATR units)
  sweetZone: boolean;
  epaPrice: number | undefined;
  entryToEpaAtr: number | undefined; // favourable distance to EPA
  entryToEpaR: number | undefined;
  projectedEtaBars: number | undefined;
  confirmation: ConfirmationType;
  barsP5ToEntry: number;
  trend4h: "up" | "down" | "flat" | undefined;
  withTrend: "with" | "against" | "neutral" | undefined;
  atr14: number;
  atrPercentile: number | undefined;
  volVsAvg20: number | undefined;
  session: "asia" | "europe" | "us" | "late";
  dayOfWeek: number;
  distanceToKeyLevelAtr: number | undefined;
  entryPrice: number;
  atrPctAtEntry: number;
}

const lineAt = (a: { i: number; px: number }, b: { i: number; px: number }, k: number) =>
  a.px + ((b.px - a.px) * (k - a.i)) / Math.max(1, b.i - a.i);

const sessionOf = (hourUtc: number): SignalFeatures["session"] =>
  hourUtc < 7 ? "asia" : hourUtc < 13 ? "europe" : hourUtc < 21 ? "us" : "late";

export function classifyConfirmation(b: Bars, i: number, dir: Direction): ConfirmationType {
  const o = b.o[i], c = b.c[i], h = b.h[i], l = b.l[i];
  const range = h - l;
  if (!(range > 0)) return "none";
  const body = Math.abs(c - o);
  const top = Math.max(o, c), bot = Math.min(o, c);
  const upperWick = h - top, lowerWick = bot - l;
  const bull = c > o, bear = c < o;
  if (i > 0) {
    const po = b.o[i - 1], pc = b.c[i - 1];
    const pTop = Math.max(po, pc), pBot = Math.min(po, pc);
    if (dir === "long" && bull && pc < po && top >= pTop && bot <= pBot && body > 0) return "engulfing";
    if (dir === "short" && bear && pc > po && top >= pTop && bot <= pBot && body > 0) return "engulfing";
  }
  if (dir === "long" && bull && lowerWick >= 0.6 * range) return "pin";
  if (dir === "short" && bear && upperWick >= 0.6 * range) return "pin";
  if (dir === "long" && lowerWick >= 2 * body && upperWick <= body) return "hammer";
  if (dir === "short" && upperWick >= 2 * body && lowerWick <= body) return "hammer";
  return "none";
}

/** 4H trend from COMPLETE 4H buckets only (no look-ahead into the open bucket). */
export function trend4hAt(b: Bars, i: number): SignalFeatures["trend4h"] {
  const buckets = new Map<number, { close: number; lastIdx: number }>();
  for (let k = 0; k <= i; k++) {
    const key = Math.floor(b.t[k] / 14_400_000);
    buckets.set(key, { close: b.c[k], lastIdx: k });
  }
  const currentKey = Math.floor(b.t[i] / 14_400_000);
  const complete = [...buckets.entries()]
    .filter(([key]) => key < currentKey) // a bucket before the signal's bucket is closed
    .sort((a, bb) => a[0] - bb[0])
    .map(([, v]) => v.close);
  if (complete.length < 50) return undefined;
  const e = ema(complete, 50);
  const last = complete[complete.length - 1];
  const ref = e[e.length - 1];
  if (!(ref > 0)) return undefined;
  const gap = (last - ref) / ref;
  if (Math.abs(gap) < 0.001) return "flat";
  return gap > 0 ? "up" : "down";
}

export interface ExtractInput {
  bars: Bars;
  cache: Cache;
  i: number;
  direction: Direction;
  pivots: { i: number; px: number; dir: number }[]; // lastPivots(...) output, length 5
  equity?: number;
}

/** Feature vector for one detected pattern. Pure; every field may be undefined when undefined. */
export function extractSignalFeatures(x: ExtractInput): SignalFeatures {
  const { bars: b, cache: c, i, direction: dir, pivots } = x;
  const [p1, p2, p3, p4, p5] = pivots;
  const atr = c.atr14[i];
  const entry = b.c[i];
  const safeAtr = atr > 0 ? atr : undefined;
  const toAtr = (v: number) => (safeAtr ? v / safeAtr : undefined);
  const sign = dir === "long" ? 1 : -1;

  const legs = [[p1, p2], [p2, p3], [p3, p4], [p4, p5]];
  const waveBars = legs.map(([a, bb]) => bb.i - a.i);
  const waveSlopesAtr = legs.map(([a, bb]) => {
    const per = (bb.px - a.px) / Math.max(1, bb.i - a.i);
    return safeAtr ? per / safeAtr : 0;
  });
  const leg24 = Math.abs(p4.px - p2.px);
  const symmetryRatio = leg24 > 0 ? Math.abs(p3.px - p1.px) / leg24 : undefined;

  const line13 = (k: number) => lineAt(p1, p3, k);
  const line14 = (k: number) => lineAt(p1, p4, k);
  const line24 = (k: number) => lineAt(p2, p4, k);
  const overshootAtr = toAtr(sign === 1 ? line13(p5.i) - p5.px : p5.px - line13(p5.i));
  const channelWidthAtr = toAtr(Math.abs(line13(i) - line24(i)));

  const epaPrice = line14(i);
  const favourable = (epaPrice - entry) * sign;
  const entryToEpaAtr = toAtr(favourable);
  const pace = Math.abs(p5.px - p4.px) / Math.max(1, p5.i - p4.i);
  const projectedEtaBars =
    favourable <= 0 ? 0 : pace > 0 ? Math.ceil(favourable / pace) : undefined;

  const vols = b.v.slice(Math.max(0, i - 19), i + 1);
  const volAvg = vols.reduce((a, v) => a + v, 0) / Math.max(1, vols.length);
  const volVsAvg20 = volAvg > 0 ? b.v[i] / volAvg : undefined;

  const atrWindow = c.atr14.slice(Math.max(0, i - 99), i + 1).filter((v) => v > 0);
  const atrPercentile = atrWindow.length && safeAtr
    ? atrWindow.filter((v) => v <= safeAtr).length / atrWindow.length
    : undefined;

  let distanceToKeyLevelAtr: number | undefined = undefined;
  if (safeAtr) {
    let best = Infinity;
    for (let k = Math.max(0, i - 100); k < i; k++) {
      const px = c.swHi[k] === 1 ? b.h[k] : c.swLo[k] === 1 ? b.l[k] : undefined;
      if (px != undefined) best = Math.min(best, Math.abs(entry - px));
    }
    if (Number.isFinite(best)) distanceToKeyLevelAtr = best / safeAtr;
  }

  const trend4h = trend4hAt(b, i);
  let withTrend: SignalFeatures["withTrend"] = undefined;
  if (trend4h === "flat") withTrend = "neutral";
  else if (trend4h) withTrend = (dir === "long") === (trend4h === "up") ? "with" : "against";

  const d = new Date(b.t[i]);
  return {
    direction: dir,
    ts: b.t[i],
    p1: { ts: b.t[p1.i], price: p1.px },
    p2: { ts: b.t[p2.i], price: p2.px },
    p3: { ts: b.t[p3.i], price: p3.px },
    p4: { ts: b.t[p4.i], price: p4.px },
    p5: { ts: b.t[p5.i], price: p5.px },
    waveBars,
    waveSlopesAtr,
    symmetryRatio,
    channelWidthAtr,
    overshootAtr,
    sweetZone: overshootAtr != undefined && overshootAtr >= 0 && overshootAtr <= 1,
    epaPrice,
    entryToEpaAtr,
    entryToEpaR: entryToEpaAtr,
    projectedEtaBars,
    confirmation: classifyConfirmation(b, i, dir),
    barsP5ToEntry: i - p5.i,
    trend4h,
    withTrend,
    atr14: atr,
    atrPercentile,
    volVsAvg20,
    session: sessionOf(d.getUTCHours()),
    dayOfWeek: d.getUTCDay(),
    distanceToKeyLevelAtr,
    entryPrice: entry,
    atrPctAtEntry: safeAtr ? (100 * atr) / entry : 0,
  };
}

/** Post-signal excursion in R (R = 1 ATR at signal). Bars must start AFTER the signal bar. */
export function excursionAfter(
  bars: { high: number; low: number }[],
  entry: number,
  atr: number,
  dir: Direction,
): { mfeR: number; maeR: number } | undefined {
  if (!bars.length || !(atr > 0)) return undefined;
  let fav = 0, adv = 0;
  for (const bar of bars) {
    const up = (bar.high - entry) / atr;
    const down = (entry - bar.low) / atr;
    const favBar = dir === "long" ? up : down;
    const advBar = dir === "long" ? down : up;
    fav = Math.max(fav, favBar);
    adv = Math.max(adv, advBar);
  }
  return { mfeR: fav, maeR: adv };
}

export const EXIT_REASONS = ["target", "stop", "time stop", "invalidation", "manual"] as const;
export type ExitReason = (typeof EXIT_REASONS)[number];

/** Maps the paper book's close reason strings to the tuning-question taxonomy. */
export function mapExitReason(reason: string | undefined): ExitReason {
  switch (reason) {
    case "Take Profit": return "target";
    case "Stop Loss": return "stop";
    case "signal": return "invalidation"; // SMA20 cross = trend invalidation
    case "Horizon": return "time stop";
    default: return "manual";
  }
}

/** Narrows a stored exitReason string; anything unrecognised is "manual". */
export function asExitReason(s: string): ExitReason {
  return (EXIT_REASONS as readonly string[]).includes(s) ? (s as ExitReason) : "manual";
}

export interface TradeLike {
  entryTs: number;
  realizedR: number;
  exitReason: ExitReason;
  barsHeld: number | undefined;
  etaBars: number | undefined;
  mfeR: number | undefined;
  maeR: number | undefined;
  pctToEpa: number | undefined;
  dims: {
    symmetry: string;
    overshoot: string;
    trend: string;
    confirmation: string;
    atrRegime: string;
    session: string;
    regime?: string;
  };
}

export interface Metrics {
  n: number;
  winRate: number | undefined;
  avgWinR: number | undefined;
  avgLossR: number | undefined;
  expectancyR: number | undefined;
  profitFactor: number | undefined;
  maxDrawdownR: number;
  longestLosingStreak: number;
  sampleStatus: "insufficient" | "thin" | "ok";
}

export const MIN_SEGMENT = 30;
export const PREFERRED_SEGMENT = 50;
export const DRAWDOWN_REVIEW_R = 10;

export function computeMetrics(trades: TradeLike[]): Metrics {
  const rs = [...trades].sort((a, b) => a.entryTs - b.entryTs).map((t) => t.realizedR);
  const n = rs.length;
  const wins = rs.filter((r) => r > 0);
  const losses = rs.filter((r) => r <= 0);
  const sum = (a: number[]) => a.reduce((s, x) => s + x, 0);
  let eq = 0, peak = 0, maxDd = 0, streak = 0, longest = 0;
  for (const r of rs) {
    eq += r;
    peak = Math.max(peak, eq);
    maxDd = Math.max(maxDd, peak - eq);
    if (r <= 0) { streak++; longest = Math.max(longest, streak); } else streak = 0;
  }
  const grossLoss = Math.abs(sum(losses));
  return {
    n,
    winRate: n ? wins.length / n : undefined,
    avgWinR: wins.length ? sum(wins) / wins.length : undefined,
    avgLossR: losses.length ? sum(losses) / losses.length : undefined,
    expectancyR: n ? sum(rs) / n : undefined,
    profitFactor: grossLoss > 0 ? sum(wins) / grossLoss : undefined,
    maxDrawdownR: maxDd,
    longestLosingStreak: longest,
    sampleStatus: n < MIN_SEGMENT ? "insufficient" : n < PREFERRED_SEGMENT ? "thin" : "ok",
  };
}

/** Holdout = most recent 20% by entry time. Tuning uses only the first 80%. */
export function splitHoldout(trades: TradeLike[]) {
  const sorted = [...trades].sort((a, b) => a.entryTs - b.entryTs);
  const cut = Math.floor(sorted.length * 0.8);
  const tuning = sorted.slice(0, cut);
  const holdout = sorted.slice(cut);
  const half = Math.floor(tuning.length / 2);
  return { tuning, holdout, olderHalf: tuning.slice(0, half), newerHalf: tuning.slice(half) };
}

export function segmentBy(trades: TradeLike[], dim: keyof TradeLike["dims"]) {
  const groups = new Map<string, TradeLike[]>();
  for (const t of trades) {
    const k = t.dims[dim] ?? "unknown";
    groups.set(k, [...(groups.get(k) ?? []), t]);
  }
  return Object.fromEntries([...groups.entries()].map(([k, v]) => [k, computeMetrics(v)]));
}

export const bucketSymmetry = (r: number | undefined) =>
  r == undefined ? "unknown" : r < 0.8 ? "<0.8" : r <= 1.25 ? "0.8-1.25" : ">1.25";
export const bucketOvershoot = (a: number | undefined) =>
  a == undefined ? "unknown" : a < 0 ? "inside" : a <= 0.5 ? "0-0.5" : a <= 1 ? "0.5-1" : ">1";
export const bucketAtrRegime = (p: number | undefined) =>
  p == undefined ? "unknown" : p < 0.33 ? "low" : p < 0.67 ? "mid" : "high";

/**
 * Tuning gate for ONE candidate change vs. a baseline. Returns recommend=false
 * with every failing rule listed. The holdout is never passed in here.
 */
export function evaluateChange(input: {
  baseline: TradeLike[];
  candidate: TradeLike[];
  regimeOf: (t: TradeLike) => string;
}) {
  const reasons: string[] = [];
  const cand = computeMetrics(input.candidate);
  const base = computeMetrics(input.baseline);
  if (cand.n < MIN_SEGMENT) reasons.push(`candidate has ${cand.n} trades; need 30+ before judging`);
  if (cand.maxDrawdownR >= DRAWDOWN_REVIEW_R) reasons.push(`drawdown ${cand.maxDrawdownR.toFixed(1)}R ≥ ${DRAWDOWN_REVIEW_R}R — flag for review, do not tune`);
  const { olderHalf: bOld, newerHalf: bNew } = splitHoldout(input.baseline);
  const { olderHalf: cOld, newerHalf: cNew } = splitHoldout(input.candidate);
  const better = (c: TradeLike[], b: TradeLike[]) => {
    const ce = computeMetrics(c).expectancyR, be = computeMetrics(b).expectancyR;
    return ce != undefined && be != undefined && ce > be;
  };
  if (!(better(cOld, bOld) && better(cNew, bNew))) reasons.push("expectancy does not improve in BOTH older and newer halves");
  const regimes = new Set(input.candidate.map(input.regimeOf));
  if (regimes.size < 2) reasons.push(`only ${regimes.size} market regime(s); need 2+`);
  return {
    recommend: reasons.length === 0,
    sampleSize: cand.n,
    before: { expectancyR: base.expectancyR, n: base.n },
    after: { expectancyR: cand.expectancyR, n: cand.n },
    reasons,
  };
}

export function reportWarnings(
  trades: TradeLike[],
  byDim: Record<string, Record<string, Metrics>>,
  overall: Metrics,
  holdoutMetrics: Metrics,
): string[] {
  const w: string[] = [
    "Tuning rules: one parameter change per configVersion; judge only at 30+ trades; holdout (most recent 20%) is never tuned on.",
  ];
  for (const [dim, segs] of Object.entries(byDim)) {
    for (const [k, m] of Object.entries(segs)) {
      if (m.sampleStatus === "insufficient") w.push(`INSUFFICIENT DATA: ${dim}=${k} has ${m.n} trades (<30) — no recommendations.`);
      else if (m.sampleStatus === "thin") w.push(`thin sample: ${dim}=${k} has ${m.n} trades (prefer 50+).`);
    }
  }
  if (overall.maxDrawdownR >= DRAWDOWN_REVIEW_R) w.push(`REVIEW: max drawdown ${overall.maxDrawdownR.toFixed(1)}R ≥ ${DRAWDOWN_REVIEW_R}R — flagged, not tuned.`);
  if (overall.expectancyR != undefined && Math.abs(overall.expectancyR - WOLFE_CONFIG.backtestExpectancyR) > 0.25) {
    w.push(`GAP: forward expectancy ${overall.expectancyR.toFixed(2)}R vs backtest ${WOLFE_CONFIG.backtestExpectancyR}R — check slippage, fees, overfit.`);
  }
  if (holdoutMetrics.n < 10) w.push(`holdout has only ${holdoutMetrics.n} trades — too few to read.`);
  if (trades.length === 0) w.push("No closed trades yet.");
  return w;
}

export function percentiles(values: number[], ps: number[]) {
  const s = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (!s.length) return Object.fromEntries(ps.map((p) => [`p${p}`, undefined]));
  return Object.fromEntries(
    ps.map((p) => [`p${p}`, s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]]),
  );
}

/** Count of missing bars in a sorted series of bar open times at a fixed step. */
export function countMissingBars(openTimes: number[], stepMs: number): number {
  let missing = 0;
  for (let k = 1; k < openTimes.length; k++) {
    const gap = openTimes[k] - openTimes[k - 1];
    if (gap > stepMs) missing += Math.round(gap / stepMs) - 1;
  }
  return missing;
}

export interface SignalRowLite {
  taken: boolean;
  direction: string;
  outcome48?: { mfeR: number; maeR: number; complete: boolean };
  dims: { symmetry: string; overshoot: string; trend: string; confirmation: string; atrRegime: string; session: string };
  regime: string;
}

export function dimsOf(f: {
  symmetryRatio?: number | undefined;
  overshootAtr?: number | undefined;
  withTrend?: string | undefined;
  confirmation?: string | undefined;
  atrPercentile?: number | undefined;
  session?: string | undefined;
  trend4h?: string | undefined;
}) {
  return {
    symmetry: bucketSymmetry(f.symmetryRatio ?? undefined),
    overshoot: bucketOvershoot(f.overshootAtr ?? undefined),
    trend: f.withTrend ?? "unknown",
    confirmation: f.confirmation ?? "none",
    atrRegime: bucketAtrRegime(f.atrPercentile ?? undefined),
    session: f.session ?? "unknown",
    regime: f.trend4h ?? "unknown",
  };
}

/**
 * Full per-configVersion report. Pure: the Convex action gathers rows and calls this.
 * Tuning comparisons use only the first 80% (tuning set); the holdout is reported
 * separately and never influences a recommendation.
 */
export function buildVersionReport(input: {
  trades: TradeLike[];
  signals: SignalRowLite[];
  previousTrades?: TradeLike[];
  previousVersionLabel?: string;
}) {
  const trades = input.trades;
  const { tuning, holdout } = splitHoldout(trades);
  const overall = computeMetrics(trades);
  const holdoutM = computeMetrics(holdout);
  const tuningM = computeMetrics(tuning);
  const dims = ["symmetry", "overshoot", "trend", "confirmation", "atrRegime", "session"] as const;
  const byDim = Object.fromEntries(dims.map((d) => [d, segmentBy(trades, d)]));
  const winners = trades.filter((t) => t.realizedR > 0);
  const progress = trades.map((t) => t.pctToEpa).filter((x): x is number => x != undefined);
  const reasons = trades.reduce<Record<string, number>>((acc, t) => {
    acc[t.exitReason] = (acc[t.exitReason] ?? 0) + 1;
    return acc;
  }, {});
  const withOutcome = input.signals.filter((s) => s.outcome48?.complete);
  const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : undefined);
  const takenOut = withOutcome.filter((s) => s.taken);
  const skippedOut = withOutcome.filter((s) => !s.taken);
  const outcomeSummary = (xs: SignalRowLite[]) => ({
    n: xs.length,
    avgMfeR: avg(xs.map((s) => s.outcome48!.mfeR)),
    avgMaeR: avg(xs.map((s) => s.outcome48!.maeR)),
  });
  const comparison = input.previousTrades
    ? evaluateChange({
        baseline: input.previousTrades,
        candidate: trades,
        regimeOf: (t) => t.dims.regime ?? "unknown",
      })
    : undefined;
  return {
    overall,
    tuningSet: tuningM,
    holdout: holdoutM,
    byDim,
    maeOfWinners: percentiles(winners.map((t) => t.maeR ?? NaN), [50, 90, 100]),
    mfeVsEpa: {
      n: progress.length,
      medianPctToEpa: percentiles(progress, [50]).p50,
      shareReachingHalfEpa: progress.length ? progress.filter((p) => p >= 50).length / progress.length : undefined,
      targetBeforeEtaRate: trades.length
        ? trades.filter((t) => t.exitReason === "target" && t.etaBars != undefined && t.barsHeld != undefined && t.barsHeld <= t.etaBars).length / trades.length
        : undefined,
    },
    // Chart series (capped so the stored report stays small).
    equityCurveR: (() => {
      let cum = 0;
      return [...trades]
        .sort((a, b) => a.entryTs - b.entryTs)
        .map((t) => ({ entryTs: t.entryTs, cumR: (cum += t.realizedR) }))
        .slice(-500);
    })(),
    maeWinnersR: winners.map((t) => t.maeR).filter((x): x is number => x != undefined).slice(-500),
    mfeEpaProgress: progress.slice(-500),
    exitReasons: reasons,
    takenVsSkipped: { taken: outcomeSummary(takenOut), skipped: outcomeSummary(skippedOut) },
    versionComparison: comparison
      ? { previousVersion: input.previousVersionLabel ?? "previous", ...comparison }
      : undefined,
    warnings: reportWarnings(trades, byDim, overall, holdoutM),
  };
}
