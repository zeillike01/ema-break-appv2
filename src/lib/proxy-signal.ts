/**
 * PROXY ENTRY MECHANIC — the "proxy book" signal (PURE module, no I/O).
 *
 * This is the entry rule the book-comparison lab measured as the better of the
 * two mechanics (run-book-comparison.ts): a 15m EMA(7/30) trend gate plus a
 * MACD(12,26,10) histogram zero-cross on the JUST-CLOSED bar. It is an EVENT —
 * it fires only on the bar the histogram flips sign — as opposed to the
 * shipped engine's layer2 signal, which is a STATE that re-asserts a direction
 * on ~93% of bars and therefore needs the position/cooldown rules to be
 * selective at all.
 *
 * ⚠ PARITY IS THE POINT. The maths below deliberately mirrors the lab's
 * `emaSeries` / `macdHist` / `buildProxy` implementations rather than reusing
 * layer2-signal's `ema()`, because they seed differently:
 *   · layer2-signal.ema() seeds on data[0] (first value as the EMA),
 *   · this module seeds with an SMA over the first `period` values and only
 *     then recurses — which is what every audited proxy number was produced
 *     with (664t/+115.1R anchors, the 1:3 geometry runs, the tri-layer A/B).
 * Reusing the other seeding would silently shift the signal bars and make this
 * book's forward record incomparable to the research it came from.
 *
 * The mechanic is intentionally NOT configurable: EMA 7/30 + MACD 12/26/10 IS
 * the proxy mechanic. The book's configurable parts (SL/TP, risk, sides,
 * sessions, blocklist, advisor stack) live on its strategyConfig row.
 */

/** Engine constants — fixed by the mechanic's definition. */
export const PROXY_EMA_FAST = 7;
export const PROXY_EMA_SLOW = 30;
// MACD params (2026-09-13, proxy-v4): 12/26/10 → 15/26/11. The 80-cell sweep
// (run-macd-sweep.ts) put the robust sweet spot on the fast=15 row — 15/26/11
// best neighbor-robustness, +0.032R/t and −23R drawdown vs 12/26/10 on
// identical rails, whole fast=15 row dominating the top, smooth degradation
// toward fast=10. Live config override: proxyMacdFast/proxyMacdSignal on the
// proxy config row (setProxyMacd mutation) — these constants are the defaults.
export const PROXY_MACD_FAST = 15;
export const PROXY_MACD_SLOW = 26;
/**
 * MACD signal period — 9 → 10 on 2026-09-12 (run-proxy-macd-sweep.ts).
 *
 * The 9 was INHERITED from the classic 12/26/9 and had never been measured on
 * the layer that actually pulls the trigger. Swept over 16 param sets × the
 * EMA gate × 3 windows × both advisor gates:
 *
 *   · the signal period is the ONLY axis with a coherent pick — every cell 10–13
 *     beat the shipped 9 in every window under BOTH gates, while the shipped
 *     value sits at the bottom of its own neighbourhood (8 and 13 each fail
 *     the per-period test at 4/6; 10 = 6/6 buckets p≈0.016, 11 and 12 = 5/6);
 *   · 12/26/10 at the book's geometry (SL 1.5%/TP 3%): union 2026-08-01→09-12
 *     +119.4R vs +83.9R shipped, winning 6/6 independent 7-day buckets,
 *     maxDD 58R→46R, WR 39%→41%, same trade count (941 vs 948); it improves
 *     ALL THREE windows under both gates (4h+1h: +77.3/+28.0/+40.1 vs
 *     +68.5/+16.9/+10.1; 4h-only: +43.4/−8.0/−28.6 vs +35.5/−14.9/−53.1).
 *
 * ⚠ Bounds on that claim, unchanged from every other sweep here: the effect is
 * SMALL per trade (≈+0.04R, below the 0.08R round-trip fee) and ~36 variants
 * were tested, so one 6/6 result is near what chance alone yields; at the 1:3
 * geometry the same change is 4/6 buckets (p≈0.34 — directionally positive,
 * not significant). It was shipped because it holds under both gates at the
 * book's own geometry, not because the margin is large.
 */
export const PROXY_MACD_SIGNAL = 11;
/** Bars of 15m history the signal needs before it is trustworthy. */
export const PROXY_WARMUP_BARS = 200;
/**
 * Time stop, in 15m bars. The lab held every trade for at most 150 bars
 * (~37.5h) so a far target could not sit open forever; the live book uses the
 * same cap so its exits match the research.
 */
export const PROXY_MAX_HOLD_BARS = 150;

