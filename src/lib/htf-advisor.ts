/**
 * HTF ADVISOR — 4H divergence + volume-exhaustion veto layer (PURE module).
 *
 * Built 2026-09-08 after the Sep 7-8 drawdown ($398.83 → $255.96): the paper
 * book kept buying strength / shorting weakness right at 4H exhaustion points.
 * The advisor is a second opinion IN FRONT OF the strategy engine's entry:
 * it re-reads the same pair on the higher timeframe (4H — the strategy's own
 * filter TF) and vetoes a side when 4H structure says the move is exhausted.
 *
 * Signal sources (each casts a WEIGHTED vote via advisorSignalWeights —
 * strong tells cast 2, weak cast 0.5, the rest 1; a side is vetoed when
 * votes >= its threshold — advisorLongThreshold / advisorShortThreshold,
 * each falling back to advisorVetoThreshold, default 2 — confluence
 * required on LONG, any single flag on SHORT — fail-open):
 *
 *   DIVERGENCE (price makes a higher high / lower low on 4H while the
 *   indicator disagrees — classic reversal tell; measured on the cached 193d
 *   MEXC 4H history in run-divergence-lab.ts):
 *     - RSI(14)  : RSI 4H bearish div at top → 58-88% hit on the pairs it
 *                  fires on (PEPE 88% n=8, SOL 58% n=12, ADA 56% n=9);
 *                  bullish div at bottom → NEAR 83%, ADA 60%, PEPE 60%.
 *     - OBV      : OBV 4H bearish div → PEPE 77% n=13, SOL 60%; bullish →
 *                  ONDO 71% n=14, ADA 64%. Volume-confirmed moves last.
 *     - A/D line : bearish → PEPE 73%, ADA 67%; bullish → GRASS/NEAR/ONDO 63%.
 *     - CMF(20)  : bearish → PEPE 67%, ADA 55%; weakest standalone but the
 *                  best "flattening pressure" confirm with RSI.
 *   EXHAUSTION (no divergence needed — price ran away from value):
 *     - VWAP stretch: close > +advisorVwapExtremePct above 4H VWAP(24) with
 *       RSI > 70 and CMF < 0 (buying into thin air) → veto LONG; mirrored
 *       below VWAP with RSI < 30 and CMF > 0 → veto SHORT.
 *     - Thin volume zone: current price sits in a low-volume price bucket
 *       (volume profile over the last 96 bars) near the range's highs/lows —
 *       long/short entries into empty air tend to be unwound fast.
 *
 * Why confluence: the lab shows single-indicator divergence is ~50-60% on
 * most of the tracked universe (no edge), but 70%+ when RSI agrees with a
 * volume line. Threshold 2 = RSI + at least one volume line, or VWAP stretch
 * + thin zone, etc.
 *
 * Why weights (measured on the real Sep 2-8 book replay): bullish divergence
 * at 4H bottoms + thin zones near 4H lows — the SHORT-blocking family — are
 * a pure winner (0 wins on 10 vetoed shorts), worth 2 votes so they veto
 * even alone. RSI/OBV bearish divergence at 4H tops fired at continuation
 * points and blocked real winners, so they weigh 0.5. Thin zones near 4H
 * HIGHS stay at 1 (a tell only with confluence). Replay: weighted nets
 * +$68.44 vs uniform +$55.99 at threshold 2. Config knobs:
 * advisorStrongWeight / advisorWeakWeight.
 *
 * Contracts:
 *   - PURE: no I/O, no Convex imports — shared by the paper engine
 *     (strategyEngine) and later the live engine (liveBroker).
 *   - Closed candles only: pivots use R=2 confirmation, so a divergence is
 *     only "seen" after the pivot bar + 2 right bars have closed.
 *   - Fail-open: insufficient history → neutral (callers allow the entry).
 *     A stale/missing advisor tick in the engine also fails open.
 */

import type { Kline } from "./types";

