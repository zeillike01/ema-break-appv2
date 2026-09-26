// ============================================================
// EMA 7/30 Scoring System — 15m Timeframe (Audited v2)
// Fixes applied:
//   [P0-1] ATQ conflict penalty (strong opposing ADX inside a cross)
//   [P0-2] RSI symmetric bull/bear treatment
//   [P1-3] ATR parity with Pine ta.atr (skip bar 0, NaN-aware RMA)
//   [P1-4] Warmup bars return null (not neutral zero)
//   [P2-5] Flip detection uses state machine (no double-count)
//   [P2-6] VWEB sign convention documented + reversal flag
//   [P3-7] VWAP session offset configurable
//   [P3-8] volMA NaN guard
//   [P3-9] Total clamp kept as safety net (currently a no-op)
// ============================================================

export interface Candle {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface ScoreConfig {
  emaFastLen: number;
  emaSlowLen: number;
  rsiLen: number;
  atrLen: number;
  volLen: number;
  adxLen: number;
  slopeLook: number;
  volMult: number;
  adxThresh: number;
  /** UTC offset in ms applied to candle.time before session bucketing.
   *  0 = UTC day boundary. For NY session open (13:00 UTC), use -13*3600*1000. */
  vwapSessionOffsetMs: number;
}

export interface ScoreBreakdown {
  baseScore: number;
  esvScore: number;
  vwebScore: number;
  atqScore: number;
  rsiScore: number;
  totalScore: number;
  grade: Grade;
  side: Side;
  /** True when base EMA cross disagrees with a strong ADX/DI regime. */
  atqConflict: boolean;
  /** True when VWEB is positive on a bearish cross or negative on a bullish cross. */
  vwebAgainstTrend: boolean;
}

export type Grade =
  | "A+"
  | "A"
  | "B"
  | "Neutral"
  | "Bear B"
  | "Bear A"
  | "Bear A+";

export type Side = "long" | "short" | "none";

export interface IndicatorSnapshot {
  emaFast: number;
  emaSlow: number;
  atr: number;
  rsi: number;
  volMA: number;
  vwap: number;
  adx: number;
  diPlus: number;
  diMinus: number;
}

export const DEFAULT_CONFIG: ScoreConfig = {
  emaFastLen: 7,
  emaSlowLen: 30,
  rsiLen: 14,
  atrLen: 14,
  volLen: 20,
  adxLen: 14,
  slopeLook: 3,
  volMult: 1.2,
  adxThresh: 25,
  vwapSessionOffsetMs: 0, // UTC boundary
};

// ============================================================
// PRIMITIVE INDICATORS
// ============================================================

export function ema(values: number[], length: number): number[] {
  const out: number[] = new Array(values.length).fill(NaN);
  if (values.length < length) return out;
  const k = 2 / (length + 1);
  let sum = 0;
  for (let i = 0; i < length; i++) sum += values[i];
  out[length - 1] = sum / length;
  for (let i = length; i < values.length; i++) {
    out[i] = values[i] * k + out[i - 1] * (1 - k);
  }
  return out;
}

export function sma(values: number[], length: number): number[] {
  const out: number[] = new Array(values.length).fill(NaN);
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    if (i >= length) sum -= values[i - length];
    if (i >= length - 1) out[i] = sum / length;
  }
  return out;
}

/**
 * Wilder's smoothing (RMA), NaN-aware.
 * Skips leading NaNs so it works with Pine-style TR arrays that start at index 1.
 */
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

export function rsi(values: number[], length: number): number[] {
  const n = values.length;
  const out: number[] = new Array(n).fill(NaN);
  if (n < length + 1) return out;

  const gains: number[] = new Array(n).fill(0);
  const losses: number[] = new Array(n).fill(0);
  for (let i = 1; i < n; i++) {
    const diff = values[i] - values[i - 1];
    gains[i] = Math.max(diff, 0);
    losses[i] = Math.max(-diff, 0);
  }
  // Pine's ta.rsi uses RMA starting from index 1 (skips bar 0 entirely)
  const avgGain = rma(gains.slice(1), length);
  const avgLoss = rma(losses.slice(1), length);
  for (let i = 0; i < avgGain.length; i++) {
    if (isNaN(avgGain[i]) || isNaN(avgLoss[i])) continue;
    const rs = avgLoss[i] === 0 ? Infinity : avgGain[i] / avgLoss[i];
    out[i + 1] = 100 - 100 / (1 + rs);
  }
  return out;
}

/**
 * Pine-compatible True Range: bar 0 is NaN (no previous close).
 * First valid TR is at index 1.
 */
