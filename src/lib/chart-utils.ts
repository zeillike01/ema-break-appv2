/**
 * Pure helpers for the Layer 2 chart (TradingView Lightweight Charts).
 * Kept free of DOM / chart-library imports so they are unit-testable.
 */

/** Step (ms) per chart timeframe label. */
export const CHART_STEP_MS: Record<string, number> = {
  "15m": 900_000,
  "1h": 3_600_000,
  "4h": 14_400_000,
};

/**
 * Map an arbitrary event timestamp (ms) to the OPEN time (ms) of the candle
 * that contains it, clamped into the loaded candle window. Markers must land
 * exactly on an existing bar's time or Lightweight Charts drops them.
 *
 * Events before the window are clamped to the first candle; events after the
 * last *closed* candle (e.g. an exit during the still-forming bar) clamp to
 * the last loaded candle so the marker is never lost.
 */
export function chartBarTime(
  ms: number,
  stepMs: number,
  firstBarOpenMs: number,
  lastBarOpenMs: number,
): number {
  const bucket = Math.floor(ms / stepMs) * stepMs;
  return Math.min(Math.max(bucket, firstBarOpenMs), lastBarOpenMs);
}

/** Adaptive price formatting: more decimals for cheaper coins. */
export function fmtPrice(v: number): string {
  const d = v < 0.1 ? 5 : v < 1 ? 4 : v < 10 ? 3 : v < 1000 ? 2 : 1;
  return v.toLocaleString("en-US", { maximumFractionDigits: d });
}
