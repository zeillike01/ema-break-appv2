/**
 * LAYER 1 — Fast Market Metrics
 *
 * Pure functions that compute real-time market microstructure metrics
 * from raw MEXC data. These run frequently (every few seconds) and
 * feed into the Convex strategy engine (Layer 2).
 *
 * Metrics computed:
 *   - Order Book Imbalance (bid/ask depth ratio)
 *   - Trade Flow Bias (aggressive buying vs selling)
 *   - Spread quality
 *   - ATR / volatility
 *   - Price metrics
 */

import type { Kline } from "../types";

// ── Order Book Metrics ──

export interface BookMetrics {
  bestBid: number;
  bestAsk: number;
  midPrice: number;
  spreadPct: number;
  bidDepth: number;
  askDepth: number;
  imbalance: number; // -1 to +1
}

/**
 * Compute order book metrics from raw depth snapshot.
 * Uses notional depth (price × size × contractSize) for accurate imbalance.
 */
export function computeBookMetrics(
  bids: { price: number; size: number }[],
  asks: { price: number; size: number }[],
  contractSize: number = 1,
): BookMetrics {
  const bestBid = bids[0]?.price ?? 0;
  const bestAsk = asks[0]?.price ?? 0;
  const midPrice = (bestBid + bestAsk) / 2 || bestBid || bestAsk;
  const spreadPct = midPrice > 0 ? ((bestAsk - bestBid) / midPrice) * 100 : 0;

  const bidDepth = bids.reduce((s, l) => s + l.price * l.size * contractSize, 0);
  const askDepth = asks.reduce((s, l) => s + l.price * l.size * contractSize, 0);
  const total = bidDepth + askDepth;
  const imbalance = total > 0 ? (bidDepth - askDepth) / total : 0;

  return { bestBid, bestAsk, midPrice, spreadPct, bidDepth, askDepth, imbalance };
}

// ── Trade Flow Metrics ──

export interface FlowMetrics {
  buyVol: number;
  sellVol: number;
  bias: number; // -1 to +1
  /** Trades the window actually caught. 0 means the reading is UNKNOWN, not neutral. */
  samples: number;
  /** False when the window caught no trades — `bias` is then the 0 default, not a measurement. */
  valid: boolean;
}

/**
 * Compute trade flow bias from recent trades.
 * Separates aggressive buying vs selling over a time window.
 * isBuyerMaker: true = seller aggressive (market sell), false = buyer aggressive (market buy)
 */
export function computeFlowMetrics(
  recentTrades: { price: number; size: number; time: number; isBuyerMaker: boolean }[],
  windowMs: number = 5000,
  nowMs: number = Date.now(),
): FlowMetrics {
  const cutoff = nowMs - windowMs;
  const recent = recentTrades.filter((t) => t.time >= cutoff);

  let buyVol = 0;
  let sellVol = 0;
  for (const t of recent) {
    if (t.isBuyerMaker) {
      sellVol += t.size;
    } else {
      buyVol += t.size;
    }
  }

  const total = buyVol + sellVol;
  const bias = total > 0 ? (buyVol - sellVol) / total : 0;

  // SILENCE vs BALANCE (2026-09-22). `bias` is exactly 0 in two very different
  // situations: aggressive buying genuinely offsets selling, and the window
  // caught NO TRADES AT ALL. Callers could not tell them apart, and the second
  // case dominates — the window is 5 SECONDS while the Layer-1 tick is 5
  // MINUTES, so the archived ticks carried `flowBias === 0` on 68.5% of
  // readings (3,461 of 5,054 measured on the L1 replay). Layer 2 reads 0 as a
  // neutral score contribution (harmless) but the short-flow gate reads it as
  // "no sell-flow confirmation" (a veto), so a MISSING reading was silently
  // acting as evidence. `samples`/`valid` let a caller say which case it is.
  return { buyVol, sellVol, bias, samples: recent.length, valid: recent.length > 0 };
}

