#!/usr/bin/env bun
/**
 * A+ QUALITY TIER . CAN WE ONLY TRADE THE BOT'S BEST ENTRIES?  (`bun run lab:atier`)
 *
 * THE QUESTION. "Select A+ entries only, scored from the bot's own closed
 * trades." This is not hypothetical in this repo — arm-score-lab.json already
 * built and ran exactly this on the 2-sided population, and it failed. That
 * result is the reason this lab exists on a different book:
 *
 *   in-sample  (13 train days)  kept 45.9% armed / PF 1.490  vs dropped PF 1.199,
 *                              beating 100% of 500 random controls
 *   out-of-samp (6 test days)   kept PF 1.321 vs dropped PF 1.326 — the DROPPED
 *                              half was marginally better, and a random half-cut
 *                              was beat 49.4% of the time, i.e. a coin flip
 *   promotion verdict: barA false, t -1.52 against an FDR bar of 2.096
 *
 * So the machinery is proven to produce a beautiful in-sample result that
 * evaporates. The honest suspicion is sample size: 13-19 days of 2-sided data.
 * This lab asks the same question where there are 25x more trades.
 *
 * THE TEST THAT DECIDES IT. An "A+ only" rule is, mechanically, a trade-count
 * reduction. Trading less mechanically raises R/trade and lowers drawdown. So a
 * quality tier that merely picks fewer trades looks good for free. Every tier is
 * therefore priced against RANDOM subsets of identical size drawn from the same
 * test set, and the only claim worth making is that the real tier lands above
 * that null. A tier at the 50th percentile of its own null is a coin flip with
 * extra steps.
 *
 * LEAKAGE. Standardizer and weights are fit on the chronological train split
 * only and applied unchanged to the test split, reusing the repo's own
 * pipeline (analytics/01, analytics/02). Features are read at the signal bar's
 * close, bounded by that timestamp, so no feature can see the trade it scores.
 */

import { writeFileSync } from "node:fs";
import path from "node:path";
import type { Kline } from "./types";
import { getCachedKlines, type CachedKline } from "./kline-cache";
import { runBacktest, atrPctSeries, type BacktestConfig } from "./backtest";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import { chronologicalSplit, rollingWalkForwardSplits, type TradeRecord } from "./analytics/01-types-and-split";
import {
  applyStandardizer,
  computeStandardizer,
  predictProba,
  trainLogisticRegression,
} from "./analytics/02-standardize-and-scoring";

const DEFAULT_START = "2025-10-01";
const DEFAULT_END = "2026-09-19";
const BAR_MS = 900_000;
const SL_PCT = 1.5;
const LEVERAGE = 50;
const R_POINTS = SL_PCT * LEVERAGE;
const WARMUP_15M_BARS = 1000;
const NULL_ARMS = 200;
const OUT_PATH = path.join(process.cwd(), "data", "lab", "quality-tier-lab.json");

const BASE: Partial<BacktestConfig> = {
  pivotLookback: 5, stopLossPercent: SL_PCT, takeProfitPercent: SL_PCT * 2,
  filterType: "ema", ema15m: 50, leverage: LEVERAGE, startingCapital: 300, riskPct: 0.01,
  tpMode: "rlock", lockStartR: 1.5, lockStepR: 0.25, maxTargetR: 6,
};

const FEATURES = [
  "atrPct", "emaStretchPct", "rsi14", "ema50SlopePct", "dist4hEmaPct",
  "barRangePct", "closeInBar", "volRatio", "hourUtc", "consecSameDir",
] as const;

/**
 * FEATURES_BLIND deliberately DROPS atrPct, emaStretchPct and dist4hEmaPct.
 *
 * Those three were chosen because an earlier pass over this same 353-day book
 * (run-layer2-loss-diagnosis, then the VOLR gate) found volatility to be the
 * strongest separator. Fitting a model on them and then evaluating it on a
 * held-out split of the SAME book is contaminated: the chronological split
 * protects the weights, but nothing protects the FEATURE SET, which was picked
 * with the full dataset in view. If A+ survives without them, the result is not
 * an artifact of me having already looked at this data.
 */
const FEATURES_BLIND = [
  "rsi14", "ema50SlopePct", "barRangePct", "closeInBar",
  "volRatio", "hourUtc", "consecSameDir",
] as const;

