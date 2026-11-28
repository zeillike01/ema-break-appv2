/**
 * DOWN-BLOCK FORWARD TEST — pure scoring. (2026-10-25)
 *
 * WHAT THIS MEASURES
 * The BTC 4h DOWN-BLOCK refuses BOTH sides while the regime is "down". It is
 * LIVE-ONLY since 2026-11-27: the live book reads `btcRegimeDownBlockLive`
 * (default ON), while the paper engine has no down-block and keeps trading the
 * tape — paper is the sensor the refusal is measured against. The retired
 * shared key `btcRegimeDownBlock` is stored but read by nothing.
 * Its evidence is a historical cohort study (Jun–Jul grind: SHORT-in-down
 * −84.3R). This module prices the cohort FORWARD, one setup at a time, so the
 * live record can confirm or refute it instead of re-reading the same backtest.
 *
 * THE PRE-REGISTERED TEST (fixed before the first row was recorded, so the
 * result cannot be tuned after the fact):
 *   - entry   = the CLOSE of the 15m signal bar the engine evaluated;
 *   - bracket = 1.5% adverse stop, 1R favourable target (so a symmetric ±1.5%),
 *               which is the same adverse distance the veto-counterfactual lab
 *               and the paper book's default stop already use;
 *   - window  = the first 16 closed 15m bars after the signal bar (4 hours);
 *   - resolve = FIRST TOUCH. When a single bar contains both levels the STOP
 *               wins — the conservative convention, never the flattering one;
 *   - no stop/target touch → settle at the 4h mark, R = markPct / stopPct.
 *
 * R is therefore "risk units at a 1.5% stop": a stop is −1R, a target +1R.
 * `meanR < 0` means the refusal SAVED money; `meanR > 0` means it cost money.
 *
 * Pure functions only — no I/O, no clock, no database — so the convention is
 * pinned by unit test rather than restated in prose.
 */
import type { Kline } from "./types";

/** Stop distance as % of entry — the book's default adverse bracket. */
export const FORWARD_STOP_PCT = 1.5;
/** Target in R. 1R = the stop distance, so the target sits ±1.5% too. */
export const FORWARD_TARGET_R = 1;
/** Forward window in 15m bars: 16 × 15m = 4h. */
export const FORWARD_WINDOW_BARS = 16;
/** One 15m tick, ms — the bar grid the signal/capture clocks ride on. */
export const FORWARD_TICK_MS = 15 * 60 * 1000;
/** The regime's own bar. Dedupe unit AND the clustering unit for statistics. */
export const FORWARD_BUCKET_MS = 4 * 60 * 60 * 1000;

export type ForwardResult = "stop" | "target" | "time";

/** The 4h bucket a signal bar belongs to. */
export function forwardBucket(barClose: number): number {
  return Math.floor(barClose / FORWARD_BUCKET_MS) * FORWARD_BUCKET_MS;
}

/** `${pair}:${side}:${bucket}` — the capture's dedupe key. */
export function forwardKey(pair: string, side: string, barClose: number): string {
  return `${pair}:${side}:${forwardBucket(barClose)}`;
}

/**
 * The signal bar's closeTime, with the tick's own clock as a snapped fallback.
 *
 * `strategySignals.signalBarClose` is written on rejection rows, but it is
 * optional in the schema. The engine reads the NEWEST CLOSED bar at tick time,
 * so when the field is missing that bar is the one that closed just before the
 * tick: snapping the tick down to the 15m grid recovers it exactly. A raw tick
 * timestamp is NOT a bar identity — storing it makes the row unpriceable
 * (closeTime never equals a wall-clock tick). Returns null when neither value
 * is a usable clock reading, so the caller records nothing instead of a row
 * that can never settle.
 */
export function resolveSignalBar(
  signalBarClose: unknown,
  decisionAt: unknown,
  tickMs = FORWARD_TICK_MS,
): number | null {
  const usable = (n: unknown): n is number =>
    typeof n === "number" && Number.isFinite(n) && n > 0;
  if (usable(signalBarClose)) return signalBarClose;
  if (usable(decisionAt)) return Math.floor(decisionAt / tickMs) * tickMs;
  return null;
}

