/**
 * PURE SCALPER v2 — Simplified EMA Pullback
 *
 * 15m trend:  Price > EMA 50 (longs) | Price < EMA 50 (shorts)
 * 5m entry:   Price pulls back to EMA 21 → rejection candle
 * SL:         Below/above pullback extreme + 0.05% buffer
 * TP:         1:1 RR
 * Risk:       0.5% per trade | Leverage: 50x
 * Cooldown:   1 hour
 */
import type { Kline } from "../lib/types";

type Side = "LONG" | "SHORT";

export interface ScalperSignal {
  type: Side;
  entryPrice: number;
  slPrice: number;
  tpPrice: number;
  signalTime: number;
  stopDist: number;
}

function ema(values: number[], period: number): number {
  if (values.length < period) return NaN;
  const mult = 2 / (period + 1);
  let r = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < values.length; i++) {
    r = (values[i] - r) * mult + r;
  }
  return r;
}

export function detectPureScalpSignal(
  k5: Kline[],
  k15: Kline[],
): ScalperSignal | null {
  if (k5.length < 30 || k15.length < 55) return null;

  const now = Date.now();
  const closed5 = k5.filter((b) => b.closeTime <= now);
  if (closed5.length < 15) return null;

  // ── 15m trend: price vs EMA 50 ──
  const c15 = k15.map((b) => b.close);
  const ema50_15 = ema(c15, 50);
  if (isNaN(ema50_15)) return null;

  const lastPrice15 = c15[c15.length - 1];
  const trendUp = lastPrice15 > ema50_15;
  const trendDown = lastPrice15 < ema50_15;
  if (!trendUp && !trendDown) return null;

  // ── 5m EMAs ──
  const c5 = closed5.map((b) => b.close);
  const ema8_5 = ema(c5, 8);
  const ema21_5 = ema(c5, 21);
  if (isNaN(ema8_5) || isNaN(ema21_5)) return null;

  const last = closed5[closed5.length - 1];
  const prev = closed5[closed5.length - 2];
  if (!prev) return null;

  // ── Check if any of the last 5 bars touched the EMA 21 zone ──
  const lookback = closed5.slice(-5);
  const zoneHigh = Math.max(ema8_5, ema21_5) * 1.001;
  const zoneLow = Math.min(ema8_5, ema21_5) * 0.999;
  const touchedZone = lookback.some(
    (b) => b.low <= zoneHigh && b.high >= zoneLow,
  );

  if (!touchedZone) return null; // price never pulled back to EMA zone

  if (trendUp) {
    // ── LONG: rejection from zone, close bullish ──
    if (last.close <= last.open) return null; // not bullish
    if (last.close < ema8_5 * 0.998) return null; // didn't close above EMA 8

    // Strong close: upper 50% of bar
    const range = last.high - last.low;
    if (range <= 0) return null;
    const closePos = (last.close - last.low) / range;
    if (closePos < 0.5) return null;

    // SL below recent low
    const recentLow = Math.min(...lookback.map((b) => b.low));
    const stopBuffer = last.close * 0.0005;
    const slPrice = recentLow - stopBuffer;
    const stopDist = last.close - slPrice;
    const stopPct = stopDist / last.close;

    if (stopPct < 0.001 || stopPct > 0.012) return null;

    return {
      type: "LONG",
      entryPrice: last.close,
      slPrice,
      tpPrice: last.close + stopDist,
      signalTime: last.closeTime,
      stopDist,
    };
  } else {
    // ── SHORT: rejection from zone, close bearish ──
    if (last.close >= last.open) return null; // not bearish
    if (last.close > ema8_5 * 1.002) return null; // didn't close below EMA 8

    // Strong close: lower 50% of bar
    const range = last.high - last.low;
    if (range <= 0) return null;
    const closePos = (last.close - last.low) / range;
    if (closePos > 0.5) return null;

    // SL above recent high
    const recentHigh = Math.max(...lookback.map((b) => b.high));
    const stopBuffer = last.close * 0.0005;
    const slPrice = recentHigh + stopBuffer;
    const stopDist = slPrice - last.close;
    const stopPct = stopDist / last.close;

    if (stopPct < 0.001 || stopPct > 0.012) return null;

    return {
      type: "SHORT",
      entryPrice: last.close,
      slPrice,
      tpPrice: last.close - stopDist,
      signalTime: last.closeTime,
      stopDist,
    };
  }
}