export type ProxySide = "LONG" | "SHORT";

/** Bars of the proxy book's own timeframe (15m). */
export const PROXY_BAR_MS = 15 * 60_000;

export type ProxyExitReason = "Stop Loss" | "Take Profit" | "Time Stop";

export interface ProxyExit {
  exitPrice: number;
  exitTime: number;
  reason: ProxyExitReason;
  /** Best / worst excursion reached BEFORE the exit, in R. */
  mfeR: number;
  maeR: number;
}

/** The subset of a stored trade the exit rule needs. */
export interface ProxyExitTrade {
  type: string;
  entryPrice: number;
  slPrice: number;
  tpPrice: number;
  entryTime: number;
}

/** The subset of a kline the exit rule needs. */
export interface ProxyExitBar {
  openTime: number;
  closeTime: number;
  high: number;
  low: number;
  close: number;
}

/**
 * Resolve the proxy book's exit for one open trade — the fixed bracket the
 * mechanic was measured with (SL first-touch, then TP, then a time stop), plus
 * the excursion profile that runs from the SAME walk.
 *
 * Pure and unit-tested because the exit rule is the one place where a subtle
 * bug silently changes every trade's P&L in a book whose whole purpose is to
 * produce a trustworthy forward record. Extracted from proxyEngine's exit tick
 * (2026-09-12) so the engine is glue and this is verifiable.
 *
 * Rules, in the order they are evaluated per bar:
 *   1. only bars that OPENED at/after the fill can exit the trade;
 *   2. if a bar's range spans BOTH levels the STOP wins — the lab's pessimistic
 *      tie-break, kept so the forward record can't look better than research;
 *   3. a trade held `maxHoldBars` bars exits at the last close ("Time Stop"),
 *      which is what stops a far target from sitting open forever;
 *   4. no exit yet → null (the trade stays open).
 */
export function resolveProxyExit(
  trade: ProxyExitTrade,
  bars: ProxyExitBar[],
  opts: { now: number; maxHoldBars?: number; barMs?: number },
): ProxyExit | null {
  const maxHoldBars = opts.maxHoldBars ?? PROXY_MAX_HOLD_BARS;
  const barMs = opts.barMs ?? PROXY_BAR_MS;
  const isLong = trade.type === "LONG";
  const risk = Math.abs(trade.entryPrice - trade.slPrice);

  const start = bars.findIndex((b) => b.openTime >= trade.entryTime);
  const walk = start === -1 ? [] : bars.slice(start);
  if (!walk.length) return null;

  let mfeR = 0;
  let maeR = 0;
  for (const bar of walk) {
    const favR = risk > 0
      ? (isLong ? bar.high - trade.entryPrice : trade.entryPrice - bar.low) / risk
      : 0;
    const advR = risk > 0
      ? (isLong ? trade.entryPrice - bar.low : bar.high - trade.entryPrice) / risk
      : 0;
    if (favR > mfeR) mfeR = favR;
    if (advR > maeR) maeR = advR;
    if (isLong ? bar.low <= trade.slPrice : bar.high >= trade.slPrice) {
      return {
        exitPrice: trade.slPrice,
        exitTime: bar.closeTime,
        reason: "Stop Loss",
        mfeR: +mfeR.toFixed(4),
        maeR: +maeR.toFixed(4),
      };
    }
    if (isLong ? bar.high >= trade.tpPrice : bar.low <= trade.tpPrice) {
      return {
        exitPrice: trade.tpPrice,
        exitTime: bar.closeTime,
        reason: "Take Profit",
        mfeR: +mfeR.toFixed(4),
        maeR: +maeR.toFixed(4),
      };
    }
  }

  const barsSinceEntry = Math.ceil((opts.now - trade.entryTime) / barMs);
  if (barsSinceEntry >= maxHoldBars) {
    const last = walk[walk.length - 1];
    return {
      exitPrice: last.close,
      exitTime: last.closeTime,
      reason: "Time Stop",
      mfeR: +mfeR.toFixed(4),
      maeR: +maeR.toFixed(4),
    };
  }
  return null;
}

/**
 * Is this flip bar recent enough to still be tradeable?
 *
 * The mechanic enters on the bar AFTER the flip, so the only live-faithful
 * equivalent is the bar that just closed — the tick runs ~1 min after it, so
 * its close is 0–15m old and the previous bar is always ≥15m old. Extracted
 * and tested (rather than inlined in the tick) because getting it wrong is
 * silent: the original code walked up to 8 bars of catch-up and priced every
 * accepted flip at the CURRENT ticker, so a flip found 80 minutes back was
 * entered at a price the signal never saw, with its SL/TP anchored to that
 * price for the trade's whole life. Two of this book's six seed trades were
 * booked that way before the guard existed.
 */
