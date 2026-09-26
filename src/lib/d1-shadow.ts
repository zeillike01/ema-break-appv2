/**
 * D1 SHADOW PANEL (2026-09-26) — the per-pair DAILY-tide advisor, record-only.
 *
 * The stack's one empty HTF slot. The 4H advisor is the fast, churny layer —
 * live scans on 2026-09-26 showed TAO flipping SHORT→LONG between 15-min
 * ticks. A 12H layer was evaluated and REJECTED by the redundancy rule: it is
 * 3× the 4H bars and carries no orthogonal information. 1D is the first
 * timeframe where the inputs (20d range, multi-week OBV trend) are ones the
 * 4H panel structurally cannot see.
 *
 * Three jobs the forward test prices (per-pair, not universe-level):
 *   1. HOT-TAPE CHECK — the weekly journals' two-week finding: UBI ≥ +0.5
 *      longs bled (−0.085 R/t, n=25). "Everybody's buying" is a multi-day
 *      crowding state; the 1D panel expresses it as trend up + stretched far
 *      above the daily EMA50 + OBV NOT confirming (absorption).
 *   2. SHORT-SIDE CONTEXT — 2026-09-26 scans blocked shorts on "BTC 4H regime
 *      up". A 4H bounce INSIDE a daily downtrend is the shortable case; the
 *      tide field carries exactly that distinction.
 *   3. COUNTER-TIDE LONGS — 15m signals firing against a multi-day downtrend
 *      (tide down + fresh negative 1D OBV divergence) are the classic bleed
 *      pattern the 4H panel cannot label.
 *
 * SHADOW-ONLY CONTRACT (same as the H4 tags / UBI / LSI): pure functions, no
 * I/O, nothing downstream may gate or score on these values until the forward
 * record clears the pre-committed promotion bar (2–3 consecutive weekly
 * journals agreeing). Computed from CLOSED 1D bars only — the caller filters
 * `closeTime <= now` and this module re-filters defensively.
 *
 * All series arrive oldest→newest. All thresholds are exported constants so
 * the forward test measures exactly what is documented here.
 */

/** 1D EMA warm-up + margin. A pair with fewer bars gets no reading (fail-open). */
export const D1_MIN_BARS = 55;
/** Days of EMA-50 slope summed for the tide classification. */
export const D1_TIDE_SLOPE_BARS = 3;
/** |net slope| below this (fraction of price per 3d) = chop. */
export const D1_TIDE_FLAT_EPS = 0.002;
/** Stretch (as % of price beyond the 1D EMA50) that marks "extended". */
export const D1_STRETCH_HOT_PCT = 8;
/** OBV divergence window: compare OBV now vs N days ago while price made a new N-day high/low. */
export const D1_OBV_DIV_WINDOW = 10;
/** CMF(20) distribution line while price makes a new high (and mirror for accumulation). */
export const D1_CMF_DIV = 0.08;
/** Trailing range window (days) for the range-position gauge. */
export const D1_RANGE_LOOKBACK = 20;
/** Range position (0..1) at/above which the pair is "parked at the top". */
export const D1_RANGE_HOT = 0.9;

/** The daily panel for one pair at one decision time. */
export type D1Panel = {
  /** openTime of the newest CLOSED 1d bar used. */
  barOpenTime: number;
  /** EMA50 trend: 1 up, −1 down, 0 flat — the multi-week tide. */
  tide: 1 | -1 | 0;
  /** True when tide = ±1 AND the newest daily EMA move is shrinking (momentum decaying). */
  tideWeakening: boolean;
  /** Daily OBV bearish divergence: price new N-day high, OBV below its value N days ago. */
  obvBearDiv: boolean;
  /** Daily OBV bullish divergence (mirror): price new N-day low, OBV above its value N days ago. */
  obvBullDiv: boolean;
  /** Daily CMF(20) distribution: price new N-day high while CMF(20) < −D1_CMF_DIV. */
  cmfBearDiv: boolean;
  /** Daily CMF(20) accumulation: price new N-day low while CMF(20) > +D1_CMF_DIV. */
  cmfBullDiv: boolean;
  /** Position of the last close inside the trailing 20d range: 0 = at the low, 1 = at the high. */
  rangePos: number | null;
  /** Last close vs the 1D EMA50, % of price (positive = extended above the tide). */
  stretchPct: number | null;
};

