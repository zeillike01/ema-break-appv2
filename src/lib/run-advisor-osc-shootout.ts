/**
 * HTF ADVISOR OSCILLATOR SHOOTOUT (2026-09-10)
 *
 * Question: which oscillator belongs in the 4H advisor — the shipped classic
 * RSI(14), a Stochastic(14,3), or a StochRSI(14,14,3)?
 *
 * The oscillator appears in the advisor in exactly two roles:
 *   1. Divergence votes: oscillator divergence vs price pivots
 *      (bullish div = strong 2, bearish div = weak 0.5).
 *   2. Extreme read in VWAP exhaustion (osc > hot side + CMF against).
 * Everything else (OBV/A/D/CMF divergences, thin zones, MACD(6,14,10)
 * family, weighted votes, L2/S1 thresholds, pair+BTC mode) is identical.
 *
 * Method: replay every closed layer2 trade (319, Sep 2-10) against an as-of
 * 4H advisor state per variant (bars closed before signalTime, real
 * evaluateAdvisor flag pipeline replicated with the swapped oscillator).
 * A trade the variant vetoes is "saved" (its realizedR avoided); the kept
 * book is what remains. Compare marginal veto quality + kept-book net.
 *
 * Usage: bun run src/lib/run-advisor-osc-shootout.ts [tradesExport.json]
 */

import * as fs from "fs";
import type { Kline } from "./mexc/types";
import { fetchKlines } from "./mexc/mexcFetchers";
import { rsiSeries } from "./htf-advisor";

const TRADES_FILE = process.argv[2] ?? "/tmp/trades-export2.json";
const SL_PCT_DEFAULT = 0.015; // only used for reporting context
const PIVOT_L = 2, PIVOT_R = 2, MIN_PIVOT_SEP = 3, VWAP_BARS = 24;
const ADVISOR_CFG = {
  age: 6, vwapExt: 3, oscHot: 0.8, // oscHot: RSI scale uses 70 instead
  strong: 2, weak: 0.5, macdW: 1,
  longTh: 2, shortTh: 1,
};
const MACD = { fast: 6, slow: 14, signal: 10 };
const MIN_BARS = 120;

type OscName = "RSI 14" | "Stoch 14/3" | "StochRSI 14/14/3";

const money = (f: number) => (f >= 0 ? "+" : "-") + "$" + Math.abs(f).toFixed(2);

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

/** TRUE price-based Stochastic %K(14, smoothed 3): (C-LL14)/(HH14-LL14). */
function stochPriceSeries(k: Kline[], len: number, smooth: number): number[] {
  const raw = new Array(k.length).fill(NaN);
  for (let i = len - 1; i < k.length; i++) {
    let lo = Infinity, hi = -Infinity, ok = true;
    for (let j = i - len + 1; j <= i; j++) {
      if (k[j].low < lo) lo = k[j].low;
      if (k[j].high > hi) hi = k[j].high;
    }
    if (ok && hi > lo) raw[i] = (k[i].close - lo) / (hi - lo);
  }
  return smaSeries(raw, smooth);
}

