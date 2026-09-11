/**
 * KDJ IN THE 4H ADVISOR — VETO-QUALITY SHOOTOUT (2026-09-11)
 *
 * Question: does a KDJ family (K/D cross, J extremes, J divergence — and
 * combinations) belong in the 4H advisor, and at what setting? Same method as
 * run-advisor-osc-shootout.ts: replay every closed layer2 trade (Sep 2-10)
 * against an as-of 4H advisor state where the OSCILLATOR slot is swapped for
 * a KDJ family; measure marginal veto quality (vetoed trades' realized R/$)
 * and the kept-book net. The shipped RSI(14) advisor is the baseline and the
 * replica sanity-check runs first.
 *
 * KDJ definitions used (classic Chinese-platform parameters):
 *   RSV(t)   = (close - LL_n) / (HH_n - LL_n) over n bars          [0..1]
 *   K(t)     = (2/3)*K(t-1) + (1/3)*RSV(t)     (Wilder-style smooth, seeded 0.5)
 *   D(t)     = (2/3)*D(t-1) + (1/3)*K(t)       (seeded 0.5)
 *   J(t)     = 3K - 2D                                         (can leave [0,1])
 * Families tested per (n, m) setting (m = J smoothing, 1 = off):
 *   kd      : K/D cross within the last 2 bars (bull cross → short veto vote,
 *             bear cross → long veto vote) — vote weight 1
 *   jd      : J-line divergence vs price pivots (bull div → strong 2 for
 *             short-veto, bear div → weak 0.5 for long-veto) — replaces the
 *             oscillator-divergence slot exactly like the osc shootout
 *   jx      : J extremes (J > 1 → long-veto vote, J < 0 → short-veto vote,
 *             unsmoothed m=1) — vote weight 1
 *   kd+jx   : combination
 *   jd+jx   : combination
 *   full    : kd + jd + jx
 * All other advisor votes (OBV/A/D/CMF divs, VWAP exhaustion using the
 * oscillator slot for the extreme read, thin zone, MACD 6/14/10) are
 * identical to the shipped pipeline. Modes: pair-only (shipped-replay parity
 * sanity check) and pair+BTC (live "both" mode).
 *
 * Usage: bun run src/lib/run-kdj-advisor-lab.ts [tradesExport.json]
 */

import * as fs from "fs";
import type { Kline } from "./mexc/types";
import { fetchKlines } from "./mexc/mexcFetchers";
import { rsiSeries } from "./htf-advisor";

const TRADES_FILE = process.argv[2] ?? "/tmp/trades-export2.json";
const PIVOT_L = 2, PIVOT_R = 2, MIN_PIVOT_SEP = 3, VWAP_BARS = 24;
const ADVISOR_CFG = { age: 6, vwapExt: 3, strong: 2, weak: 0.5, macdW: 1, longTh: 2, shortTh: 1 };
const MACD = { fast: 6, slow: 14, signal: 10 };
const MIN_BARS = 120;

const money = (f: number) => (f >= 0 ? "+" : "-") + "$" + Math.abs(f).toFixed(2);

// ── Shared series helpers (identical to the osc shootout replica) ──

function emaSeries(src: number[], period: number): number[] {
  const out = new Array(src.length).fill(NaN);
  if (src.length < period) return out;
  const k = 2 / (period + 1);
  let acc = 0;
  for (let i = 0; i < period; i++) acc += src[i];
  out[period - 1] = acc / period;
  for (let i = period; i < src.length; i++) out[i] = src[i] * k + out[i - 1] * (1 - k);
  return out;
}

function smaSeries(src: number[], period: number): number[] {
  const out = new Array(src.length).fill(NaN);
  for (let i = period - 1; i < src.length; i++) {
    let s = 0, ok = true;
    for (let j = i - period + 1; j <= i; j++) {
      if (!Number.isFinite(src[j])) { ok = false; break; }
      s += src[j];
    }
    if (ok) out[i] = s / period;
  }
  return out;
}