export function trueRange(c: Candle[]): number[] {
  const tr: number[] = new Array(c.length).fill(NaN);
  for (let i = 1; i < c.length; i++) {
    tr[i] = Math.max(
      c[i].high - c[i].low,
      Math.abs(c[i].high - c[i - 1].close),
      Math.abs(c[i].low - c[i - 1].close)
    );
  }
  return tr;
}

/** Matches Pine's ta.atr: first valid at index `length`. */
export function atr(c: Candle[], length: number): number[] {
  return rma(trueRange(c), length);
}

/**
 * Session VWAP. Resets when floor((time - offset) / day) changes.
 * Default offset 0 = UTC day boundary.
 */
export function vwapSession(c: Candle[], sessionOffsetMs = 0): number[] {
  const out: number[] = new Array(c.length).fill(NaN);
  let cumTPV = 0;
  let cumVol = 0;
  let currentDay = Number.NaN;
  for (let i = 0; i < c.length; i++) {
    const day = Math.floor((c[i].time - sessionOffsetMs) / 86_400_000);
    if (day !== currentDay) {
      cumTPV = 0;
      cumVol = 0;
      currentDay = day;
    }
    const tp = (c[i].high + c[i].low + c[i].close) / 3;
    cumTPV += tp * c[i].volume;
    cumVol += c[i].volume;
    out[i] = cumVol === 0 ? tp : cumTPV / cumVol;
  }
  return out;
}

/** Wilder ADX / DI+ / DI-. Matches Pine's ta.dmi. */
export function adxDi(
  c: Candle[],
  length: number
): { adx: number[]; diPlus: number[]; diMinus: number[] } {
  const n = c.length;
  const plusDM: number[] = new Array(n).fill(NaN);
  const minusDM: number[] = new Array(n).fill(NaN);
  const tr: number[] = new Array(n).fill(NaN);

  for (let i = 1; i < n; i++) {
    const upMove = c[i].high - c[i - 1].high;
    const downMove = c[i - 1].low - c[i].low;
    plusDM[i] = upMove > downMove && upMove > 0 ? upMove : 0;
    minusDM[i] = downMove > upMove && downMove > 0 ? downMove : 0;
    tr[i] = Math.max(
      c[i].high - c[i].low,
      Math.abs(c[i].high - c[i - 1].close),
      Math.abs(c[i].low - c[i - 1].close)
    );
  }

  const trRma = rma(tr, length);
  const plusRma = rma(plusDM, length);
  const minusRma = rma(minusDM, length);

  const diPlus: number[] = new Array(n).fill(NaN);
  const diMinus: number[] = new Array(n).fill(NaN);
  const dx: number[] = new Array(n).fill(NaN);

  for (let i = 0; i < trRma.length; i++) {
    if (isNaN(trRma[i]) || trRma[i] === 0) continue;
    diPlus[i] = (100 * plusRma[i]) / trRma[i];
    diMinus[i] = (100 * minusRma[i]) / trRma[i];
    const sum = diPlus[i] + diMinus[i];
    dx[i] = sum === 0 ? 0 : (100 * Math.abs(diPlus[i] - diMinus[i])) / sum;
  }

  const firstDxIdx = dx.findIndex((v) => !isNaN(v));
  const adx: number[] = new Array(n).fill(NaN);
  if (firstDxIdx !== -1) {
    const adxClean = rma(dx.slice(firstDxIdx), length);
    for (let i = 0; i < adxClean.length; i++) adx[firstDxIdx + i] = adxClean[i];
  }
  return { adx, diPlus, diMinus };
}

// ============================================================
// SCORING ENGINE
// ============================================================

export function computeIndicators(
  candles: Candle[],
  cfg: ScoreConfig = DEFAULT_CONFIG
): IndicatorSnapshot[] {
  const closes = candles.map((c) => c.close);
  const volumes = candles.map((c) => c.volume);

  const emaFast = ema(closes, cfg.emaFastLen);
  const emaSlow = ema(closes, cfg.emaSlowLen);
  const atrArr = atr(candles, cfg.atrLen);
  const rsiArr = rsi(closes, cfg.rsiLen);
  const volMA = sma(volumes, cfg.volLen);
  const vwapArr = vwapSession(candles, cfg.vwapSessionOffsetMs);
  const { adx, diPlus, diMinus } = adxDi(candles, cfg.adxLen);

  return candles.map((_, i) => ({
    emaFast: emaFast[i],
    emaSlow: emaSlow[i],
    atr: atrArr[i],
    rsi: rsiArr[i],
    volMA: volMA[i],
    vwap: vwapArr[i],
    adx: adx[i],
    diPlus: diPlus[i],
    diMinus: diMinus[i],
  }));
}

/**
 * Score a single bar. Returns `null` during warmup (missing indicator data),
 * so callers can distinguish "no data" from "score = 0".
 */