type Row = { pair: string; entryTime: number; exitTime: number; r: number; day: number; sigTime: number; side: string };
type S = { n: number; wr: number; net: number; rPerT: number; pf: number; maxDD: number };

function stats(rows: readonly { r: number; exitTime: number }[]): S {
  const n = rows.length;
  if (!n) return { n: 0, wr: NaN, net: 0, rPerT: NaN, pf: NaN, maxDD: 0 };
  let cum = 0, peak = 0, maxDD = 0, gp = 0, gl = 0, wins = 0, net = 0;
  for (const t of [...rows].sort((a, b) => a.exitTime - b.exitTime)) {
    net += t.r; cum += t.r;
    if (cum > peak) peak = cum;
    if (peak - cum > maxDD) maxDD = peak - cum;
    if (t.r > 0) { wins++; gp += t.r; } else if (t.r < 0) gl -= t.r;
  }
  return { n, wr: (wins / n) * 100, net, rPerT: net / n, pf: gl > 0 ? gp / gl : gp > 0 ? Infinity : NaN, maxDD };
}

function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const toK = (b: CachedKline[]): Kline[] => b.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true }) as Kline);
const f2 = (v: number) => (Number.isFinite(v) ? v.toFixed(2) : "-");
const f3 = (v: number) => (Number.isFinite(v) ? v.toFixed(3) : "-");

function emaSeries(values: number[], period: number): number[] {
  const k = 2 / (period + 1);
  const out = new Array<number>(values.length).fill(NaN);
  if (!values.length) return out;
  let v = values[0]!;
  out[0] = v;
  for (let i = 1; i < values.length; i++) { v = values[i]! * k + v * (1 - k); out[i] = v; }
  return out;
}

function rsiSeries(closes: number[], period = 14): number[] {
  const out = new Array<number>(closes.length).fill(NaN);
  if (closes.length <= period) return out;
  let gain = 0, loss = 0;
  for (let i = 1; i <= period; i++) {
    const d = closes[i]! - closes[i - 1]!;
    if (d >= 0) gain += d; else loss -= d;
  }
  gain /= period; loss /= period;
  out[period] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
  for (let i = period + 1; i < closes.length; i++) {
    const d = closes[i]! - closes[i - 1]!;
    gain = (gain * (period - 1) + Math.max(0, d)) / period;
    loss = (loss * (period - 1) + Math.max(0, -d)) / period;
    out[i] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
  }
  return out;
}

function indexAt(bars: readonly Kline[], at: number): number {
  let lo = 0, hi = bars.length - 1, idx = -1;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (bars[m]!.closeTime <= at) { idx = m; lo = m + 1; } else hi = m - 1; }
  return idx;
}

type PairSeries = {
  k15: Kline[]; k4h: Kline[]; closes: number[]; atr: number[]; vols: number[]; volAvg: number[];
  ema7: number[]; ema30: number[]; ema50: number[]; rsi: number[];
  closes4h: number[]; ema75_4h: number[];
};

function buildSeries(k15: Kline[], k4h: Kline[]): PairSeries {
  const closes = k15.map((k) => k.close);
  const vols = k15.map((k) => k.volume);
  const volAvg = new Array<number>(k15.length).fill(NaN);
  let vs = 0;
  for (let i = 0; i < k15.length; i++) {
    vs += vols[i]!;
    if (i >= 20) vs -= vols[i - 20]!;
    if (i >= 19) volAvg[i] = vs / 20;
  }
  const closes4h = k4h.map((k) => k.close);
  return {
    k15, k4h, closes, vols, volAvg,
    atr: atrPctSeries(k15),
    ema7: emaSeries(closes, 7), ema30: emaSeries(closes, 30), ema50: emaSeries(closes, 50),
    rsi: rsiSeries(closes, 14),
    closes4h, ema75_4h: emaSeries(closes4h, 75),
  };
}

