import { ema } from "../mexc/indicators";
import type { OhlcvBar, ShortEntryConfig } from "./config";

export interface Pivot {
  index: number;
  time: number;
  price: number;
}

/**
 * Pivots confirmed by bar t: a bar i is a swing high (low) when its high (low)
 * is strictly greater (lower) than the k bars on each side. A pivot at i is
 * confirmed once bar i+k has closed, so only i <= t-k is returned.
 */
export function confirmedPivots(
  bars: readonly OhlcvBar[],
  t: number,
  k: number,
): { highs: Pivot[]; lows: Pivot[] } {
  const highs: Pivot[] = [];
  const lows: Pivot[] = [];
  for (let i = k; i <= t - k; i++) {
    let isHigh = true;
    let isLow = true;
    for (let j = i - k; j <= i + k; j++) {
      if (j === i) continue;
      if (bars[j].high >= bars[i].high) isHigh = false;
      if (bars[j].low <= bars[i].low) isLow = false;
    }
    if (isHigh) highs.push({ index: i, time: bars[i].openTime, price: bars[i].high });
    if (isLow) lows.push({ index: i, time: bars[i].openTime, price: bars[i].low });
  }
  return { highs, lows };
}

export interface Structure {
  /** Confirmed HH and HL events (step 1 needs at least 2). */
  sequences: number;
  /** Latest higher high. */
  hh: Pivot | null;
  /** Swing high before the latest HH (H1). */
  h1: Pivot | null;
  /** protected_low: last higher low after the HH, else the low that started the HH. */
  protectedLow: { pivot: Pivot; source: "higher_low" | "start_of_hh" } | null;
}

export function analyzeStructure(bars: readonly OhlcvBar[], t: number, k: number): Structure {
  const { highs, lows } = confirmedPivots(bars, t, k);
  let sequences = 0;
  let hhPos = -1;
  for (let i = 1; i < highs.length; i++) {
    if (highs[i].price > highs[i - 1].price) {
      sequences++;
      hhPos = i;
    }
  }
  for (let i = 1; i < lows.length; i++) {
    if (lows[i].price > lows[i - 1].price) sequences++;
  }
  if (hhPos < 0) return { sequences, hh: null, h1: null, protectedLow: null };

  const hh = highs[hhPos];
  const h1 = highs[hhPos - 1];

  let protectedLow: Structure["protectedLow"] = null;
  for (let i = 1; i < lows.length; i++) {
    if (lows[i].index > hh.index && lows[i].price > lows[i - 1].price) {
      protectedLow = { pivot: lows[i], source: "higher_low" };
    }
  }
  if (!protectedLow) {
    const start = [...lows].reverse().find((l) => l.index < hh.index);
    if (start) protectedLow = { pivot: start, source: "start_of_hh" };
  }
  return { sequences, hh, h1, protectedLow };
}

/** True range series. */
export function trueRangeSeries(bars: readonly OhlcvBar[]): number[] {
  return bars.map((b, i) =>
    i === 0
      ? b.high - b.low
      : Math.max(
          b.high - b.low,
          Math.abs(b.high - bars[i - 1].close),
          Math.abs(b.low - bars[i - 1].close),
        ),
  );
}

/** ATR as the EMA of true range, the same smoothing as mexc/indicators.atr. */
export function atrSeries(bars: readonly OhlcvBar[], period: number): number[] {
  return ema(trueRangeSeries(bars), period);
}

export function macdSeries(
  closes: readonly number[],
  fast: number,
  slow: number,
  signal: number,
): { line: number[]; signal: number[]; hist: number[] } {
  const f = ema([...closes], fast);
  const s = ema([...closes], slow);
  const line = f.map((v, i) => v - s[i]);
  const sig = ema(line, signal);
  const hist = line.map((v, i) => v - sig[i]);
  return { line, signal: sig, hist };
}

/** Step 6 MACD gate: histogram < 0 on the last 2 closed 4H bars. */
export function macdGateBearish(hist: readonly number[], t: number): boolean {
  return t >= 1 && hist[t] < 0 && hist[t - 1] < 0;
}

/** Step 3 bearish CHOCH: (a) close <= PL - buffer*ATR, or (b) body >= ATR and close < PL. */
export function checkChoch(
  bar: OhlcvBar,
  protectedLow: number,
  atr: number,
  cfg: Pick<ShortEntryConfig, "chochAtrBuffer" | "chochBodyAtr">,
): { fired: boolean; detail: string } {
  const body = Math.abs(bar.close - bar.open);
  const levelA = protectedLow - cfg.chochAtrBuffer * atr;
  const condA = bar.close <= levelA;
  const condB = body >= cfg.chochBodyAtr * atr && bar.close < protectedLow;
  return {
    fired: condA || condB,
    detail:
      `close ${bar.close} vs protected_low ${protectedLow}, ATR4H ${atr.toFixed(4)}: ` +
      `(a) close <= ${levelA.toFixed(4)} ${condA ? "yes" : "no"}; ` +
      `(b) body ${body.toFixed(4)} >= ATR and close < PL ${condB ? "yes" : "no"}`,
  };
}
