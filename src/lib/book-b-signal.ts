/**
 * BOOK B — the "STRUCTURE" book (PURE module, entry only).
 *
 * A second book, deliberately defined by MECHANISMS rather than by more knobs.
 * The layer2 book ended up with ~40 stacked filters whose individual claims
 * ("backtest-validated on the Sep 2-8 stream") have repeatedly inverted on
 * closer inspection, because a 10-day book cannot support a parameter change.
 * So Book B adds no fitted thresholds. It differs from layer2 in four ways,
 * each of which answers a measured failure of the layer2 book:
 *
 *   1. STRUCTURE INSTEAD OF SCORE.
 *      layer2 buys on a weighted order-book + order-flow score (bookWeight 22,
 *      flowWeight 22, minScore 8, minGap 2) on EMA 5/20. Measured on 375
 *      production-stop trades that stack ran at 37.3% WR against a 36.6%
 *      breakeven — a 0.7pp cushion, i.e. no measurable information. Book B
 *      drops the score entirely and trades the structure the app was specified
 *      around: a 15m close beyond the EMA 50, then a CONFIRMED pivot Higher
 *      Low (long) or Lower High (short). No order flow, no order book.
 *
 *   2. LIMIT ENTRY AT A PULLBACK INSTEAD OF MARKET AT THE SIGNAL CLOSE.
 *      This is the fix for the single largest measured defect: 68 of 375
 *      losers (29% of the book's total loss) had MFE < 0.25R with a mean
 *      time-to-peak of 0.7 bars — the entry bar's close WAS the extreme. When
 *      the trigger is a momentum bar, entering at its close means entering at
 *      the top of a bar by construction. A resting limit at a retracement of
 *      that bar's range either fills at a better price or does not fill at
 *      all, so the late-entry cohort self-selects out instead of being
 *      filtered by a fitted rule.
 *
 *   3. MAKER ENTRY. The limit is a resting order, so the entry leg pays the
 *      maker fee instead of the taker fee. Cost is not a detail on this book:
 *      the layer2 ledger carried ~0.09R/trade of drag (~38R over 375 trades)
 *      against a gross edge of ~0, so cost was the entire story.
 *
 *   4. STRUCTURAL STOP. The stop sits beyond the pivot that defines the idea
 *      (with a small buffer), not at a fixed 1.5%. Two consequences: the stop
 *      is invalidated only when the structure is invalidated, and the stop
 *      distance varies with the structure instead of being pinned inside the
 *      noise. Clamped to [minRiskPct, maxRiskPct] so a degenerate pivot cannot
 *      produce a microscopic stop (which would make the R denominator absurd
 *      and multiply cost-in-R).
 *
 * Long-only by default (allowShort false): the short book measured a positive
 * GROSS R but negative dollars, and — decisively — no right tail (only 1 of 96
 * production-stop shorts ever reached +3R, vs 5% of longs). Without a tail, a
 * short needs a ~50% win rate at a 1R target just to break even, which is
 * exactly where it landed. The short logic is implemented and unit-tested so
 * the side can be enabled deliberately, not by default.
 *
 * WHAT THIS MODULE DOES NOT DO: no exits, no sizing, no I/O, no Convex. It
 * answers one question — "given these closed candles, is there a Book B setup,
 * and at what prices?" — so it can be replayed, unit-tested, and reused by the
 * engine later. Exit/trail logic lives with the caller (see run-book-b.ts).
 *
 * Only CLOSED candles are read. Pivots need `pivotRight` bars to their right,
 * so a pivot is only visible `pivotRight` bars after it forms (the same
 * convention as htf-advisor.ts's PIVOT_L/PIVOT_R = 2/2), and the 4H filter
 * reads only 4H bars that closed strictly before the signal bar opened.
 */

import { ema } from "./layer2-signal";

/**
 * Minimum candle shape. Deliberately structural so it accepts BOTH Kline
 * interfaces in this repo (`src/lib/types.ts`, which also carries isClosed, and
 * `src/lib/mexc/types.ts`, which is what fetchKlines returns) without dragging
 * either one into this module.
 */