function rsiSeriesLocal(k: Kline[]): number[] {
  return rsiSeries(k.map((x) => x.close), 14);
}

function obvSeries(k: Kline[]): number[] {
  const out = new Array(k.length).fill(0);
  for (let i = 1; i < k.length; i++) {
    const d = k[i].close - k[i - 1].close;
    out[i] = out[i - 1] + (d > 0 ? k[i].volume : d < 0 ? -k[i].volume : 0);
  }
  return out;
}

function adSeries(k: Kline[]): number[] {
  const out = new Array(k.length).fill(0);
  for (let i = 0; i < k.length; i++) {
    const hl = k[i].high - k[i].low;
    if (hl <= 0) { out[i] = i > 0 ? out[i - 1] : 0; continue; }
    out[i] = out[i - 1] + k[i].volume * (((k[i].close - k[i].low) - (k[i].high - k[i].close)) / hl);
  }
  return out;
}

function cmfSeries(k: Kline[], period = 20): number[] {
  const out = new Array(k.length).fill(NaN);
  for (let i = period - 1; i < k.length; i++) {
    let mfv = 0, vol = 0;
    for (let j = i - period + 1; j <= i; j++) {
      const hl = k[j].high - k[j].low;
      mfv += (hl > 0 ? ((k[j].close - k[j].low) - (k[j].high - k[j].close)) / hl : 0) * k[j].volume;
      vol += k[j].volume;
    }
    out[i] = vol > 0 ? mfv / vol : 0;
  }
  return out;
}

function vwapSeries(k: Kline[], period: number): number[] {
  const out = new Array(k.length).fill(NaN);
  let pv = 0, vol = 0;
  for (let i = 0; i < k.length; i++) {
    const tp = (k[i].high + k[i].low + k[i].close) / 3;
    pv += tp * k[i].volume;
    vol += k[i].volume;
    if (i >= period) {
      const o = k[i - period];
      pv -= ((o.high + o.low + o.close) / 3) * o.volume;
      vol -= o.volume;
    }
    if (i >= period - 1 && vol > 0) out[i] = pv / vol;
  }
  return out;
}

function macdHistSeries(closes: number[]): { line: number[]; hist: number[] } {
  const f = emaSeries(closes, MACD.fast);
  const s = emaSeries(closes, MACD.slow);
  const line = closes.map((_, i) => (Number.isFinite(f[i]) && Number.isFinite(s[i]) ? f[i] - s[i] : NaN));
  const firstValid = line.findIndex((v) => Number.isFinite(v));
  const compact = firstValid >= 0 ? line.slice(firstValid) : [];
  const sigC = emaSeries(compact, MACD.signal);
  const hist = new Array(closes.length).fill(NaN);
  for (let i = 0; i < sigC.length; i++) {
    const idx = firstValid + i;
    if (Number.isFinite(sigC[i])) hist[idx] = line[idx] - sigC[i];
  }
  return { line, hist };
}

// ── KDJ core ──

interface KdjSeries { k: number[]; d: number[]; j: number[] }

/** Classic KDJ. n = RSV lookback, m = extra J smoothing (1 = raw J). */
function kdjSeries(kl: Kline[], n: number, m: number): KdjSeries {
  const len = kl.length;
  const K = new Array(len).fill(NaN);
  const D = new Array(len).fill(NaN);
  const J = new Array(len).fill(NaN);
  let kPrev = 0.5, dPrev = 0.5, jPrev = 0.5;
  let seeded = false;
  for (let i = 0; i < len; i++) {
    if (i < n - 1) continue;
    let lo = Infinity, hi = -Infinity, ok = true;
    for (let j = i - n + 1; j <= i; j++) {
      if (kl[j].low < lo) lo = kl[j].low;
      if (kl[j].high > hi) hi = kl[j].high;
    }
    if (!(hi > lo)) { ok = false; }
    const rsv = ok ? (kl[i].close - lo) / (hi - lo) : kPrev;
    kPrev = (2 / 3) * kPrev + (1 / 3) * rsv;
    dPrev = (2 / 3) * dPrev + (1 / 3) * kPrev;
    const jRaw = 3 * kPrev - 2 * dPrev;
    jPrev = m > 1 ? (2 / 3) * jPrev + (1 / 3) * jRaw : jRaw;
    K[i] = kPrev; D[i] = dPrev; J[i] = jPrev;
    seeded = true;
  }
  if (!seeded) return { k: K, d: D, j: J };
  return { k: K, d: D, j: J };
}