export interface BracketScore {
  result: ForwardResult;
  /** Signed R, in stop units: stop = −1, target = +1, time = mark/stop. */
  r: number;
  /** Best favourable excursion, % of entry (positive = the trade worked). */
  mfePct: number;
  /** Worst adverse excursion, % of entry (positive = how far it went against). */
  maePct: number;
  /** Signed move at the settle bar, % (positive = the trade worked). */
  markPct: number;
  /** Price the position would have exited at. */
  settlePx: number;
  /** Bars used, so a truncated window is visible in the record. */
  barsUsed: number;
}

/**
 * Score one refused candidate against a symmetric bracket.
 *
 * `bars` must be the CLOSED bars AFTER the signal bar, in chronological order.
 * Returns null when it cannot be scored (no bars, bad entry price) — callers
 * retry rather than inventing an outcome.
 */
export function scoreForwardBracket(
  side: "LONG" | "SHORT",
  entryPx: number,
  bars: readonly Kline[],
  opts: { stopPct?: number; targetR?: number; maxBars?: number } = {},
): BracketScore | null {
  const stopPct = opts.stopPct ?? FORWARD_STOP_PCT;
  const targetR = opts.targetR ?? FORWARD_TARGET_R;
  const maxBars = opts.maxBars ?? FORWARD_WINDOW_BARS;
  if (!Number.isFinite(entryPx) || entryPx <= 0 || stopPct <= 0) return null;
  if (!bars.length || maxBars <= 0) return null;

  const targetPct = stopPct * targetR;
  // SHORT profits as price falls; LONG profits as price rises.
  const dir = side === "SHORT" ? -1 : 1;
  const stopPx = entryPx * (1 - (dir * stopPct) / 100);
  const targetPx = entryPx * (1 + (dir * targetPct) / 100);

  let mfePct = 0;
  let maePct = 0;
  const walk = bars.slice(0, maxBars);

  for (let i = 0; i < walk.length; i++) {
    const b = walk[i]!;
    // Favourable excursion: the low for a short, the high for a long.
    const favourable = side === "SHORT" ? (entryPx - b.low) / entryPx : (b.high - entryPx) / entryPx;
    // Adverse excursion: the high for a short, the low for a long.
    const adverse = side === "SHORT" ? (b.high - entryPx) / entryPx : (entryPx - b.low) / entryPx;
    mfePct = Math.max(mfePct, favourable * 100);
    maePct = Math.max(maePct, adverse * 100);

    const hitStop = side === "SHORT" ? b.high >= stopPx : b.low <= stopPx;
    const hitTarget = side === "SHORT" ? b.low <= targetPx : b.high >= targetPx;

    // Ties resolve to the STOP: a bar that tags both levels is not evidence of
    // a clean target fill, and intrabar order is unknowable from OHLC alone.
    if (hitStop) {
      return { result: "stop", r: -1, mfePct, maePct, markPct: -stopPct, settlePx: stopPx, barsUsed: i + 1 };
    }
    if (hitTarget) {
      return { result: "target", r: targetR, mfePct, maePct, markPct: targetPct, settlePx: targetPx, barsUsed: i + 1 };
    }
  }

  const last = walk[walk.length - 1]!;
  const markPct = (dir * (last.close - entryPx) * 100) / entryPx;
  return { result: "time", r: markPct / stopPct, mfePct, maePct, markPct, settlePx: last.close, barsUsed: walk.length };
}

export interface ForwardRowLike {
  side: string;
  result?: string | null;
  r?: number | null;
  mfePct?: number | null;
  maePct?: number | null;
  flowBias?: number | null;
  signalBarClose?: number | null;
}

/**
 * THE FLOW-STAGE COHORT — side-aware, because the gate is.
 *
 * The DOWN-BLOCK fires BEFORE `cfg.shortFlowGate`, and that gate is SHORT-ONLY
 * ("SHORT needs flowBias < 0", strategyEngine; there is no long flow gate). So
 * "would the flow stage have killed this anyway?" only has an answer on the
 * SHORT side. The first cut of this record split the whole cohort on the raw
 * `flowBias < 0` sign and called it the honest one: that put LONG refusals —
 * which never meet a flow gate — into a cohort about what the flow gate does.
 *
 * `flowBias === 0` counts as silent: it is both a balanced 5s window and the
 * "no trades caught" default, and the gate blocks on `>= 0` either way.
 */
