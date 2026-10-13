import type { Kline } from "./types";
import { wilderRsi } from "./wilder-rsi";

export const SHORT_MEAN_REVERSION_VARIANT = "mexc-short-mean-reversion-v1";
export const SHORT_MR_REGIME_BAR_MS = 4 * 60 * 60 * 1000;

/** Key for the latest completed four-hour bucket used by the BTC regime gate. */
export function shortMrBtcRegimeBarClose(now: number): number {
  return Math.floor(now / SHORT_MR_REGIME_BAR_MS) * SHORT_MR_REGIME_BAR_MS;
}

/** A cached regime is reusable only for the same completed 4h bar. */
export function shortMrBtcRegimeCacheHit(
  cachedBarClose: number | undefined,
  now: number,
): boolean {
  return cachedBarClose === shortMrBtcRegimeBarClose(now);
}

export function shortMrExpectedRsiBarClose(now: number): number {
  const intervalMs = 15 * 60 * 1000;
  return Math.floor(now / intervalMs) * intervalMs;
}

export function shortMrNeedsRsiRefresh(
  cachedBarClose: number | undefined,
  now: number,
): boolean {
  return Number(cachedBarClose ?? 0) < shortMrExpectedRsiBarClose(now);
}

export function shortMrUtcDayKey(timestamp: number): string {
  return new Date(timestamp).toISOString().slice(0, 10);
}

export function shortMrTodayRealizedPnl(
  cachedDay: string | undefined,
  cachedPnl: number | undefined,
  now: number,
): number {
  return cachedDay === shortMrUtcDayKey(now) ? Number(cachedPnl ?? 0) : 0;
}

export function shortMrAccumulateDailyPnl(
  cachedDay: string | undefined,
  cachedPnl: number | undefined,
  exitTime: number,
  tradePnl: number,
): { day: string; pnl: number } {
  const day = shortMrUtcDayKey(exitTime);
  return {
    day,
    pnl: (cachedDay === day ? Number(cachedPnl ?? 0) : 0) + tradePnl,
  };
}

/** When a daily summary is first initialized by a close, include earlier
 * same-day closes as well as this just-closed trade. */
export function shortMrDailyPnlAfterClose(
  cachedDay: string | undefined,
  cachedPnl: number | undefined,
  day: string,
  priorClosedPnl: number,
  tradePnl: number,
): number {
  return cachedDay === day
    ? Number(cachedPnl ?? 0) + tradePnl
    : priorClosedPnl + tradePnl;
}

/** Concurrent-position cap for the short book. Default 3 (the original policy).
 * The ceiling is the tracked universe size (30 coins), so one position per coin. */
export const SHORT_MR_DEFAULT_MAX_OPEN = 3;
export const SHORT_MR_MAX_OPEN_LIMIT = 30;

export function shortMrMaxOpenPositions(value: unknown): number {
  if (value == null || value === "") return SHORT_MR_DEFAULT_MAX_OPEN;
  const n = Number(value);
  if (!Number.isInteger(n)) return SHORT_MR_DEFAULT_MAX_OPEN;
  return Math.min(SHORT_MR_MAX_OPEN_LIMIT, Math.max(1, n));
}

/** Rolling circuit breaker: trips only on a recent, sufficiently large sample.
 * The window is time-based so a halt cannot become permanent: with no entries
 * there are no new closes, and old losses must be able to age out. */
export const SHORT_MR_BREAKER_WINDOW_MS = 7 * 24 * 3_600_000;
export const SHORT_MR_BREAKER_MIN_SAMPLE = 10;
export const SHORT_MR_BREAKER_MIN_WIN_RATE = 0.35;

export function shortMrCircuitBreaker(
  closes: Array<{ pnlUsd?: number; exitTime?: number }>,
  now: number,
): { tripped: boolean; wins: number; sample: number } {
  const since = now - SHORT_MR_BREAKER_WINDOW_MS;
  const sample = closes.filter((t) => Number(t.exitTime ?? 0) >= since);
  const wins = sample.filter((t) => Number(t.pnlUsd ?? 0) > 0).length;
  const tripped =
    sample.length >= SHORT_MR_BREAKER_MIN_SAMPLE &&
    wins / sample.length < SHORT_MR_BREAKER_MIN_WIN_RATE;
  return { tripped, wins, sample: sample.length };
}

