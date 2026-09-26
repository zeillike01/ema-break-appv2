/**
 * D1 STRUCTURE ADVISOR v2 (2026-09-26 evening redesign) — record-only.
 *
 * IDENTITY: the GEOMETRY and VOLATILITY-STATE of a pair's daily bars —
 * where price sits in its 30-day range, how old the 30-day high is, whether
 * daily volatility has just expanded, whether daily volume is elevated.
 * Deliberately ZERO shared inputs with the 4H advisor (indicator
 * divergences/exhaustion on 4H bars: RSI/StochRSI/MACD/OBV/CMF/VWAP) —
 * the two layers cannot conflict because they measure different worlds.
 *
 * WHY v2 EXISTS — the v1 retrospective (484 closed paper entries replayed
 * with no lookahead, artifact data/lab/d1-struct-replay-2026-09-26.json):
 *   KILLED:  tide-alignment (counter-tide longs WON +0.463 vs +0.394 with-tide);
 *            OBV/CMF divergences (fired 6/460 — vacuous, and 4H home turf);
 *            hot-tape ≥8% stretch + OBV div (near-never fires).
 *   MEASURED (LONG book, baseline +0.404 R/t, 52% WR, n=433):
 *     days since 30d high:  0d +0.172/43% (104) · 1-2d +0.265/48% (93)
 *                           6-10d +0.679/62% (42) · >10d +0.588/58% (173)
 *     30d range frac:       0.2-0.5 +0.808/66% (93) · >=0.9 +0.185/43% (84)
 *     ATR pctl (own 60d):   >=p85 -0.025/38% (88) · p60-85 +0.503/55% (335)
 *     daily vol vs 20d med: 1.5-4x +0.084/41% (132) · >=4x -0.192/27% (11)
 * The v2 tags encode exactly these bands, at the lab's thresholds.
 *
 * SHADOW-ONLY CONTRACT (unchanged): pure functions, no I/O, nothing gates or
 * scores on these values until the forward record clears the promotion bar
 * (2-3 consecutive weekly journals). Closed 1d bars only — the caller
 * filters `closeTime <= now` and this module re-filters defensively.
 * SHORT book note: only 27 short rows exist — no short-side tags ship; the
 * panel still records and the journal can grow a short side later.
 */

/** Warm-up floor: 30d range + ATR percentile + volume median all need ≥55 bars. */
export const D1_MIN_BARS = 55;
/** Trailing range window (days) for high/drawdown/range-position geometry. */
export const D1_RANGE_WINDOW = 30;
/** Daily ATR period (Wilder-style via true-range mean). */
export const D1_ATR_PERIOD = 14;
/** Percentile window for "is volatility expanded vs its own recent self". */
export const D1_ATR_PCTL_WINDOW = 60;
/** Volume-median window for the daily attention gauge. */
export const D1_VOL_MEDIAN_WINDOW = 20;

// ── Tag thresholds (the lab's measured bands) ──────────────────────────────
/** "Chasing the high": entered ≤2 days after the 30d high… */
export const D1_CHASE_DAYS = 2;
/** …at the top of the 30d range (the bleed cohort's intersection). */
export const D1_RANGE_TOP = 0.9;
/** Fresh volatility expansion: daily ATR ≥ p85 of its own last 60d. */
export const D1_VOL_EXPANDED_PCTL = 0.85;
/** Elevated daily attention: volume ≥1.5× its 20d median (log2 ≈ 0.585). */
export const D1_VOL_ELEVATED_LOG2 = 0.585;
/** Daily volume climax: ≥4× the 20d median (log2 = 2). */
export const D1_VOL_SPIKE_LOG2 = 2;
/** "Digestion" positive profile: the high is >5 days old… */
export const D1_DIGESTION_DAYS = 5;
/** …price is in the lower-middle of the range… */
export const D1_DIGESTION_RANGE = 0.5;
/** …and volatility is not freshly expanded. */
export const D1_DIGESTION_MAX_PCTL = 0.85;