export function isTradeableSignalBar(
  barCloseTime: number,
  now: number,
  maxAgeMs: number = PROXY_BAR_MS,
): boolean {
  return now - barCloseTime <= maxAgeMs;
}

export interface ProxySignal {
  /** Index into the closes array of the bar the flip was detected ON. */
  barIndex: number;
  side: ProxySide;
  histPrev: number;
  histCur: number;
  emaFast: number;
  emaSlow: number;
}

/**
 * EMA with an SMA seed over the first `period` values (lab parity).
 * Indices below period-1 are NaN and must be treated as "not ready".
 */
export function emaSeeded(values: number[], period: number): number[] {
  const out = new Array<number>(values.length).fill(NaN);
  if (period <= 0 || values.length < period) return out;
  const k = 2 / (period + 1);
  let acc = 0;
  for (let i = 0; i < period; i++) acc += values[i];
  out[period - 1] = acc / period;
  for (let i = period; i < values.length; i++) {
    out[i] = values[i] * k + out[i - 1] * (1 - k);
  }
  return out;
}

/**
 * MACD histogram. NaN line values (before the slow EMA is ready) are treated
 * as 0 when seeding the signal line — the lab does the same, and the
 * (1-k)^n seed decay makes it irrelevant by bar ~60 while keeping the two
 * implementations byte-identical on the bars that matter.
 */
export function macdHistogram(
  closes: number[],
  fast = PROXY_MACD_FAST,
  slow = PROXY_MACD_SLOW,
  signal = PROXY_MACD_SIGNAL,
): number[] {
  const fastArr = emaSeeded(closes, fast);
  const slowArr = emaSeeded(closes, slow);
  const line = fastArr.map((v, i) => v - slowArr[i]);
  const sig = emaSeeded(
    line.map((v) => (Number.isFinite(v) ? v : 0)),
    signal,
  );
  return line.map((v, i) => v - sig[i]);
}

/**
 * Evaluate the mechanic on ONE closed bar.
 *
 * LONG  = histogram crosses up (prev < 0, cur >= 0) while EMA7 > EMA30.
 * SHORT = histogram crosses down (prev > 0, cur <= 0) while EMA7 < EMA30.
 * Returns null when the bar is not a qualifying flip (including warm-up bars).
 */
export function proxySignalAt(
  closes: number[],
  barIndex: number,
  precomputed?: { hist: number[]; emaFastArr: number[]; emaSlowArr: number[] },
): ProxySignal | null {
  if (barIndex < 1 || barIndex >= closes.length) return null;
  const { hist, emaFastArr, emaSlowArr } =
    precomputed ?? {
      hist: macdHistogram(closes),
      emaFastArr: emaSeeded(closes, PROXY_EMA_FAST),
      emaSlowArr: emaSeeded(closes, PROXY_EMA_SLOW),
    };
  const histPrev = hist[barIndex - 1];
  const histCur = hist[barIndex];
  if (!Number.isFinite(histPrev) || !Number.isFinite(histCur)) return null;
  const emaFast = emaFastArr[barIndex];
  const emaSlow = emaSlowArr[barIndex];
  if (!Number.isFinite(emaFast) || !Number.isFinite(emaSlow)) return null;

  let side: ProxySide | null = null;
  if (histPrev < 0 && histCur >= 0 && emaFast > emaSlow) side = "LONG";
  else if (histPrev > 0 && histCur <= 0 && emaFast < emaSlow) side = "SHORT";
  if (!side) return null;

  return { barIndex, side, histPrev, histCur, emaFast, emaSlow };
}

/**
 * Every qualifying flip in a closes series, at or after `fromIndex`.
 * Callers that scan repeatedly should compute the indicator series once and
 * call `proxySignalAt` with `precomputed` instead — this helper is the
 * convenience path (and the one the unit tests use).
 */
export function findProxySignals(closes: number[], fromIndex = PROXY_WARMUP_BARS): ProxySignal[] {
  const hist = macdHistogram(closes);
  const emaFastArr = emaSeeded(closes, PROXY_EMA_FAST);
  const emaSlowArr = emaSeeded(closes, PROXY_EMA_SLOW);
  const out: ProxySignal[] = [];
  for (let i = Math.max(1, fromIndex); i < closes.length; i++) {
    const sig = proxySignalAt(closes, i, { hist, emaFastArr, emaSlowArr });
    if (sig) out.push(sig);
  }
  return out;
}

