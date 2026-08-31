/**
 * Regime-Adaptive 15-Minute Strategy
 *
 * Rationale: every single-mode strategy tested in this codebase so far
 * (volume-spike breakout, fib pullback/retest) has shown the same
 * pattern -- it works in the regime it was implicitly built for and
 * loses money fighting the other one. Rather than trying to build one
 * clever entry rule that works everywhere, this uses ADX as a cheap
 * regime switch and runs one of two genuinely simple entry rules
 * depending on which regime is active. Neither branch ever fires
 * outside its intended regime.
 *
 *   ADX(14) >= ADX_TREND_THRESHOLD  -> TRENDING  -> EMA pullback continuation
 *   ADX(14) <  ADX_TREND_THRESHOLD  -> RANGING   -> Bollinger Band fade
 *
 * Both branches are deliberately minimal (a couple of indicators, one
 * confirmation candle) rather than the swing/fib-zone machinery used
 * elsewhere in this codebase -- "simple" was the explicit goal here.
 *
 * CAVEATS (read before mining data on this):
 *   - ADX_TREND_THRESHOLD = 20 is a placeholder, not a tuned value.
 *     Sweep it (15/18/20/25/30) against real data the same way other
 *     thresholds in this codebase were tuned.
 *   - Next-bar confirmation is ON by default because it was the one
 *     change that reliably improved PF in the fib-strategy testing.
 *   - The ADX implementation below follows the standard Wilder
 *     smoothing algorithm but has not been validated against a
 *     reference dataset (no network access in this sandbox). Sanity
 *     check it against a known-good ADX (e.g. TradingView) on a few
 *     bars before trusting it.
 *   - Range-fade TP targets the middle Bollinger Band, which is a
 *     variable R-multiple depending on how far price extended --
 *     unlike the trend branch's fixed 1.5R, so avg win size on the
 *     range branch will vary trade to trade. That's intentional (mean
 *     reversion targets are naturally variable), but worth knowing
 *     when comparing the two branches' stats.
 */

import type { Kline } from "../lib/types";

// ── Regime switch ──
export const ADX_PERIOD = 14;
export const ADX_TREND_THRESHOLD = 20;

// ── Trend-pullback branch ──
export const EMA_FAST = 20;
export const EMA_SLOW = 50;
export const TREND_TP_R = 1.5; // simple fixed target, no ratchet -- keep it lean

// ── Range-fade branch ──
export const BB_PERIOD = 20;
export const BB_STDDEV_MULT = 2;

// ── Shared ──
export const ATR_PERIOD = 14;
export const SL_BUFFER_ATR_MULT = 0.25;
export const MIN_STOP_PCT = 0.001; // matches the original 15m spec's fee-viability floor
export const MAX_STOP_PCT = 0.03;
export const COOLDOWN_BARS = 12; // 3h on 15m
export const REQUIRE_NEXT_BAR_CONFIRM = true;

export type Regime = "trend" | "range";

export interface RegimeSignal {
  type: "LONG" | "SHORT";
  regime: Regime;
  entryPrice: number;
  slPrice: number;
  tpPrice: number;
  signalTime: number;
  stopPct: number;
  adx: number;
}

// ── ATR (Wilder's) ──
function computeATR(klines: Kline[], endIdxExclusive: number, period: number): number | null {
  if (endIdxExclusive - period < 1) return null;
  let trSum = 0;
  for (let i = endIdxExclusive - period; i < endIdxExclusive; i++) {
    const cur = klines[i];
    const prev = klines[i - 1];
    const tr = Math.max(
      cur.high - cur.low,
      Math.abs(cur.high - prev.close),
      Math.abs(cur.low - prev.close),
    );
    trSum += tr;
  }
  return trSum / period;
}

// ── EMA series (full array, index-aligned with input) ──
function computeEMASeries(values: number[], period: number): number[] {
  const k = 2 / (period + 1);
  const out: number[] = [values[0]];
  for (let i = 1; i < values.length; i++) {
    out.push(values[i] * k + out[i - 1] * (1 - k));
  }
  return out;
}

// ── Bollinger Bands at a single index (inclusive window ending at idx) ──
function computeBB(
  klines: Kline[],
  idx: number,
  period: number,
  stdDevMult: number,
): { mid: number; upper: number; lower: number } | null {
  if (idx - period + 1 < 0) return null;
  let sum = 0;
  for (let i = idx - period + 1; i <= idx; i++) sum += klines[i].close;
  const mid = sum / period;
  let variance = 0;
  for (let i = idx - period + 1; i <= idx; i++) {
    variance += (klines[i].close - mid) ** 2;
  }
  const stdDev = Math.sqrt(variance / period);
  return { mid, upper: mid + stdDev * stdDevMult, lower: mid - stdDev * stdDevMult };
}

/**
 * ADX/+DI/-DI as full index-aligned series, via Wilder's smoothing.
 */