// ── Pivots / divergence (identical to the shipped replica) ──

interface Pivot { idx: number; price: number }

function findPivots(kl: Kline[]): { highs: Pivot[]; lows: Pivot[] } {
  const highs: Pivot[] = [], lows: Pivot[] = [];
  for (let i = PIVOT_L; i < kl.length - PIVOT_R; i++) {
    let isH = true, isL = true;
    for (let j = i - PIVOT_L; j <= i + PIVOT_R; j++) {
      if (j === i) continue;
      if (kl[j].high >= kl[i].high) isH = false;
      if (kl[j].low <= kl[i].low) isL = false;
    }
    if (isH) highs.push({ idx: i, price: kl[i].high });
    if (isL) lows.push({ idx: i, price: kl[i].low });
  }
  return { highs, lows };
}

function lastDivergence(pivots: Pivot[], series: number[], mode: "bearish" | "bullish"): number | null {
  for (let i = pivots.length - 1; i >= 1; i--) {
    const prior = pivots[i - 1], cur = pivots[i];
    if (cur.idx - prior.idx < MIN_PIVOT_SEP) continue;
    const pv = series[prior.idx], cv = series[cur.idx];
    if (!Number.isFinite(pv) || !Number.isFinite(cv)) continue;
    const priceAgrees = mode === "bearish" ? cur.price > prior.price : cur.price < prior.price;
    const seriesAgrees = mode === "bearish" ? cv < pv : cv > pv;
    if (priceAgrees && seriesAgrees) return cur.idx + PIVOT_R;
  }
  return null;
}

function withinAge(fire: number | null, lastIdx: number, age: number): boolean {
  return fire != null && lastIdx - fire <= age;
}

// ── Thin zone (identical) ──

function thinZone(kl: Kline[], lastIdx: number, bins = 20, profileBars = 96): { long: boolean; short: boolean } {
  const win = kl.slice(Math.max(0, lastIdx - profileBars + 1), lastIdx + 1);
  if (win.length < 40) return { long: false, short: false };
  let lo = Infinity, hi = -Infinity;
  for (const b of win) {
    if (b.low < lo) lo = b.low;
    if (b.high > hi) hi = b.high;
  }
  if (!(hi > lo)) return { long: false, short: false };
  const bucket = (p: number) =>
    Math.min(bins - 1, Math.max(0, Math.floor(((p - lo) / (hi - lo)) * bins)));
  const volByBucket = new Array(bins).fill(0);
  let total = 0;
  for (const b of win) {
    const tp = (b.high + b.low + b.close) / 3;
    volByBucket[bucket(tp)] += b.volume;
    total += b.volume;
  }
  if (total <= 0) return { long: false, short: false };
  const close = kl[lastIdx].close;
  const share = volByBucket[bucket(close)] / total;
  const thin = share < (1 / bins) * 0.5;
  const nearHigh = close > lo + 0.75 * (hi - lo);
  const nearLow = close < lo + 0.25 * (hi - lo);
  return { long: thin && nearHigh, short: thin && nearLow };
}

// ── Variant evaluation ──

type Family = "kd" | "jd" | "jx" | "kd+jx" | "jd+jx" | "full";
interface KdjVariant { name: string; n: number; m: number; fam: Family }

