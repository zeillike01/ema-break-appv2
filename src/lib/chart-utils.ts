/**
 * Pure helpers for the Layer 2 chart (TradingView Lightweight Charts).
 * Kept free of DOM / chart-library imports so they are unit-testable
 * (only type imports below, erased at build time).
 */
import type { UTCTimestamp } from "lightweight-charts";

/** A candle normalized for lightweight-charts: unique, ascending bar open. */
export interface ChartRow {
  time: UTCTimestamp;
  open: number;
  high: number;
  low: number;
  close: number;
}

/**
 * Validate + normalize a candle payload for the chart engine.
 *
 * lightweight-charts throws on non-finite OHLC values and on duplicate or
 * descending bar times, and those throws can escape React's error boundaries
 * when the library defers work internally — so garbage input must never reach
 * the engine. Anything malformed is dropped; survivors are sorted ascending
 * and de-duplicated by bar open time (ms).
 */
export function toChartRows(candles: unknown[] | null | undefined): ChartRow[] {
  const seen = new Set<number>();
  const out: ChartRow[] = [];
  for (const k of candles ?? []) {
    if (!k || typeof k !== "object") continue;
    const o = k as Record<string, unknown>;
    const t = Number(o.openTime);
    const open = Number(o.open);
    const high = Number(o.high);
    const low = Number(o.low);
    const close = Number(o.close);
    if (
      !Number.isFinite(t) || t <= 0 ||
      !Number.isFinite(open) || open <= 0 ||
      !Number.isFinite(high) || high <= 0 ||
      !Number.isFinite(low) || low <= 0 ||
      !Number.isFinite(close) || close <= 0 ||
      high < low
    ) continue;
    if (seen.has(t)) continue;
    seen.add(t);
    out.push({ time: (t / 1000) as UTCTimestamp, open, high, low, close });
  }
  out.sort((a, b) => (a.time as number) - (b.time as number));
  return out;
}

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