// ── Depth Churn (cancel-to-trade stress gauge) ──

/**
 * Trailing 1-minute bars that stand in for the churn window when the previous
 * ladder carries no usable timestamp. 5 = the historical 5-minute L1 cadence,
 * so a legacy cache doc reproduces the old number exactly.
 */
export const CHURN_DEFAULT_BARS = 5;

/**
 * How many trailing 1-minute bars cover the churn window.
 *
 * WHY THIS EXISTS. `churnRatio` is churnedNotional ÷ tradedNotional, so those
 * two must describe the SAME window. The numerator is the depth-ladder change
 * since the previous L1 tick — whatever gap that actually was — while the
 * denominator used to be a FIXED 5 bars, on the assumption that ticks are
 * always 5 minutes apart. Two ways that assumption breaks, both silent:
 *
 *   1. a SKIPPED tick. The run-guard lease makes a slow run's successor return
 *      "skip" (marketDataTick: `if (!lease.locked) return skip`), so the next
 *      real tick's numerator spans 10-15 min against a 5-min denominator — the
 *      ratio inflates ~2-3x with no marker on the doc;
 *   2. any CADENCE change (e.g. the L1 grid going 5m -> 15m), which scales the
 *      numerator 3x and would silently triple every reading.
 *
 * Deriving the bar count from the previous ladder's own `fetchedAt` makes
 * churnRatio window-correct in both cases: it stays comparable across cadences
 * and across skips instead of drifting with them.
 *
 * Pure. `availableBars` is the length of the fetched 1m series (the cap — you
 * cannot sum more bars than you fetched).
 *
 * The two degenerate deltas are deliberately NOT the same case: an unusable
 * stamp (non-finite or non-positive — no previous ladder, legacy cache doc)
 * falls back to `CHURN_DEFAULT_BARS`, while a REAL but sub-minute gap floors at
 * one bar. Collapsing them would send a duplicate-fire 1-second gap to a
 * 5-bar denominator.
 */
export function churnWindowBars(deltaMs: number, availableBars: number): number {
  const cap = Math.max(1, Math.floor(Number(availableBars) || 0));
  const d = Number(deltaMs);
  if (!Number.isFinite(d) || d <= 0) return Math.min(CHURN_DEFAULT_BARS, cap);
  return Math.min(Math.max(1, Math.round(d / 60_000)), cap);
}

export interface DepthChurn {
  churnPct: number;    // fraction of the resting book notional that changed, 0..∞ (can exceed 1)
  churnRatio: number;  // churned notional ÷ traded notional in the window (the cancel/trade cousin)
}

/**
 * Depth churn between two order-book snapshots + the notional that actually
 * traded in between. Cancels are not reported by MEXC's public REST, so this
 * INFERS them: the book was rewritten by (churned notional) while only
 * (traded notional) executed — a high ratio means the visible book is mostly
 * theater (quote flicker / spoof-style repainting) rather than resting intent.
 *
 * churnPct    = churnedNotional / prevBookNotional — how much of the book was
 *               replaced. ~1.0 = fully rewritten in one window.
 * churnRatio  = churnedNotional / max(tradedNotional, 1 USDT) — book rewriting
 *               per unit traded. ~1 = book exists to trade; ≫1 = book exists
 *               to be seen. The window is the caller's: it MUST pass a
 *               `tradedNotional` summed over the same span as the snapshot gap
 *               (see `churnWindowBars`, which derives that span).
 *
 * Levels are matched by exact price (MEXC ladders are discrete price points);
 * a level present in only one snapshot counts its full size as churned.
 * Returns undefined when either snapshot or the mid price is unusable —
 * fail-open, callers treat undefined as "no reading this window".
 */