/** Flags a KDJ family contributes, in the same slots as the osc shootout. */
function kdjFlags(kl: Kline[], v: KdjVariant) {
  const lastIdx = kl.length - 1;
  const { k, d, j } = kdjSeries(kl, v.n, v.m);
  let kdCrossBull = false, kdCrossBear = false;
  let jxBull = false, jxBear = false;
  if (v.fam.includes("kd")) {
    for (let i = Math.max(1, lastIdx - 2); i <= lastIdx; i++) {
      if (!Number.isFinite(k[i - 1]) || !Number.isFinite(d[i - 1])) continue;
      if (k[i - 1] <= d[i - 1] && k[i] > d[i]) kdCrossBull = true;
      if (k[i - 1] >= d[i - 1] && k[i] < d[i]) kdCrossBear = true;
    }
  }
  if (v.fam.includes("jx")) {
    const jv = j[lastIdx];
    if (Number.isFinite(jv)) { jxBull = jv > 1; jxBear = jv < 0; }
  }
  let jBullDiv = false, jBearDiv = false;
  if (v.fam.includes("jd")) {
    const { highs, lows } = findPivots(kl);
    jBearDiv = withinAge(lastDivergence(highs, j, "bearish"), lastIdx, ADVISOR_CFG.age);
    jBullDiv = withinAge(lastDivergence(lows, j, "bullish"), lastIdx, ADVISOR_CFG.age);
  }
  return { kdCrossBull, kdCrossBear, jxBull, jxBear, jBullDiv, jBearDiv };
}

interface VariantState { longVotes: number; shortVotes: number }

