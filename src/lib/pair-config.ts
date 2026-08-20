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
}

export const PAIR_CONFIGS: Record<string, PairConfig> = {
  BTC:  { ema15m: 41, ema4h: 75, slPct: 0.003, tpPct: 0.012, maxLev: 40 },
  ETH:  { ema15m: 50, ema4h: 75, slPct: 0.003, tpPct: 0.012, maxLev: 25 },
  HYPE: { ema15m: 11, ema4h: 75, slPct: 0.003, tpPct: 0.012, maxLev: 10 },
};

/** Get config for a coin, falling back to defaults */
export function getPairConfig(coin: string): PairConfig {
  return PAIR_CONFIGS[coin] ?? { ema15m: 50, ema4h: 75, slPct: 0.003, tpPct: 0.012, maxLev: 40 };
}