function stochRsiSeries(k: Kline[], rsiLen: number, stochLen: number, smooth: number): number[] {
  const r = rsiSeries(k.map((x) => x.close), rsiLen);
  const raw = new Array(k.length).fill(NaN);
  for (let i = stochLen - 1; i < k.length; i++) {
    let lo = Infinity, hi = -Infinity, ok = true;
    for (let j = i - stochLen + 1; j <= i; j++) {
      const v = r[j];
      if (!Number.isFinite(v)) { ok = false; break; }
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    if (ok && hi > lo) raw[i] = (r[i] - lo) / (hi - lo);
  }
  return smaSeries(raw, smooth);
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

/**
 * Volume-profile thin zone — exact shipped rules: 96-bar window, 20 price
 * buckets by typical price, thin = current bucket share < half a uniform
 * bucket, near highs/lows = top/bottom 25% of the window range.
 */
function thinZone(k: Kline[], lastIdx: number, bins = 20, profileBars = 96): { long: boolean; short: boolean } {
  const win = k.slice(Math.max(0, lastIdx - profileBars + 1), lastIdx + 1);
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
  const close = k[lastIdx].close;
  const share = volByBucket[bucket(close)] / total;
  const thin = share < (1 / bins) * 0.5;
  const nearHigh = close > lo + 0.75 * (hi - lo);
  const nearLow = close < lo + 0.25 * (hi - lo);
  return { long: thin && nearHigh, short: thin && nearLow };
}

interface VariantState { longVotes: number; shortVotes: number }

/** Shipped advisor flag pipeline with the oscillator swapped. */
function evaluateVariant(k: Kline[], osc: OscName): VariantState | undefined {
  if (!k || k.length < MIN_BARS) return undefined;
  const lastIdx = k.length - 1;
  const closes = k.map((x) => x.close);
  const oscSeries =
    osc === "RSI 14" ? rsiSeries(closes, 14)
    : osc === "Stoch 14/3" ? stochPriceSeries(k, 14, 3)
    : stochRsiSeries(k, 14, 14, 3);
  const oscIs01 = osc !== "RSI 14";
  const hot = oscIs01 ? ADVISOR_CFG.oscHot : 70; // "extreme" level per scale
  const obv = obvSeries(k);
  const ad = adSeries(k);
  const cmf = cmfSeries(k, 20);
  const vwap = vwapSeries(k, VWAP_BARS);
  const { highs, lows } = findPivots(k);
  const age = ADVISOR_CFG.age;

  const oscBear = withinAge(lastDivergence(highs, oscSeries, "bearish"), lastIdx, age);
  const oscBull = withinAge(lastDivergence(lows, oscSeries, "bullish"), lastIdx, age);
  const obvBear = withinAge(lastDivergence(highs, obv, "bearish"), lastIdx, age);
  const obvBull = withinAge(lastDivergence(lows, obv, "bullish"), lastIdx, age);
  const adBear = withinAge(lastDivergence(highs, ad, "bearish"), lastIdx, age);
  const adBull = withinAge(lastDivergence(lows, ad, "bullish"), lastIdx, age);
  const cmfBear = withinAge(lastDivergence(highs, cmf, "bearish"), lastIdx, age);
  const cmfBull = withinAge(lastDivergence(lows, cmf, "bullish"), lastIdx, age);

  const { line, hist } = macdHistSeries(closes);
  const macdBearDiv = withinAge(lastDivergence(highs, line, "bearish"), lastIdx, age);
  const macdBullDiv = withinAge(lastDivergence(lows, line, "bullish"), lastIdx, age);
  let histXDown = false, histXUp = false;
  for (let i = Math.max(1, lastIdx - 2); i <= lastIdx; i++) {
    if (!Number.isFinite(hist[i - 1]) || !Number.isFinite(hist[i])) continue;
    if (hist[i - 1] > 0 && hist[i] <= 0) histXDown = true;
    if (hist[i - 1] < 0 && hist[i] >= 0) histXUp = true;
  }

  const oscVal = oscSeries[lastIdx];
  const cmfVal = cmf[lastIdx];
  const vwapVal = vwap[lastIdx];
  const price = closes[lastIdx];
  const vwapDistPct = vwapVal > 0 ? ((price - vwapVal) / vwapVal) * 100 : 0;
  const fin = (x: number) => Number.isFinite(x);
  const vwapExhaustLong = fin(oscVal) && fin(cmfVal) && fin(vwapVal)
    ? vwapDistPct > ADVISOR_CFG.vwapExt && oscVal > hot && cmfVal < 0 : false;
  const vwapExhaustShort = fin(oscVal) && fin(cmfVal) && fin(vwapVal)
    ? vwapDistPct < -ADVISOR_CFG.vwapExt && (oscIs01 ? oscVal < 1 - hot : oscVal < 100 - hot) && cmfVal > 0 : false;

  const thin = thinZone(k, lastIdx);
  // Exact shipped weights (advisorSignalWeights, strong=2/weak=0.5/macd=1):
  // bullish divergence = strong, bearish = weak, MACD family = 1,
  // thin-zone-short = strong, everything else 1. The swapped oscillator
  // inherits RSI's weight slots exactly.
  const longVotes =
    (oscBear ? ADVISOR_CFG.weak : 0) + (obvBear ? ADVISOR_CFG.weak : 0) +
    (adBear ? 1 : 0) + (cmfBear ? 1 : 0) +
    (vwapExhaustLong ? 1 : 0) + (thin.long ? 1 : 0) +
    (macdBearDiv ? ADVISOR_CFG.macdW : 0) + (histXDown ? ADVISOR_CFG.macdW : 0);
  const shortVotes =
    (oscBull ? ADVISOR_CFG.strong : 0) + (obvBull ? ADVISOR_CFG.strong : 0) +
    (adBull ? ADVISOR_CFG.strong : 0) + (cmfBull ? ADVISOR_CFG.strong : 0) +
    (vwapExhaustShort ? 1 : 0) + (thin.short ? ADVISOR_CFG.strong : 0) +
    (macdBullDiv ? ADVISOR_CFG.macdW : 0) + (histXUp ? ADVISOR_CFG.macdW : 0);

  return { longVotes, shortVotes };
}

async function main(): Promise<void> {
  const trades: any[] = JSON.parse(fs.readFileSync(TRADES_FILE, "utf8"));
  const closed = trades.filter((t) => t.book === "layer2" && t.status === "closed" && t.signalTime);
  console.log(`closed layer2 trades: ${closed.length}`);

  const coins = [...new Set(["BTC", ...closed.map((t) => t.coin)])];
  const k4 = new Map<string, Kline[]>();
  for (const c of coins) {
    try { k4.set(c, await fetchKlines(c, "4h", 400)); } catch { /* fail open */ }
  }

  // As-of 4H closes per coin (binary search prep): closeTime-sorted arrays.
  const closesOf = (c: string) => k4.get(c) ?? [];

  const oscs: OscName[] = ["RSI 14", "Stoch 14/3", "StochRSI 14/14/3"];

  // NOTE on modes: the shipped replay (run-macd-shipped-replay) checks the
  // PAIR verdict only; the live engine checks pair+BTC ("both"). We track
  // both so the replica can be sanity-checked against the replay AND show
  // live behavior. Side comes from t.type (the shipped replay's field), and
  // trades with <150-bar 4H slices are skipped exactly like the replay.
  const oscsModes = oscs.flatMap((o) => [
    { osc: o, mode: "pair" as const },
    { osc: o, mode: "both" as const },
  ]);
  const results = new Map<string, { vetoes: number; vetoR: number; vetoWin: number; vetoPnl: number; kept: number; keptR: number; keptWin: number; keptPnl: number }>();
  for (const om of oscsModes) results.set(`${om.osc}|${om.mode}`, { vetoes: 0, vetoR: 0, vetoWin: 0, vetoPnl: 0, kept: 0, keptR: 0, keptWin: 0, keptPnl: 0 });

  let evaluated = 0;
  for (const t of closed) {
    const kl = closesOf(t.coin);
    const btcKl = closesOf("BTC");
    const slice = kl.filter((k) => k.closeTime <= t.signalTime);
    if (slice.length < 150) continue; // same floor as the shipped replay
    evaluated++;
    const r = t.realizedR ?? 0;
    const side = t.type === "SHORT" ? "SHORT" : "LONG";
    for (const om of oscsModes) {
      const pairState = asOfVotes(kl, t.signalTime, om.osc);
      const btcState = om.mode === "both" ? asOfVotes(btcKl, t.signalTime, om.osc) : undefined;
      const th = side === "SHORT" ? ADVISOR_CFG.shortTh : ADVISOR_CFG.longTh;
      const key = side === "SHORT" ? "shortVotes" : "longVotes";
      const veto =
        (pairState && pairState[key] >= th) ||
        (btcState && btcState[key] >= th);
      const res = results.get(`${om.osc}|${om.mode}`)!;
      if (veto) {
        res.vetoes++;
        res.vetoR += r;
        res.vetoPnl += t.pnlUsd ?? 0;
        if (r > 0) res.vetoWin++;
      } else {
        res.kept++;
        res.keptR += r;
        res.keptPnl += t.pnlUsd ?? 0;
        if (r > 0) res.keptWin++;
      }
    }
  }
  console.log(`evaluated ${evaluated} of ${closed.length} closed trades (≥150-bar 4H slices, shipped-replay parity)`);

  const bookR = closed.reduce((a, t) => a + (t.realizedR ?? 0), 0);
  const bookN = closed.length;
  console.log(`\nas-traded book: ${bookN}t · ${(bookR >= 0 ? "+" : "") + bookR.toFixed(1)}R (no advisor)\n`);
  console.log(`  ${"variant".padEnd(24)} ${"vetoes".padStart(6)} ${"vetoed WR".padStart(9)} ${"vetoed R".padStart(9)} | ${"kept".padStart(5)} ${"kept WR".padStart(7)} ${"kept R".padStart(9)} | net Δ`);
  for (const om of oscsModes) {
    const r = results.get(`${om.osc}|${om.mode}`)!;
    const vetoWr = r.vetoes ? (r.vetoWin / r.vetoes) * 100 : 0;
    const keptWr = r.kept ? (r.keptWin / r.kept) * 100 : 0;
    const delta = r.keptR - bookR;
    console.log(
      `  ${(om.osc + " " + (om.mode === "both" ? "(+BTC)" : "(pair)")).padEnd(24)} ${String(r.vetoes).padStart(6)} ${vetoWr.toFixed(1).padStart(8)}% ${(r.vetoR <= 0 ? "" : "+") + r.vetoR.toFixed(1) + "R".padStart(2)} / ${money(r.vetoPnl).padStart(8)} | ${String(r.kept).padStart(5)} ${keptWr.toFixed(1).padStart(6)}% ${(r.keptR >= 0 ? "+" : "") + r.keptR.toFixed(1) + "R".padStart(2)} / ${money(r.keptPnl).padStart(8)} | ${(delta >= 0 ? "+" : "") + delta.toFixed(1)}R`,
    );
  }
  // Sanity check vs the shipped replay (run-macd-shipped-replay): advisor
  // keeps 252 of 319 (67 vetoes), vetoed set worth −$137.25, kept book
  // +$250.50. Compare veto COUNT and vetoed DOLLARS (composition check).
  const base = results.get("RSI 14|pair")!;
  const shipped = { vetoes: 67, vetoPnl: -137.25, keptPnl: 250.5 };
  const okCount = Math.abs(base.vetoes - shipped.vetoes) <= 4;
  const okMoney = Math.abs(base.vetoPnl - shipped.vetoPnl) <= 20;
  console.log(
    `replica check (RSI 14 pair-only vs shipped replay): vetoes ${base.vetoes} vs ${shipped.vetoes}${okCount ? " ✓" : " ✗"}, vetoedPnl $${base.vetoPnl.toFixed(2)} vs $${shipped.vetoPnl.toFixed(2)}${okMoney ? " ✓" : " ✗"}${okCount && okMoney ? "" : " — MISMATCH: treat comparison with caution"}`,
  );
  const bk = results.get("RSI 14|pair")!.keptPnl;
  console.log(`  kept book $ check: $${bk.toFixed(2)} vs shipped $${shipped.keptPnl.toFixed(2)}`);
}

/** Evaluate the variant on the slice of 4H bars closed before `signalTime`. */
function asOfVotes(kl: Kline[], signalTime: number, osc: OscName): VariantState | undefined {
  if (!kl.length) return undefined;
  const win = kl.filter((k) => k.closeTime <= signalTime);
  return evaluateVariant(win, osc);
}

main();
