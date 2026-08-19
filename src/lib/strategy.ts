import type { Kline, Pivot, Signal, StrategyState } from "./types";

/**
 * Calculate Exponential Moving Average for an array of close prices.
 * Returns an array the same length as `closes`, with NaN for indices
 * where not enough data exists.
 */
export function calculateEMA(closes: number[], period: number): number[] {
  if (closes.length === 0) return [];
  const ema: number[] = new Array(closes.length).fill(NaN);
  if (closes.length < period) return ema;

  // Seed: SMA of first `period` values
  let sum = 0;
  for (let i = 0; i < period; i++) sum += closes[i];
  ema[period - 1] = sum / period;

  const multiplier = 2 / (period + 1);
  for (let i = period; i < closes.length; i++) {
    ema[i] = (closes[i] - ema[i - 1]) * multiplier + ema[i - 1];
  }
  return ema;
}

/**
 * Detect pivot highs and pivot lows using a window of `lookback` bars
 * on each side. Only considers closed candles.
 *
 * Returns arrays of Pivot objects sorted by index.
 */
export function detectPivots(
  klines: Kline[],
  lookback: number = 5,
): Pivot[] {
  const pivots: Pivot[] = [];

  for (let i = lookback; i < klines.length - lookback; i++) {
    const bar = klines[i];

    // Check pivot high
    let isPivotHigh = true;
    for (let j = 1; j <= lookback; j++) {
      if (klines[i - j].high >= bar.high || klines[i + j].high >= bar.high) {
        isPivotHigh = false;
        break;
      }
    }
    if (isPivotHigh) {
      pivots.push({ index: i, price: bar.high, time: bar.closeTime, type: "high" });
    }

    // Check pivot low
    let isPivotLow = true;
    for (let j = 1; j <= lookback; j++) {
      if (klines[i - j].low <= bar.low || klines[i + j].low <= bar.low) {
        isPivotLow = false;
        break;
      }
    }
    if (isPivotLow) {
      pivots.push({ index: i, price: bar.low, time: bar.closeTime, type: "low" });
    }
  }

  // Sort by index
  pivots.sort((a, b) => a.index - b.index);
  return pivots;
}

/**
 * From pivot points, detect Higher Lows and Lower Highs.
 * A Higher Low: a pivot low whose price is higher than the previous pivot low.
 * A Lower High: a pivot high whose price is lower than the previous pivot high.
 */
export function detectSwings(pivots: Pivot[]): {
  higherLows: Pivot[];
  lowerHighs: Pivot[];
} {
  const higherLows: Pivot[] = [];
  const lowerHighs: Pivot[] = [];

  let prevLow: Pivot | null = null;
  let prevHigh: Pivot | null = null;

  for (const p of pivots) {
    if (p.type === "low") {
      if (prevLow && p.price > prevLow.price) {
        higherLows.push(p);
      }
      prevLow = p;
    } else {
      if (prevHigh && p.price < prevHigh.price) {
        lowerHighs.push(p);
      }
      prevHigh = p;
    }
  }

  return { higherLows, lowerHighs };
}

/**
 * Determine whether a close at `index` represents a break above EMA.
 * The break happens when the close crosses from strictly below to strictly above.
 * Uses strict inequality to avoid ambiguity when close equals the EMA.
 */
export function hasBrokenAboveEma(
  closes: number[],
  ema: number[],
  index: number,
): boolean {
  if (index < 1) return false;
  if (isNaN(ema[index]) || isNaN(ema[index - 1])) return false;
  return closes[index - 1] < ema[index - 1] && closes[index] > ema[index];
}

/**
 * Determine whether a close at `index` represents a break below EMA.
 * Uses strict inequality to avoid ambiguity when close equals the EMA.
 */
export function hasBrokenBelowEma(
  closes: number[],
  ema: number[],
  index: number,
): boolean {
  if (index < 1) return false;
  if (isNaN(ema[index]) || isNaN(ema[index - 1])) return false;
  return closes[index - 1] > ema[index - 1] && closes[index] < ema[index];
}

// 4-hour interval in milliseconds (4 * 60 * 60 * 1000)
const FOUR_HOUR_MS = 14_400_000;