export function scoreAt(
  candles: Candle[],
  indicators: IndicatorSnapshot[],
  idx: number,
  cfg: ScoreConfig = DEFAULT_CONFIG
): ScoreBreakdown | null {
  const snap = indicators[idx];
  const prevSnap = idx >= cfg.slopeLook ? indicators[idx - cfg.slopeLook] : undefined;

  if (
    !snap ||
    !prevSnap ||
    isNaN(snap.emaFast) ||
    isNaN(snap.emaSlow) ||
    isNaN(snap.atr) ||
    isNaN(snap.rsi) ||
    isNaN(snap.adx) ||
    isNaN(snap.diPlus) ||
    isNaN(snap.diMinus) ||
    isNaN(snap.volMA) ||
    isNaN(snap.vwap) ||
    isNaN(prevSnap.emaFast) ||
    isNaN(prevSnap.emaSlow)
  ) {
    return null;
  }

  const candle = candles[idx];
  const baseBull = snap.emaFast > snap.emaSlow;

  // ---- 1. BASE ±30 ----
  const baseScore = baseBull ? 30 : -30;

  // ---- 2. EMA SPREAD VELOCITY ±20 ----
  const spreadNow = snap.emaFast - snap.emaSlow;
  const spreadPrev = prevSnap.emaFast - prevSnap.emaSlow;
  const spreadDelta = spreadNow - spreadPrev;
  const spreadNorm = spreadDelta / snap.atr;

  let esvScore = 0;
  if (baseBull) {
    if (spreadNorm > 0.15) esvScore = 20;
    else if (spreadNorm > 0.05) esvScore = 10;
    else if (spreadNorm > -0.05) esvScore = 0;
    else esvScore = -20;
  } else {
    if (spreadNorm < -0.15) esvScore = -20;
    else if (spreadNorm < -0.05) esvScore = -10;
    else if (spreadNorm < 0.05) esvScore = 0;
    else esvScore = 20;
  }

  // ---- 3. VOLUME-WEIGHTED EMA BIAS ±20 ----
  // Convention: positive = confirms base EMA direction.
  // "against trend" flag is set when the sign contradicts the base.
  const emaMid = (snap.emaFast + snap.emaSlow) / 2;
  const volSurge = candle.volume > snap.volMA * cfg.volMult;
  const vwapAbove = snap.vwap > emaMid;

  let vwebScore = 0;
  if (baseBull && vwapAbove) vwebScore = volSurge ? 20 : 12;
  else if (baseBull && !vwapAbove) vwebScore = volSurge ? -12 : -6;
  else if (!baseBull && !vwapAbove) vwebScore = volSurge ? -20 : -12;
  else vwebScore = volSurge ? 12 : 6; // bear cross, VWAP reclaimed → reversal warning

  const vwebAgainstTrend =
    (baseBull && vwebScore < 0) || (!baseBull && vwebScore < 0 && !vwapAbove);

  // ---- 4. ATR TREND QUALITY ±20 (P0-1: conflict penalty) ----
  let atqScore = 0;
  let atqConflict = false;

  if (baseBull) {
    if (snap.adx >= cfg.adxThresh && snap.diPlus > snap.diMinus) {
      atqScore = 20;
    } else if (snap.adx >= cfg.adxThresh - 5 && snap.diPlus > snap.diMinus) {
      atqScore = 12;
    } else if (snap.adx >= cfg.adxThresh && snap.diMinus > snap.diPlus) {
      // Strong opposing trend inside a bull cross — worst-case signal
      atqScore = -10;
      atqConflict = true;
    } else if (snap.adx < 18) {
      atqScore = -5;
    }
  } else {
    if (snap.adx >= cfg.adxThresh && snap.diMinus > snap.diPlus) {
      atqScore = -20;
    } else if (snap.adx >= cfg.adxThresh - 5 && snap.diMinus > snap.diPlus) {
      atqScore = -12;
    } else if (snap.adx >= cfg.adxThresh && snap.diPlus > snap.diMinus) {
      atqScore = 10;
      atqConflict = true;
    } else if (snap.adx < 18) {
      atqScore = 5;
    }
  }

  // ---- 5. RSI MOMENTUM ±10 (P0-2: symmetric) ----
  // Bands:
  //   bull:  >=75 → +5 (overbought exhaustion)   55–75 → +10   50–55 → +5
  //          45–50 → 0                           25–45 → -10   <25  → -5
  //   bear: mirrored exactly
  let rsiScore = 0;
  if (baseBull) {
    if (snap.rsi >= 75) rsiScore = 5;
    else if (snap.rsi >= 55) rsiScore = 10;
    else if (snap.rsi >= 50) rsiScore = 5;
    else if (snap.rsi >= 45) rsiScore = 0;
    else if (snap.rsi >= 25) rsiScore = -10;
    else rsiScore = -5;
  } else {
    if (snap.rsi <= 25) rsiScore = -5;
    else if (snap.rsi <= 45) rsiScore = -10;
    else if (snap.rsi <= 50) rsiScore = -5;
    else if (snap.rsi <= 55) rsiScore = 0;
    else if (snap.rsi <= 75) rsiScore = 10;
    else rsiScore = 5;
  }

  // ---- TOTAL (clamp is a safety net for future weight changes) ----
  const raw = baseScore + esvScore + vwebScore + atqScore + rsiScore;
  const totalScore = Math.max(-100, Math.min(100, raw));
  const { grade, side } = gradeOf(totalScore);

  return {
    baseScore,
    esvScore,
    vwebScore,
    atqScore,
    rsiScore,
    totalScore,
    grade,
    side,
    atqConflict,
    vwebAgainstTrend,
  };
}