export interface Candle {
  openTime: number;
  closeTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

export interface BookBConfig {
  /** Entry-TF EMA the break must clear. The spec's EMA 50. */
  emaPeriod: number;
  /** Filter-TF EMA. The spec's 4H EMA 75. */
  htfEmaPeriod: number;
  /** Pivot bars required on each side of a swing point. */
  pivotLeft: number;
  pivotRight: number;
  /** Minimum bars between the two pivots that form an HL / LH. */
  minPivotSep: number;
  /** How long after the EMA break a structure shift still counts. */
  setupMaxAgeBars: number;
  /** Limit retraces this % of the confirmation bar's range. 0 = market. */
  limitRetracePct: number;
  /** The limit stays live this many bars, then cancels. */
  limitValidBars: number;
  /** Stop sits this % beyond the structural pivot. */
  stopBufferPct: number;
  /** Reward:risk measured off the STRUCTURAL stop. */
  rewardRisk: number;
  /** Stop-distance floor/ceiling as % of the limit price. */
  minRiskPct: number;
  maxRiskPct: number;
  /** Short side off by default — see the header note. */
  allowShort: boolean;
}

export const DEFAULT_BOOK_B: BookBConfig = {
  emaPeriod: 50,
  htfEmaPeriod: 75,
  pivotLeft: 2,
  pivotRight: 2,
  minPivotSep: 3,
  // 12 bars = 3h. Long enough for the pullback to set up, short enough that the
  // break is still the same leg. Not tuned: it is the smallest window that can
  // contain a pivot (L+R=4 bars) plus a real pullback.
  setupMaxAgeBars: 12,
  limitRetracePct: 50,
  limitValidBars: 3,
  stopBufferPct: 0.15,
  rewardRisk: 2,
  minRiskPct: 0.4,
  maxRiskPct: 3.0,
  allowShort: false,
};

export interface Pivot {
  idx: number;
  price: number;
}

/**
 * Pivot highs/lows over a closed-candle series.
 *
 * Mirrors htf-advisor.ts's private findPivots (identical strict-both-sides test
 * and L=2/R=2 default). It is re-stated here rather than imported because that
 * copy is typed to the other Kline interface, and forcing one of the two Kline
 * types through this module is worse than 12 duplicated lines. A pivot at `idx`
 * is only CONFIRMED at `idx + right` — callers must respect that (see
 * confirmedPivots), which is what keeps the no-look-ahead guarantee.
 */
export function findPivots(
  k: Candle[],
  left = 2,
  right = 2,
): { highs: Pivot[]; lows: Pivot[] } {
  const highs: Pivot[] = [];
  const lows: Pivot[] = [];
  for (let i = left; i < k.length - right; i++) {
    let isH = true;
    let isL = true;
    for (let j = i - left; j <= i + right; j++) {
      if (j === i) continue;
      if (k[j].high >= k[i].high) isH = false;
      if (k[j].low <= k[i].low) isL = false;
    }
    if (isH) highs.push({ idx: i, price: k[i].high });
    if (isL) lows.push({ idx: i, price: k[i].low });
  }
  return { highs, lows };
}

/** Pivots whose right-hand confirmation bars have all closed by `lastIdx`. */
export function confirmedPivots(pivots: Pivot[], right: number, lastIdx: number): Pivot[] {
  return pivots.filter((p) => p.idx + right <= lastIdx);
}

export interface BookBSignal {
  side: "LONG" | "SHORT" | null;
  /** Index of the signal bar — the pivot's confirmation bar. */
  signalIdx: number;
  signalTime: number;
  /** Index/time of the EMA break that opened the setup. */
  breakIdx: number | null;
  breakTime: number | null;
  /** The structural pivot the setup rests on (the HL for a long). */
  pivotIdx: number | null;
  pivotPrice: number | null;
  priorPivotPrice: number | null;
  /** 15m EMA at the signal bar, and where price was relative to it. */
  ema: number | null;
  breakClose: number | null;
  /** Filter-TF read: last 4H bar that closed before the signal bar opened. */
  htfClose: number | null;
  htfEma: number | null;
  htfTime: number | null;
  /** Trade geometry, keyed off the LIMIT price. Null when side is null. */
  limitPrice: number | null;
  stopPrice: number | null;
  tpPrice: number | null;
  riskDist: number | null;
  riskPct: number | null;
  reasons: string[];
  blockers: string[];
}

function emptySignal(bar: Candle | undefined, idx: number): BookBSignal {
  return {
    side: null,
    signalIdx: idx,
    signalTime: bar?.closeTime ?? 0,
    breakIdx: null,
    breakTime: null,
    pivotIdx: null,
    pivotPrice: null,
    priorPivotPrice: null,
    ema: null,
    breakClose: null,
    htfClose: null,
    htfEma: null,
    htfTime: null,
    limitPrice: null,
    stopPrice: null,
    tpPrice: null,
    riskDist: null,
    riskPct: null,
    reasons: [],
    blockers: [],
  };
}

/**
 * Evaluate Book B at the LAST candle of `klines15`. Returns a signal object
 * with `side: null` plus blockers when there is no setup, so a caller can log
 * why.
 *
 * `klines4h` may be empty (the 4H filter then blocks both sides rather than
 * silently passing — an unreadable filter is not a pass).
 */
export function computeBookBSignal(
  klines15: Candle[],
  klines4h: Candle[],
  cfg: BookBConfig = DEFAULT_BOOK_B,
): BookBSignal {
  const signalIdx = klines15.length - 1;
  const out = emptySignal(klines15[signalIdx], signalIdx);
  if (signalIdx < 2) {
    out.blockers.push("not enough candles");
    return out;
  }

  const closes = klines15.map((c) => c.close);
  const emaSeries = ema(closes, cfg.emaPeriod);
  out.ema = emaSeries[signalIdx];

  // ── 1. The EMA break: a close that CROSSES the EMA, within the setup window.
  // A cross (not merely "above") is required, otherwise every bar of a trend is
  // a fresh "break" and the setup-age rule means nothing.
  const earliestBreak = Math.max(1, signalIdx - cfg.setupMaxAgeBars);
  let breakIdx: number | null = null;
  for (let i = signalIdx - 1; i >= earliestBreak; i--) {
    const upCross = closes[i] > emaSeries[i] && closes[i - 1] <= emaSeries[i - 1];
    const downCross = closes[i] < emaSeries[i] && closes[i - 1] >= emaSeries[i - 1];
    if (upCross || downCross) {
      breakIdx = i;
      break;
    }
  }
  if (breakIdx == null) {
    out.blockers.push(
      `no EMA${cfg.emaPeriod} break in the last ${cfg.setupMaxAgeBars} bars`,
    );
    return out;
  }
  const upBreak = closes[breakIdx] > emaSeries[breakIdx];
  out.breakIdx = breakIdx;
  out.breakTime = klines15[breakIdx].closeTime;
  out.breakClose = closes[breakIdx];
  out.reasons.push(
    `${upBreak ? "bullish" : "bearish"} EMA${cfg.emaPeriod} break at bar ${breakIdx}`,
  );

  // ── 2. The structure shift: a confirmed pivot that beats the previous one,
  // formed at/after the break, confirmed on THIS bar.
  const { highs, lows } = findPivots(klines15, cfg.pivotLeft, cfg.pivotRight);
  const confirmed = confirmedPivots(upBreak ? lows : highs, cfg.pivotRight, signalIdx);
  if (confirmed.length < 2) {
    out.blockers.push("fewer than two confirmed pivots");
    return out;
  }
  const cur = confirmed[confirmed.length - 1];
  const prior = confirmed[confirmed.length - 2];

  out.pivotIdx = cur.idx;
  out.pivotPrice = cur.price;
  out.priorPivotPrice = prior.price;

  if (cur.idx + cfg.pivotRight !== signalIdx) {
    out.blockers.push("no pivot confirmed on this bar — waiting for confirmation");
    return out;
  }
  if (cur.idx - prior.idx < cfg.minPivotSep) {
    out.blockers.push("last two pivots too close to form a swing comparison");
    return out;
  }
  if (cur.idx < breakIdx) {
    out.blockers.push("structure formed before the EMA break");
    return out;
  }
  const shifted = upBreak ? cur.price > prior.price : cur.price < prior.price;
  if (!shifted) {
    out.blockers.push(
      upBreak
        ? "no Higher Low — latest pivot low is not above the prior one"
        : "no Lower High — latest pivot high is not below the prior one",
    );
    return out;
  }
  out.reasons.push(
    upBreak
      ? `Higher Low confirmed (${cur.price.toPrecision(6)} > ${prior.price.toPrecision(6)})`
      : `Lower High confirmed (${cur.price.toPrecision(6)} < ${prior.price.toPrecision(6)})`,
  );

  // ── 3. Filter TF. Only 4H bars that closed BEFORE the signal bar opened, so
  // the filter cannot see the future it is filtering.
  const signalBar = klines15[signalIdx];
  let htfIdx = -1;
  for (let i = klines4h.length - 1; i >= 0; i--) {
    if (klines4h[i].closeTime <= signalBar.openTime) {
      htfIdx = i;
      break;
    }
  }
  if (htfIdx < cfg.htfEmaPeriod) {
    out.blockers.push(
      `4H filter unreadable (${htfIdx + 1} closed 4H bars, need ${cfg.htfEmaPeriod + 1})`,
    );
    return out;
  }
  const htfEmaSeries = ema(
    klines4h.slice(0, htfIdx + 1).map((c) => c.close),
    cfg.htfEmaPeriod,
  );
  out.htfClose = klines4h[htfIdx].close;
  out.htfEma = htfEmaSeries[htfIdx];
  out.htfTime = klines4h[htfIdx].closeTime;

  const htfAllows = upBreak ? out.htfClose > out.htfEma : out.htfClose < out.htfEma;
  if (!htfAllows) {
    out.blockers.push(
      upBreak
        ? `4H filter blocks LONG — 4H close ${out.htfClose.toPrecision(6)} is below the 4H EMA${cfg.htfEmaPeriod}`
        : `4H filter blocks SHORT — 4H close ${out.htfClose.toPrecision(6)} is above the 4H EMA${cfg.htfEmaPeriod}`,
    );
    return out;
  }
  out.reasons.push(
    `4H filter allows ${upBreak ? "LONG" : "SHORT"} (close ${out.htfClose.toPrecision(6)} vs EMA${cfg.htfEmaPeriod} ${out.htfEma.toPrecision(6)})`,
  );

  const side: "LONG" | "SHORT" = upBreak ? "LONG" : "SHORT";
  if (side === "SHORT" && !cfg.allowShort) {
    out.blockers.push("SHORT setup found but the short side is disabled (allowShort=false)");
    return out;
  }

  // ── 4. Geometry. Limit retraces into the confirmation bar's range; the stop
  // sits beyond the structural pivot; the target is rewardRisk x that risk.
  const range = Math.max(signalBar.high - signalBar.low, signalBar.close * 0.0005);
  const retrace = (cfg.limitRetracePct / 100) * range;
  let limitPrice =
    side === "LONG" ? signalBar.close - retrace : signalBar.close + retrace;

  const buffer = (cfg.stopBufferPct / 100) * cur.price;
  let stopPrice = side === "LONG" ? cur.price - buffer : cur.price + buffer;

  const minRisk = (cfg.minRiskPct / 100) * limitPrice;
  const maxRisk = (cfg.maxRiskPct / 100) * limitPrice;
  let riskDist = side === "LONG" ? limitPrice - stopPrice : stopPrice - limitPrice;
  if (!(riskDist > 0) || riskDist < minRisk) {
    // Pivot is above the limit (long) or the buffer is too small — pin the stop
    // to the floor so the setup is still tradeable and R stays meaningful.
    riskDist = minRisk;
    stopPrice = side === "LONG" ? limitPrice - minRisk : limitPrice + minRisk;
  } else if (riskDist > maxRisk) {
    riskDist = maxRisk;
    stopPrice = side === "LONG" ? limitPrice - maxRisk : limitPrice + maxRisk;
  }
  const tpPrice =
    side === "LONG"
      ? limitPrice + cfg.rewardRisk * riskDist
      : limitPrice - cfg.rewardRisk * riskDist;

  out.side = side;
  out.limitPrice = limitPrice;
  out.stopPrice = stopPrice;
  out.tpPrice = tpPrice;
  out.riskDist = riskDist;
  out.riskPct = (riskDist / limitPrice) * 100;
  return out;
}