export function computeDepthChurn(
  prev: { bids: { price: number; size: number }[]; asks: { price: number; size: number }[] },
  curr: { bids: { price: number; size: number }[]; asks: { price: number; size: number }[] },
  contractSize: number,
  tradedNotional: number,
): DepthChurn | undefined {
  const notional = (l: { price: number; size: number }) => l.price * l.size * contractSize;
  if (!(notional(prev.bids[0] ?? { price: 0, size: 0 }) >= 0) || prev.bids.length === 0 && prev.asks.length === 0) return undefined;
  if (curr.bids.length === 0 && curr.asks.length === 0) return undefined;
  let prevBook = 0;
  for (const l of prev.bids) prevBook += notional(l);
  for (const l of prev.asks) prevBook += notional(l);
  if (!(prevBook > 0)) return undefined;
  const churnOf = (a: { price: number; size: number }[], b: { price: number; size: number }[]) => {
    const map = new Map<number, number>();
    for (const l of b) map.set(l.price, notional(l));
    let churned = 0;
    for (const l of a) {
      const prevN = notional(l);
      const nextN = map.get(l.price) ?? 0;
      churned += Math.abs(prevN - nextN);
      map.delete(l.price);
    }
    for (const [, n] of map) churned += n; // brand-new levels
    return churned;
  };
  const churned = churnOf(prev.bids, curr.bids) + churnOf(prev.asks, curr.asks);
  const traded = Math.max(tradedNotional, 1); // 1 USDT floor: an empty tape must read as maximal churn, not Infinity
  return { churnPct: churned / prevBook, churnRatio: churned / traded };
}

// ── Volatility Metrics ──

/**
 * ATR (Average True Range) using exponential moving average of true range.
 */
export function computeATR(candles: Kline[], period: number = 14): number[] {
  if (candles.length < 2) return candles.map(() => NaN);

  const tr: number[] = [candles[0].high - candles[0].low];
  for (let i = 1; i < candles.length; i++) {
    const hl = candles[i].high - candles[i].low;
    const hc = Math.abs(candles[i].high - candles[i - 1].close);
    const lc = Math.abs(candles[i].low - candles[i - 1].close);
    tr.push(Math.max(hl, hc, lc));
  }

  // EMA of TR
  const result: number[] = [];
  const k = 2 / (period + 1);
  let prev = tr[0];
  for (let i = 0; i < tr.length; i++) {
    if (i === 0) {
      result.push(tr[0]);
    } else {
      prev = tr[i] * k + prev * (1 - k);
      result.push(prev);
    }
  }
  return result;
}

/**
 * ATR as percentage of the latest close price.
 */
export function computeAtrPct(candles: Kline[], period: number = 14): number {
  const atrValues = computeATR(candles, period);
  const lastAtr = atrValues[atrValues.length - 1];
  if (!lastAtr || !isFinite(lastAtr)) return 0;
  const lastPrice = candles[candles.length - 1]?.close;
  if (!lastPrice || lastPrice <= 0) return 0;
  return (lastAtr / lastPrice) * 100;
}

/**
 * Current candle range as percentage of price (high-low / close).
 */
export function computeCandleRangePct(candle: Kline): number {
  if (!candle || candle.close <= 0) return 0;
  return ((candle.high - candle.low) / candle.close) * 100;
}

// ── EMA (reused from indicators.ts but kept local for Layer 1) ──

export function ema(data: number[], period: number): number[] {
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

// ── Composite Market Snapshot ──

/**
 * All metrics needed by Layer 2, computed from raw MEXC data.
 */
export interface MarketMetrics {
  pair: string;
  lastPrice: number;
  bestBid: number;
  bestAsk: number;
  spreadPct: number;
  bidDepth: number;
  askDepth: number;
  imbalance: number;
  buyVol5s: number;
  sellVol5s: number;
  flowBias: number;
  fundingRate: number;
  atrPct: number;
  candleRangePct: number;
  vol24h: number;
  fetchedAt: number;
  klineCount: number;
}