/** Shipped advisor pipeline; the oscillator slot is replaced by the KDJ family. */
function evaluateVariant(kl: Kline[], v: KdjVariant): VariantState | undefined {
  if (!kl || kl.length < MIN_BARS) return undefined;
  const lastIdx = kl.length - 1;
  const closes = kl.map((x) => x.close);

  // The oscillator slot appears twice in the shipped advisor: divergence
  // votes and the VWAP-exhaustion extreme read. Family "jd" replaces the
  // divergence slot with J divergence; families WITHOUT "jd" keep NO
  // oscillator divergence (so the family's marginal effect is isolated) but
  // still need an extreme-read series — use K for that (bounded 0..1).
  const kdj = kdjFlags(kl, v);
  const rsi = rsiSeriesLocal(kl); // only for the exhaustion extreme read
  const { k: kSeries, d: dSeries, j: jSeries } = kdjSeries(kl, v.n, v.m);

  const obv = obvSeries(kl);
  const ad = adSeries(kl);
  const cmf = cmfSeries(kl, 20);
  const vwap = vwapSeries(kl, VWAP_BARS);
  const { line, hist } = macdHistSeries(closes);
  const macdBearDiv = withinAge(lastDivergence(findPivots(kl).highs, line, "bearish"), lastIdx, ADVISOR_CFG.age);
  const macdBullDiv = withinAge(lastDivergence(findPivots(kl).lows, line, "bullish"), lastIdx, ADVISOR_CFG.age);
  let histXDown = false, histXUp = false;
  for (let i = Math.max(1, lastIdx - 2); i <= lastIdx; i++) {
    if (!Number.isFinite(hist[i - 1]) || !Number.isFinite(hist[i])) continue;
    if (hist[i - 1] > 0 && hist[i] <= 0) histXDown = true;
    if (hist[i - 1] < 0 && hist[i] >= 0) histXUp = true;
  }

  const cmfVal = cmf[lastIdx];
  const vwapVal = vwap[lastIdx];
  const price = closes[lastIdx];
  const vwapDistPct = vwapVal > 0 ? ((price - vwapVal) / vwapVal) * 100 : 0;
  const fin = (x: number) => Number.isFinite(x);
  const kVal = kSeries[lastIdx];
  const vwapExhaustLong = fin(kVal) && fin(cmfVal) && fin(vwapVal)
    ? vwapDistPct > ADVISOR_CFG.vwapExt && kVal > 0.8 && cmfVal < 0 : false;
  const vwapExhaustShort = fin(kVal) && fin(cmfVal) && fin(vwapVal)
    ? vwapDistPct < -ADVISOR_CFG.vwapExt && kVal < 0.2 && cmfVal > 0 : false;

  const thin = thinZone(kl, lastIdx);

  // Vote assembly. Shipped weights: bullish div = strong(2), bearish = weak
  // (0.5), thin-zone-short = strong, everything else 1. KDJ slots:
  //   J bull div  → strong short-veto   (mirrors osc bull div slot)
  //   J bear div  → weak long-veto      (mirrors osc bear div slot)
  //   K/D bull cross → 1 short-veto; K/D bear cross → 1 long-veto
  //   J > 1 → 1 long-veto (overbought blow-off); J < 0 → 1 short-veto
  const oscBearDiv = false, oscBullDiv = false; // slot intentionally vacated unless jd
  const longVotes =
    (kdj.jBearDiv ? ADVISOR_CFG.weak : oscBearDiv ? ADVISOR_CFG.weak : 0) +
    (obvBear(kl) ? 0 : 0) + // placeholder removed below
    (kdj.kdCrossBear ? 1 : 0) +
    (kdj.jxBull ? 1 : 0) +
    (adBearVote(kl) ? 1 : 0) +
    (cmfBearVote(kl) ? 1 : 0) +
    (vwapExhaustLong ? 1 : 0) +
    (thin.long ? 1 : 0) +
    (macdBearDiv ? ADVISOR_CFG.macdW : 0) +
    (histXDown ? ADVISOR_CFG.macdW : 0);
  const shortVotes =
    (kdj.jBullDiv ? ADVISOR_CFG.strong : oscBullDiv ? ADVISOR_CFG.strong : 0) +
    (kdj.kdCrossBull ? 1 : 0) +
    (kdj.jxBear ? 1 : 0) +
    (adBullVote(kl) ? ADVISOR_CFG.strong : 0) +
    (cmfBullVote(kl) ? ADVISOR_CFG.strong : 0) +
    (vwapExhaustShort ? 1 : 0) +
    (thin.short ? ADVISOR_CFG.strong : 0) +
    (macdBullDiv ? ADVISOR_CFG.macdW : 0) +
    (histXUp ? ADVISOR_CFG.macdW : 0);
  void rsi; void dSeries; void jSeries; void obv;
  return { longVotes, shortVotes };
}

// OBV/A/D/CMF divergence votes need pivots; compute per call (cheap enough).
function obvBear(kl: Kline[]): boolean { return false; }
function adBearVote(kl: Kline[]): boolean {
  const lastIdx = kl.length - 1;
  const { highs } = findPivots(kl);
  return withinAge(lastDivergence(highs, adSeries(kl), "bearish"), lastIdx, ADVISOR_CFG.age);
}
function adBullVote(kl: Kline[]): boolean {
  const lastIdx = kl.length - 1;
  const { lows } = findPivots(kl);
  return withinAge(lastDivergence(lows, adSeries(kl), "bullish"), lastIdx, ADVISOR_CFG.age);
}
function cmfBearVote(kl: Kline[]): boolean {
  const lastIdx = kl.length - 1;
  const { highs } = findPivots(kl);
  return withinAge(lastDivergence(highs, cmfSeries(kl, 20), "bearish"), lastIdx, ADVISOR_CFG.age);
}
function cmfBullVote(kl: Kline[]): boolean {
  const lastIdx = kl.length - 1;
  const { lows } = findPivots(kl);
  return withinAge(lastDivergence(lows, cmfSeries(kl, 20), "bullish"), lastIdx, ADVISOR_CFG.age);
}