// ── Tight-ATR entry gate (the audited INVERSE "Tight Rope" rule) ──────────
//
// The user-cited rule VETOES tight candles (ATR below its trailing average);
// the audit (src/lib/audit-proxy-atr-flip.ts) measured that reading as the
// worst filter on the proxy book (−0.109R/trade incR) and its INVERSE as the
// only configuration that stopped the book bleeding (+0.018R incR, PF 1.013
// under the lab's ratchet exit; −0.012R/t under the live fixed bracket, vs
// −0.086R/t ungated). This module ships the INVERSE, flag-gated, because the
// live engine has no ratchet and must not inherit the lab's exit assumption.
//
// ⚠ PARITY: the formulas below are line-for-line the lab's (Wilder ATR(14)
// seeded at index 14 over TR[1..14]; SMA(20) references; NaN = not ready),
// NOT layer2's atrPct15m — a different ATR read would silently de-tune the
// gate from everything the audit measured.

/** Wilder ATR(14) is undefined before this index (needs TR[1..14]). */
export const ATR_GATE_MIN_INDEX = 14;
/** Reference window for "current volatility vs its recent average". */
export const ATR_GATE_REF_WINDOW = 20;

/**
 * True ranges over a bar array (index 0 is NaN — TR needs the previous close).
 * Identical to the lab's `tr` construction, including the first TR needing
 * `kl[i-1].close` (abs-gap form: TR = max(H−L, |H−PC|, |L−PC|)).
 */
export function trueRangeSeries(bars: ProxyExitBar[]): number[] {
  const tr = new Array<number>(bars.length).fill(NaN);
  for (let i = 1; i < bars.length; i++) {
    const pc = bars[i - 1].close;
    tr[i] = Math.max(
      bars[i].high - bars[i].low,
      Math.abs(bars[i].high - pc),
      Math.abs(bars[i].low - pc),
    );
  }
  return tr;
}

/**
 * Wilder ATR(14): SMA over TR[1..14] at index 14, then the (13·prev + TR)/14
 * recursion — same seeding as the lab, NOT the bar-slice average the engine
 * records as a trade tag.
 */
export function wilderAtr14(tr: number[]): number[] {
  const atr = new Array<number>(tr.length).fill(NaN);
  if (tr.length <= ATR_GATE_MIN_INDEX) return atr;
  let s = 0;
  for (let i = 1; i <= ATR_GATE_MIN_INDEX; i++) s += tr[i];
  atr[ATR_GATE_MIN_INDEX] = s / ATR_GATE_MIN_INDEX;
  for (let i = ATR_GATE_MIN_INDEX + 1; i < tr.length; i++) {
    atr[i] = (atr[i - 1] * (ATR_GATE_MIN_INDEX - 1) + tr[i]) / ATR_GATE_MIN_INDEX;
  }
  return atr;
}

/**
 * SMA(win) evaluated at index i; NaN when the window is incomplete or any
 * element is NaN (so a warm-up bar can never read as "calm").
 */
function windowMean(series: number[], i: number, win: number): number {
  if (i - win + 1 < 0) return NaN;
  let s = 0;
  for (let j = i - win + 1; j <= i; j++) {
    const v = series[j];
    if (!Number.isFinite(v)) return NaN;
    s += v;
  }
  return s / win;
}

/**
 * The gate, evaluated ON the signal bar (the just-closed flip bar).
 *
 *   true  → ATR(14) < SMA20(ATR)  — volatility contracting: ALLOW (inverse rule)
 *   false → ATR(14) ≥ SMA20(ATR)  — volatility expanding: VETO
 *   false → ATR or reference not ready (NaN) — fail-closed, VETO
 *
 * Fail-closed on warm-up is deliberate: the flip mechanism itself needs 200
 * bars (PROXY_WARMUP_BARS), and the earliest tradeable flips therefore always
 * sit well past this gate's 33-bar readiness floor — but the engine feeds a
 * 240-bar rolling window, so the boundary is real and must not default open.
 */
export function tightAtrGateAt(tr: number[], atr: number[], i: number): boolean {
  const cur = atr[i];
  if (!Number.isFinite(cur) || i < ATR_GATE_MIN_INDEX + ATR_GATE_REF_WINDOW - 1) return false;
  const ref = windowMean(atr, i, ATR_GATE_REF_WINDOW);
  return Number.isFinite(ref) && cur < ref;
}