export function computeADXSeries(
  klines: Kline[],
  period: number,
): ({ adx: number; plusDI: number; minusDI: number } | null)[] {
  const n = klines.length;
  const out: ({ adx: number; plusDI: number; minusDI: number } | null)[] = new Array(n).fill(null);
  if (n < period * 2 + 1) return out;

  const tr: number[] = new Array(n).fill(0);
  const plusDM: number[] = new Array(n).fill(0);
  const minusDM: number[] = new Array(n).fill(0);

  for (let i = 1; i < n; i++) {
    const upMove = klines[i].high - klines[i - 1].high;
    const downMove = klines[i - 1].low - klines[i].low;
    plusDM[i] = upMove > downMove && upMove > 0 ? upMove : 0;
    minusDM[i] = downMove > upMove && downMove > 0 ? downMove : 0;
    tr[i] = Math.max(
      klines[i].high - klines[i].low,
      Math.abs(klines[i].high - klines[i - 1].close),
      Math.abs(klines[i].low - klines[i - 1].close),
    );
  }

  let smoothedTR = 0;
  let smoothedPlusDM = 0;
  let smoothedMinusDM = 0;
  for (let i = 1; i <= period; i++) {
    smoothedTR += tr[i];
    smoothedPlusDM += plusDM[i];
    smoothedMinusDM += minusDM[i];
  }

  const plusDIArr: number[] = new Array(n).fill(0);
  const minusDIArr: number[] = new Array(n).fill(0);
  const dxArr: number[] = new Array(n).fill(0);

  const seedIdx = period;
  plusDIArr[seedIdx] = smoothedTR > 0 ? (100 * smoothedPlusDM) / smoothedTR : 0;
  minusDIArr[seedIdx] = smoothedTR > 0 ? (100 * smoothedMinusDM) / smoothedTR : 0;
  dxArr[seedIdx] =
    plusDIArr[seedIdx] + minusDIArr[seedIdx] > 0
      ? (100 * Math.abs(plusDIArr[seedIdx] - minusDIArr[seedIdx])) / (plusDIArr[seedIdx] + minusDIArr[seedIdx])
      : 0;

  for (let i = seedIdx + 1; i < n; i++) {
    smoothedTR = smoothedTR - smoothedTR / period + tr[i];
    smoothedPlusDM = smoothedPlusDM - smoothedPlusDM / period + plusDM[i];
    smoothedMinusDM = smoothedMinusDM - smoothedMinusDM / period + minusDM[i];

    plusDIArr[i] = smoothedTR > 0 ? (100 * smoothedPlusDM) / smoothedTR : 0;
    minusDIArr[i] = smoothedTR > 0 ? (100 * smoothedMinusDM) / smoothedTR : 0;
    dxArr[i] =
      plusDIArr[i] + minusDIArr[i] > 0
        ? (100 * Math.abs(plusDIArr[i] - minusDIArr[i])) / (plusDIArr[i] + minusDIArr[i])
        : 0;
  }

  const adxSeedIdx = seedIdx + period;
  if (adxSeedIdx >= n) return out;

  let adxSum = 0;
  for (let i = seedIdx; i < seedIdx + period; i++) adxSum += dxArr[i];
  let adx = adxSum / period;
  out[adxSeedIdx] = { adx, plusDI: plusDIArr[adxSeedIdx], minusDI: minusDIArr[adxSeedIdx] };

  for (let i = adxSeedIdx + 1; i < n; i++) {
    adx = (adx * (period - 1) + dxArr[i]) / period;
    out[i] = { adx, plusDI: plusDIArr[i], minusDI: minusDIArr[i] };
  }

  return out;
}

// ── Trend-pullback entry check ──
function checkTrendPullback(
  bar: Kline,
  emaFastVal: number,
  emaSlowVal: number,
): "LONG" | "SHORT" | null {
  const uptrend = bar.close > emaSlowVal;
  const downtrend = bar.close < emaSlowVal;

  if (uptrend) {
    const pulledBack = bar.low <= emaFastVal;
    const reclaimed = bar.close > emaFastVal && bar.close > bar.open;
    if (pulledBack && reclaimed) return "LONG";
  } else if (downtrend) {
    const pulledBack = bar.high >= emaFastVal;
    const rejected = bar.close < emaFastVal && bar.close < bar.open;
    if (pulledBack && rejected) return "SHORT";
  }
  return null;
}

// ── Range-fade entry check ──
function checkRangeFade(bar: Kline, bb: { mid: number; upper: number; lower: number }): "LONG" | "SHORT" | null {
  const sweptLower = bar.low <= bb.lower && bar.close > bb.lower && bar.close > bar.open;
  if (sweptLower) return "LONG";
  const sweptUpper = bar.high >= bb.upper && bar.close < bb.upper && bar.close < bar.open;
  if (sweptUpper) return "SHORT";
  return null;
}