export function shortFlowConfirmed(row: { side: string; flowBias?: number | null }): boolean {
  return row.side === "SHORT" && Number(row.flowBias ?? 0) < 0;
}

export function shortFlowSilent(row: { side: string; flowBias?: number | null }): boolean {
  return row.side === "SHORT" && Number(row.flowBias ?? 0) >= 0;
}

/**
 * THE ANTI-CHASE SPLIT (2026-10-26) — the one condition that separated winning
 * from losing refused SHORTs in the 2026-10-25 down block.
 *
 * Swept read-only over all 1,427 SHORT refusals of that block (every 15m row,
 * scored with the bracket above). `emaSpreadPct` is (emaFast − emaSlow) / emaSlow,
 * so a negative reading means the fast EMA already sits BELOW the slow one:
 *   · fast EMA ≥0.5% below the slow EMA          → −0.164R (n=495, 38% WR)
 *   · last closed 4h bar range ≥1.8% of price     → −0.079R (n=928, 46% WR)
 *   · neither (clean tape)                        → +0.229R (n=419, 62% WR)
 * The split held in the recorder's own settled rows too (−0.445R vs −0.002R),
 * and it is a plateau, not a spike: thresholds from −0.3…−0.6% and 1.4…1.8%
 * all keep the clean cohort at +0.23…+0.32R. Mechanically it is anti-chase —
 * a wide 4h bar plus EMAs already far overhead means the flush has happened.
 *
 * NOT A GATE. No entry, size or release reads this; it only labels rows so the
 * card can price the two cohorts forward. The aggregate alone cannot show it:
 * the block totals read ≈ +0.04R while the clean cohort reads +0.23R.
 *
 * Returns null when the row cannot be classified (not a SHORT, or either
 * reading missing — rows captured before 2026-10-26 carry no spread/range).
 */
export const SHORT_ANTI_CHASE_SPREAD_MIN_PCT = -0.5;
export const SHORT_ANTI_CHASE_RANGE_MAX_PCT = 1.8;

export function shortAntiChaseCohort(row: {
  side: string;
  emaSpreadPct?: number | null;
  h4RangePct?: number | null;
}): "clean" | "extended" | null {
  if (row.side !== "SHORT") return null;
  const spread = row.emaSpreadPct;
  const range = row.h4RangePct;
  if (typeof spread !== "number" || !Number.isFinite(spread)) return null;
  if (typeof range !== "number" || !Number.isFinite(range)) return null;
  return spread > SHORT_ANTI_CHASE_SPREAD_MIN_PCT && range < SHORT_ANTI_CHASE_RANGE_MAX_PCT
    ? "clean"
    : "extended";
}

/**
 * THE FINE-TUNE CUTS (2026-10-28) — the two axes the 52.9-day replay left
 * standing, recorded rather than acted on.
 *
 * Depth separated the refused cohort far more than the slope's LEVEL did:
 * across 2026-09-05…10-28 the LONG refusals taken 12–24h into a down run
 * (run 3–6 bars) averaged +0.70R in the first half and +0.47R in the second —
 * the only band that held in both — while every LONG band past 12 bars was
 * negative. Direction (slope rising vs falling) did NOT survive the split: it
 * flipped sign between halves, which is why this module records it instead of
 * gating on it.
 *
 * Both classifiers are label-only. No gate, size or entry reads them.
 */
export const DEPTH_BANDS = [
  { label: "1–2", lo: 1, hi: 2 },
  { label: "3–6", lo: 3, hi: 6 },
  { label: "7–12", lo: 7, hi: 12 },
  { label: "13+", lo: 13, hi: Number.POSITIVE_INFINITY },
] as const;

/** Depth band of a refusal, or null when the row carries no reading. */
export function depthBand(runBars: unknown): string | null {
  if (typeof runBars !== "number" || !Number.isFinite(runBars) || runBars < 1) return null;
  for (const b of DEPTH_BANDS) {
    if (runBars >= b.lo && runBars <= b.hi) return b.label;
  }
  return null;
}