export interface AdvisorConfig {
  advisorEnabled: boolean;
  advisorVetoThreshold: number;      // SHARED votes needed to veto a side (default 2)
  // Per-side overrides (2026-09-08, replay-validated): the SHORT veto is a
  // pure winner (every flagged short lost, 0% WR) and needs NO confluence,
  // while LONG vetoes need the exhaustion pair (CMF+THIN). advisorShortThreshold
  // = 1 blocks shorts on any single flag; LONG stays at 2. When a side field
  // is unset, the shared advisorVetoThreshold applies to that side.
  advisorLongThreshold: number;
  advisorShortThreshold: number;
  advisorDivergenceAgeBars: number;  // 4H bars a confirmed divergence stays active (6 = 24h)
  advisorVwapExtremePct: number;     // close vs 4H VWAP stretch that flags exhaustion (default 3)
  advisorRsiExtreme: number;         // RSI level that counts as stretched (default 70)
  // Weighted-vote model (2026-09-08, measured on the Sep 2-8 book replay):
  // each signal casts a WEIGHTED vote, not just 1. STRONG tells cast
  // advisorStrongWeight (2): bullish divergence at 4H bottoms + thin zones
  // near 4H lows — the SHORT-blocking family, a pure winner in the replay
  // (0 wins on 10 vetoed shorts). WEAK tells cast advisorWeakWeight (0.5):
  // RSI/OBV bearish divergence at 4H tops, which fired at continuation
  // points and blocked real winners. Thin zones near 4H HIGHS stay NORMAL
  // (1): they are a tell only WITH confluence (20% WR at 2 votes) and noise
  // alone (38% WR as a single veto). Setting both weights to 1 restores the
  // old uniform model. Replay: weighted nets +$68.44 vs uniform +$55.99.
  advisorStrongWeight: number;       // strong signal vote weight (default 2)
  advisorWeakWeight: number;         // weak signal vote weight (default 0.5)
}

/** Per-signal vote weights — the classification table for the weighted model. */
export interface AdvisorSignalWeights {
  rsiBear: number; obvBear: number; adBear: number; cmfBear: number;
  rsiBull: number; obvBull: number; adBull: number; cmfBull: number;
  vwapExhaustLong: number; vwapExhaustShort: number;
  thinZoneLong: number; thinZoneShort: number;
}

/**
 * Classify each signal as strong / normal / weak (see AdvisorConfig comment
 * for the replay evidence). STRONG = the SHORT-blocking family — bullish
 * divergences at 4H bottoms + thin zones near 4H lows (every short the
 * advisor flagged lost: 0 wins on 10 vetoed shorts). WEAK = RSI/OBV
 * bearish divergence at 4H tops, which fired at continuation points and
 * blocked real winners (WLD +6.3R, XRP +5.3R). Everything else — A/D & CMF
 * bearish, VWAP stretch, thin zones near 4H HIGHS — stays NORMAL (1): the
 * replay showed thin-zone-near-highs is only a tell WITH confluence (20% WR
 * at 2 votes) and noise alone (38% WR as a single veto).
 */
export function advisorSignalWeights(cfg: Pick<AdvisorConfig, "advisorStrongWeight" | "advisorWeakWeight">): AdvisorSignalWeights {
  const strong = cfg.advisorStrongWeight;
  const weak = cfg.advisorWeakWeight;
  return {
    rsiBear: weak, obvBear: weak, adBear: 1, cmfBear: 1,
    rsiBull: strong, obvBull: strong, adBull: strong, cmfBull: strong,
    vwapExhaustLong: 1, vwapExhaustShort: 1,
    thinZoneLong: 1, thinZoneShort: strong,
  };
}

export interface AdvisorSideVerdict {
  status: "veto" | "ok";
  votes: number;
  reasons: string[];
}

export interface AdvisorPairState {
  price: number;            // last CLOSED 4H close
  barTime: number;          // closeTime of the last closed 4H bar
  rsi: number;
  cmf: number;
  vwapDistPct: number;      // (close - vwap) / vwap * 100
  // Divergence flags (confirmed, within age window):
  rsiBear: boolean; rsiBull: boolean;
  obvBear: boolean; obvBull: boolean;
  adBear: boolean; adBull: boolean;
  cmfBear: boolean; cmfBull: boolean;
  // Exhaustion flags:
  vwapExhaustLong: boolean;  // stretched above VWAP + RSI hot + CMF draining
  vwapExhaustShort: boolean; // stretched below VWAP + RSI cold + CMF loading
  thinZoneLong: boolean;     // price in thin volume bucket near recent highs
  thinZoneShort: boolean;    // price in thin volume bucket near recent lows
  long: AdvisorSideVerdict;
  short: AdvisorSideVerdict;
}

/**
 * Stored-doc shape of one pair's advisor metrics (as persisted in the
 * advisorTicks table — FLAT, see convex/advisor.ts toStored). The strategy
 * engine gates on this shape through advisorVetoFor(); keep the two in sync.
 */
