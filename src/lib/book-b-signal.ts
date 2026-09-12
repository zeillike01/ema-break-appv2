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
 *      Intended as the fix for the largest measured defect: 68 of 375 layer2
 *      losers (29% of that book's total loss) had MFE < 0.25R with a mean
 *      time-to-peak of 0.7 bars — the entry bar's close WAS the extreme. A
 *      resting limit at a retracement of the bar's range either fills at a
 *      better price or does not fill at all, so the late cohort self-selects
 *      out instead of being filtered by a fitted rule.
 *      MEASURED OUTCOME (run-book-b.ts, 34 coins, Sep 2-11): the limit filled
 *      74-75% of setups, but it did NOT reduce cost per trade. It improves the
 *      fill price and the structural stop distance in the same proportion, and
 *      drag is costPct/stopPct, so the two cancel (0.200R vs 0.172R). Reported
 *      as a negative result, not quietly dropped.
 *      RE-MEASURED (Sept 12, after the break-search fix below; same command and
 *      same cache): 715 setups, 546 filled (76%), and the limit now DOES show
 *      the lower drag — 0.084R vs 0.106R per trade on the trailing exit and
 *      0.070R vs 0.092R on fixed TP. Every variant is still NET NEGATIVE in
 *      sample (best: limit + trail, +31.7R gross, -14.2R net, maxDD -39.5R), so
 *      the mechanism does what it was designed to do and the book is still not
 *      tradeable. The 0.200/0.172 pair above came from an earlier build of this
 *      lab; both are kept so the two are not confused for each other.
 *
 *   3. MAKER ENTRY. The limit is a resting order, so the entry leg pays the
 *      maker fee (0.02%) instead of the taker fee (0.06%). Cost is not a
 *      detail on this book: the layer2 ledger carried ~0.09R/trade of drag
 *      against a gross edge of ~0.
 *
 *   4. STRUCTURAL STOP. The stop sits beyond the pivot that defines the idea
 *      (plus a buffer), rather than at a fixed 1.5%. Clamped to
 *      [minRiskPct, maxRiskPct] — and that floor is the single most important
 *      number in this file: see the note on minRiskPct below.
 *
 * SETTLED (Sept 12) — the risk floor is NOT the defect, and no stop distance
 * rescues this book. run-book-b.ts now walks stop distance (1/1.5/2/3/4%)
 * against exit shape (four fixed targets and three trails) on the same cache.
 * 0 of 35 cells is net positive in sample; the best (3% stop + the settled
 * .5/.5/.25 trail) is still -8.4R over 418 trades — -0.020R per trade against
 * 0.044R/trade of drag. Widening the stop does buy back drag (0.084R -> 0.044R)
 * but gives up more gross edge than it saves (0.057R -> 0.024R per trade),
 * because R is normalised by the stop: a 3% stop needs a 3% move for +1R and
 * those moves are rarer. So the floor stays where the GEOMETRY put it — see the
 * minRiskPct note below — and the book stays research-only. It is not a knob
 * that was set wrong.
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
 * FIXED (Sept 12) — the break search was re-reading the pullback as a break.
 * The break a setup rests on is now the side's most recent same-direction cross
 * AT OR BEFORE the pivot, instead of the most recent cross anywhere in the
 * window. Before the fix, the ordinary sequence break → pullback THROUGH the
 * EMA → re-cross back over it → Higher Low confirmed was refused with "structure
 * formed before the EMA break", even though that pullback is the exact case the
 * spec's "price does not need to retest or touch the EMA 50 again" rule exists
 * to allow — the pullback was being punished twice. Found by writing the unit
 * tests this file claimed to have. Measured on the same 34 coins: 155 of 893 raw
 * long setups (17.4%) were refused by the old rule and fire now. The lab's trade
 * count moves less than that, because its replay allows one position per coin at
 * a time. See book-b-signal.test.ts, "needs no retest".
 *
 * NO-LOOK-AHEAD, three separate guarantees:
 *   · pivots need `pivotRight` bars to their right, so a swing point is only
 *     VISIBLE `pivotRight` bars later (same convention as htf-advisor.ts's
 *     PIVOT_L/PIVOT_R = 2/2), and the signal only fires on the bar that
 *     completes that confirmation;
 *   · the 4H filter reads only 4H bars that closed strictly BEFORE the signal
 *     bar opened;
 *   · each side is judged against ITS OWN EMA cross, and the break must PRECEDE
 *     the pivot the setup rests on — see the note on the break search below.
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
  // 12 bars = 3h. Long enough for a pullback to set up, short enough that the
  // break is still the same leg. Not tuned: it is the smallest window that can
  // contain a pivot (L+R=4 bars) plus a real pullback.
  setupMaxAgeBars: 12,
  limitRetracePct: 50,
  limitValidBars: 3,
  stopBufferPct: 0.15,
  rewardRisk: 2,
  // 1.5%, NOT a small number. The first cut of this book used a 0.4% floor and
  // the lab (run-book-b.ts) showed why that is a trap: a 2/2 pivot on 15m sits
  // only ~0.85-1.17% away, so the stop lands INSIDE one bar's noise and drag
  // (= costPct / stopPct) roughly TRIPLES — 0.17-0.21R/trade against layer2's
  // 0.070R. Worse, run-ratchet-replay.ts had already measured that a 1.0% stop
  // makes the whole result a coin flip on the intrabar assumption (a 28R spread
  // between its conservative and optimistic columns), collapsing to 0-7R only
  // from 1.5% up. With the floor at 1.5% the lab measured drag falling to
  // 0.084-0.106R and that spread collapsing to 2-3R. So the floor is set where
  // the geometry stops being a guess — not where it minimises the stop. The
  // pivot still sets the stop whenever it is FURTHER than this; the floor only
  // refuses to place it inside the noise. (Honest caveat from the lab: with the
  // floor at 1.5% it binds on ~90% of trades, so on 15m this book is in
  // practice running a fixed 1.5% stop and the pivot only sets its direction.)
  minRiskPct: 1.5,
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
 * and L=2/R=2 default). Restated here rather than imported because that copy is
 * typed to the other Kline interface, and forcing one of the two Kline types
 * through this module is worse than 12 duplicated lines. A pivot at `idx` is
 * only CONFIRMED at `idx + right` — callers must respect that (see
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

export type Side = "LONG" | "SHORT";

export interface BookBSignal {
  side: Side | null;
  /** Index of the signal bar — the pivot's confirmation bar. */
  signalIdx: number;
  signalTime: number;
  signalClose: number | null;
  /** The EMA cross that opened the setup for the chosen side. */
  breakIdx: number | null;
  breakTime: number | null;
  breakClose: number | null;
  /** The structural pivot the setup rests on (the HL for a long). */
  pivotIdx: number | null;
  pivotPrice: number | null;
  priorPivotPrice: number | null;
  /** 15m EMA at the signal bar. */
  ema: number | null;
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
  /** True when the risk FLOOR set the stop instead of the structural pivot. */
  riskFloored: boolean;
  reasons: string[];
  blockers: string[];
}

function emptySignal(bar: Candle | undefined, idx: number): BookBSignal {
  return {
    side: null,
    signalIdx: idx,
    signalTime: bar?.closeTime ?? 0,
    signalClose: bar?.close ?? null,
    breakIdx: null,
    breakTime: null,
    breakClose: null,
    pivotIdx: null,
    pivotPrice: null,
    priorPivotPrice: null,
    ema: null,
    htfClose: null,
    htfEma: null,
    htfTime: null,
    limitPrice: null,
    stopPrice: null,
    tpPrice: null,
    riskDist: null,
    riskPct: null,
    riskFloored: false,
    reasons: [],
    blockers: [],
  };
}

/**
 * The most recent bar index in `[from, to]` where price closed across the EMA
 * in the given direction. A cross, not merely "above": in a trend every bar is
 * "above", which would make the setup window meaningless.
 */
export function latestCross(
  closes: number[],
  emaSeries: number[],
  from: number,
  to: number,
  dir: "up" | "down",
): number | null {
  for (let i = to; i >= from; i--) {
    if (i < 1) break;
    const crossed =
      dir === "up"
        ? closes[i] > emaSeries[i] && closes[i - 1] <= emaSeries[i - 1]
        : closes[i] < emaSeries[i] && closes[i - 1] >= emaSeries[i - 1];
    if (crossed) return i;
  }
  return null;
}

interface Structure {
  ok: boolean;
  cur?: Pivot;
  prior?: Pivot;
  blocker?: string;
}

/**
 * Is the structure shift for `side` valid: two separated confirmed pivots, the
 * latest confirmed EXACTLY on the signal bar, and higher (long) / lower (short)
 * than the one before it?
 *
 * The EMA break is deliberately NOT tested here. Whether a break precedes this
 * pivot is decided by the caller, which searches only up to the pivot's index —
 * see the note on the break search in computeBookBSignal.
 */
function findStructure(
  side: Side,
  pivots: { highs: Pivot[]; lows: Pivot[] },
  cfg: BookBConfig,
  signalIdx: number,
): Structure {
  const all = side === "LONG" ? pivots.lows : pivots.highs;
  const confirmed = confirmedPivots(all, cfg.pivotRight, signalIdx);
  if (confirmed.length < 2) return { ok: false, blocker: "fewer than two confirmed pivots" };
  const cur = confirmed[confirmed.length - 1];
  const prior = confirmed[confirmed.length - 2];
  if (cur.idx + cfg.pivotRight !== signalIdx) {
    return { ok: false, blocker: "no pivot confirmed on this bar — waiting for confirmation" };
  }
  if (cur.idx - prior.idx < cfg.minPivotSep) {
    return { ok: false, blocker: "last two pivots too close to form a swing comparison" };
  }
  const shifted = side === "LONG" ? cur.price > prior.price : cur.price < prior.price;
  if (!shifted) {
    return {
      ok: false,
      blocker:
        side === "LONG"
          ? "no Higher Low — latest pivot low is not above the prior one"
          : "no Lower High — latest pivot high is not below the prior one",
    };
  }
  return { ok: true, cur, prior };
}

/**
 * Evaluate Book B at the LAST candle of `klines15`. Returns a signal object
 * with `side: null` plus blockers when there is no setup, so a caller can log
 * why.
 *
 * `klines4h` may be empty: the 4H filter then BLOCKS rather than silently
 * passing, because an unreadable filter is not a pass.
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

  // ── 1. Both sides' EMA crosses, each searched independently, for the
  // "is there a break at all" gate.
  // Taking only the MOST RECENT cross would be wrong: the spec says price does
  // not need to retest or hold the EMA after the break, and in practice a long
  // setup's pullback very often closes back through the EMA50. If that
  // down-close were allowed to become "the break", a valid Higher Low would be
  // judged as a short setup and the long would never fire. So each side is
  // measured against its own cross, and a side whose structure is invalid simply
  // drops out.
  const earliest = Math.max(1, signalIdx - cfg.setupMaxAgeBars);
  const upCross = latestCross(closes, emaSeries, earliest, signalIdx - 1, "up");
  const downCross = latestCross(closes, emaSeries, earliest, signalIdx - 1, "down");
  if (upCross == null && downCross == null) {
    out.blockers.push(
      `no EMA${cfg.emaPeriod} break in the last ${cfg.setupMaxAgeBars} bars`,
    );
    return out;
  }

  // ── 2. Structure first, then the break — and the break must come FIRST.
  //
  // The break is the side's most recent same-direction cross AT OR BEFORE the
  // pivot the setup rests on. Searching the whole window instead is subtle but
  // wrong, and cost real setups: after a break, price pulls back THROUGH the
  // EMA and then re-crosses back over it before the Higher Low is confirmed
  // (a very ordinary sequence). The latest up-cross is then that re-cross,
  // which sits AFTER the pivot, and the long was refused for "structure formed
  // before the EMA break" — i.e. the pullback had to be punished twice, and the
  // spec's "price does not need to retest or touch the EMA again" was violated
  // in the one case it was written for. Bounding the search by the pivot's index
  // keeps the real protection (a pump that crossed long ago cannot be used to
  // justify a swing that formed before it) without re-reading the pullback as a
  // fresh break.
  const pivots = findPivots(klines15, cfg.pivotLeft, cfg.pivotRight);
  const candidates = (["LONG", "SHORT"] as Side[]).map((side) => {
    const structure = findStructure(side, pivots, cfg, signalIdx);
    const breakIdx = structure.ok
      ? latestCross(
          closes,
          emaSeries,
          earliest,
          Math.min(structure.cur!.idx, signalIdx - 1),
          side === "LONG" ? "up" : "down",
        )
      : null;
    return { side, structure, breakIdx };
  });
  // Most recent BREAK is the side in force; the other is a fallback when the
  // primary side's structure is not there.
  const valid = candidates
    .filter((c) => c.structure.ok && c.breakIdx != null)
    .sort((a, b) => b.breakIdx! - a.breakIdx!);
  if (valid.length === 0) {
    for (const c of candidates) {
      out.blockers.push(
        c.structure.ok
          ? `${c.side.toLowerCase()}: no EMA${cfg.emaPeriod} break before the pivot the structure rests on`
          : `${c.side.toLowerCase()}: ${c.structure.blocker}`,
      );
    }
    const recent = Math.max(upCross ?? -1, downCross ?? -1);
    if (recent >= 0) {
      out.breakIdx = recent;
      out.breakTime = klines15[recent].closeTime;
      out.breakClose = closes[recent];
    }
    return out;
  }

  const chosen = valid[0];
  const side = chosen.side;
  const crossIdx = chosen.breakIdx!;
  const cur = chosen.structure.cur!;
  const prior = chosen.structure.prior!;
  out.breakIdx = crossIdx;
  out.breakTime = klines15[crossIdx].closeTime;
  out.breakClose = closes[crossIdx];
  out.pivotIdx = cur.idx;
  out.pivotPrice = cur.price;
  out.priorPivotPrice = prior.price;
  out.reasons.push(
    `${side === "LONG" ? "bullish" : "bearish"} EMA${cfg.emaPeriod} break at bar ${crossIdx}`,
  );
  out.reasons.push(
    side === "LONG"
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

  const htfAllows = side === "LONG" ? out.htfClose > out.htfEma : out.htfClose < out.htfEma;
  if (!htfAllows) {
    out.blockers.push(
      side === "LONG"
        ? `4H filter blocks LONG — 4H close ${out.htfClose.toPrecision(6)} is below the 4H EMA${cfg.htfEmaPeriod}`
        : `4H filter blocks SHORT — 4H close ${out.htfClose.toPrecision(6)} is above the 4H EMA${cfg.htfEmaPeriod}`,
    );
    return out;
  }
  out.reasons.push(
    `4H filter allows ${side} (close ${out.htfClose.toPrecision(6)} vs EMA${cfg.htfEmaPeriod} ${out.htfEma.toPrecision(6)})`,
  );

  if (side === "SHORT" && !cfg.allowShort) {
    out.blockers.push("SHORT setup found but the short side is disabled (allowShort=false)");
    return out;
  }

  // ── 4. Geometry. Limit retraces into the confirmation bar's range; the stop
  // sits beyond the structural pivot; the target is rewardRisk x that risk.
  const range = Math.max(signalBar.high - signalBar.low, signalBar.close * 0.0005);
  const retrace = (cfg.limitRetracePct / 100) * range;
  const limitPrice = side === "LONG" ? signalBar.close - retrace : signalBar.close + retrace;

  const buffer = (cfg.stopBufferPct / 100) * cur.price;
  let stopPrice = side === "LONG" ? cur.price - buffer : cur.price + buffer;

  const minRisk = (cfg.minRiskPct / 100) * limitPrice;
  const maxRisk = (cfg.maxRiskPct / 100) * limitPrice;
  let riskDist = side === "LONG" ? limitPrice - stopPrice : stopPrice - limitPrice;
  let floored = false;
  if (!(riskDist > 0) || riskDist < minRisk) {
    // Pivot is above the limit (long) or the buffer is too small — pin the stop
    // to the floor so the setup is still tradeable and R stays meaningful.
    riskDist = minRisk;
    stopPrice = side === "LONG" ? limitPrice - minRisk : limitPrice + minRisk;
    floored = true;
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
  out.riskFloored = floored;
  return out;
}