/** All features at the signal bar, bounded by `at`. Pure prefix read. */
function featuresAt(s: PairSeries, at: number, side: string): Record<string, number> | null {
  const i = indexAt(s.k15, at);
  if (i < 60) return null;
  const c = s.closes[i]!;
  const e7 = s.ema7[i]!, e30 = s.ema30[i]!, e50 = s.ema50[i]!;
  if (![c, e7, e30, e50, s.rsi[i]!, s.atr[i]!].every(Number.isFinite)) return null;
  const bar = s.k15[i]!;
  const range = bar.high - bar.low;
  const dir = Math.sign(c - s.closes[i - 1]!);
  let consec = 0;
  for (let j = i; j > 0 && Math.sign(s.closes[j]! - s.closes[j - 1]!) === dir && dir !== 0; j--) consec++;
  const j4 = indexAt(s.k4h, at);
  const e4 = j4 >= 0 ? s.ema75_4h[j4]! : NaN;
  const e50prev = s.ema50[i - 20];
  return {
    atrPct: s.atr[i]!,
    emaStretchPct: ((c - e30) / e30) * 100,
    rsi14: s.rsi[i]!,
    ema50SlopePct: Number.isFinite(e50prev) && e50prev > 0 ? ((e50 - e50prev) / e50prev) * 100 : 0,
    dist4hEmaPct: Number.isFinite(e4) && e4 > 0 ? ((c - e4) / e4) * 100 : 0,
    barRangePct: c > 0 ? (range / c) * 100 : 0,
    closeInBar: range > 0 ? (c - bar.low) / range : 0.5,
    volRatio: s.volAvg[i]! > 0 ? s.vols[i]! / s.volAvg[i]! : 1,
    hourUtc: new Date(at).getUTCHours(),
    consecSameDir: side === "LONG" ? consec : -consec,
  };
}

