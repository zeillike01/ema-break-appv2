/**
 * Per-pair strategy configuration — tuned from 90-day backtests.
 *
 * BTC:  EMA 41, 79.8% WR, 2.991R avg, PF 15.82
 * ETH:  EMA 50, 72.9% WR, 2.644R avg, PF 10.75
 * HYPE: EMA 11, 37.3% WR, 0.866R avg, PF 2.38
 */
export interface PairConfig {
  ema15m: number;      // EMA period for 15m entry
  ema4h: number;       // (reserved for future per-pair 4H EMA filter)
  slPct: number;       // Stop loss as decimal (0.003 = 0.3%)
  tpPct: number;       // Take profit as decimal (0.012 = 1.2%)
  maxLev: number;      // Max leverage (Hyperliquid cap)
  riskPct: number;     // Max risk per trade as decimal (0.01 = 1% of account)
  /** Confirmation timeframe: "3m" or "5m" */
  confirmTf: string;
  /** EMA period on the confirmation timeframe */
  confirmEma: number;
  /** Pivot lookback for HL/LH detection (90d friction sweep: LB5 best quality; ENA kept at LB4) */
  pivotLookback: number;
}

export const PAIR_CONFIGS: Record<string, PairConfig> = {
  BTC:  { ema15m: 41, ema4h: 75, slPct: 0.003, tpPct: 0.012, maxLev: 40, riskPct: 0.025, confirmTf: "", confirmEma: 0, pivotLookback: 5 },
  ETH:  { ema15m: 50, ema4h: 75, slPct: 0.003, tpPct: 0.012, maxLev: 25, riskPct: 0.025, confirmTf: "3m", confirmEma: 31, pivotLookback: 5 },
  HYPE: { ema15m: 11, ema4h: 75, slPct: 0.003, tpPct: 0.012, maxLev: 10, riskPct: 0.03, confirmTf: "3m", confirmEma: 31, pivotLookback: 5 },
  SOL:  { ema15m: 50, ema4h: 75, slPct: 0.003, tpPct: 0.012, maxLev: 20, riskPct: 0.025, confirmTf: "3m", confirmEma: 31, pivotLookback: 5 },
  DOGE: { ema15m: 50, ema4h: 75, slPct: 0.003, tpPct: 0.012, maxLev: 20, riskPct: 0.025, confirmTf: "3m", confirmEma: 31, pivotLookback: 5 },
  // Scanner finds (90d MEXC): NEAR +1.56R, ONDO +1.47R, PUMPFUN +1.72R — beat SOL's +1.12R
  NEAR: { ema15m: 50, ema4h: 75, slPct: 0.003, tpPct: 0.012, maxLev: 20, riskPct: 0.025, confirmTf: "3m", confirmEma: 31, pivotLookback: 5 },
  ONDO: { ema15m: 50, ema4h: 75, slPct: 0.003, tpPct: 0.012, maxLev: 20, riskPct: 0.025, confirmTf: "3m", confirmEma: 31, pivotLookback: 5 },
  // Candidate eval (90d MEXC, friction-inclusive): INJ WR 61.6% PF 3.40 DD -14.9% — replaces ONDO (52.4% / 2.31 / -30.2%)
  INJ:  { ema15m: 50, ema4h: 75, slPct: 0.003, tpPct: 0.012, maxLev: 50, riskPct: 0.025, confirmTf: "3m", confirmEma: 31, pivotLookback: 5 },
  // Candidate eval runner-up: ENA WR 55.0% PF 2.81 DD -18.1%, $133M daily volume
  // (kept at LB4 — the LB sweep showed LB5 degrades it: PF 2.87 → 2.35)
  ENA:  { ema15m: 50, ema4h: 75, slPct: 0.003, tpPct: 0.012, maxLev: 50, riskPct: 0.025, confirmTf: "3m", confirmEma: 31, pivotLookback: 4 },
  // 10-pair book additions (90d MEXC friction backtests):
  //   FARTCOIN $2,486 / PF 2.67 / DD -18.1% · AAVE $1,754 / 2.52 / -18.1%
  //   HYPE best risk-adjusted of 33 tested (DD -13.4%, PF 2.73) — keeps its own tuned config below
  //   ARB $1,242 / 2.43 / -24.4%
  FARTCOIN: { ema15m: 50, ema4h: 75, slPct: 0.003, tpPct: 0.012, maxLev: 50, riskPct: 0.025, confirmTf: "3m", confirmEma: 31, pivotLookback: 5 },
  AAVE:     { ema15m: 50, ema4h: 75, slPct: 0.003, tpPct: 0.012, maxLev: 50, riskPct: 0.025, confirmTf: "3m", confirmEma: 31, pivotLookback: 5 },
  ARB:      { ema15m: 50, ema4h: 75, slPct: 0.003, tpPct: 0.012, maxLev: 50, riskPct: 0.025, confirmTf: "3m", confirmEma: 31, pivotLookback: 5 },
  PUMPFUN: { ema15m: 50, ema4h: 75, slPct: 0.003, tpPct: 0.012, maxLev: 20, riskPct: 0.025, confirmTf: "3m", confirmEma: 31, pivotLookback: 5 },
  DOT:   { ema15m: 50, ema4h: 75, slPct: 0.003, tpPct: 0.012, maxLev: 20, riskPct: 0.025, confirmTf: "3m", confirmEma: 31, pivotLookback: 5 }, // scanner 90d: +1.66R — replaces BTC
};

