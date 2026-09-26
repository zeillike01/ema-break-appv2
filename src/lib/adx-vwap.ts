/**
 * ADX/DI + SESSION VWAP — pure lab primitives (2026-09-26).
 *
 * Extracted from the pasted EMA 7/30 "Audited v2" scorer so the two ingredients
 * worth keeping can be tested as SCORE ADDITIONS in the lab without importing
 * that module wholesale. Pine-parity conventions kept from the source: TR bar 0
 * is NaN, RMA is NaN-aware and seeds off the first valid bar, ADX is an RMA of
 * DX seeded after the first valid DX. Session VWAP resets on the UTC day
 * boundary by default (`sessionOffsetMs` shifts it).
 *
 * LAB-ONLY by contract: nothing in src/convex imports this. The engines receive
 * closes + scalar metrics, not OHLCV, so wiring anything here into a live book
 * is a deliberate, separate decision that has to clear the house promotion bar
 * first (size-matched null, both halves, |Fisher z| > sqrt(2 ln k)).
 */
import type { Kline } from "./types";

export function rma(values: number[], length: number): number[] {
  const out: number[] = new Array(values.length).fill(NaN);
  const seedStart = values.findIndex((v) => !isNaN(v));
  if (seedStart === -1 || seedStart + length > values.length) return out;
  let sum = 0;
  for (let i = seedStart; i < seedStart + length; i++) sum += values[i];
  out[seedStart + length - 1] = sum / length;
  for (let i = seedStart + length; i < values.length; i++) {
    out[i] = (out[i - 1] * (length - 1) + values[i]) / length;
  }
  return out;
}

/** Session VWAP: cumulative typical-price*volume within the UTC session bucket. */
export function sessionVwap(bars: readonly Kline[], sessionOffsetMs = 0): number[] {
  const out: number[] = new Array(bars.length).fill(NaN);
  let cumTPV = 0;
  let cumVol = 0;
  let currentDay = Number.NaN;
  for (let i = 0; i < bars.length; i++) {
    const day = Math.floor((bars[i]!.openTime - sessionOffsetMs) / 86_400_000);
    if (day !== currentDay) {
      cumTPV = 0;
      cumVol = 0;
      currentDay = day;
    }
    const tp = (bars[i]!.high + bars[i]!.low + bars[i]!.close) / 3;
    cumTPV += tp * bars[i]!.volume;
    cumVol += bars[i]!.volume;
    out[i] = cumVol > 0 ? cumTPV / cumVol : tp;
  }
  return out;
}

export type AdxState = { adx: number; diPlus: number; diMinus: number } | null;

/**
 * Wilder ADX/DI read at the LAST bar of `bars`. Computes over the whole slice
 * each call — the lab slices causally per bar, so this is correct by
 * construction and simple by design. Returns null before ADX has seeded.
 */
export function adxAtLast(bars: readonly Kline[], length = 14): AdxState {
  const n = bars.length;
  if (n < length + 2) return null;

  const plusDM: number[] = new Array(n).fill(NaN);
  const minusDM: number[] = new Array(n).fill(NaN);
  const tr: number[] = new Array(n).fill(NaN);
  for (let i = 1; i < n; i++) {
    const up = bars[i]!.high - bars[i - 1]!.high;
    const down = bars[i - 1]!.low - bars[i]!.low;
    plusDM[i] = up > down && up > 0 ? up : 0;
    minusDM[i] = down > up && down > 0 ? down : 0;
    tr[i] = Math.max(
      bars[i]!.high - bars[i]!.low,
      Math.abs(bars[i]!.high - bars[i - 1]!.close),
      Math.abs(bars[i]!.low - bars[i - 1]!.close),
    );
  }

  const trRma = rma(tr, length);
  const plusRma = rma(plusDM, length);
  const minusRma = rma(minusDM, length);

  const dx: number[] = new Array(n).fill(NaN);
  let diPlus = NaN;
  let diMinus = NaN;
  let firstDx = -1;
  for (let i = 0; i < n; i++) {
    if (isNaN(trRma[i]) || trRma[i] === 0) continue;
    diPlus = (100 * plusRma[i]) / trRma[i];
    diMinus = (100 * minusRma[i]) / trRma[i];
    const sum = diPlus + diMinus;
    dx[i] = sum === 0 ? 0 : (100 * Math.abs(diPlus - diMinus)) / sum;
    if (firstDx === -1) firstDx = i;
  }
  if (firstDx === -1) return null;

  const adxSeries = rma(dx.slice(firstDx), length);
  const adx = adxSeries[adxSeries.length - 1];
  if (adx == null || isNaN(adx) || isNaN(diPlus) || isNaN(diMinus)) return null;
  return { adx, diPlus, diMinus };
}