export const SHORT_MR_DEFAULTS = {
  interval: "15m",
  bbPeriod: 20,
  bbStdDev: 2,
  riskPct: 0.005,
  maxLeverage: 3,
  maxOpenPositions: 3,
  maxDailyLossPct: 0.025,
  feePctPerSide: 0.08,
  maxHoldHoursMajors: 24,
  maxHoldHoursAlts: 12,
  cooldownHours: 2,
  stopCooldownHours: 4,
  minNetRewardRisk: 1.25,
} as const;

export type ShortMrTier = "btc" | "eth" | "alt";
export interface ShortMrSignal {
  signal: boolean;
  reason: string;
  rsi7: number | null;
  rsi14: number | null;
  atrPct: number;
  volumeRatio: number | null;
  upperBand: number | null;
  middleBand: number | null;
  setupIndex: number | null;
}

export function shortMrAllowsSide(side: string): boolean {
  return side === "SHORT";
}

export function shortMrCooldownHours(coin: string, stopped: boolean): number {
  const limits = shortMrThresholds(coin);
  return stopped ? limits.stopCooldownHours : limits.cooldownHours;
}

export function tierOf(coin: string): ShortMrTier {
  return coin === "BTC" ? "btc" : coin === "ETH" ? "eth" : "alt";
}

export function shortMrThresholds(coin: string) {
  const tier = tierOf(coin);
  if (tier === "btc")
    return {
      rsi7: 82,
      rsi14: 68,
      pump1h: 3.5,
      pump4h: 6,
      volume: 1.3,
      spread: 0.03,
      maxStopPct: 1.5,
      cooldownHours: 2,
      stopCooldownHours: 4,
      maxHoldHours: 24,
    };
  if (tier === "eth")
    return {
      rsi7: 82,
      rsi14: 68,
      pump1h: 4.5,
      pump4h: 8,
      volume: 1.3,
      spread: 0.04,
      maxStopPct: 2,
      cooldownHours: 2,
      stopCooldownHours: 4,
      maxHoldHours: 24,
    };
  return {
    rsi7: 86,
    rsi14: 72,
    pump1h: 10,
    pump4h: 15,
    volume: 1.5,
    spread: 0.08,
    maxStopPct: 4,
    cooldownHours: 4,
    stopCooldownHours: 8,
    maxHoldHours: 12,
  };
}

function sma(values: number[], end: number, period: number): number | null {
  if (end - period + 1 < 0) return null;
  const window = values.slice(end - period + 1, end + 1);
  if (window.some((v) => !Number.isFinite(v))) return null;
  return window.reduce((sum, value) => sum + value, 0) / period;
}

function bands(closes: number[], end: number) {
  const mid = sma(closes, end, SHORT_MR_DEFAULTS.bbPeriod);
  if (mid == null) return null;
  const slice = closes.slice(end - SHORT_MR_DEFAULTS.bbPeriod + 1, end + 1);
  const variance =
    slice.reduce((sum, value) => sum + (value - mid) ** 2, 0) /
    SHORT_MR_DEFAULTS.bbPeriod;
  const sd = Math.sqrt(variance);
  return {
    mid,
    upper: mid + SHORT_MR_DEFAULTS.bbStdDev * sd,
    lower: mid - SHORT_MR_DEFAULTS.bbStdDev * sd,
  };
}

function atrPercent(candles: Kline[], period = 14): number {
  if (candles.length < period + 1) return 0;
  const start = candles.length - period;
  let tr = 0;
  for (let i = start; i < candles.length; i++) {
    const previous = candles[i - 1].close;
    tr += Math.max(
      candles[i].high - candles[i].low,
      Math.abs(candles[i].high - previous),
      Math.abs(candles[i].low - previous),
    );
  }
  const close = candles[candles.length - 1].close;
  return close > 0 ? (tr / period / close) * 100 : 0;
}