/** Minimal daily bar shape the caller supplies (MEXC kline, oldest→newest). */
export type D1Bar = {
  openTime: number;
  closeTime: number;
  high: number;
  low: number;
  close: number;
  volume: number;
};

/** EMA over a plain series (alpha = 2/(period+1)), seeded on the first value. */
function emaSeries(values: readonly number[], period: number): number[] {
  const out: number[] = [];
  if (values.length === 0) return out;
  const k = 2 / (period + 1);
  let e = values[0]!;
  out.push(e);
  for (let i = 1; i < values.length; i++) {
    e = values[i]! * k + e * (1 - k);
    out.push(e);
  }
  return out;
}

/** Cumulative OBV (close-direction volume sum). */
function obvSeries(bars: readonly D1Bar[]): number[] {
  const out: number[] = [0];
  for (let i = 1; i < bars.length; i++) {
    const prev = bars[i - 1]!;
    const b = bars[i]!;
    const dir = b.close > prev.close ? 1 : b.close < prev.close ? -1 : 0;
    out.push(out[i - 1]! + dir * b.volume);
  }
  return out;
}

/** Chaikin Money Flow(period) series. */
function cmfSeries(bars: readonly D1Bar[], period = 20): number[] {
  const out: number[] = [];
  for (let i = 0; i < bars.length; i++) {
    const lo = Math.max(0, i - period + 1);
    let mfvSum = 0;
    let volSum = 0;
    for (let j = lo; j <= i; j++) {
      const b = bars[j]!;
      const range = b.high - b.low;
      const mfv = range > 0 ? ((b.close - b.low - (b.high - b.close)) / range) * b.volume : 0;
      mfvSum += mfv;
      volSum += b.volume;
    }
    out.push(volSum > 0 ? mfvSum / volSum : 0);
  }
  return out;
}

/**
 * The 1D panel from daily bars (oldest→newest). Re-filters `closeTime <= nowMs`
 * defensively so a forming bar can never leak into a reading. Returns null
 * below D1_MIN_BARS — the caller treats null as "no reading" (fail-open; the
 * tags simply don't fire, nothing blocks).
 */