/**
 * DEEP-RUN SLOPE REVERSAL WATCH (2026-11-05) — record-only.
 *
 * The 2026-10-29 broad reversal was captured as two adjacent 4h buckets at
 * depth 28–29 whose slope delta was barely positive (+0.0097pp / +0.0071pp,
 * inside the flat band). The block refused 58 LONGs and 42 SHORTs in those
 * buckets; the LONG refusals won almost all of their brackets (+52.47R) while
 * the SHORT refusals lost almost all of theirs (−34.38R), a net cost of
 * +18.10R to the block. That is the event this label exists to surface.
 *
 * "Deep" is the card's 13+ depth band, NOT a new gate threshold. "Reversal" is
 * the slope stopping its fall (flat) or turning up (rising); a still-falling
 * slope is not a reversal. The label only buckets settled rows for the watch —
 * no entry, size or gate reads it.
 */
export const DEEP_RUN_REVERSAL_MIN_BARS = 13;

export function deepRunSlopeReversal(row: {
  btcRegimeRunBars?: number | null;
  btcSlopeDeltaPct?: number | null;
}): boolean {
  const depth = row.btcRegimeRunBars;
  if (typeof depth !== "number" || !Number.isFinite(depth) || depth < DEEP_RUN_REVERSAL_MIN_BARS) {
    return false;
  }
  const direction = slopeDirectionBand(row.btcSlopeDeltaPct);
  return direction === "flat" || direction === "rising";
}

/** Inside this band the slope is treated as flat (±0.01pp per 4h bar). */
export const SLOPE_FLAT_BAND_PCT = 0.01;

/** Which way the EMA75 slope moved against the previous closed bar. */
export function slopeDirectionBand(delta: unknown): "falling" | "flat" | "rising" | null {
  if (typeof delta !== "number" || !Number.isFinite(delta)) return null;
  if (delta < -SLOPE_FLAT_BAND_PCT) return "falling";
  if (delta > SLOPE_FLAT_BAND_PCT) return "rising";
  return "flat";
}

/**
 * MONITOR STATE (2026-10-28) — is the down-block record collecting, draining,
 * parked, or stale?
 *
 * The user-requested automation: while BTC is in `chop` (or `up`) nothing about
 * the down-block should be scanned, and it must resume on its own the moment
 * the label returns to `down`. DERIVED, never stored — a toggled flag can drift
 * out of step with the label the gate actually reads, and then the record is
 * silent for a reason nobody can see. Deriving it from the same cached verdict
 * makes "parked" and "the gate is not refusing" the same fact.
 *
 * `draining` exists because stopping the resoler at the flip would abandon the
 * rows captured in the final bucket before it — the ones closest to the
 * reversal, and the only rows the 12–24h window is ever measured on. Draining
 * runs until nothing is open, then parks.
 *
 * `stale` exists because `regimeFresh` is not optional (2026-10-28 audit). The
 * capture job deliberately does NOT skip on a missing or stale cache — a cache
 * miss costs reads, never a row — so in that window it keeps scanning whatever
 * the last label said. Reporting `parked` there claimed a pause that was not
 * happening. Freshness is the capture guard's own predicate, passed in rather
 * than re-derived, so the two can never disagree.
 */
export type MonitorState = "active" | "draining" | "parked" | "stale";

export function monitorState(
  label: string | null | undefined,
  openRows: number,
  regimeFresh: boolean,
): MonitorState {
  if (label === "down") return "active";
  if (!regimeFresh) return "stale";
  return Number(openRows) > 0 ? "draining" : "parked";
}

/**
 * When the CURRENT label began, from the newest closed bar and its run length.
 * `barOpenTime` is the newest CLOSED 4h bar and `runBars` counts bars of the
 * current label ending there, so the flip bar opened `runBars − 1` bars back.
 * Null when either reading is missing — never 0, which would read as 1970.
 */