function median(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Evaluate a completed 15m reversal bar; setup must have occurred in the prior four bars. */
export function evaluateShortMeanReversion(
  coin: string,
  candles: Kline[],
): ShortMrSignal {
  const empty = (reason: string): ShortMrSignal => ({
    signal: false,
    reason,
    rsi7: null,
    rsi14: null,
    atrPct: 0,
    volumeRatio: null,
    upperBand: null,
    middleBand: null,
    setupIndex: null,
  });
  if (candles.length < 40) return empty("not enough closed 15m candles");
  const closes = candles.map((bar) => bar.close);
  const end = candles.length - 1;
  const current = candles[end];
  const previous = candles[end - 1];
  const rsi7 = wilderRsi(closes, 7);
  const rsi14 = wilderRsi(closes, 14);
  const currentRsi7 = rsi7;
  const previousRsi7 = wilderRsi(closes.slice(0, -1), 7);
  const currentBands = bands(closes, end);
  const thresholds = shortMrThresholds(coin);
  if (currentRsi7 == null || rsi14 == null || !currentBands)
    return empty("indicator warmup incomplete");

  let setupIndex: number | null = null;
  let setupVolumeRatio: number | null = null;
  // The current candle is confirmation only. Search the previous four completed bars.
  for (let i = end - 1; i >= Math.max(20, end - 4); i--) {
    const band = bands(closes, i);
    const prior1h = closes[i - 4];
    const prior4h = closes[i - 16];
    if (
      !band ||
      prior1h == null ||
      prior4h == null ||
      prior1h <= 0 ||
      prior4h <= 0
    )
      continue;
    const pump1h = (closes[i] / prior1h - 1) * 100;
    const pump4h = (closes[i] / prior4h - 1) * 100;
    const overextended =
      closes[i] > band.upper ||
      pump1h >= thresholds.pump1h ||
      pump4h >= thresholds.pump4h;
    const r7 = wilderRsi(closes.slice(0, i + 1), 7);
    const r14 = wilderRsi(closes.slice(0, i + 1), 14);
    const priorVolumes = candles
      .slice(Math.max(0, i - 20), i)
      .map((bar) => bar.volume);
    const baseVolume = median(priorVolumes);
    const volumeRatio =
      baseVolume && baseVolume > 0 ? candles[i].volume / baseVolume : null;
    if (
      overextended &&
      r7 != null &&
      r14 != null &&
      r7 >= thresholds.rsi7 &&
      r14 >= thresholds.rsi14 &&
      volumeRatio != null &&
      volumeRatio >= thresholds.volume
    ) {
      setupIndex = i;
      setupVolumeRatio = volumeRatio;
      break;
    }
  }

  const confirmation =
    current.close < previous.low &&
    current.close < current.open &&
    previousRsi7 != null &&
    currentRsi7 < previousRsi7;
  const atrPct = atrPercent(candles);
  if (setupIndex == null)
    return {
      signal: false,
      reason: "no recent overbought pump setup",
      rsi7: currentRsi7,
      rsi14,
      atrPct,
      volumeRatio: null,
      upperBand: currentBands.upper,
      middleBand: currentBands.mid,
      setupIndex: null,
    };
  if (!confirmation)
    return {
      signal: false,
      reason: "waiting for downside confirmation",
      rsi7: currentRsi7,
      rsi14,
      atrPct,
      volumeRatio: setupVolumeRatio,
      upperBand: currentBands.upper,
      middleBand: currentBands.mid,
      setupIndex,
    };
  return {
    signal: true,
    reason: "overbought pump + bearish reversal confirmation",
    rsi7: currentRsi7,
    rsi14,
    atrPct,
    volumeRatio: setupVolumeRatio,
    upperBand: currentBands.upper,
    middleBand: currentBands.mid,
    setupIndex,
  };
}

export function isExtremeBullRegime(btc4h: Kline[]): boolean {
  if (btc4h.length < 80) return false;
  const closes = btc4h.map((bar) => bar.close);
  const latest = closes.length - 1;
  const ema = (end: number, period: number): number => {
    const k = 2 / (period + 1);
    let value = closes[0];
    for (let i = 1; i <= end; i++) value = closes[i] * k + value * (1 - k);
    return value;
  };
  const currentEma = ema(latest, 75);
  const oldEma = ema(latest - 6, 75);
  const recent4hMove =
    closes[latest - 1] > 0
      ? (closes[latest] / closes[latest - 1] - 1) * 100
      : 0;
  return (
    (closes[latest] > currentEma &&
      oldEma > 0 &&
      (currentEma / oldEma - 1) * 100 >= 1) ||
    recent4hMove >= 5
  );
}

export function shortMrStopPct(coin: string, atrPct: number): number | null {
  const stop = Math.max(0.8, 1.5 * atrPct);
  return stop <= shortMrThresholds(coin).maxStopPct ? stop : null;
}

export function shortMrFeesUsd(notional: number, exitIsMaker: boolean): number {
  return (Math.max(0, notional) * (0.08 + (exitIsMaker ? 0.06 : 0.08))) / 100;
}

export function shortMrExitFill(
  rawPrice: number,
  exitIsMaker: boolean,
): number {
  return rawPrice > 0 ? rawPrice * (exitIsMaker ? 1 : 1 + 5 / 10_000) : 0;
}

/**
 * Returns the funding COST to the short (subtract it from PnL). Positive funding
 * (longs pay shorts) gives a negative cost, i.e. income to the short; negative
 * funding is a positive cost.
 */
export function shortMrFundingCashflow(input: {
  notional: number;
  entryRate: number;
  entryTime: number;
  exitTime: number;
  settlements?: Array<{ rate: number; settleTime: number }>;
}): number {
  const crossed = (input.settlements ?? []).filter(
    (row) =>
      row.settleTime > input.entryTime && row.settleTime <= input.exitTime,
  );
  if (crossed.length)
    return -crossed.reduce((sum, row) => sum + row.rate * input.notional, 0);
  const windows = Math.max(
    0,
    Math.floor(input.exitTime / (8 * 3_600_000)) -
      Math.floor(input.entryTime / (8 * 3_600_000)),
  );
  return -input.entryRate * input.notional * windows;
}

/**
 * `entry` is already the slippage-adjusted fill, so only the exit-side slippage
 * is charged here (not again on entry).
 */
export function shortMrNetRewardRisk(
  entry: number,
  target: number,
  stopPct: number,
  exitSlippageBps: number,
): number {
  if (!(entry > target) || !(stopPct > 0)) return 0;
  const roundTripFrictionPct =
    2 * SHORT_MR_DEFAULTS.feePctPerSide + exitSlippageBps / 100;
  const netRewardPct = ((entry - target) / entry) * 100 - roundTripFrictionPct;
  const riskPct = stopPct + roundTripFrictionPct;
  return riskPct > 0 ? netRewardPct / riskPct : 0;
}

export function shortMrEntrySize(
  balance: number,
  entry: number,
  stopPct: number,
): number {
  if (!(balance > 0 && entry > 0 && stopPct > 0)) return 0;
  // Size against stop distance plus a conservative 0.16% taker round trip
  // and 0.10% adverse entry/stop slippage.
  const riskCostPct = stopPct + 0.16 + 0.1;
  const riskSized =
    (balance * SHORT_MR_DEFAULTS.riskPct) / ((entry * riskCostPct) / 100);
  const maxNotionalSized = (balance * SHORT_MR_DEFAULTS.maxLeverage) / entry;
  return Math.min(riskSized, maxNotionalSized);
}

/**
 * Stop check for a short. Upward spikes between polls can breach the stop
 * without the polled price showing it, so the worst (highest) of the polled
 * price and recent bar highs decides the breach, and that high is the fill.
 */
export function shortMrStopBreach(input: {
  price: number;
  recentHighs: number[];
  stopPrice: number;
}): { hit: boolean; fillPrice: number } {
  const worst = Math.max(
    input.price,
    ...input.recentHighs.filter((h) => Number.isFinite(h) && h > 0),
  );
  return { hit: worst >= input.stopPrice, fillPrice: worst };
}

export function shortMrExitReason(input: {
  price: number;
  stopPrice: number;
  targetPrice: number;
  rsi7: number | null;
  entryTime: number;
  now: number;
  coin: string;
}): string | null {
  if (input.price >= input.stopPrice) return "Stop Loss";
  if (input.price <= input.targetPrice) return "Mean Reversion Target";
  if (input.rsi7 != null && input.rsi7 <= 45) return "RSI Mean Reversion";
  const maxHours = shortMrThresholds(input.coin).maxHoldHours;
  if (input.now - input.entryTime >= maxHours * 3_600_000) return "Time Exit";
  return null;
}
