/**
 * VWAP PULLBACK TREND CONTINUATION v2 — signal detector.
 *
 * Entry rules:
 *   1H EMA 200 filter (derived from 15m data) → LONG only if price > EMA200
 *   15m Triple EMA: EMA 9 > EMA 20 > EMA 50 (longs), reversed for shorts
 *   Price > VWAP for longs, < VWAP for shorts
 *   Pullback to EMA20 / VWAP zone (within 0.4%)
 *   Rejection candle: bullish close (longs), bearish close (shorts)
 *   EMA 9 stays above/below EMA 20 throughout pullback
 *   Volume increases on reversal candle (> previous bar)
 *
 * TP: Fixed 2R
 * SL: Below/above pullback swing + 0.2% buffer
 * Risk: 2.5% per trade | Leverage: 50x | Cooldown: 3h
 */
import type { Kline } from "../lib/types";

const PULLBACK_LOOKBACK = 10;
const VWAP_TOUCH_ZONE_PCT = 0.004; // 0.4% zone around value area
const SL_BUFFER_PCT = 0.002;       // 0.2% buffer
const COOLDOWN_BARS = 12;          // 3 hours

export interface VwapSignal {
  type: "LONG" | "SHORT";
  entryPrice: number;
  slPrice: number;
  signalTime: number;
  /** Which bar triggered the entry */
  barIdx: number;
}

// ── EMA helper ──
function ema(data: number[], period: number): number[] {
  const result: number[] = [];
  const k = 2 / (period + 1);
  let prev = data[0];
  for (let i = 0; i < data.length; i++) {
    if (i === 0) result.push(data[0]);
    else { prev = data[i] * k + prev * (1 - k); result.push(prev); }
  }
  return result;
}

// ── Rolling daily VWAP ──
function computeVwap(klines: Kline[]): number[] {
  const vwap: number[] = [];
  let cumPV = 0, cumVol = 0, lastDay = -1;
  for (const bar of klines) {
    const day = new Date(bar.openTime).getUTCDate();
    if (day !== lastDay) { cumPV = 0; cumVol = 0; lastDay = day; }
    const tp = (bar.high + bar.low + bar.close) / 3;
    cumPV += tp * bar.volume;
    cumVol += bar.volume;
    vwap.push(cumVol > 0 ? cumPV / cumVol : bar.close);
  }
  return vwap;
}

// ── 1H EMA 200 derived from 15m data ──
function buildHtfEma200(klines15m: Kline[]): number[] {
  const closes1h: number[] = [];
  for (let i = 0; i < klines15m.length; i += 4) {
    if (i + 3 < klines15m.length) {
      closes1h.push(klines15m[i + 3].close);
    }
  }
  const ema200h = ema(closes1h, 200);
  const result: number[] = [];
  for (let i = 0; i < klines15m.length; i++) {
    const htfIdx = Math.min(Math.floor(i / 4), ema200h.length - 1);
    result.push(htfIdx >= 0 && htfIdx < ema200h.length ? ema200h[htfIdx] : 0);
  }
  return result;
}

/**
 * Scan 15m klines for the latest VWAP pullback signal.
 * Returns the most recent unconfirmed signal, or null.
 *
 * @param klines  - 15m klines (oldest→newest, at least 800 bars for EMA200 warmup)
 * @param lastSignalTime - timestamp of the last trade on this pair (cooldown check)
 */