export interface StoredAdvisorMetrics {
  longStatus?: string;
  longVotes?: number;
  longReasons?: string[];
  shortStatus?: string;
  shortVotes?: number;
  shortReasons?: string[];
  // Thin-volume-zone flags (2026-09-09): price in a thin-volume bucket near
  // recent 4H highs (thinZoneLong) or lows (thinZoneShort). Read by the
  // short-flow backtest and the panel readout; the veto gate ignores them.
  thinZoneLong?: boolean;
  thinZoneShort?: boolean;
}

/**
 * Read a side's veto verdict from the STORED (flat) advisor metrics. Pure
 * and shape-safe: missing/malformed rows fail open ("ok") so a schema
 * drift can never silently veto entries in the wrong direction.
 *
 * The stored status was computed with the PAPER book's threshold (the
 * advisor tick reads paper's config — one shared doc). Each book's own
 * threshold is applied HERE at gate time: a side is vetoed only when the
 * stored status says "veto" AND the book's advisorVetoThreshold is met by
 * the stored vote count. So paper can enforce 2-vote confluence while live
 * uses 3 from its own config row, without duplicating the advisor doc.
 */
export function advisorVetoFor(
  metrics: StoredAdvisorMetrics | null | undefined,
  side: "LONG" | "SHORT",
  threshold = 2,
): { status: "veto" | "ok"; votes: number; reasons: string[] } {
  if (!metrics) return { status: "ok", votes: 0, reasons: [] };
  const stored = side === "LONG" ? metrics.longStatus : metrics.shortStatus;
  const votes = side === "LONG" ? metrics.longVotes ?? 0 : metrics.shortVotes ?? 0;
  const reasons = side === "LONG" ? metrics.longReasons ?? [] : metrics.shortReasons ?? [];
  const veto = stored === "veto" && votes >= threshold;
  return { status: veto ? "veto" : "ok", votes, reasons };
}

/** Which advisor inputs gate entries (2026-09-09). "pair" = the traded
 *  pair's own 4H verdict (original behavior). "btc" = BTC's 4H verdict
 *  alone (macro/regime layer). "both" = EITHER veto blocks — the
 *  replay-validated combo (backtest: 804t · WR 58.5% · +579.7R vs
 *  per-pair 890t · 52.6% · +484.1R, same 36.3R drawdown).
 */
export type AdvisorMode = "pair" | "btc" | "both";

export function advisorVetoForMode(
  metrics: StoredAdvisorMetrics | null | undefined,
  btcMetrics: StoredAdvisorMetrics | null | undefined,
  side: "LONG" | "SHORT",
  threshold = 2,
  mode: AdvisorMode = "both",
): { status: "veto" | "ok"; votes: number; reasons: string[]; source: "pair" | "btc" | "pair+btc" | null } {
  if (mode === "pair" || mode === "btc") {
    const v = advisorVetoFor(mode === "pair" ? metrics : btcMetrics, side, threshold);
    return { status: v.status, votes: v.votes, reasons: v.reasons, source: v.status === "veto" ? mode : null };
  }
  // "both": either veto blocks. Votes/reasons are merged so the block
  // message shows the full picture (e.g. "3.5v: pair: ...; BTC: ...").
  const pair = advisorVetoFor(metrics, side, threshold);
  const btc = advisorVetoFor(btcMetrics, side, threshold);
  const reasons: string[] = [
    ...(pair.status === "veto" ? pair.reasons.map((r) => `pair: ${r}`) : []),
    ...(btc.status === "veto" ? btc.reasons.map((r) => `BTC: ${r}`) : []),
  ];
  if (reasons.length === 0) {
    return { status: "ok", votes: Math.max(pair.votes, btc.votes), reasons: [], source: null };
  }
  const source: "pair" | "btc" | "pair+btc" =
    pair.status === "veto" && btc.status === "veto" ? "pair+btc" : pair.status === "veto" ? "pair" : "btc";
  return { status: "veto", votes: pair.votes + btc.votes, reasons, source };
}

const PIVOT_L = 2;
const PIVOT_R = 2;
const MIN_PIVOT_SEP = 3;
const VWAP_BARS = 24;    // 4 days of 4H bars
const PROFILE_BARS = 96; // 16 days of 4H bars for the volume profile
const PROFILE_BINS = 20;
const MIN_BARS = 120;    // below this, fail open

// ── Indicator series ──

