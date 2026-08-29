/**
 * 1-Minute Scalping Volume Spike Detector
 *
 * Adapted from the 15m Session-Filtered Volume Spike Detector for 1m bars.
 * Key changes vs the 15m version (see rationale in comments):
 *
 *   - SMA window widened 20 -> 30 bars: a 1m, 20-bar SMA is only 20 minutes
 *     of history and is too sensitive to single outlier prints.
 *   - Vol spike threshold raised 2.0x -> 2.5x: 1m baseline volume is noisier,
 *     so the bar needs to clear a higher bar to count as a genuine spike.
 *   - TP tightened to 1.2R (from 2R): scalping wants faster resolution,
 *     not a target that takes 20+ bars of drift to reach.
 *   - Stop floor raised 0.1% -> 0.15%, ceiling lowered 3% -> 0.8%: keeps
 *     stops fee-viable (see FEE_PCT below) and excludes stops so wide
 *     they're really wick/liquidation-spike artifacts on 1m data.
 *   - New: minimum quote-volume liquidity filter. A volume ratio alone
 *     can't distinguish "2x normal volume during a real move" from
 *     "2x normal volume because normal volume on this pair at this hour
 *     is close to zero." Thin pairs get filtered out even if the ratio
 *     clears the threshold.
 *   - Cooldown is bar-count based and explicitly re-derived for 1m
 *     (do not reuse the 15m constant, which meant something different
 *     on that timeframe).
 *
 * Entry: 1m volume spike bar close, session-gated
 * SL: wick extreme (own bar only, not 2-bar) +/- 0.1% buffer
 * TP: Fixed 1.2R
 */

import type { Kline } from "../lib/types";

// ── Session gating (same UTC windows as the 15m version) ──
const ALLOWED_SESSIONS: [number, number][] = [
  [7, 13], // London
  [13, 17], // LDN-NY overlap
  [17, 22], // NY
];

function sessionLabel(h: number): string {
  if (h < 7) return "asia";
  if (h < 13) return "london";
  if (h < 17) return "ldn-ny";
  if (h < 22) return "ny";
  return "late";
}

function isAllowedSession(utcHour: number): boolean {
  return ALLOWED_SESSIONS.some(([start, end]) => utcHour >= start && utcHour < end);
}

// ── Tunable constants ──
export const SMA_WINDOW = 30; // bars, was 20 on the 15m variant
export const VOL_SPIKE_MULT = 2.5; // was 2.0
export const TP_R = 1.2; // was 2.0
export const MIN_STOP_PCT = 0.0015; // was 0.001 (0.1%)
export const MAX_STOP_PCT = 0.008; // was 0.03 (3%)
export const COOLDOWN_BARS = 20; // 1m bars => 20 minutes; tune from mining data
export const MIN_QUOTE_VOLUME = 50_000; // min (price * volume) summed over lookback window, in quote currency

// Round-trip taker fee assumption (entry + exit), as a fraction of notional.
// MEXC futures taker fee is commonly ~0.02% per side for standard tier;
// 0.04% per side used here as a conservative default. Override to match
// your actual fee tier before trusting PnL numbers.
export const FEE_PCT_PER_SIDE = 0.0004;

export interface ScalpSignal {
  type: "LONG" | "SHORT";
  entryPrice: number;
  slPrice: number;
  tpPrice: number;
  signalTime: number;
  session: string;
  volRatio: number;
  stopPct: number;
}

function computeVolSma(closed: Kline[], endIdxExclusive: number, window: number): number {
  // Average of `window` bars ending at endIdxExclusive - 1 (exclusive of the signal bar itself)
  let sum = 0;
  for (let i = endIdxExclusive - window; i < endIdxExclusive; i++) sum += closed[i].volume;
  return sum / window;
}

function computeQuoteVolume(closed: Kline[], endIdxExclusive: number, window: number): number {
  let sum = 0;
  for (let i = endIdxExclusive - window; i < endIdxExclusive; i++) {
    sum += closed[i].volume * closed[i].close;
  }
  return sum;
}