function buildEntry(
  bar: Kline,
  type: "LONG" | "SHORT",
  regime: Regime,
  klines: Kline[],
  idx: number,
  bb: { mid: number; upper: number; lower: number } | null,
  adx: number,
): RegimeSignal | null {
  const atr = computeATR(klines, idx, ATR_PERIOD);
  if (atr === null) return null;
  const buffer = atr * SL_BUFFER_ATR_MULT;
  const isLong = type === "LONG";

  const slPrice = isLong ? bar.low - buffer : bar.high + buffer;
  const entryPrice = bar.close;
  const stopDist = Math.abs(entryPrice - slPrice);
  const stopPct = stopDist / entryPrice;
  if (stopPct < MIN_STOP_PCT || stopPct > MAX_STOP_PCT) return null;

  let tpPrice: number;
  if (regime === "trend") {
    tpPrice = isLong ? entryPrice + TREND_TP_R * stopDist : entryPrice - TREND_TP_R * stopDist;
  } else {
    if (!bb) return null;
    tpPrice = bb.mid; // mean-reversion target: the middle band
    if (isLong && tpPrice <= entryPrice) return null;
    if (!isLong && tpPrice >= entryPrice) return null;
  }

  return { type, regime, entryPrice, slPrice, tpPrice, signalTime: bar.closeTime, stopPct, adx };
}

/** Live signal check on the latest closed 15m bar. */
export function detectRegimeAdaptiveSignal(klines: Kline[]): RegimeSignal | null {
  const now = Date.now();
  const closed = klines.filter((b) => b.isClosed !== false && b.closeTime <= now);
  const minBars = Math.max(EMA_SLOW, BB_PERIOD, ADX_PERIOD * 2 + 1) + 1;
  if (closed.length < minBars) return null;

  const idx = closed.length - 1;
  const bar = closed[idx];

  const closes = closed.map((k) => k.close);
  const emaFastSeries = computeEMASeries(closes, EMA_FAST);
  const emaSlowSeries = computeEMASeries(closes, EMA_SLOW);
  const adxSeries = computeADXSeries(closed, ADX_PERIOD);
  const adxAtIdx = adxSeries[idx];
  if (!adxAtIdx) return null;

  const regime: Regime = adxAtIdx.adx >= ADX_TREND_THRESHOLD ? "trend" : "range";

  if (regime === "trend") {
    const type = checkTrendPullback(bar, emaFastSeries[idx], emaSlowSeries[idx]);
    if (!type) return null;
    return buildEntry(bar, type, "trend", closed, idx, null, adxAtIdx.adx);
  } else {
    const bb = computeBB(closed, idx, BB_PERIOD, BB_STDDEV_MULT);
    if (!bb) return null;
    const type = checkRangeFade(bar, bb);
    if (!type) return null;
    return buildEntry(bar, type, "range", closed, idx, bb, adxAtIdx.adx);
  }
}

export interface RegimeBatchSignal extends RegimeSignal {
  idx: number;
}

/** Batch scan with cooldown + next-bar confirmation, for backtesting. */
export function detectRegimeAdaptiveBatch(klines: Kline[]): RegimeBatchSignal[] {
  const out: RegimeBatchSignal[] = [];
  const minBars = Math.max(EMA_SLOW, BB_PERIOD, ADX_PERIOD * 2 + 1) + 1;
  if (klines.length < minBars) return out;

  const closes = klines.map((k) => k.close);
  const emaFastSeries = computeEMASeries(closes, EMA_FAST);
  const emaSlowSeries = computeEMASeries(closes, EMA_SLOW);
  const adxSeries = computeADXSeries(klines, ADX_PERIOD);

  let lastSig = -Infinity;
  let pendingConfirm: { idx: number; type: "LONG" | "SHORT"; regime: Regime; bb: { mid: number; upper: number; lower: number } | null; adx: number } | null = null;

  for (let idx = minBars - 1; idx < klines.length; idx++) {
    const bar = klines[idx];

    if (pendingConfirm && pendingConfirm.idx === idx - 1) {
      const { type, regime, bb, adx } = pendingConfirm;
      const priorBar = klines[pendingConfirm.idx];
      const stillHolds = type === "LONG" ? bar.close >= priorBar.open : bar.close <= priorBar.open;
      pendingConfirm = null;
      if (stillHolds && idx - lastSig >= COOLDOWN_BARS) {
        const entry = buildEntry(bar, type, regime, klines, idx, bb, adx);
        if (entry) {
          out.push({ ...entry, idx });
          lastSig = idx;
        }
      }
      continue;
    }

    const adxAtIdx = adxSeries[idx];
    if (!adxAtIdx) continue;
    const regime: Regime = adxAtIdx.adx >= ADX_TREND_THRESHOLD ? "trend" : "range";

    let type: "LONG" | "SHORT" | null = null;
    let bb: { mid: number; upper: number; lower: number } | null = null;

    if (regime === "trend") {
      type = checkTrendPullback(bar, emaFastSeries[idx], emaSlowSeries[idx]);
    } else {
      bb = computeBB(klines, idx, BB_PERIOD, BB_STDDEV_MULT);
      if (bb) type = checkRangeFade(bar, bb);
    }
    if (!type) continue;

    if (REQUIRE_NEXT_BAR_CONFIRM) {
      pendingConfirm = { idx, type, regime, bb, adx: adxAtIdx.adx };
    } else if (idx - lastSig >= COOLDOWN_BARS) {
      const entry = buildEntry(bar, type, regime, klines, idx, bb, adxAtIdx.adx);
      if (entry) {
        out.push({ ...entry, idx });
        lastSig = idx;
      }
    }
  }

  return out;
}