export function rsiSeries(closes: number[], period = 14): number[] {
  const out: number[] = new Array(closes.length).fill(NaN);
  if (closes.length <= period) return out;
  let gain = 0, loss = 0;
  for (let i = 1; i <= period; i++) {
    const d = closes[i] - closes[i - 1];
    if (d > 0) gain += d; else loss -= d;
  }
  let avgG = gain / period, avgL = loss / period;
  out[period] = avgL === 0 ? 100 : 100 - 100 / (1 + avgG / avgL);
  for (let i = period + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    avgG = (avgG * (period - 1) + Math.max(d, 0)) / period;
    avgL = (avgL * (period - 1) + Math.max(-d, 0)) / period;
    out[i] = avgL === 0 ? 100 : 100 - 100 / (1 + avgG / avgL);
  }
  return out;
}

function obvSeries(k: Kline[]): number[] {
  const out: number[] = new Array(k.length).fill(0);
  for (let i = 1; i < k.length; i++) {
    const d = k[i].close - k[i - 1].close;
    out[i] = out[i - 1] + (d > 0 ? k[i].volume : d < 0 ? -k[i].volume : 0);
  }
  return out;
}

function adSeries(k: Kline[]): number[] {
  const out: number[] = new Array(k.length).fill(0);
  for (let i = 0; i < k.length; i++) {
    const hl = k[i].high - k[i].low;
    if (hl <= 0) { out[i] = i > 0 ? out[i - 1] : 0; continue; }
    const m = ((k[i].close - k[i].low) - (k[i].high - k[i].close)) / hl;
    out[i] = (i > 0 ? out[i - 1] : 0) + k[i].volume * m;
  }
  return out;
}

function cmfSeries(k: Kline[], period = 20): number[] {
  const out: number[] = new Array(k.length).fill(NaN);
  for (let i = period - 1; i < k.length; i++) {
    let mfv = 0, vol = 0;
    for (let j = i - period + 1; j <= i; j++) {
      const hl = k[j].high - k[j].low;
      const m = hl > 0 ? ((k[j].close - k[j].low) - (k[j].high - k[j].close)) / hl : 0;
      mfv += m * k[j].volume;
      vol += k[j].volume;
    }
    out[i] = vol > 0 ? mfv / vol : 0;
  }
  return out;
}

/** Rolling VWAP over the last `period` bars using typical price. */
function vwapSeries(k: Kline[], period: number): number[] {
  const out: number[] = new Array(k.length).fill(NaN);
  let pv = 0, vol = 0;
  for (let i = 0; i < k.length; i++) {
    const tp = (k[i].high + k[i].low + k[i].close) / 3;
    pv += tp * k[i].volume;
    vol += k[i].volume;
    if (i >= period) {
      const old = k[i - period];
      const otp = (old.high + old.low + old.close) / 3;
      pv -= otp * old.volume;
      vol -= old.volume;
    }
    if (i >= period - 1 && vol > 0) out[i] = pv / vol;
  }
  return out;
}

// ── Pivots + divergence ──

interface Pivot { idx: number; price: number }

function findPivots(k: Kline[]): { highs: Pivot[]; lows: Pivot[] } {
  const highs: Pivot[] = [], lows: Pivot[] = [];
  for (let i = PIVOT_L; i < k.length - PIVOT_R; i++) {
    let isH = true, isL = true;
    for (let j = i - PIVOT_L; j <= i + PIVOT_R; j++) {
      if (j === i) continue;
      if (k[j].high >= k[i].high) isH = false;
      if (k[j].low <= k[i].low) isL = false;
    }
    if (isH) highs.push({ idx: i, price: k[i].high });
    if (isL) lows.push({ idx: i, price: k[i].low });
  }
  return { highs, lows };
}

/**
 * Return the index of the most recent CONFIRMED divergence (fire bar) of the
 * given kind, or null. Only closed candles: fire = pivot.idx + PIVOT_R.
 * Consecutive same-kind pivots with min separation; the newest one wins.
 */
function lastDivergence(
  pivots: Pivot[],
  series: number[],
  mode: "bearish" | "bullish",
): number | null {
  for (let i = pivots.length - 1; i >= 1; i--) {
    const prior = pivots[i - 1], cur = pivots[i];
    if (cur.idx - prior.idx < MIN_PIVOT_SEP) continue;
    const pv = series[prior.idx], cv = series[cur.idx];
    if (!Number.isFinite(pv) || !Number.isFinite(cv)) continue;
    const priceAgrees = mode === "bearish"
      ? cur.price > prior.price
      : cur.price < prior.price;
    const seriesAgrees = mode === "bearish"
      ? cv < pv
      : cv > pv;
    if (!priceAgrees || !seriesAgrees) continue;
    return cur.idx + PIVOT_R;
  }
  return null;
}

