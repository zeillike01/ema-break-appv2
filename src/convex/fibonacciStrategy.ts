/**
 * FIBONACCI RETRACEMENT PULLBACK (FRP) STRATEGY
 *
 * Enters at key Fibonacci levels (38.2%, 50%, 61.8%) when price
 * shows rejection in the direction of the trend.
 *
 * Replaces the shadow book (sweep strategy).
 *
 * Timeframe: 15m
 * Fib levels: 38.2%, 50%, 61.8%
 * Swing detection: 12-bar lookback
 * Rejection candle: body/range > 0.3 AND wick/range > 0.5
 * SL: Below/above swing point + 0.2% buffer
 * TP: Ratchet (lock at 2R, trail 1R steps, cap 8R)
 * Risk: 2.5% per trade
 * Leverage: 50x
 * 4H filter: MACD histogram direction
 * Session: all sessions (data collection mode)
 * Volatility: all (no filter for data collection)
 */

import type { Kline } from "../lib/types";

// ── Config ──
const FIB_RISK_PCT = 0.025;
const FIB_LEVERAGE = 50;
const FIB_STOP_BUFFER = 0.002;  // 0.2% beyond swing point
const FIB_COOLDOWN_MS = 4 * 900_000;  // 1 hour between trades
const FIB_STALE_MS = 2 * 900_000;  // 30 min max signal age

// Fibonacci levels
const FIB_LEVELS = [0.382, 0.5, 0.618];

// Swing detection
const SWING_LOOKBACK = 12;  // Optimized: 60-day backtest showed LB12 has best PF (2.45) and WR (58.3%)

// Rejection candle params
const MIN_BODY_RATIO = 0.3;
const MIN_WICK_RATIO = 0.5;

// Ratchet TP params
const LOCK_START_R = 2;
const LOCK_STEP_R = 1;
const MAX_TARGET_R = 8;

// ── Calculate EMA ──
function ema(data: number[], period: number): number[] {
  const result: number[] = [];
  const k = 2 / (period + 1);
  let prev = data[0];
  for (let i = 0; i < data.length; i++) {
    if (i === 0) {
      result.push(data[0]);
    } else {
      prev = data[i] * k + prev * (1 - k);
      result.push(prev);
    }
  }
  return result;
}

// ── Calculate MACD ──
function calculateMACD(closes: number[]): { macd: number; signal: number; histogram: number }[] {
  const ema12 = ema(closes, 12);
  const ema26 = ema(closes, 26);
  const macdLine = ema12.map((v, i) => v - ema26[i]);
  const signalLine = ema(macdLine, 9);
  return macdLine.map((m, i) => ({
    macd: m,
    signal: signalLine[i],
    histogram: m - signalLine[i],
  }));
}

// ── Get 4H MACD histogram direction ──
export function get4hMacdDirection(klines4h: Kline[], time: number): "bullish" | "bearish" | "neutral" {
  const bar = klines4h.find(k => k.openTime <= time && k.closeTime > time);
  if (!bar) return "neutral";

  const idx = klines4h.indexOf(bar);
  if (idx < 30) return "neutral";

  const closes = klines4h.slice(0, idx + 1).map(k => k.close);
  const macd = calculateMACD(closes);
  const last = macd[macd.length - 1];

  if (last.histogram > 0) return "bullish";
  if (last.histogram < 0) return "bearish";
  return "neutral";
}

// ── Detect swing highs/lows ──
function detectSwings(klines: Kline[]): { swingHighs: { idx: number; price: number }[]; swingLows: { idx: number; price: number }[] } {
  const swingHighs: { idx: number; price: number }[] = [];
  const swingLows: { idx: number; price: number }[] = [];

  for (let i = SWING_LOOKBACK; i < klines.length - SWING_LOOKBACK; i++) {
    let isHigh = true;
    let isLow = true;

    for (let j = i - SWING_LOOKBACK; j <= i + SWING_LOOKBACK; j++) {
      if (j === i) continue;
      if (klines[j].high >= klines[i].high) isHigh = false;
      if (klines[j].low <= klines[i].low) isLow = false;
    }

    if (isHigh) swingHighs.push({ idx: i, price: klines[i].high });
    if (isLow) swingLows.push({ idx: i, price: klines[i].low });
  }

  return { swingHighs, swingLows };
}