export function regimeFlipAt(
  barOpenTime: number | null | undefined,
  runBars: number | null | undefined,
): number | null {
  if (typeof barOpenTime !== "number" || !Number.isFinite(barOpenTime) || barOpenTime <= 0) return null;
  const run = typeof runBars === "number" && Number.isFinite(runBars) && runBars >= 1 ? Math.floor(runBars) : 1;
  return barOpenTime - (run - 1) * FORWARD_BUCKET_MS;
}

export interface CohortStats {
  n: number;
  wins: number;
  losses: number;
  timeouts: number;
  winRate: number | null;
  netR: number;
  meanR: number | null;
  medMfePct: number | null;
  medMaePct: number | null;
  /** Distinct 4h buckets behind `n` (0 when rows carry no bar identity). */
  buckets: number;
  /**
   * Mean of per-bucket means — the cluster-robust reading of the same rows.
   *
   * Refusals inside one 4h bucket are ONE market event: a broad selloff gets
   * every pair refused at once, so `n` counts correlated rows. This averages
   * within the bucket first and then across buckets, which is the honest
   * effective sample. Reported next to `meanR`; the pre-registered verdict
   * still reads `meanR` (the rule was fixed before the first row existed).
   */
  meanRCluster: number | null;
}

const EMPTY: CohortStats = {
  n: 0,
  wins: 0,
  losses: 0,
  timeouts: 0,
  winRate: null,
  netR: 0,
  meanR: null,
  medMfePct: null,
  medMaePct: null,
  buckets: 0,
  meanRCluster: null,
};

function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
}

/** Aggregate settled rows. Rows without a numeric `r` are ignored. */
export function summarizeCohort(rows: readonly ForwardRowLike[]): CohortStats {
  const scored = rows.filter((r) => typeof r.r === "number" && Number.isFinite(r.r));
  if (!scored.length) return { ...EMPTY };
  const rs = scored.map((r) => r.r as number);
  const wins = rs.filter((r) => r > 0).length;
  const losses = rs.filter((r) => r < 0).length;
  const netR = rs.reduce((a, b) => a + b, 0);

  // Cluster by 4h bucket (see CohortStats.meanRCluster). Rows without a usable
  // bar identity cannot be clustered; they still count in the raw figures.
  const byBucket = new Map<number, number[]>();
  for (const r of scored) {
    const bar = r.signalBarClose;
    if (typeof bar !== "number" || !Number.isFinite(bar) || bar <= 0) continue;
    const k = forwardBucket(bar);
    byBucket.set(k, [...(byBucket.get(k) ?? []), r.r as number]);
  }
  const bucketMeans = [...byBucket.values()].map((xs) => xs.reduce((a, b) => a + b, 0) / xs.length);

  return {
    n: scored.length,
    wins,
    losses,
    timeouts: scored.filter((r) => r.result === "time").length,
    winRate: (wins / scored.length) * 100,
    netR,
    meanR: netR / scored.length,
    medMfePct: median(scored.map((r) => Number(r.mfePct ?? 0))),
    medMaePct: median(scored.map((r) => Number(r.maePct ?? 0))),
    buckets: byBucket.size,
    meanRCluster: bucketMeans.length ? bucketMeans.reduce((a, b) => a + b, 0) / bucketMeans.length : null,
  };
}

export type Verdict = "helping" | "costing" | "flat" | "insufficient";

/**
 * The pre-committed reading of the forward record.
 *
 * `n >= 30` is the repo's standing bar for saying anything at all (see the
 * shadow-tag journal). Inside that, ±0.05R per setup is the "flat" band — the
 * band is deliberately narrow because the whole question is the SIGN of the
 * cohort's expectancy, and a block that saves less than 5% of a risk unit per
 * refused setup is not worth the trades it costs elsewhere.
 */
export const FORWARD_MIN_N = 30;
export const FORWARD_FLAT_BAND_R = 0.05;

export function forwardVerdict(stats: CohortStats): Verdict {
  if (stats.n < FORWARD_MIN_N || stats.meanR == null) return "insufficient";
  if (stats.meanR <= -FORWARD_FLAT_BAND_R) return "helping";
  if (stats.meanR >= FORWARD_FLAT_BAND_R) return "costing";
  return "flat";
}