/** Get config for a coin, falling back to defaults */
export function getPairConfig(coin: string): PairConfig {
  return PAIR_CONFIGS[coin] ?? { ema15m: 50, ema4h: 75, slPct: 0.003, tpPct: 0.012, maxLev: 40, riskPct: 0.025, confirmTf: "3m", confirmEma: 31, pivotLookback: 5 };
}

/**
 * Size step (minimum increment) per coin on Hyperliquid.
 * BTC: 0.001, ETH: 0.01, HYPE: 1
 */
export const SIZE_STEP: Record<string, number> = {
  BTC: 0.001,
  ETH: 0.01,
  HYPE: 1,
};

/**
 * Risk-based position sizing.
 *
 * Formula:
 *   Risk Amount = Account Balance × Risk %
 *   Position Size (coin) = Risk Amount / (Entry Price × SL %)
 *
 * Example (BTC, $937 account, 1% risk, 0.3% SL, $72,000):
 *   Risk = $937 × 0.01 = $9.37
 *   Size = $9.37 / ($72,000 × 0.003) = 0.0434 BTC
 *   Notional = 0.0434 × $72,000 = $3,124
 *   Margin (40x) = $3,124 / 40 = $78
 *   If stopped: loss = $9.37 (1% of account)
 */
export function calculatePositionSize(
  accountBalance: number,
  entryPrice: number,
  coin: string,
  leverageCap?: number,
  /** Optional override for the pair's risk% — used by the concurrency ladder */
  effectiveRiskPct?: number,
): number {
  const cfg = getPairConfig(coin);
  const maxLev = leverageCap ?? cfg.maxLev;

  // Risk amount in USDC
  const riskAmount = accountBalance * (effectiveRiskPct ?? cfg.riskPct);

  // Position size in coin units
  // Risk per 1x = entryPrice * slPct (the distance to SL)
  // With leverage, the notional can be larger, but risk stays the same
  const sizeCoin = riskAmount / (entryPrice * cfg.slPct);

  // Round down to size step
  const step = SIZE_STEP[coin] ?? 0.001;
  const roundedSize = Math.floor(sizeCoin / step) * step;

  // Ensure margin doesn't exceed available balance
  const notional = roundedSize * entryPrice;
  const marginRequired = notional / maxLev;
  if (marginRequired > accountBalance * 0.8) {
    // Cap at 80% of account to leave buffer for fees
    const safeNotional = accountBalance * 0.8 * maxLev;
    const safeSize = Math.floor(safeNotional / entryPrice / step) * step;
    return Math.max(safeSize, step);
  }

  return Math.max(roundedSize, step);
}