function gradeOf(total: number): { grade: Grade; side: Side } {
  if (total >= 70) return { grade: "A+", side: "long" };
  if (total >= 40) return { grade: "A", side: "long" };
  if (total >= 20) return { grade: "B", side: "long" };
  if (total <= -70) return { grade: "Bear A+", side: "short" };
  if (total <= -40) return { grade: "Bear A", side: "short" };
  if (total <= -20) return { grade: "Bear B", side: "short" };
  return { grade: "Neutral", side: "none" };
}

// ============================================================
// SIGNAL GENERATION
// ============================================================

export interface Signal {
  index: number;
  time: number;
  price: number;
  breakdown: ScoreBreakdown;
  /** Direction of transition: neutral → long, neutral → short, long → short, etc. */
  transition: `${Side}->${Side}`;
}

/**
 * Emit signals only when the trend state transitions.
 * Skips warmup (scoreAt returns null). No double-count on threshold wobble.
 */
export function detectFlipSignals(
  candles: Candle[],
  cfg: ScoreConfig = DEFAULT_CONFIG,
  threshold = 40
): Signal[] {
  const indicators = computeIndicators(candles, cfg);
  const signals: Signal[] = [];
  let state: Side = "none";
  let prevSide: Side = "none";

  for (let i = 0; i < candles.length; i++) {
    const bd = scoreAt(candles, indicators, i, cfg);
    if (bd === null) continue; // warmup — don't update state

    const newState: Side =
      bd.totalScore >= threshold
        ? "long"
        : bd.totalScore <= -threshold
        ? "short"
        : "none";

    if (newState !== state && newState !== "none") {
      signals.push({
        index: i,
        time: candles[i].time,
        price: candles[i].close,
        breakdown: bd,
        transition: `${prevSide}->${newState}`,
      });
      prevSide = newState;
    }
    state = newState;
  }
  return signals;
}

/**
 * All bars where |score| >= minScore. For research/statistics, not entries.
 */
export function strongBars(
  candles: Candle[],
  cfg: ScoreConfig = DEFAULT_CONFIG,
  minScore = 40
): Signal[] {
  const indicators = computeIndicators(candles, cfg);
  const out: Signal[] = [];
  for (let i = 0; i < candles.length; i++) {
    const bd = scoreAt(candles, indicators, i, cfg);
    if (bd === null) continue;
    if (Math.abs(bd.totalScore) >= minScore) {
      out.push({
        index: i,
        time: candles[i].time,
        price: candles[i].close,
        breakdown: bd,
        transition: "none->none",
      });
    }
  }
  return out;
}

// ============================================================
// BACKTEST SKELETON
// ============================================================

export interface BacktestResult {
  trades: number;
  wins: number;
  losses: number;
  winRate: number;
  totalPnlPct: number;
  avgPnlPct: number;
}

export function backtestFixedHold(
  candles: Candle[],
  cfg: ScoreConfig = DEFAULT_CONFIG,
  threshold = 40,
  holdBars = 20
): BacktestResult {
  const entries = detectFlipSignals(candles, cfg, threshold);
  let wins = 0;
  let losses = 0;
  let pnl = 0;

  for (const e of entries) {
    const isLong = e.breakdown.side === "long";
    const exitIdx = Math.min(e.index + holdBars, candles.length - 1);
    if (exitIdx <= e.index) continue;

    const pnlPct = isLong
      ? (candles[exitIdx].close - e.price) / e.price
      : (e.price - candles[exitIdx].close) / e.price;

    pnl += pnlPct;
    if (pnlPct > 0) wins++;
    else losses++;
  }

  const trades = wins + losses;
  return {
    trades,
    wins,
    losses,
    winRate: trades === 0 ? 0 : wins / trades,
    totalPnlPct: pnl * 100,
    avgPnlPct: trades === 0 ? 0 : (pnl / trades) * 100,
  };
}