function withinAge(fireIdx: number | null, lastIdx: number, ageBars: number): boolean {
  return fireIdx != null && lastIdx - fireIdx >= 0 && lastIdx - fireIdx <= ageBars;
}

// ── Volume profile thin zone ──

function thinZone(k: Kline[], lastIdx: number): { long: boolean; short: boolean } {
  const win = k.slice(Math.max(0, lastIdx - PROFILE_BARS + 1), lastIdx + 1);
  if (win.length < 40) return { long: false, short: false };
  let lo = Infinity, hi = -Infinity;
  for (const b of win) {
    if (b.low < lo) lo = b.low;
    if (b.high > hi) hi = b.high;
  }
  if (!(hi > lo)) return { long: false, short: false };
  const bucket = (p: number) =>
    Math.min(PROFILE_BINS - 1, Math.max(0, Math.floor(((p - lo) / (hi - lo)) * PROFILE_BINS)));
  const volByBucket = new Array(PROFILE_BINS).fill(0);
  let total = 0;
  for (const b of win) {
    const tp = (b.high + b.low + b.close) / 3;
    volByBucket[bucket(tp)] += b.volume;
    total += b.volume;
  }
  if (total <= 0) return { long: false, short: false };
  const close = k[lastIdx].close;
  const cur = bucket(close);
  const share = volByBucket[cur] / total;
  const thin = share < (1 / PROFILE_BINS) * 0.5; // half of a uniform bucket
  const nearHigh = close > lo + 0.75 * (hi - lo);
  const nearLow = close < lo + 0.25 * (hi - lo);
  return { long: thin && nearHigh, short: thin && nearLow };
}

// ── Main evaluation ──