// ── Check if candle is a rejection candle ──
function isRejectionCandle(bar: Kline, direction: "bullish" | "bearish"): boolean {
  const body = Math.abs(bar.close - bar.open);
  const range = bar.high - bar.low;
  if (range === 0) return false;

  const bodyRatio = body / range;
  if (bodyRatio < MIN_BODY_RATIO) return false;

  if (direction === "bullish") {
    const lowerWick = Math.min(bar.open, bar.close) - bar.low;
    const wickRatio = lowerWick / range;
    return wickRatio >= MIN_WICK_RATIO && bar.close > bar.open;
  } else {
    const upperWick = bar.high - Math.max(bar.open, bar.close);
    const wickRatio = upperWick / range;
    return wickRatio >= MIN_WICK_RATIO && bar.close < bar.open;
  }
}

// ── Detect Fibonacci signal ──
export function detectFibSignal(
  k15: Kline[],
  klines4h: Kline[],
): { type: "LONG" | "SHORT"; entryPrice: number; slPrice: number; tpPrice: number; signalTime: number; stopDist: number; fibLevel: number } | null {
  if (k15.length < SWING_LOOKBACK * 2 + 10) return null;

  // Only use closed bars — avoid forming-bar lookahead
  const now = Date.now();
  const closed = k15.filter((k) => k.closeTime <= now);
  if (closed.length < SWING_LOOKBACK * 2 + 10) return null;

  const { swingHighs, swingLows } = detectSwings(closed);

  // Check the latest closed bar
  const i = closed.length - 1;
  const bar = closed[i];

  // Get 4H MACD direction
  const macdDir = get4hMacdDirection(klines4h, bar.closeTime);

  // ── LONG: look for bullish rejection at fib support ──
  if (macdDir === "bullish") {
    const recentLows = swingLows.filter(s => s.idx < i - SWING_LOOKBACK && s.idx >= i - 100);
    const recentHighs = swingHighs.filter(s => s.idx < i - SWING_LOOKBACK && s.idx >= i - 100);

    if (recentLows.length > 0 && recentHighs.length > 0) {
      const swingLow = recentLows[recentLows.length - 1];
      const swingHigh = recentHighs.find(h => h.idx > swingLow.idx) || recentHighs[recentHighs.length - 1];

      if (swingHigh.idx > swingLow.idx) {
        const range = swingHigh.price - swingLow.price;

        for (const fib of FIB_LEVELS) {
          const fibPrice = swingHigh.price - range * fib;
          const distPct = Math.abs(bar.low - fibPrice) / fibPrice;

          if (distPct < 0.003) {
            if (isRejectionCandle(bar, "bullish") && bar.close > fibPrice) {
              const entryPrice = bar.close;
              const slPrice = swingLow.price * (1 - FIB_STOP_BUFFER);
              const stopDist = entryPrice - slPrice;
              const rp = stopDist / entryPrice;

              if (rp > 0.001 && rp < 0.03) {
                return {
                  type: "LONG",
                  entryPrice,
                  slPrice,
                  tpPrice: entryPrice + MAX_TARGET_R * stopDist,
                  signalTime: bar.closeTime,
                  stopDist,
                  fibLevel: fib,
                };
              }
            }
          }
        }
      }
    }
  }

  // ── SHORT: look for bearish rejection at fib resistance ──
  if (macdDir === "bearish") {
    const recentLows = swingLows.filter(s => s.idx < i - SWING_LOOKBACK && s.idx >= i - 100);
    const recentHighs = swingHighs.filter(s => s.idx < i - SWING_LOOKBACK && s.idx >= i - 100);

    if (recentLows.length > 0 && recentHighs.length > 0) {
      const swingHigh = recentHighs[recentHighs.length - 1];
      const swingLow = recentLows.find(l => l.idx > swingHigh.idx) || recentLows[recentLows.length - 1];

      if (swingLow.idx > swingHigh.idx) {
        const range = swingLow.price - swingHigh.price;

        for (const fib of FIB_LEVELS) {
          const fibPrice = swingHigh.price + range * fib;
          const distPct = Math.abs(bar.high - fibPrice) / fibPrice;

          if (distPct < 0.003) {
            if (isRejectionCandle(bar, "bearish") && bar.close < fibPrice) {
              const entryPrice = bar.close;
              const slPrice = swingHigh.price * (1 + FIB_STOP_BUFFER);
              const stopDist = slPrice - entryPrice;
              const rp = stopDist / entryPrice;

              if (rp > 0.001 && rp < 0.03) {
                return {
                  type: "SHORT",
                  entryPrice,
                  slPrice,
                  tpPrice: entryPrice - MAX_TARGET_R * stopDist,
                  signalTime: bar.closeTime,
                  stopDist,
                  fibLevel: fib,
                };
              }
            }
          }
        }
      }
    }
  }

  return null;
}

