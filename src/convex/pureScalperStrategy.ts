/**
 * PURE SCALPER v3 — EMA Pullback with Filters + Next-Bar Entry
 *
 * 15m trend:  Price > EMA 50 (longs) | Price < EMA 50 (shorts)
 * 5m entry:   Price pulls back to EMA 21 → rejection candle
 * Filters:    Volume ≥ 1.5× SMA20 | Session: London+NY | ADX 15-45
 * SL:         Below/above pullback extreme + 0.05% buffer
 * TP:         3.5R
 * Risk:       0.5% per trade | Leverage: 50x
 * Cooldown:   2 hours
 * Entry:      NEXT BAR OPEN (after confirmation candle closes)
 */
import type { Kline } from "../lib/types";

type Side = "LONG" | "SHORT";

export interface ScalperSignal {
  type: Side;
  /** Reference price for SL/TP calc — actual entry is next bar open */
  refPrice: number;
  slPrice: number;
  stopDist: number;
  signalTime: number;
}

const TP_R = 3.5;
const VOL_MULT = 1.5;

function ema(values: number[], period: number): number {
  if (values.length < period) return NaN;
  const mult = 2 / (period + 1);
  let r = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < values.length; i++) {
    r = (values[i] - r) * mult + r;
  }
  return r;
}

function sma(values: number[], period: number): number {
  if (values.length < period) return NaN;
  return values.slice(-period).reduce((a, b) => a + b, 0) / period;
}

function adx(k5: Kline[], endIdx: number): number {
  if (endIdx < 16) return NaN;
  const dms: { plus: number; minus: number; tr: number }[] = [];
  for (let i = Math.max(1, endIdx - 42); i <= endIdx; i++) {
    const high = k5[i].high, low = k5[i].low;
    const prevHigh = k5[i - 1].high, prevLow = k5[i - 1].low, prevClose = k5[i - 1].close;
    const tr = Math.max(high - low, Math.abs(high - prevClose), Math.abs(low - prevClose));
    const plusDM = high - prevHigh > prevLow - low ? Math.max(high - prevHigh, 0) : 0;
    const minusDM = prevLow - low > high - prevHigh ? Math.max(prevLow - low, 0) : 0;
    dms.push({ plus: plusDM, minus: minusDM, tr });
  }
  if (dms.length < 14) return NaN;
  let sTR = dms.slice(0, 14).reduce((s, d) => s + d.tr, 0);
  let sP = dms.slice(0, 14).reduce((s, d) => s + d.plus, 0);
  let sM = dms.slice(0, 14).reduce((s, d) => s + d.minus, 0);
  const dxArr: number[] = [];
  for (let i = 14; i < dms.length; i++) {
    sTR = sTR - sTR / 14 + dms[i].tr;
    sP = sP - sP / 14 + dms[i].plus;
    sM = sM - sM / 14 + dms[i].minus;
    const diP = sP / sTR * 100;
    const diM = sM / sTR * 100;
    dxArr.push(Math.abs(diP - diM) / (diP + diM + 1e-10) * 100);
  }
  return sma(dxArr, 14);
}

function isLondonOrNY(ts: number): boolean {
  const h = new Date(ts).getUTCHours();
  return (h >= 7 && h < 12) || (h >= 17 && h < 21);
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

  const last = closed5[closed5.length - 1];

  // ── FILTER 1: Volume ≥ 1.5× SMA20 ──
  const vols = closed5.slice(-20).map((b) => b.volume);
  const volSma20 = sma(vols, 20);
  if (isNaN(volSma20) || last.volume < volSma20 * VOL_MULT) return null;

  // ── FILTER 2: Session — London + NY only ──
  if (!isLondonOrNY(last.closeTime)) return null;

  // ── FILTER 3: ADX 15-45 ──
  const adxVal = adx(closed5, closed5.length - 1);
  if (isNaN(adxVal) || adxVal < 15 || adxVal > 45) return null;

  // ── 5m EMAs ──
  const c5 = closed5.map((b) => b.close);
  const ema8_5 = ema(c5, 8);
  const ema21_5 = ema(c5, 21);
  if (isNaN(ema8_5) || isNaN(ema21_5)) return null;

  // ── Check if any of the last 5 bars touched the EMA 21 zone ──
  const lookback = closed5.slice(-5);
  const zoneHigh = Math.max(ema8_5, ema21_5) * 1.001;
  const zoneLow = Math.min(ema8_5, ema21_5) * 0.999;
  const touchedZone = lookback.some(
    (b) => b.low <= zoneHigh && b.high >= zoneLow,
  );

  if (!touchedZone) return null;

  if (trendUp) {
    // ── LONG: rejection from zone, close bullish ──
    if (last.close <= last.open) return null;
    if (last.close < ema8_5 * 0.998) return null;

    const range = last.high - last.low;
    if (range <= 0) return null;
    if ((last.close - last.low) / range < 0.5) return null;

    // SL below recent low
    const recentLow = Math.min(...lookback.map((b) => b.low));
    const stopBuffer = last.close * 0.0005;
    const slPrice = recentLow - stopBuffer;
    const stopDist = last.close - slPrice;
    const stopPct = stopDist / last.close;
    if (stopPct < 0.001 || stopPct > 0.012) return null;

    return {
      type: "LONG",
      refPrice: last.close,
      slPrice,
      stopDist,
      signalTime: last.closeTime,
    };
  } else {
    // ── SHORT: rejection from zone, close bearish ──
    if (last.close >= last.open) return null;
    if (last.close > ema8_5 * 1.002) return null;

    const range = last.high - last.low;
    if (range <= 0) return null;
    if ((last.close - last.low) / range > 0.5) return null;

    // SL above recent high
    const recentHigh = Math.max(...lookback.map((b) => b.high));
    const stopBuffer = last.close * 0.0005;
    const slPrice = recentHigh + stopBuffer;
    const stopDist = slPrice - last.close;
    const stopPct = stopDist / last.close;
    if (stopPct < 0.001 || stopPct > 0.012) return null;

    return {
      type: "SHORT",
      refPrice: last.close,
      slPrice,
      stopDist,
      signalTime: last.closeTime,
    };
  }
}

/** TP multiple for the scalper */
export const SCALPER_TP_R = TP_R;