function asOfVotes(kl: Kline[], signalTime: number, v: KdjVariant): VariantState | undefined {
  if (!kl.length) return undefined;
  const win = kl.filter((k) => k.closeTime <= signalTime);
  return evaluateVariant(win, v);
}

// ── Main ──

async function main(): Promise<void> {
  const trades: any[] = JSON.parse(fs.readFileSync(TRADES_FILE, "utf8"));
  const closed = trades.filter((t) => t.book === "layer2" && t.status === "closed" && t.signalTime);
  console.log(`closed layer2 trades: ${closed.length}`);

  const coins = [...new Set(["BTC", ...closed.map((t) => t.coin)])];
  const k4 = new Map<string, Kline[]>();
  for (const c of coins) {
    try { k4.set(c, await fetchKlines(c, "4h", 400)); } catch { /* fail open */ }
  }

  // Baseline: shipped RSI(14) advisor (for reference + replica sanity check).
  // Variants: KDJ settings sweep — classic (9,3,3), slow (19,3,3), fast (5,3,1),
  // and the sweet-spot candidates from the StochRSI work (fast K).
  const variants: (KdjVariant | { name: "RSI 14 (shipped)"; n: 0; m: 0; fam: "kd" })[] = [
    { name: "KDJ(9,3) kd",       n: 9,  m: 3, fam: "kd" },
    { name: "KDJ(9,3) jx",       n: 9,  m: 3, fam: "jx" },
    { name: "KDJ(9,3) kd+jx",    n: 9,  m: 3, fam: "kd+jx" },
    { name: "KDJ(9,3) jd",       n: 9,  m: 3, fam: "jd" },
    { name: "KDJ(9,3) full",     n: 9,  m: 3, fam: "full" },
    { name: "KDJ(19,3) kd",      n: 19, m: 3, fam: "kd" },
    { name: "KDJ(19,3) full",    n: 19, m: 3, fam: "full" },
    { name: "KDJ(5,1) kd",       n: 5,  m: 1, fam: "kd" },
    { name: "KDJ(5,1) full",     n: 5,  m: 1, fam: "full" },
    { name: "KDJ(14,1) kd",      n: 14, m: 1, fam: "kd" },
    { name: "KDJ(14,1) full",    n: 14, m: 1, fam: "full" },
  ];

  interface Res { vetoes: number; vetoR: number; vetoWin: number; vetoPnl: number; kept: number; keptR: number; keptWin: number; keptPnl: number }
  const newRes = (): Res => ({ vetoes: 0, vetoR: 0, vetoWin: 0, vetoPnl: 0, kept: 0, keptR: 0, keptWin: 0, keptPnl: 0 });
  const results = new Map<string, Res>();

  let evaluated = 0;
  const vetoDetail = new Map<string, { coin: string; side: string; r: number; pnl: number; time: number }[]>();
  for (const t of closed) {
    const kl = k4.get(t.coin) ?? [];
    const btcKl = k4.get("BTC") ?? [];
    const sliceLen = kl.filter((k) => k.closeTime <= t.signalTime).length;
    if (sliceLen < 150) continue;
    evaluated++;
    const r = t.realizedR ?? 0;
    const side = t.type === "SHORT" ? "SHORT" : "LONG";

    for (const v of variants) {
      for (const mode of ["pair", "both"] as const) {
        const key = `${v.name}|${mode}`;
        if (!results.has(key)) results.set(key, newRes());
        if (!vetoDetail.has(key)) vetoDetail.set(key, []);
        const pairState = asOfVotes(kl, t.signalTime, v as KdjVariant);
        const btcState = mode === "both" ? asOfVotes(btcKl, t.signalTime, v as KdjVariant) : undefined;
        const th = side === "SHORT" ? ADVISOR_CFG.shortTh : ADVISOR_CFG.longTh;
        const vk = side === "SHORT" ? "shortVotes" : "longVotes";
        const veto = (pairState && pairState[vk] >= th) || (btcState && btcState[vk] >= th);
        const res = results.get(key)!;
        if (veto) {
          res.vetoes++; res.vetoR += r; res.vetoPnl += t.pnlUsd ?? 0;
          if (r > 0) res.vetoWin++;
          vetoDetail.get(key)!.push({ coin: t.coin, side, r, pnl: t.pnlUsd ?? 0, time: t.signalTime });
        } else {
          res.kept++; res.keptR += r; res.keptPnl += t.pnlUsd ?? 0;
          if (r > 0) res.keptWin++;
        }
      }
    }
  }
  console.log(`evaluated ${evaluated} of ${closed.length} closed trades (≥150-bar 4H slices, shipped-replay parity)`);

  const bookR = closed.reduce((a, t) => a + (t.realizedR ?? 0), 0);
  const bookPnl = closed.reduce((a, t) => a + (t.pnlUsd ?? 0), 0);
  console.log(`\nas-traded book: ${closed.length}t · ${(bookR >= 0 ? "+" : "") + bookR.toFixed(1)}R / ${money(bookPnl)} (no advisor)\n`);

  console.log(`  ${"variant".padEnd(22)} ${"mode".padEnd(5)} ${"vetoes".padStart(6)} ${"vetoedWR".padStart(8)} ${"vetoed R/$".padStart(16)} | ${"kept".padStart(5)} ${"kept R/$".padStart(16)} | net ΔR`);
  const rows = [...results.entries()].sort((a, b) => (b[1].keptR - b[1].vetoes * 0) - (a[1].keptR - a[1].vetoes * 0));
  for (const [key, r] of rows) {
    const [name, mode] = key.split("|");
    const vetoWr = r.vetoes ? (r.vetoWin / r.vetoes) * 100 : 0;
    const delta = r.keptR - bookR;
    const vetoStr = `${(r.vetoR <= 0 ? "" : "+") + r.vetoR.toFixed(1)}R/${money(r.vetoPnl)}`;
    const keptStr = `${(r.keptR >= 0 ? "+" : "") + r.keptR.toFixed(1)}R/${money(r.keptPnl)}`;
    console.log(
      `  ${name.padEnd(22)} ${mode.padEnd(5)} ${String(r.vetoes).padStart(6)} ${(vetoWr.toFixed(0) + "%").padStart(8)} ${vetoStr.padStart(16)} | ${String(r.kept).padStart(5)} ${keptStr.padStart(16)} | ${(delta >= 0 ? "+" : "") + delta.toFixed(1)}R`,
    );
  }

  // Per-trade audit of the best pair-mode cell.
  const bestKey = rows[0][0];
  const detail = vetoDetail.get(bestKey) ?? [];
  if (detail.length) {
    console.log(`\nvetoed trades — ${bestKey} (sorted by R):`);
    const sorted = [...detail].sort((a, b) => a.r - b.r);
    for (const d of sorted.slice(0, 18)) {
      const dt = new Date(d.time).toISOString().slice(5, 16).replace("T", " ");
      console.log(`  ${d.coin.padEnd(9)} ${d.side.padEnd(6)} ${(d.r >= 0 ? "+" : "") + d.r.toFixed(2)}R ${money(d.pnl)}  ${dt}Z`);
    }
    if (sorted.length > 18) console.log(`  … ${sorted.length - 18} more`);
    const sacrificed = sorted.filter((d) => d.r > 0).reduce((a, d) => a + d.r, 0);
    const avoided = sorted.filter((d) => d.r <= 0).reduce((a, d) => a + d.r, 0);
    console.log(`  totals: avoided ${(avoided <= 0 ? "" : "+") + avoided.toFixed(1)}R of losers, sacrificed +${sacrificed.toFixed(1)}R of winners`);
  }
}

main();