// ── Calculate ratchet TP ──
export function calculateRatchetExit(
  entryPrice: number,
  slPrice: number,
  type: "LONG" | "SHORT",
  peakR: number,
  currentPrice: number,
): { exitPrice: number; shouldExit: boolean; lockPrice: number } {
  const riskDist = Math.abs(entryPrice - slPrice);
  const isLong = type === "LONG";

  // Calculate current R
  const currentR = isLong
    ? (currentPrice - entryPrice) / riskDist
    : (entryPrice - currentPrice) / riskDist;

  // Update peak R
  const newPeakR = Math.max(peakR, currentR);

  // Calculate lock price
  let lockPrice = 0;
  if (newPeakR >= LOCK_START_R) {
    const lockR = LOCK_START_R + Math.floor((newPeakR - LOCK_START_R) / LOCK_STEP_R) * LOCK_STEP_R;
    lockPrice = isLong
      ? entryPrice + lockR * riskDist
      : entryPrice - lockR * riskDist;
  }

  // Check exit conditions
  let shouldExit = false;
  let exitPrice = 0;

  if (lockPrice > 0) {
    if (isLong && currentPrice <= lockPrice) {
      shouldExit = true;
      exitPrice = lockPrice;
    } else if (!isLong && currentPrice >= lockPrice) {
      shouldExit = true;
      exitPrice = lockPrice;
    }
  }

  return { exitPrice, shouldExit, lockPrice };
}

/**
 * Compute the nearest Fibonacci retracement level for a given entry price.
 * Used by ALL books as a universal context tag — not a filter, just metadata.
 *
 * Finds the most recent swing high/low in the kline data, computes the
 * standard 3 Fibonacci retracement levels (38.2%, 50%, 61.8%), and returns
 * whichever level the entry price is closest to (within 0.5% tolerance).
 * Returns null if the price is outside the swing range or no valid swings found.
 */
export function computeNearestFibLevel(
  entryPrice: number,
  klines: Kline[],
): number | null {
  if (klines.length < SWING_LOOKBACK * 2 + 2) return null;

  const { swingHighs, swingLows } = detectSwings(klines);
  if (swingHighs.length === 0 || swingLows.length === 0) return null;

  // Use the most recent completed swing pair
  const lastHigh = swingHighs[swingHighs.length - 1];
  const lastLow = swingLows[swingLows.length - 1];

  // Need a valid swing range
  if (lastHigh.price <= lastLow.price) return null;

  const range = lastHigh.price - lastLow.price;

  // Check that entry price is actually within the swing range (with some tolerance)
  if (entryPrice < lastLow.price * 0.99 || entryPrice > lastHigh.price * 1.01) return null;

  // Compute fib levels and find the closest one
  let closestLevel: number | null = null;
  let closestDist = Infinity;

  for (const fib of FIB_LEVELS) {
    const fibPrice = lastHigh.price - range * fib;
    const distPct = Math.abs(entryPrice - fibPrice) / fibPrice;
    if (distPct < closestDist) {
      closestDist = distPct;
      closestLevel = fib;
    }
  }

  // Only tag if reasonably close to a level (within 0.5% of the fib price)
  if (closestDist > 0.005) return null;

  return closestLevel;
}

export { FIB_RISK_PCT, FIB_LEVERAGE, FIB_STOP_BUFFER, FIB_COOLDOWN_MS, FIB_STALE_MS };