export function detectVwapSignal(
  klines: Kline[],
  lastSignalTime: number,
): VwapSignal | null {
  if (klines.length < 820) return null; // need 1H EMA 200 warmup (200 × 4 + buffer)

  const closes = klines.map(k => k.close);
  const ema9Arr = ema(closes, 9);
  const ema20Arr = ema(closes, 20);
  const ema50Arr = ema(closes, 50);
  const vwapArr = computeVwap(klines);
  const htfArr = buildHtfEma200(klines);

  // Only check closed bars (not the forming bar)
  const now = Date.now();
  const closedKlines = klines.filter(k => k.closeTime <= now);
  if (closedKlines.length < 820) return null;

  const cooldownMs = COOLDOWN_BARS * 900_000;

  // Scan from most recent to oldest (find latest signal)
  for (let i = closedKlines.length - 1; i >= 800; i--) {
    const bar = closedKlines[i];
    const idx = klines.indexOf(bar);
    if (idx < 0 || idx < PULLBACK_LOOKBACK + 2) continue;

    // Cooldown check
    if (bar.closeTime - lastSignalTime < cooldownMs) continue;

    const prevBar = klines[idx - 1];
    const e9 = ema9Arr[idx];
    const e20 = ema20Arr[idx];
    const e50 = ema50Arr[idx];
    const vwap = vwapArr[idx];
    const htfEma200 = htfArr[idx];

    if (!e9 || !e20 || !e50 || !vwap || !htfEma200 || htfEma200 === 0 || e50 === 0) continue;

    // Volume must increase on entry candle (pullback reversal confirmation)
    // but not too much — >2x is a volume spike, not a clean pullback reversal
    if (bar.volume <= 0 || prevBar.volume <= 0) continue;
    const volIncrease = bar.volume / prevBar.volume;
    if (volIncrease < 1.0) continue;  // no volume increase = no buyers
    if (volIncrease > 2.0) continue;  // volume spike = not a pullback setup

    // ── LONG ──
    if (bar.close > htfEma200) {
      if (e9 <= e20 || e20 <= e50) continue; // triple EMA alignment

      // Was price above VWAP before pullback?
      let wasAboveVwap = false;
      for (let j = Math.max(0, idx - PULLBACK_LOOKBACK); j < idx; j++) {
        if (klines[j].close > vwapArr[j]) { wasAboveVwap = true; break; }
      }
      if (!wasAboveVwap) continue;

      const valueArea = (e20 + vwap) / 2;

      // Pullback low
      let pullbackLow = bar.close;
      for (let j = Math.max(0, idx - PULLBACK_LOOKBACK); j <= idx; j++) {
        pullbackLow = Math.min(pullbackLow, klines[j].low);
      }

      const distToZone = Math.abs(pullbackLow - valueArea) / valueArea;
      if (distToZone > VWAP_TOUCH_ZONE_PCT) continue;

      // Confirmation: bullish close, above value area
      if (bar.close <= bar.open) continue;
      if (bar.close < valueArea) continue;

      // EMA 9 stayed above EMA 20 throughout
      let ema9Held = true;
      for (let j = Math.max(0, idx - PULLBACK_LOOKBACK); j <= idx; j++) {
        if (ema9Arr[j] <= ema20Arr[j]) { ema9Held = false; break; }
      }
      if (!ema9Held) continue;

      const slPrice = pullbackLow * (1 - SL_BUFFER_PCT);
      return {
        type: "LONG",
        entryPrice: bar.close,
        slPrice,
        signalTime: bar.closeTime,
        barIdx: idx,
      };
    }

    // ── SHORT ──
    if (bar.close < htfEma200) {
      if (e9 >= e20 || e20 >= e50) continue;

      let wasBelowVwap = false;
      for (let j = Math.max(0, idx - PULLBACK_LOOKBACK); j < idx; j++) {
        if (klines[j].close < vwapArr[j]) { wasBelowVwap = true; break; }
      }
      if (!wasBelowVwap) continue;

      const valueArea = (e20 + vwap) / 2;

      let pullbackHigh = bar.close;
      for (let j = Math.max(0, idx - PULLBACK_LOOKBACK); j <= idx; j++) {
        pullbackHigh = Math.max(pullbackHigh, klines[j].high);
      }

      const distToZone = Math.abs(pullbackHigh - valueArea) / valueArea;
      if (distToZone > VWAP_TOUCH_ZONE_PCT) continue;

      if (bar.close >= bar.open) continue;
      if (bar.close > valueArea) continue;

      let ema9Held = true;
      for (let j = Math.max(0, idx - PULLBACK_LOOKBACK); j <= idx; j++) {
        if (ema9Arr[j] >= ema20Arr[j]) { ema9Held = false; break; }
      }
      if (!ema9Held) continue;

      const slPrice = pullbackHigh * (1 + SL_BUFFER_PCT);
      return {
        type: "SHORT",
        entryPrice: bar.close,
        slPrice,
        signalTime: bar.closeTime,
        barIdx: idx,
      };
    }
  }

  return null;
}