export function d1PanelFromKlines(bars: readonly D1Bar[], nowMs: number): D1Panel | null {
  const closed = bars.filter((b) => b.closeTime <= nowMs);
  if (closed.length < D1_MIN_BARS) return null;

  const closes = closed.map((b) => b.close);
  const ema50 = emaSeries(closes, 50);
  const last = closed.length - 1;
  const eLast = ema50[last]!;
  const ePrev = ema50[last - D1_TIDE_SLOPE_BARS]!;

  // Tide: sign of the 3-day net EMA-50 move, with a dead band so a flat
  // market reads 0 instead of flickering ±1 around noise.
  const slopeFrac = ePrev > 0 ? (eLast - ePrev) / ePrev : 0;
  let tide: 1 | -1 | 0 = 0;
  if (slopeFrac > D1_TIDE_FLAT_EPS) tide = 1;
  else if (slopeFrac < -D1_TIDE_FLAT_EPS) tide = -1;

  // Tide decaying: the newest single-day EMA move is smaller than the prior
  // one AND still same-signed (a real deceleration, not a sign flip).
  const s1 = ema50[last]! - ema50[last - 1]!;
  const s2 = ema50[last - 1]! - ema50[last - 2]!;
  const tideWeakening =
    tide !== 0 && s1 !== 0 && s2 !== 0 && Math.sign(s1) === Math.sign(s2) && Math.abs(s1) < Math.abs(s2);

  const obv = obvSeries(closed);
  const cmf = cmfSeries(closed);

  // Divergences: price makes a new W-bar extreme while the flow line sits
  // below (bear) / above (bull) its value at the bar W days ago.
  const W = D1_OBV_DIV_WINDOW;
  const priorIdx = last - W;
  const recent = closed.slice(last - W + 1, last);
  const priceNewHigh = closed[last]!.close >= Math.max(...recent.map((b) => b.close));
  const priceNewLow = closed[last]!.close <= Math.min(...recent.map((b) => b.close));
  const obvBearDiv = priceNewHigh && obv[last]! < obv[priorIdx]!;
  const obvBullDiv = priceNewLow && obv[last]! > obv[priorIdx]!;
  const cmfBearDiv = priceNewHigh && cmf[last]! < -D1_CMF_DIV;
  const cmfBullDiv = priceNewLow && cmf[last]! > D1_CMF_DIV;

  // Trailing 20-day range position of the last close.
  const win = closed.slice(last + 1 - D1_RANGE_LOOKBACK, last + 1);
  const hi = Math.max(...win.map((b) => b.high));
  const lo = Math.min(...win.map((b) => b.low));
  const rangePos = hi > lo ? (closed[last]!.close - lo) / (hi - lo) : null;

  const stretchPct = eLast > 0 ? ((closes[last]! - eLast) / eLast) * 100 : null;

  return {
    barOpenTime: closed[last]!.openTime,
    tide,
    tideWeakening,
    obvBearDiv,
    obvBullDiv,
    cmfBearDiv,
    cmfBullDiv,
    rangePos,
    stretchPct,
  };
}

// ── Shadow tags (record-only; the forward test prices them) ────────────────

export const SHADOW_TAG_D1_LONG_AGAINST = "d1-long-against"; // LONG into tide −1
export const SHADOW_TAG_D1_SHORT_AGAINST = "d1-short-against"; // SHORT into tide +1
export const SHADOW_TAG_D1_HOT = "d1-hot-tape"; // the UBI≥0.5 finding, per pair
export const SHADOW_TAG_D1_EXTREME = "d1-range-extreme"; // long parked at the 20d top
export const SHADOW_TAG_D1_OBV_DIV = "d1-obv-bear-div"; // long into daily OBV distribution

export type D1Tags = {
  tags: string[];
  d1Tide: number | null;
  d1StretchPct: number | null;
  d1RangePos: number | null;
};

/**
 * The decision-time tags for a candidate side. Pure, null-safe: a missing
 * panel produces no tags and null fields — never a block, never a score.
 */
export function d1ShadowTags(panel: D1Panel | null, side: "LONG" | "SHORT"): D1Tags {
  if (!panel) return { tags: [], d1Tide: null, d1StretchPct: null, d1RangePos: null };
  const tags: string[] = [];
  if (side === "LONG" && panel.tide === -1) tags.push(SHADOW_TAG_D1_LONG_AGAINST);
  if (side === "SHORT" && panel.tide === 1) tags.push(SHADOW_TAG_D1_SHORT_AGAINST);
  if (
    side === "LONG" &&
    panel.tide === 1 &&
    panel.stretchPct != null &&
    panel.stretchPct >= D1_STRETCH_HOT_PCT &&
    panel.obvBearDiv
  ) {
    tags.push(SHADOW_TAG_D1_HOT);
  }
  if (side === "LONG" && panel.rangePos != null && panel.rangePos >= D1_RANGE_HOT) {
    tags.push(SHADOW_TAG_D1_EXTREME);
  }
  if (side === "LONG" && panel.obvBearDiv) tags.push(SHADOW_TAG_D1_OBV_DIV);
  return {
    tags,
    d1Tide: panel.tide,
    d1StretchPct: panel.stretchPct,
    d1RangePos: panel.rangePos,
  };
}