/**
 * Scan for all entry signals across a 15m kline series, using a 4h kline
 * series for the higher-timeframe filter.
 *
 * Returns an array of signals in chronological order.
 */
export function scanForSignals(
  klines15m: Kline[],
  klines4h: Kline[],
  pivotLookback: number = 5,
): Signal[] {
  const closes15m = klines15m.map((k) => k.close);
  const ema50_15m = calculateEMA(closes15m, 50);
  const closes4h = klines4h.map((k) => k.close);
  const ema75_4h = calculateEMA(closes4h, 75);

  // Detect pivots on 15m
  const pivots = detectPivots(klines15m, pivotLookback);
  const { higherLows, lowerHighs } = detectSwings(pivots);

  // Build lookup for 4H data: keyed by closeTime, sorted chronologically
  // We need both closeTime and openTime for proper look-ahead-free lookups
  const h4Bars: Array<{
    closeTime: number;
    openTime: number;
    price: number;
    ema75: number;
  }> = [];
  for (let i = 0; i < klines4h.length; i++) {
    if (!isNaN(ema75_4h[i])) {
      h4Bars.push({
        closeTime: klines4h[i].closeTime,
        openTime: klines4h[i].openTime,
        price: klines4h[i].close,
        ema75: ema75_4h[i],
      });
    }
  }

  /**
   * Find the most recent *completed* 4H bar for a given 15m bar.
   * A 15m bar with openTime T belongs to the 4H bar that was open at time T.
   * That 4H bar's openTime is the largest 4H openTime <= T.
   */
  function get4hData(
    openTime15m: number,
  ): { price: number; ema75: number } | null {
    let best: (typeof h4Bars)[number] | null = null;
    for (const bar of h4Bars) {
      if (bar.openTime <= openTime15m) {
        best = bar;
      } else {
        break;
      }
    }
    // Ensure we use a fully closed 4H bar: its closeTime must be < the 15m bar's openTime
    // (i.e. the 4H bar finished before this 15m bar started)
    if (best && best.closeTime < openTime15m) {
      return { price: best.price, ema75: best.ema75 };
    }
    return null;
  }

  const signals: Signal[] = [];

  // Track break state per bar
  let longBreakActive = false;
  let longBreakIndex = -1;
  let shortBreakActive = false;
  let shortBreakIndex = -1;

  // Track most recent higher lows and lower highs
  let recentHigherLow: Pivot | null = null;
  let recentLowerHigh: Pivot | null = null;
  let hlIndex = 0;
  let lhIndex = 0;

  for (let i = 1; i < klines15m.length; i++) {
    const bar = klines15m[i];

    // Detect break above EMA 50
    if (!longBreakActive && hasBrokenAboveEma(closes15m, ema50_15m, i)) {
      longBreakActive = true;
      longBreakIndex = i;
    }
    // Detect break below EMA 50
    if (!shortBreakActive && hasBrokenBelowEma(closes15m, ema50_15m, i)) {
      shortBreakActive = true;
      shortBreakIndex = i;
    }

    // Reset break states if price crosses back through the EMA
    // (only reset once we have a confirmed opposing close, not on a single wick)
    if (longBreakActive && closes15m[i] < ema50_15m[i]) {
      longBreakActive = false;
    }
    if (shortBreakActive && closes15m[i] > ema50_15m[i]) {
      shortBreakActive = false;
    }

    // Check for new higher lows that formed after the long break
    while (hlIndex < higherLows.length && higherLows[hlIndex].index <= i) {
      if (higherLows[hlIndex].index > longBreakIndex && longBreakActive) {
        recentHigherLow = higherLows[hlIndex];
      }
      hlIndex++;
    }

    // Check for new lower highs that formed after the short break
    while (lhIndex < lowerHighs.length && lowerHighs[lhIndex].index <= i) {
      if (lowerHighs[lhIndex].index > shortBreakIndex && shortBreakActive) {
        recentLowerHigh = lowerHighs[lhIndex];
      }
      lhIndex++;
    }

    // LONG SIGNAL: Higher Low confirmed + 4H filter
    if (longBreakActive && recentHigherLow && recentHigherLow.index === i) {
      const data4h = get4hData(bar.openTime);
      if (data4h && data4h.price > data4h.ema75) {
        signals.push({
          type: "LONG",
          time: bar.closeTime,
          price: bar.close,
          index: i,
          ema50: ema50_15m[i],
          ema75_4h: data4h.ema75,
          reason: `15m break above EMA50 @ bar ${longBreakIndex}, Higher Low confirmed at $${recentHigherLow.price.toFixed(2)}, 4H filter: price $${data4h.price.toFixed(2)} > EMA75 $${data4h.ema75.toFixed(2)}`,
        });
        longBreakActive = false; // Reset after signal
      }
    }

    // SHORT SIGNAL: Lower High confirmed + 4H filter
    if (shortBreakActive && recentLowerHigh && recentLowerHigh.index === i) {
      const data4h = get4hData(bar.openTime);
      if (data4h && data4h.price < data4h.ema75) {
        signals.push({
          type: "SHORT",
          time: bar.closeTime,
          price: bar.close,
          index: i,
          ema50: ema50_15m[i],
          ema75_4h: data4h.ema75,
          reason: `15m break below EMA50 @ bar ${shortBreakIndex}, Lower High confirmed at $${recentLowerHigh.price.toFixed(2)}, 4H filter: price $${data4h.price.toFixed(2)} < EMA75 $${data4h.ema75.toFixed(2)}`,
        });
        shortBreakActive = false; // Reset after signal
      }
    }
  }

  return signals;
}

