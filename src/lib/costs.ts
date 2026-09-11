/**
 * TRADING COSTS — SINGLE SOURCE OF TRUTH (2026-09-11 red-team audit fix).
 *
 * Before this module every lab carried its own cost constants: backtest.ts
 * charged 0.06% taker / 0.02% maker but defaulted slippage and funding to
 * ZERO, backtest-regime-adaptive-v3.ts charged 0.04% (under the real 0.06%),
 * and run-regime-short-backtest.ts used 3 bps of slippage. Three different
 * cost worlds, so "it's profitable in backtest" meant three different things
 * and none of them matched live.
 *
 * All values are PERCENT of notional unless the name says otherwise, matching
 * backtest.ts's existing convention (0.06 = 0.06%).
 *
 * MEXC USDT-perp taker is 0.06% and maker 0.02% (see strategyEngine.ts
 * TAKER_FEE/MAKER_FEE and paperTrading.ts MEXC_*_FEE_PCT). Slippage defaults
 * are deliberately adverse: market entries pay 3 bps, stop/trail exits pay
 * 5 bps (stops trade INTO a moving market, so they slip more than entries).
 * Funding is a per-8h-window cost, always charged against the position.
 *
 * Changing a number here changes every lab AND the engines — that is the
 * point. Add a test before changing values.
 */

export interface CostModel {
  /** Taker fee per side, % of notional (market entry + stop/trail exit). */
  takerFeePct: number;
  /** Maker fee per side, % of notional (resting limit TP exit). */
  makerFeePct: number;
  /** Adverse slippage on a market ENTRY, % of price. */
  entrySlipPct: number;
  /** Adverse slippage on a market STOP/TRAIL exit, % of price (TP is maker, no slip). */
  exitSlipPct: number;
  /** Funding paid per full 8h window held, % of notional, always adverse. */
  fundingPctPer8h: number;
}

/** The one cost model every strategy uses. */
export const COSTS: CostModel = {
  takerFeePct: 0.06,
  makerFeePct: 0.02,
  entrySlipPct: 0.03,
  exitSlipPct: 0.05,
  fundingPctPer8h: 0.01,
};

/** 15m bars in one 8h funding window (used by the labs' funding accrual). */
export const BARS_PER_8H = 32;

/** Fraction-space helpers for labs that keep everything in decimal form. */
export const COST_FRACTIONS = {
  takerFee: COSTS.takerFeePct / 100,
  makerFee: COSTS.makerFeePct / 100,
  entrySlip: COSTS.entrySlipPct / 100,
  exitSlip: COSTS.exitSlipPct / 100,
  fundingPer8h: COSTS.fundingPctPer8h / 100,
} as const;

/**
 * ROUND-TRIP cost of one trade in R, given the stop distance as a percent of
 * price. A trade cannot show a profit below this many R, so any claimed edge
 * must clear it. Used by labs' verdict lines to make fee drag explicit.
 */
export function roundTripCostR(stopLossPct: number, slippageRounds = 2): number {
  if (stopLossPct <= 0) return Infinity;
  const feePct = COSTS.takerFeePct + COSTS.makerFeePct;
  const slipPct = slippageRounds * COSTS.entrySlipPct;
  return (feePct + slipPct) / stopLossPct;
}

/** Break-even win rate for a symmetric-ish profile with `avgWinR` per win. */
export function breakEvenWinRate(avgWinR: number, costR: number): number {
  // p*avgWinR - (1-p)*(1+costR) = 0  →  p = (1+costR) / (avgWinR + 1 + costR)
  const denom = avgWinR + 1 + costR;
  return denom > 0 ? (1 + costR) / denom : 1;
}
