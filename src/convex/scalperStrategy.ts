/**
 * 5M + 1M VOLUME SPIKE SCALPER — replaces the retest book.
 *
 * Entry TF: 5m (signal) + 5m close proxy for 1m confirm
 * HTF filter: 15m EMA 50
 * Indicators: Volume SMA20, ATR14, VWAP, ADX14, key levels
 * SL: swing extreme + 0.05% buffer
 * TP: 2R fixed
 * Risk: 0.5% per trade | Leverage: 100x
 * Cooldown: 3h | Setup expiry: 15 min
 *
 * MEXC geo-block workaround: uses 5m candles (not 1m tick data).
 * 1m entry trigger is approximated by checking if the 5m signal bar's
 * close is beyond its own high (for LONG) or low (for SHORT) — this
 * proxies "price broke above the most recent swing" on a finer scale.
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
  volRatio: number;
  bodyRatio: number;
  atrPct: number;
  adx: number;
  nearKeyLevel: boolean;
}

// ── Indicators ──

function sma(values: number[], period: number): number {
  if (values.length < period) return NaN;
  const slice = values.slice(-period);
  return slice.reduce((a, b) => a + b, 0) / period;
}

export function ema(values: number[], period: number): number {
  if (values.length < period) return NaN;
  const multiplier = 2 / (period + 1);
  let result = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < values.length; i++) {
    result = (values[i] - result) * multiplier + result;
  }
  return result;
}

function trueRange(current: Kline, previous: Kline): number {
  return Math.max(
    current.high - current.low,
    Math.abs(current.high - previous.close),
    Math.abs(current.low - previous.close),
  );
}

function atr(klines: Kline[], period: number): number {
  if (klines.length < period + 1) return NaN;
  const trs: number[] = [];
  for (let i = 1; i < klines.length; i++) {
    trs.push(trueRange(klines[i], klines[i - 1]));
  }
  return sma(trs, period);
}

function calcVWAP(klines: Kline[]): number {
  let cumPV = 0;
  let cumVol = 0;
  for (const k of klines) {
    const tp = (k.high + k.low + k.close) / 3;
    cumPV += tp * k.volume;
    cumVol += k.volume;
  }
  return cumVol > 0 ? cumPV / cumVol : NaN;
}

function calcADX(klines: Kline[], period: number): number {
  if (klines.length < period * 2 + 1) return NaN;
  const plusDM: number[] = [];
  const minusDM: number[] = [];
  const trs: number[] = [];
  for (let i = 1; i < klines.length; i++) {
    const up = klines[i].high - klines[i - 1].high;
    const down = klines[i - 1].low - klines[i].low;
    plusDM.push(up > down && up > 0 ? up : 0);
    minusDM.push(down > up && down > 0 ? down : 0);
    trs.push(trueRange(klines[i], klines[i - 1]));
  }
  // Wilder smoothing
  let atrSum = trs.slice(0, period).reduce((a, b) => a + b, 0);
  let plusSum = plusDM.slice(0, period).reduce((a, b) => a + b, 0);
  let minusSum = minusDM.slice(0, period).reduce((a, b) => a + b, 0);
  const dxArr: number[] = [];
  for (let i = period; i < trs.length; i++) {
    atrSum = atrSum - atrSum / period + trs[i];
    plusSum = plusSum - plusSum / period + plusDM[i];
    minusSum = minusSum - minusSum / period + minusDM[i];
    const plusDI = atrSum > 0 ? (plusSum / atrSum) * 100 : 0;
    const minusDI = atrSum > 0 ? (minusSum / atrSum) * 100 : 0;
    const diSum = plusDI + minusDI;
    dxArr.push(diSum > 0 ? (Math.abs(plusDI - minusDI) / diSum) * 100 : 0);
  }
  return dxArr.length >= period ? sma(dxArr, period) : NaN;
}

// ── Key Levels ──

function findKeyLevels(klines: Kline[], lookback: number): number[] {
  const levels: number[] = [];
  const start = Math.max(1, klines.length - lookback);
  for (let i = start + 1; i < klines.length - 1; i++) {
    if (klines[i].high > klines[i - 1].high && klines[i].high > klines[i + 1].high) {
      levels.push(klines[i].high);
    }
    if (klines[i].low < klines[i - 1].low && klines[i].low < klines[i + 1].low) {
      levels.push(klines[i].low);
    }
  }
  return levels;
}

function isNearKeyLevel(
  price: number,
  levels: number[],
  maxDistPct: number,
): boolean {
  for (const lv of levels) {
    if (Math.abs(price - lv) / price <= maxDistPct) return true;
  }
  return false;
}

// ── Session (for enrichment) ──

export function sessionOf(ms: number): string {
  const h = new Date(ms).getUTCHours();
  if (h < 7) return "asia";
  if (h < 13) return "london";
  if (h < 17) return "ldn-ny";
  if (h < 22) return "ny";
  return "late";
}

// ── Signal Detection ──

export function detectScalperSignal(
  k5: Kline[],
  ema50_15m: number | null,
): ScalperSignal | null {
  if (k5.length < 40) return null;

  const now = Date.now();
  const closed = k5.filter((b) => b.closeTime <= now);
  if (closed.length < 30) return null;

  const last = closed[closed.length - 1];

  // ── 15m EMA 50 trend filter ──
  if (ema50_15m !== null) {
    if (last.close > ema50_15m && last.close < last.open) return null; // bearish bar in uptrend → skip SHORTs implicitly
    if (last.close < ema50_15m && last.close > last.open) return null; // bullish bar in downtrend → skip LONGs implicitly
  }

  // ── Volume spike ≥ 2x SMA20 ──
  const vols = closed.map((b) => b.volume);
  const volSma = sma(vols, 20);
  if (isNaN(volSma) || volSma <= 0) return null;
  const volRatio = last.volume / volSma;
  if (volRatio < 2.0) return null;

  // ── Body ratio 0.3–0.7 ──
  const range = last.high - last.low;
  if (range <= 0) return null;
  const body = Math.abs(last.close - last.open);
  const bodyRatio = body / range;
  if (bodyRatio < 0.3 || bodyRatio > 0.7) return null;

  // ── ATR% 0.4–0.8% ──
  const atrVal = atr(closed, 14);
  if (isNaN(atrVal) || last.close <= 0) return null;
  const atrPct = (atrVal / last.close) * 100;
  if (atrPct < 0.2 || atrPct > 1.5) return null;

  // ── VWAP filter ──
  const vwap = calcVWAP(closed);
  if (isNaN(vwap) || last.close <= 0) return null;
  const vwapDist = Math.abs(last.close - vwap) / last.close;
  if (vwapDist < 0.0005) return null; // dead zone — too close to VWAP

  // ── ADX 20–40 ──
  const adx = calcADX(closed, 14);
  if (isNaN(adx) || adx < 20 || adx > 40) return null;

  // ── Key level filter ──
  const levels = findKeyLevels(closed, 40);
  const nearKey = isNearKeyLevel(last.close, levels, 0.0015);
  if (!nearKey) return null;

  // ── 1m entry trigger proxy ──
  // Check if the 5m signal bar's close broke above its high (LONG)
  // or below its low (SHORT) — proxies "broke above recent swing"
  const prev = closed[closed.length - 2];
  if (!prev) return null;

  // Determine direction from body
  let type: Side;
  if (last.close > last.open) {
    type = "LONG";
    // Proxy: close near the high of the bar (strong close)
    if (last.close < last.high * 0.999) return null; // not a strong close
  } else {
    type = "SHORT";
    // Proxy: close near the low of the bar (strong close)
    if (last.close > last.low * 1.001) return null; // not a strong close
  }

  // ── EMA trend alignment ──
  if (ema50_15m !== null) {
    if (type === "LONG" && last.close < ema50_15m) return null;
    if (type === "SHORT" && last.close > ema50_15m) return null;
  }

  // ── Calculate SL/TP ──
  const isLong = type === "LONG";
  const stopBuffer = last.close * 0.0005;

  let slPrice: number;
  if (isLong) {
    slPrice = Math.min(last.low, prev.low) - stopBuffer;
  } else {
    slPrice = Math.max(last.high, prev.high) + stopBuffer;
  }

  const stopDist = Math.abs(last.close - slPrice);
  const stopPct = stopDist / last.close;

  if (stopPct < 0.001 || stopPct > 0.0075) return null;

  const tpPrice = isLong
    ? last.close + 2 * stopDist
    : last.close - 2 * stopDist;

  return {
    type,
    entryPrice: last.close,
    slPrice,
    tpPrice,
    signalTime: last.closeTime,
    stopDist,
    volRatio,
    bodyRatio,
    atrPct,
    adx,
    nearKeyLevel: nearKey,
  };
}
