/**
 * SHORT-ONLY BOOK — 15m exit manager (pure).
 *
 * The entry engine (engine.ts) deliberately hands the open position to "the
 * exit manager" (step 26) and never looks at it again: `onFifteenMinClose`
 * returns early on IN_TRADE. This module is that manager's decision function —
 * the same split as the rest of the short-entry package, so the bracket rule is
 * unit-testable without a clock, a database or a network read.
 *
 * THE CONTRACT
 * Callers pass CLOSED 15m bars and the trade's frozen brackets, and receive
 * either "no exit" or the level that was breached. It does not price slippage,
 * fees or funding — the shared close path (paperTrading.closePaperTrade) owns
 * the P&L convention, exactly as it does for every other book.
 *
 * WHY THE FILL BAR IS SKIPPED
 * A sell-stop fills intrabar at an unknown moment. If that same bar's high
 * later touches the stop, the bar alone cannot say whether the stop came after
 * the fill or before it. Treating the fill bar as tradeable would let a
 * single wide candle open AND stop a position at two prices the market never
 * offered in that order. Exits therefore start on the first bar that OPENS
 * after the fill — the one interval whose ordering is known.
 *
 * WHY BOTH-LEVELS-IN-ONE-BAR RESOLVES TO THE STOP
 * Same uncertainty, opposite bias. When one bar spans the stop and TP1, the
 * honest answer is "unknown", and a forward test must not book the favourable
 * one: the pessimistic branch is the only verdict that cannot inflate the
 * book's record. (The layer2 exit resolver applies the same rule.)
 */

import type { OhlcvBar } from "./config";

export type ShortExitReason = "stop" | "tp1";

export interface OpenShortBracket {
  /** Actual fill price recorded on the trade. */
  entry: number;
  /** Stop-buy trigger (above entry for a short). */
  stop: number;
  /** First target, bought back below entry. */
  tp1: number;
  /** Open time of the bar the position was filled on. */
  fillTime: number;
}

export interface ShortExitDecision {
  reason: ShortExitReason;
  /** Level used for the close, before slippage. */
  price: number;
  /** Open time of the bar that produced the exit. */
  atTime: number;
  /** Bars the position was held (fill bar excluded). */
  barsHeld: number;
  /** Human-readable fill detail for the tick log. */
  detail: string;
}

/**
 * Evaluate the bracket on closed 15m bars.
 *
 * Gap handling: a bar that OPENS beyond a level fills at the open, not at the
 * level — a stop opens worse (higher) and TP1 better (lower). Slippage on top
 * of that is the close path's job, so this stays a pure price selection.
 *
 * Returns the FIRST breach in bar order; once a bar has resolved the trade the
 * walk stops, so a later bar can never reverse the verdict.
 */
export function evaluateShortExit(
  bars: readonly OhlcvBar[],
  trade: OpenShortBracket,
): ShortExitDecision | null {
  const { stop, tp1, fillTime } = trade;
  if (!(stop > 0) || !(tp1 > 0) || !(tp1 < stop)) return null;

  let held = 0;
  for (const bar of bars) {
    if (bar.openTime <= fillTime) continue;
    held++;
    const stopPrice = Math.max(stop, bar.open);
    const tpPrice = Math.min(tp1, bar.open);

    // Stop first: a bar that spans both levels is recorded as the stop (see the
    // module header). Ordering inside the bar is unknowable, so this branch is
    // also what makes the rule stable under 15m bar granularity.
    if (bar.high >= stop) {
      return {
        reason: "stop",
        price: stopPrice,
        atTime: bar.openTime,
        barsHeld: held,
        detail:
          bar.open >= stop
            ? `gapped through stop: open ${bar.open} >= stop ${stop}`
            : `high ${bar.high} >= stop ${stop}`,
      };
    }
    if (bar.low <= tp1) {
      return {
        reason: "tp1",
        price: tpPrice,
        atTime: bar.openTime,
        barsHeld: held,
        detail:
          bar.open <= tp1
            ? `gapped through TP1: open ${bar.open} <= TP1 ${tp1}`
            : `low ${bar.low} <= TP1 ${tp1}`,
      };
    }
  }
  return null;
}