/**
 * Get the current live strategy state from 15m and 4h kline data.
 */
export function getCurrentState(
  klines15m: Kline[],
  klines4h: Kline[],
  pivotLookback: number = 5,
): StrategyState | null {
  if (klines15m.length < 50 || klines4h.length < 75) return null;

  const closes15m = klines15m.map((k) => k.close);
  const ema50_15m = calculateEMA(closes15m, 50);
  const closes4h = klines4h.map((k) => k.close);
  const ema75_4h = calculateEMA(closes4h, 75);

  const last15m = klines15m[klines15m.length - 1];
  const last4h = klines4h[klines4h.length - 1];

  const pivots = detectPivots(klines15m, pivotLookback);
  const { higherLows, lowerHighs } = detectSwings(pivots);

  // Find last two swing lows and swing highs
  const swingLows = pivots.filter((p) => p.type === "low");
  const swingHighs = pivots.filter((p) => p.type === "high");

  const lastSwingLow = swingLows.length > 0 ? swingLows[swingLows.length - 1] : null;
  const prevSwingLow = swingLows.length > 1 ? swingLows[swingLows.length - 2] : null;
  const lastSwingHigh = swingHighs.length > 0 ? swingHighs[swingHighs.length - 1] : null;
  const prevSwingHigh = swingHighs.length > 1 ? swingHighs[swingHighs.length - 2] : null;

  // Check most recent break state
  let brokeAboveEma = false;
  let brokeBelowEma = false;
  for (let i = klines15m.length - 1; i >= 1; i--) {
    if (isNaN(ema50_15m[i]) || isNaN(ema50_15m[i - 1])) continue;
    if (closes15m[i] > ema50_15m[i] && closes15m[i - 1] < ema50_15m[i - 1]) {
      brokeAboveEma = true;
      brokeBelowEma = false;
      break;
    }
    if (closes15m[i] < ema50_15m[i] && closes15m[i - 1] > ema50_15m[i - 1]) {
      brokeBelowEma = true;
      brokeAboveEma = false;
      break;
    }
  }

  // Check if higher low or lower high formed recently
  const recentHLs = higherLows.filter(
    (h) => h.index > klines15m.length - 50,
  );
  const recentLHs = lowerHighs.filter(
    (l) => l.index > klines15m.length - 50,
  );

  return {
    ema50_15m: ema50_15m[ema50_15m.length - 1],
    ema75_4h: ema75_4h[ema75_4h.length - 1],
    price4h: last4h.close,
    brokeAboveEma,
    brokeBelowEma,
    lastSwingHigh,
    lastSwingLow,
    prevSwingHigh,
    prevSwingLow,
    higherLowFormed: recentHLs.length > 0,
    lowerHighFormed: recentLHs.length > 0,
    fourHourFilterLong: last4h.close > ema75_4h[ema75_4h.length - 1],
    fourHourFilterShort: last4h.close < ema75_4h[ema75_4h.length - 1],
  };
}