export function evaluateAdvisor(
  klines: Kline[],
  cfg: Pick<
    AdvisorConfig,
    "advisorVetoThreshold" | "advisorDivergenceAgeBars" | "advisorVwapExtremePct" | "advisorRsiExtreme"
  > & Partial<Pick<AdvisorConfig, "advisorStrongWeight" | "advisorWeakWeight" | "advisorLongThreshold" | "advisorShortThreshold">>,
): AdvisorPairState | undefined {
  if (!klines || klines.length < MIN_BARS) return undefined;

  const lastIdx = klines.length - 1;
  const closes = klines.map((k) => k.close);
  const rsi = rsiSeries(closes, 14);
  const obv = obvSeries(klines);
  const ad = adSeries(klines);
  const cmf = cmfSeries(klines, 20);
  const vwap = vwapSeries(klines, VWAP_BARS);

  const { highs, lows } = findPivots(klines);
  const age = cfg.advisorDivergenceAgeBars;

  const rsiBearFire = lastDivergence(highs, rsi, "bearish");
  const rsiBullFire = lastDivergence(lows, rsi, "bullish");
  const obvBearFire = lastDivergence(highs, obv, "bearish");
  const obvBullFire = lastDivergence(lows, obv, "bullish");
  const adBearFire = lastDivergence(highs, ad, "bearish");
  const adBullFire = lastDivergence(lows, ad, "bullish");
  const cmfBearFire = lastDivergence(highs, cmf, "bearish");
  const cmfBullFire = lastDivergence(lows, cmf, "bullish");

  const rsiBear = withinAge(rsiBearFire, lastIdx, age);
  const rsiBull = withinAge(rsiBullFire, lastIdx, age);
  const obvBear = withinAge(obvBearFire, lastIdx, age);
  const obvBull = withinAge(obvBullFire, lastIdx, age);
  const adBear = withinAge(adBearFire, lastIdx, age);
  const adBull = withinAge(adBullFire, lastIdx, age);
  const cmfBear = withinAge(cmfBearFire, lastIdx, age);
  const cmfBull = withinAge(cmfBullFire, lastIdx, age);

  const rsiVal = rsi[lastIdx];
  const cmfVal = cmf[lastIdx];
  const vwapVal = vwap[lastIdx];
  const price = closes[lastIdx];
  const vwapDistPct = vwapVal > 0 ? ((price - vwapVal) / vwapVal) * 100 : 0;

  // Optional weights default to the shipped weighted model (2 / 0.5) so
  // callers written before the weighted change compile and behave identically.
  const strongWeight = cfg.advisorStrongWeight ?? 2;
  const weakWeight = cfg.advisorWeakWeight ?? 0.5;
  // Per-side thresholds: each side defaults to the shared advisorVetoThreshold
  // unless its own override is set. SHORT = 1 is the replay-validated "any
  // flagged short loses" rule; LONG keeps confluence.
  const longThreshold = cfg.advisorLongThreshold ?? cfg.advisorVetoThreshold;
  const shortThreshold = cfg.advisorShortThreshold ?? cfg.advisorVetoThreshold;

  const ext = cfg.advisorVwapExtremePct;
  const hot = cfg.advisorRsiExtreme;
  const vwapExhaustLong =
    Number.isFinite(rsiVal) && Number.isFinite(cmfVal) && Number.isFinite(vwapVal)
      ? vwapDistPct > ext && rsiVal > hot && cmfVal < 0
      : false;
  const vwapExhaustShort =
    Number.isFinite(rsiVal) && Number.isFinite(cmfVal) && Number.isFinite(vwapVal)
      ? vwapDistPct < -ext && rsiVal < 100 - hot && cmfVal > 0
      : false;

  const thin = thinZone(klines, lastIdx);

  // ── Vote counting (WEIGHTED, 2026-09-08) ──
  // advisorSignalWeights() classifies each flag: strong (thin zones, bullish
  // divergence), normal (A/D/CMF bearish, VWAP stretch), weak (RSI/OBV
  // bearish). Uniform weights (1/1) reproduce the original model.
  const w = advisorSignalWeights({ advisorStrongWeight: strongWeight, advisorWeakWeight: weakWeight });
  const longVotes = (rsiBear ? w.rsiBear : 0) + (obvBear ? w.obvBear : 0) +
    (adBear ? w.adBear : 0) + (cmfBear ? w.cmfBear : 0) +
    (vwapExhaustLong ? w.vwapExhaustLong : 0) + (thin.long ? w.thinZoneLong : 0);
  const shortVotes = (rsiBull ? w.rsiBull : 0) + (obvBull ? w.obvBull : 0) +
    (adBull ? w.adBull : 0) + (cmfBull ? w.cmfBull : 0) +
    (vwapExhaustShort ? w.vwapExhaustShort : 0) + (thin.short ? w.thinZoneShort : 0);

  const longReasons: string[] = [];
  if (rsiBear) longReasons.push("4H RSI bearish divergence (price HH, RSI LH)");
  if (obvBear) longReasons.push("4H OBV bearish divergence (price HH, OBV LH)");
  if (adBear) longReasons.push("4H A/D bearish divergence (price HH, A/D LH)");
  if (cmfBear) longReasons.push("4H CMF bearish divergence (price HH, CMF LH)");
  if (vwapExhaustLong) longReasons.push(`Stretched ${vwapDistPct.toFixed(1)}% above 4H VWAP with RSI ${rsiVal.toFixed(0)} & draining CMF`);
  if (thin.long) longReasons.push("Price in thin-volume zone near 4H highs");

  const shortReasons: string[] = [];
  if (rsiBull) shortReasons.push("4H RSI bullish divergence (price LL, RSI HL)");
  if (obvBull) shortReasons.push("4H OBV bullish divergence (price LL, OBV HL)");
  if (adBull) shortReasons.push("4H A/D bullish divergence (price LL, A/D HL)");
  if (cmfBull) shortReasons.push("4H CMF bullish divergence (price LL, CMF HL)");
  if (vwapExhaustShort) shortReasons.push(`Stretched ${Math.abs(vwapDistPct).toFixed(1)}% below 4H VWAP with RSI ${rsiVal.toFixed(0)} & loading CMF`);
  if (thin.short) shortReasons.push("Price in thin-volume zone near 4H lows");

  return {
    price,
    barTime: klines[lastIdx].closeTime,
    rsi: Number.isFinite(rsiVal) ? rsiVal : 0,
    cmf: Number.isFinite(cmfVal) ? cmfVal : 0,
    vwapDistPct,
    rsiBear, rsiBull,
    obvBear, obvBull,
    adBear, adBull,
    cmfBear, cmfBull,
    vwapExhaustLong, vwapExhaustShort,
    thinZoneLong: thin.long,
    thinZoneShort: thin.short,
    long: {
      status: longVotes >= longThreshold ? "veto" : "ok",
      votes: longVotes,
      reasons: longReasons,
    },
    short: {
      status: shortVotes >= shortThreshold ? "veto" : "ok",
      votes: shortVotes,
      reasons: shortReasons,
    },
  };
}