/** The structural daily panel for one pair at one decision time. */
export type D1Struct = {
  /** openTime of the newest CLOSED 1d bar used. */
  barOpenTime: number;
  /** Close vs the 30d high, % (0 = at the high, -10 = 10% below it). */
  ddFromHighPct: number;
  /** Closed daily bars since the 30d-high bar (0 = the high is today's bar). */
  daysSinceHigh: number;
  /** Position in the 30d high-low range: 0 = at the low, 1 = at the high. */
  rangeFrac: number | null;
  /** Daily ATR(14) as % of price. */
  atrPct: number;
  /** Daily ATR percentile vs its own last 60 true ranges (0..1). */
  atrPctl: number;
  /** Last closed daily volume vs the 20d median (log2 ratio). */
  volLog2: number;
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

/**
 * The structural panel from daily bars (oldest→newest). Re-filters
 * `closeTime <= nowMs` defensively so a forming bar can never leak in.
 * Returns null below D1_MIN_BARS — the caller treats null as "no reading"
 * (fail-open; tags simply don't fire, nothing blocks).
 */
export function d1StructFromKlines(bars: readonly D1Bar[], nowMs: number): D1Struct | null {
  const closed = bars.filter((b) => b.closeTime <= nowMs);
  if (closed.length < D1_MIN_BARS) return null;
  const n = closed.length;
  const last = closed[n - 1]!;

  // ── 30d geometry ──
  const win = closed.slice(n - D1_RANGE_WINDOW);
  const hi30 = Math.max(...win.map((b) => b.high));
  const lo30 = Math.min(...win.map((b) => b.low));
  const ddFromHighPct = hi30 > 0 ? ((last.close - hi30) / hi30) * 100 : 0;
  let daysSinceHigh = 0;
  for (let i = win.length - 1; i >= 0; i--) {
    if (win[i]!.high >= hi30 - 1e-12) break;
    daysSinceHigh++;
  }
  const rangeFrac = hi30 > lo30 ? (last.close - lo30) / (hi30 - lo30) : null;

  // ── volatility state ──
  const trs: number[] = [];
  for (let i = 1; i < n; i++) {
    const b = closed[i]!;
    const pc = closed[i - 1]!.close;
    trs.push(Math.max(b.high - b.low, Math.abs(b.high - pc), Math.abs(b.low - pc)));
  }
  const last14 = trs.slice(-D1_ATR_PERIOD);
  const atrAbs = last14.reduce((a, b) => a + b, 0) / Math.max(last14.length, 1);
  const atrPct = last.close > 0 ? (atrAbs / last.close) * 100 : 0;
  const pctlWin = trs.slice(-D1_ATR_PCTL_WINDOW);
  const below = pctlWin.filter((t) => t < atrAbs).length;
  const atrPctl = pctlWin.length > 0 ? below / pctlWin.length : 0.5;

  // ── daily attention ──
  const volWin = closed.slice(n - (D1_VOL_MEDIAN_WINDOW + 1));
  const med = [...volWin.slice(0, D1_VOL_MEDIAN_WINDOW).map((b) => b.volume)].sort((a, b) => a - b)[
    Math.floor(D1_VOL_MEDIAN_WINDOW / 2)
  ]!;
  const volLog2 = med > 0 ? Math.log2(Math.max(volWin[D1_VOL_MEDIAN_WINDOW]!.volume / med, 1e-9)) : 0;

  return { barOpenTime: last.openTime, ddFromHighPct, daysSinceHigh, rangeFrac, atrPct, atrPctl, volLog2 };
}

// ── Shadow tags (record-only; the forward test prices them) ────────────────

export const SHADOW_TAG_D1_CHASE_HIGH = "d1-chase-high"; // long at/just after the 30d high
export const SHADOW_TAG_D1_VOL_EXPANDED = "d1-vol-expanded"; // ATR fresh into its own p85+
export const SHADOW_TAG_D1_VOL_ELEVATED = "d1-vol-elevated"; // daily volume ≥1.5× median
export const SHADOW_TAG_D1_VOL_SPIKE = "d1-vol-spike"; // daily volume ≥4× median (subset of elevated)
export const SHADOW_TAG_D1_DIGESTION = "d1-digestion"; // the lab's WINNING profile

export type D1Tags = {
  tags: string[];
  d1DaysSinceHigh: number | null;
  d1RangeFrac: number | null;
  d1AtrPctl: number | null;
};

/**
 * Decision-time tags for a candidate side. Pure, null-safe: a missing panel
 * produces no tags and null fields — never a block, never a score. Tags are
 * LONG-only by design (the short book is too thin to have earned thresholds);
 * a SHORT candidate records the panel numbers but no tags.
 */
export function d1ShadowTags(panel: D1Struct | null, side: "LONG" | "SHORT"): D1Tags {
  if (!panel) return { tags: [], d1DaysSinceHigh: null, d1RangeFrac: null, d1AtrPctl: null };
  const tags: string[] = [];
  const nums = {
    tags,
    d1DaysSinceHigh: panel.daysSinceHigh as number | null,
    d1RangeFrac: panel.rangeFrac as number | null,
    d1AtrPctl: panel.atrPctl as number | null,
  };
  if (side !== "LONG") return nums;
  const inTop = panel.rangeFrac != null && panel.rangeFrac >= D1_RANGE_TOP;
  if (panel.daysSinceHigh <= D1_CHASE_DAYS && inTop) tags.push(SHADOW_TAG_D1_CHASE_HIGH);
  if (panel.atrPctl >= D1_VOL_EXPANDED_PCTL) tags.push(SHADOW_TAG_D1_VOL_EXPANDED);
  if (panel.volLog2 >= D1_VOL_ELEVATED_LOG2) tags.push(SHADOW_TAG_D1_VOL_ELEVATED);
  if (panel.volLog2 >= D1_VOL_SPIKE_LOG2) tags.push(SHADOW_TAG_D1_VOL_SPIKE);
  if (
    panel.daysSinceHigh > D1_DIGESTION_DAYS &&
    panel.rangeFrac != null &&
    panel.rangeFrac < D1_DIGESTION_RANGE &&
    panel.atrPctl < D1_DIGESTION_MAX_PCTL
  ) {
    tags.push(SHADOW_TAG_D1_DIGESTION);
  }
  return nums;
}