async function main(): Promise<void> {
  const t0 = Date.now();
  const arg = (n: string, d: string) => process.argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3) ?? d;
  const WINDOW_START = Date.parse(`${arg("start", DEFAULT_START)}T00:00:00Z`);
  const WINDOW_END = Date.parse(`${arg("end", DEFAULT_END)}T00:00:00Z`);
  const DAYS = Math.round((WINDOW_END - WINDOW_START) / 86_400_000);
  const OUT = OUT_PATH.replace(/\.json$/, `-${DAYS}d.json`);
  const need = WARMUP_15M_BARS + Math.ceil((DAYS * 86_400_000) / BAR_MS);
  console.log(`=== A+ QUALITY TIER . ${DAYS} DAYS . ${arg("start", DEFAULT_START)} -> ${arg("end", DEFAULT_END)} ===`);
  console.log(`fit on a chronological ${Math.round(100 * 0.7)}% train split, grade the held-out test split`);
  console.log(`decides against ${NULL_ARMS} random subsets of identical size from the same test split\n`);

  const since15 = WINDOW_START - WARMUP_15M_BARS * BAR_MS;
  const since4h = WINDOW_START - 300 * 4 * 3_600_000;
  const data = new Map<string, PairSeries>();
  const skipped: Record<string, string> = {};
  for (const pair of SEP11_25_SNAPSHOT) {
    try {
      const [b15, b4h] = await Promise.all([
        getCachedKlines(pair, "15m", { startMs: since15, endMs: WINDOW_END, localOnly: true }),
        getCachedKlines(pair, "4h", { startMs: since4h, endMs: WINDOW_END, localOnly: true }),
      ]);
      const k15 = toK(b15), k4h = toK(b4h);
      if (k15.length < need) { skipped[pair] = `15m ${k15.length} < ${need}`; continue; }
      if (k4h.length < 90) { skipped[pair] = `4h ${k4h.length} < 90`; continue; }
      data.set(pair, buildSeries(k15, k4h));
    } catch (e) { skipped[pair] = String(e).slice(0, 60); }
  }
  if (!data.size) throw new Error("no pair covers the window");
  console.log(`loaded ${data.size}/${SEP11_25_SNAPSHOT.length} pairs . ${Object.keys(skipped).map((p) => `${p}(${skipped[p]})`).join(" ")}`);

  const rows: Row[] = [];
  for (const [pair, s] of data) {
    const res = runBacktest(s.k15, s.k4h, BASE);
    for (const t of res.trades) {
      if (t.entryTime < WINDOW_START || t.entryTime >= WINDOW_END) continue;
      const side = t.entrySignal.type as string;
      const sigTime = t.entrySignal?.time ?? Math.floor(t.entryTime / BAR_MS) * BAR_MS;
      const feats = featuresAt(s, sigTime + BAR_MS, side);
      if (!feats) continue;
      rows.push({
        pair, side, entryTime: t.entryTime, exitTime: t.exitTime ?? t.entryTime,
        r: (t.pnlPercent ?? 0) / R_POINTS, day: Math.floor(t.entryTime / 86_400_000), sigTime, feats,
      } as Row & { feats: Record<string, number> });
    }
  }
  rows.sort((a, b) => a.entryTime - b.entryTime);
  const usable = rows as Array<Row & { feats: Record<string, number> }>;
  console.log(`scored ${usable.length} trades with complete causal features (${((Date.now() - t0) / 1000).toFixed(1)}s)\n`);

  const records: TradeRecord[] = usable.map((r, i) => ({
    id: `${r.pair}:${r.entryTime}:${i}`, timestamp: r.entryTime, features: r.feats, forwardR: r.r,
  }));
  const { train, test } = chronologicalSplit(records, 0.7);
  const exitById = new Map<string, number>(usable.map((r, i) => [`${r.pair}:${r.entryTime}:${i}`, r.exitTime]));
  const quintiles = 5;

  /** Fit on `tr`, grade `te` into quintiles, price the top tier against a null. */
  const evaluate = (featureNames: readonly string[], tr: TradeRecord[], te: TradeRecord[], seed: number) => {
    const std = computeStandardizer(tr, [...featureNames]);
    const model = trainLogisticRegression(
      tr.map((r) => applyStandardizer(r, std)), tr.map((r) => (r.forwardR > 0 ? 1 : 0)),
      [...featureNames], { epochs: 400, learningRate: 0.1, l2: 0.05 },
    );
    const scored = te
      .map((r) => ({ r: r.forwardR, exitTime: exitById.get(r.id) ?? r.timestamp, p: predictProba(model, applyStandardizer(r, std)) }))
      .sort((a, b) => b.p - a.p);
    const per = Math.floor(scored.length / quintiles);
    const top = scored.slice(0, per);
    const st = stats(top);
    const arms: number[] = [];
    for (let a = 0; a < NULL_ARMS; a++) {
      const rnd = mulberry32(seed + a * 4093);
      const pick = Array.from({ length: per }, () => scored[Math.floor(rnd() * scored.length)]!);
      arms.push(stats(pick).rPerT);
    }
    arms.sort((a, b) => a - b);
    const q5 = (p: number) => arms[Math.min(arms.length - 1, Math.floor(p * arms.length))]!;
    return {
      tiers: Array.from({ length: quintiles }, (_, q) => {
        const slice = scored.slice(q * per, q === quintiles - 1 ? scored.length : (q + 1) * per);
        const s = stats(slice);
        return { tier: ["A+ (top 20%)", "A (20-40%)", "B (40-60%)", "C (60-80%)", "D (bottom 20%)"][q], ...s };
      }),
      top: st, nullP50: q5(0.5), nullP95: q5(0.95), nullMax: arms[arms.length - 1],
      percentile: Number(((arms.filter((x) => x <= st.rPerT).length / arms.length) * 100).toFixed(1)),
      beats: st.rPerT > q5(0.95),
    };
  };

  const base = stats(test.map((r) => ({ r: r.forwardR, exitTime: exitById.get(r.id) ?? r.timestamp })));
  console.log(`TEST SPLIT  ${base.n} trades  R/t ${f3(base.rPerT)}  PF ${f3(base.pf)}  net ${f2(base.net)}R  WR ${f2(base.wr)}%  maxDD ${f2(base.maxDD)}R`);

  const sets: Array<{ name: string; features: readonly string[] }> = [
    { name: "FULL (10 features)", features: FEATURES },
    { name: "BLIND (7, no atr/stretch/dist4h)", features: FEATURES_BLIND },
  ];
  const summary: Record<string, unknown> = {};
  for (const set of sets) {
    const res = evaluate(set.features, train, test, 0xa11e);
    console.log(`\n--- ${set.name} ---`);
    console.log(`tier             n   R/t     PF    net R    WR%   maxDD`);
    for (const t of res.tiers) console.log(`${t.tier.padEnd(16)}${String(t.n).padStart(4)} ${f3(t.rPerT).padStart(7)} ${f3(t.pf).padStart(6)} ${f2(t.net).padStart(8)} ${f2(t.wr).padStart(6)} ${f2(t.maxDD).padStart(7)}`);
    console.log(`A+ vs its own null: real R/t ${f3(res.top.rPerT)} | null p50 ${f3(res.nullP50)} p95 ${f3(res.nullP95)} best ${f3(res.nullMax)} | ${res.percentile}th pctile | beats p95: ${res.beats ? "YES" : "no"}`);
    summary[set.name] = res;
  }

  // WALK-FORWARD: the same fit across rolling folds, so a lucky single split
  // cannot carry the result.
  console.log(`\n--- ROLLING WALK-FORWARD (5 folds) ---`);
  console.log("fold  testN   FULL A+ R/t  pctile  beats |  BLIND A+ R/t  pctile  beats | test all R/t");
  const wf: Array<Record<string, unknown>> = [];
  for (const [fi, fold] of rollingWalkForwardSplits(records, 5, 0.7).entries()) {
    const a = evaluate(FEATURES, fold.train, fold.test, 0x1000 + fi * 131);
    const b = evaluate(FEATURES_BLIND, fold.train, fold.test, 0x2000 + fi * 131);
    const all = stats(fold.test.map((r) => ({ r: r.forwardR, exitTime: exitById.get(r.id) ?? r.timestamp })));
    console.log(`${String(fi + 1).padStart(4)} ${String(fold.test.length).padStart(6)} ${f3(a.top.rPerT).padStart(12)} ${f2(a.percentile).padStart(8)}% ${(a.beats ? "YES" : "no").padStart(6)} | ${f3(b.top.rPerT).padStart(13)} ${f2(b.percentile).padStart(8)}% ${(b.beats ? "YES" : "no").padStart(6)} | ${f3(all.rPerT)}`);
    wf.push({ fold: fi + 1, testN: fold.test.length, allTest: all, full: { top: a.top, percentile: a.percentile, beats: a.beats }, blind: { top: b.top, percentile: b.percentile, beats: b.beats } });
  }
  const fullBeats = wf.filter((x) => (x.full as { beats: boolean }).beats).length;
  const blindBeats = wf.filter((x) => (x.blind as { beats: boolean }).beats).length;
  console.log(`A+ beat its own null p95 in ${fullBeats}/${wf.length} folds (FULL) and ${blindBeats}/${wf.length} (BLIND)`);

  const out = {
    generatedAt: new Date().toISOString(),
    question: "Can we trade only the bot's A+ entries, scored from its own closed trades?",
    window: { start: new Date(WINDOW_START).toISOString(), end: new Date(WINDOW_END).toISOString(), days: DAYS },
    population: { pairs: data.size, scoredTrades: usable.length, train: train.length, test: test.length, skipped },
    priorArt: "data/lab/arm-score-lab.json already ran this on the 2-sided book: in-sample PF 1.490 vs 1.199 (beat 100% of 500 random controls), out-of-sample PF 1.321 vs 1.326 and a 49.4% beat rate against a random half-cut. Not promoted (t -1.52 vs bar 2.096).",
    method: {
      fullFeatures: [...FEATURES],
      blindFeatures: [...FEATURES_BLIND],
      contamination: "atrPct / emaStretchPct / dist4hEmaPct were chosen AFTER an earlier pass over this same book found volatility to be the strongest separator. The chronological split protects the fitted weights but not the feature set, so the BLIND variant drops them and is the honest read.",
      leakage: "Standardizer and logistic weights are fit on the chronological train split only, then applied unchanged to the test split. Features are read at the signal bar close.",
      null: `A tier is a trade-count reduction, so each is priced against ${NULL_ARMS} random subsets of identical size from the SAME test split. Only a tier above its own null's p95 is a finding.`,
    },
    testSplitStats: base,
    singleSplit: summary,
    walkForward: { folds: wf, fullBeats, blindBeats, foldsRun: wf.length },
  };
  writeFileSync(OUT, JSON.stringify(out, null, 2));
  console.log(`\nwrote ${OUT} . ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