/**
 * Shared evaluation logic for a single candidate bar. Returns a signal or null.
 * `closed` must be the full closed-bar history; `idx` is the index of the
 * candidate (signal) bar within it. `prevIdx` is idx - 1.
 */
function evaluateBar(closed: Kline[], idx: number): ScalpSignal | null {
  if (idx < SMA_WINDOW) return null;
  const bar = closed[idx];
  const prevBar = closed[idx - 1];
  if (!prevBar) return null;

  // ── Session gate ──
  const utcHour = new Date(bar.closeTime).getUTCHours();
  const session = sessionLabel(utcHour);
  if (!isAllowedSession(utcHour)) return null;

  // ── Liquidity filter ──
  const quoteVol = computeQuoteVolume(closed, idx, SMA_WINDOW);
  if (quoteVol < MIN_QUOTE_VOLUME) return null;

  // ── Volume spike ≥ VOL_SPIKE_MULT × SMA_WINDOW-bar SMA (bars before signal bar) ──
  const volSma = computeVolSma(closed, idx, SMA_WINDOW);
  if (volSma <= 0) return null;
  const volRatio = bar.volume / volSma;
  if (volRatio < VOL_SPIKE_MULT) return null;

  // ── Body ratio 0.3–0.7 ──
  const range = bar.high - bar.low;
  if (range <= 0) return null;
  const body = Math.abs(bar.close - bar.open);
  const bodyRatio = body / range;
  if (bodyRatio < 0.3 || bodyRatio > 0.7) return null;

  // ── Direction + strong close ──
  const mid = (bar.high + bar.low) / 2;
  let type: "LONG" | "SHORT";
  if (bar.close > bar.open && bar.close > mid) {
    type = "LONG";
    if (bar.close < bar.high * 0.999) return null;
  } else if (bar.close < bar.open && bar.close < mid) {
    type = "SHORT";
    if (bar.close > bar.low * 1.001) return null;
  } else {
    return null;
  }

  // ── SL: own-bar wick extreme + 0.1% buffer (single bar, not 2-bar) ──
  const isLong = type === "LONG";
  const slPrice = isLong ? bar.low * 0.999 : bar.high * 1.001;
  const stopDist = Math.abs(bar.close - slPrice);
  const stopPct = stopDist / bar.close;
  if (stopPct < MIN_STOP_PCT || stopPct > MAX_STOP_PCT) return null;

  const tpPrice = isLong ? bar.close + TP_R * stopDist : bar.close - TP_R * stopDist;

  return {
    type,
    entryPrice: bar.close,
    slPrice,
    tpPrice,
    signalTime: bar.closeTime,
    session,
    volRatio,
    stopPct,
  };
}

/** Live signal (last closed bar only). */
export function detectScalpSpikeSignal(klines: Kline[]): ScalpSignal | null {
  if (klines.length < SMA_WINDOW + 2) return null;
  const now = Date.now();
  const closed = klines.filter((b) => b.isClosed !== false && b.closeTime <= now);
  if (closed.length < SMA_WINDOW + 1) return null;
  return evaluateBar(closed, closed.length - 1);
}

export interface ScalpBatchSignal extends ScalpSignal {
  idx: number;
}

/** Batch detector — scans the full kline array with cooldown, for backtesting. */
export function detectScalpSpikeBatch(klines: Kline[]): ScalpBatchSignal[] {
  const out: ScalpBatchSignal[] = [];
  if (klines.length < SMA_WINDOW + 2) return out;

  let lastSig = -Infinity;
  for (let i = SMA_WINDOW; i < klines.length; i++) {
    if (i - lastSig < COOLDOWN_BARS) continue;
    const sig = evaluateBar(klines, i);
    if (sig) {
      out.push({ ...sig, idx: i });
      lastSig = i;
    }
  }
  return out;
}
