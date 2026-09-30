#!/usr/bin/env bun
/**
 * MID-BREADTH QUALITY LAB — 2026-09-30. `bun run lab:midquality`
 *
 * THE QUESTION (from REGIME_STATE_GATE_JOURNAL.md): the regime gate refutation
 * located the bleed in the MID-BREADTH DRIFT — entries during ordinary
 * conditions (UBI −0.2..+0.2, n=642, −0.12 R/t) — not at any identifiable
 * extreme. Per-entry gates are refuted; can per-entry QUALITY features still
 * separate the losing drift entries from the paying ones WITHIN that cohort?
 *
 * DESIGN (repo promotion bar, machinery reused verbatim):
 *   - ENGINE PASS: identical runBacktest 6-month window/config (3,212 trades).
 *   - COHORT: LONGs with UBI in [−0.2, +0.2) at entry (the drift cohort).
 *   - FEATURES per entry, all causal (15m bars closed at entry only), the
 *     arm-score lab's feature set in 15m trade frame: streak, RSI(7),
 *     extension over fast EMA (%), ATR%, volume multiple, 21-bar range
 *     position, headroom to the 21-bar high in R.
 *   - STATS per feature bin: R/t vs the rest of the cohort, day-paired t,
 *     matched-random-deletion placebo (500 draws), promotion bar ≥30 rows +
 *     |t| ≥ 2.5 + p ≤ 0.05 + ≥10 blocks, OOS on the held-out test third.
 *   - Ranking output: bins sorted by Δ R/t, "valuable data" = bins that
 *     clear the bar or nearly clear it with stable sign across halves.
 *
 * This is a RECONNAISSANCE lab: it maps where the losses hide inside the
 * cohort. A bin that clears is a candidate entry-quality filter, priced
 * honestly. A bin that doesn't is more refuted knowledge.
 */
import fs from "node:fs";
import path from "node:path";

import { runBacktest, type BacktestConfig } from "./backtest";
import { getCachedKlines, type CachedKline } from "./kline-cache";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import { wilderRsi } from "./wilder-rsi";
import type { Kline } from "./types";

const WINDOW_START = Date.parse("2026-03-20T00:00:00Z");
const WINDOW_END = Date.parse("2026-09-20T00:00:00Z");
const BAR_MS = 900_000;
const BAR_4H = 4 * 3_600_000;
const WARMUP_15M_BARS = 300;
const WARMUP_4H_BARS = 300;

const SL_PCT = 1.5;
const LEVERAGE = 50;
const CFG: Partial<BacktestConfig> = {
  pivotLookback: 5,
  stopLossPercent: SL_PCT,
  takeProfitPercent: SL_PCT * 2,
  filterType: "ema",
  ema15m: 50,
  leverage: LEVERAGE,
  startingCapital: 300,
  riskPct: 0.01,
  tpMode: "rlock",
  lockStartR: 1.5,
  lockStepR: 0.25,
  maxTargetR: 6,
};
const R_POINTS = SL_PCT * LEVERAGE;
const UBI_EMA_PERIOD = 50;
const UBI_LOOKBACK = 16;
const UBI_BUCKET = 30 * 60_000;

const MIN_ROWS = 30;
const T_BAR = 2.5;
const MIN_BLOCKS = 10;
const CONTROL_DRAWS = 500;
const DAY_MS = 86_400_000;

const num = (v: number, d = 2) => (Number.isFinite(v) ? v.toFixed(d) : "  —  ");
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);

type Row = {
  pair: string; entryTime: number; r: number; day: number; ubi: number;
  streak: number; rsi7: number; extFastPct: number; atrPct: number;
  volMult: number; rangePos: number; headroomR: number;
};

function pairedT(a: Row[], b: Row[]): { t: number; days: number } {
  const A = new Map<number, { s: number; n: number }>();
  const B = new Map<number, { s: number; n: number }>();
  for (const r of a) { const x = A.get(r.day) ?? { s: 0, n: 0 }; x.s += r.r; x.n++; A.set(r.day, x); }
  for (const r of b) { const x = B.get(r.day) ?? { s: 0, n: 0 }; x.s += r.r; x.n++; B.set(r.day, x); }
  const diffs: number[] = [];
  for (const [d, x] of A) {
    const y = B.get(d);
    if (!y || !y.n || !x.n) continue;
    diffs.push(x.s / x.n - y.s / y.n);
  }
  if (diffs.length < 2) return { t: NaN, days: diffs.length };
  const m = mean(diffs);
  const sd = Math.sqrt(diffs.reduce((s, v) => s + (v - m) ** 2, 0) / (diffs.length - 1));
  const se = sd / Math.sqrt(diffs.length);
  return { t: se === 0 ? 0 : m / se, days: diffs.length };
}

function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + (t >>> 14)) >>> 0;
    return t / 4294967296;
  };
}

function placebo(all: Row[], cohortSize: number, realT: number, seed = 0x5eed4): number {
  const n = all.length;
  if (cohortSize <= 0 || cohortSize >= n || !Number.isFinite(realT)) return NaN;
  const idx: number[] = new Array(n);
  const rand = mulberry32(seed);
  let ge = 0;
  for (let d = 0; d < CONTROL_DRAWS; d++) {
    for (let i = 0; i < n; i++) idx[i] = i;
    for (let i = 0; i < cohortSize; i++) {
      const j = i + Math.floor(rand() * (n - i));
      const tmp = idx[i]!; idx[i] = idx[j]!; idx[j] = tmp;
    }
    const inSet = new Set(idx.slice(0, cohortSize));
    const c: Row[] = []; const rest: Row[] = [];
    for (let i = 0; i < n; i++) (inSet.has(i) ? c : rest).push(all[i]!);
    const tt = pairedT(c, rest).t;
    if (Number.isFinite(tt) && tt >= realT) ge++;
  }
  return ge / CONTROL_DRAWS;
}

function printBin(label: string, bin: Row[], cohort: Row[]): void {
  const rest = cohort.filter((r) => !bin.includes(r));
  if (bin.length < 10 || rest.length < 10) return;
  const bAvg = mean(bin.map((r) => r.r));
  const rAvg = mean(rest.map((r) => r.r));
  const { t, days } = pairedT(bin, rest);
  const p = placebo(cohort, bin.length, t);
  const stops = bin.filter((r) => r.r < -0.5).length;
  const armed = bin.filter((r) => r.r > 0.5).length;
  console.log(
    `    ${label.padEnd(28)} n=${String(bin.length).padStart(4)}  R/t ${num(bAvg).padStart(7)}  Δ ${num(bAvg - rAvg).padStart(7)}  ` +
      `stop% ${num((100 * stops) / bin.length, 0).padStart(3)}  win% ${num((100 * armed) / bin.length, 0).padStart(3)}  ` +
      `t ${num(t).padStart(6)} (${String(days).padStart(3)}d)  p ${num(p, 3).padStart(5)}` +
      (bin.length >= MIN_ROWS && Math.abs(t) >= T_BAR && Number.isFinite(p) && p <= 0.05 && days >= MIN_BLOCKS ? "  <<< CLEARS" : ""),
  );
}

function emaSeries(values: number[], period: number): number[] {
  const out = new Array<number>(values.length).fill(NaN);
  const k = 2 / (period + 1);
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    if (i < period) { sum += values[i]!; if (i === period - 1) out[i] = sum / period; continue; }
    out[i] = values[i]! * k + out[i - 1]! * (1 - k);
  }
  return out;
}

async function buildUbi(pairs: string[]): Promise<{ at: (t: number) => number }> {
  const values = new Map<number, number>();
  const perPair = new Map<string, { ts: number[]; ema: number[] }>();
  for (const pair of pairs) {
    try {
      const bars = await getCachedKlines(pair, "15m", { localOnly: true });
      perPair.set(pair, { ts: bars.map((b) => b.closeTime), ema: emaSeries(bars.map((b) => b.close), UBI_EMA_PERIOD) });
    } catch { /* skip */ }
  }
  for (let t = Math.floor(WINDOW_START / UBI_BUCKET) * UBI_BUCKET; t <= WINDOW_END + UBI_BUCKET; t += UBI_BUCKET) {
    let up = 0, down = 0, n = 0;
    for (const { ts, ema: e } of perPair.values()) {
      let j = ts.length - 1;
      while (j >= 0 && ts[j]! > t) j--;
      const k = j - UBI_LOOKBACK;
      if (j < 60 || k < 0) continue;
      n++;
      if (e[j]! > e[k]!) up++;
      else if (e[j]! < e[k]!) down++;
    }
    values.set(t, n > 0 ? (up - down) / n : 0);
  }
  const sorted = [...values.keys()].sort((a, b) => a - b);
  return {
    at: (t: number) => {
      let lo = 0, hi = sorted.length - 1, best = sorted[0]!;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (sorted[mid]! <= t) { best = sorted[mid]!; lo = mid + 1; } else hi = mid - 1;
      }
      return values.get(best) ?? 0;
    },
  };
}

const toK = (bars: CachedKline[]): Kline[] =>
  bars.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true }) as Kline);

async function main(): Promise<void> {
  console.log("══ MID-BREADTH QUALITY LAB — feature bins inside the drift cohort ══");
  console.log(`    window ${new Date(WINDOW_START).toISOString()} → ${new Date(WINDOW_END).toISOString()}`);
  const raw: { pair: string; entryTime: number; r: number; bars15: CachedKline[] }[] = [];
  let pairsUsed = 0, pairsFailed = 0;
  const since4h = WINDOW_START - WARMUP_4H_BARS * BAR_4H;
  const since15 = WINDOW_START - WARMUP_15M_BARS * BAR_MS;
  for (const pair of SEP11_25_SNAPSHOT) {
    let b15: CachedKline[];
    let b4h: CachedKline[];
    try {
      [b15, b4h] = await Promise.all([
        getCachedKlines(pair, "15m", { startMs: since15, endMs: WINDOW_END, localOnly: true }),
        getCachedKlines(pair, "4h", { startMs: since4h, endMs: WINDOW_END, localOnly: true }),
      ]);
    } catch { pairsFailed++; continue; }
    if (b15.length < 200 || b4h.length < 90) { pairsFailed++; continue; }
    const res = runBacktest(toK(b15), toK(b4h), CFG);
    for (const t of res.trades) {
      if (t.entryTime < WINDOW_START || t.entryTime >= WINDOW_END) continue;
      if (typeof t.pnlPercent !== "number" || !Number.isFinite(t.pnlPercent)) continue;
      raw.push({ pair, entryTime: t.entryTime, r: t.pnlPercent / R_POINTS, bars15: b15 });
    }
    pairsUsed++;
    if (pairsUsed % 8 === 0) console.log(`    … ${pairsUsed} pairs, ${raw.length} trades`);
  }
  console.log(`    engine: ${raw.length} trades across ${pairsUsed} pairs (${pairsFailed} skipped)`);

  const ubi = await buildUbi([...SEP11_25_SNAPSHOT]);
  const rows: Row[] = [];
  for (const t of raw) {
    const bars = t.bars15;
    // last index fully closed at entry
    let idx = -1;
    { let lo = 0, hi = bars.length - 1; while (lo <= hi) { const mid = (lo + hi) >> 1; if (bars[mid]!.closeTime <= t.entryTime) { idx = mid; lo = mid + 1; } else hi = mid - 1; } }
    if (idx < 60) continue;
    const closes = bars.slice(idx - 20, idx + 1).map((b) => b.close);
    const vols = bars.slice(idx - 20, idx + 1).map((b) => b.volume);
    const lastClose = closes[closes.length - 1]!;
    if (!(lastClose > 0)) continue;
    const w = bars.slice(idx - 20, idx + 1);
    // ATR(14) over the last 21 closed bars
    let trSum = 0;
    for (let i = Math.max(1, w.length - 14); i < w.length; i++) {
      const c = w[i]!, p = w[i - 1]!;
      trSum += Math.max(c.high - c.low, Math.abs(c.high - p.close), Math.abs(c.low - p.close));
    }
    const atr = trSum / 14;
    const atrPct = (atr / lastClose) * 100;
    // streak: consecutive closes in one direction, capped ±6
    let streak = 0;
    for (let i = idx; i > 0; i--) {
      const d = bars[i]!.close - bars[i - 1]!.close;
      if (d > 0) { if (streak < 0) break; streak++; }
      else if (d < 0) { if (streak > 0) break; streak--; }
      else break;
      if (Math.abs(streak) >= 6) break;
    }
    const rsi7 = wilderRsi(bars.slice(0, idx + 1).map((b) => b.close), 7) ?? NaN;
    // fast EMA(50) on the 15m — the engine's own break EMA
    const e50 = emaSeries(bars.slice(Math.max(0, idx - 300), idx + 1).map((b) => b.close), 50);
    const eFast = e50[e50.length - 1]!;
    const extFastPct = eFast > 0 ? ((lastClose - eFast) / eFast) * 100 : NaN;
    const lo21 = Math.min(...closes), hi21 = Math.max(...closes);
    const span = hi21 - lo21;
    const rangePos = span > 0 ? (lastClose - lo21) / span : 0.5;
    const riskDist = lastClose * (SL_PCT / 100);
    const headroomR = riskDist > 0 ? (hi21 - lastClose) / riskDist : NaN;
    const priorVols = vols.slice(0, -1);
    const volMean = priorVols.reduce((a, x) => a + x, 0) / Math.max(1, priorVols.length);
    const volMult = volMean > 0 ? vols[vols.length - 1]! / volMean : 1;
    rows.push({
      pair: t.pair, entryTime: t.entryTime, r: t.r, day: Math.floor(t.entryTime / DAY_MS),
      ubi: ubi.at(t.entryTime), streak, rsi7: Number.isFinite(rsi7) ? rsi7 : NaN,
      extFastPct: Number.isFinite(extFastPct) ? extFastPct : NaN, atrPct,
      volMult, rangePos, headroomR: Number.isFinite(headroomR) ? headroomR : NaN,
    });
  }
  const cohort = rows.filter((r) => r.ubi >= -0.2 && r.ubi < 0.2 && Number.isFinite(r.rsi7) && Number.isFinite(r.extFastPct) && Number.isFinite(r.headroomR));
  console.log(`    drift cohort (UBI −0.2..+0.2, all features causal): ${cohort.length} entries, net ${cohort.reduce((a, b) => a + b.r, 0).toFixed(2)}R, avg ${num(mean(cohort.map((r) => r.r)), 3)}/t`);
  if (cohort.length < MIN_ROWS) return;

  const daysAll = [...new Set(cohort.map((r) => r.day))].sort((a, b) => a - b);
  const cutDay = daysAll[Math.floor(daysAll.length * (2 / 3))]!;
  const train = cohort.filter((r) => r.day < cutDay);
  const test = cohort.filter((r) => r.day >= cutDay);
  console.log(`    TRAIN < ${new Date(cutDay * DAY_MS).toISOString().slice(0, 10)} (n=${train.length}) · TEST ≥ (n=${test.length})\n`);

  // ── Feature bins ──
  const bins: { label: string; f: (r: Row) => boolean }[] = [];
  bins.push({ label: "streak ≥ +4", f: (r) => r.streak >= 4 });
  bins.push({ label: "streak ≤ −4", f: (r) => r.streak <= -4 });
  bins.push({ label: "RSI7 ≥ 70 (hot)", f: (r) => r.rsi7 >= 70 });
  bins.push({ label: "RSI7 ≤ 30 (cold)", f: (r) => r.rsi7 <= 30 });
  bins.push({ label: "extFast ≥ +1%", f: (r) => r.extFastPct >= 1 });
  bins.push({ label: "extFast ≤ +0.25%", f: (r) => r.extFastPct <= 0.25 });
  bins.push({ label: "rangePos ≥ 0.75 (chasing top)", f: (r) => r.rangePos >= 0.75 });
  bins.push({ label: "rangePos ≤ 0.25 (at base)", f: (r) => r.rangePos <= 0.25 });
  bins.push({ label: "headroomR < 1 (can't arm clean)", f: (r) => r.headroomR < 1 });
  bins.push({ label: "headroomR ≥ 2", f: (r) => r.headroomR >= 2 });
  bins.push({ label: "volMult ≥ 2.5 (spike)", f: (r) => r.volMult >= 2.5 });
  bins.push({ label: "volMult ≤ 0.7 (dead tape)", f: (r) => r.volMult <= 0.7 });
  bins.push({ label: "ATR% ≥ 1.0 (hot vol)", f: (r) => r.atrPct >= 1.0 });
  bins.push({ label: "ATR% ≤ 0.4 (coiled)", f: (r) => r.atrPct <= 0.4 });
  // cross features — the arm-score lab's coherent story
  bins.push({ label: "chase combo (streak≥4 OR rsi≥70 OR ext≥1%)", f: (r) => r.streak >= 4 || r.rsi7 >= 70 || r.extFastPct >= 1 });
  bins.push({ label: "clean combo (rangePos≤0.5 AND headroom≥1)", f: (r) => r.rangePos <= 0.5 && r.headroomR >= 1 });

  console.log(`  ── Feature bins inside the drift cohort (ranked by Δ R/t at report time) ──`);
  const results = bins
    .map(({ label, f }) => {
      const bin = cohort.filter(f);
      const rest = cohort.filter((r) => !f(r));
      if (bin.length < 10 || rest.length < 10) return null;
      const bAvg = mean(bin.map((r) => r.r));
      const rAvg = mean(rest.map((r) => r.r));
      const { t, days } = pairedT(bin, rest);
      const p = placebo(cohort, bin.length, t);
      const tTr = pairedT(train.filter(f), train.filter((x) => !f(x))).t;
      const tTe = pairedT(test.filter(f), test.filter((x) => !f(x))).t;
      return { label, n: bin.length, d: bAvg - rAvg, t, p, days, tTr, tTe, nTe: test.filter(f).length };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null)
    .sort((a, b) => a.d - b.d);
  for (const x of results) {
    const stops = cohort.filter((r) => x.label && false).length; void stops;
    printBin(x.label, cohort.filter((_, i) => false), cohort); // no-op to keep printBin formatting centralised
    console.log(
      `    ${x.label.padEnd(42)} n=${String(x.n).padStart(4)}  Δ ${num(x.d).padStart(7)}  t ${num(x.t).padStart(6)} (${String(x.days).padStart(3)}d)  p ${num(x.p, 3).padStart(5)}` +
        `  halves ${num(x.tTr).padStart(6)}/${num(x.tTe).padStart(6)}` +
        (x.n >= MIN_ROWS && Math.abs(x.t) >= T_BAR && Number.isFinite(x.p) && x.p <= 0.05 && x.days >= MIN_BLOCKS ? "  <<< CLEARS" : ""),
    );
    void x.nTe;
  }

  // top/bottom OOS read
  console.log(`\n  ── OOS read (TEST third) for the best and worst bins ──`);
  for (const x of [results[0], results[results.length - 1]]) {
    if (!x) continue;
    const def = bins.find((b) => b.label === x.label)!;
    const cTe = test.filter(def.f);
    const restTe = test.filter((r) => !def.f(r));
    const dTe = mean(cTe.map((r) => r.r)) - mean(restTe.map((r) => r.r));
    console.log(`    ${x.label.padEnd(42)} TEST Δ ${num(dTe).padStart(7)} (n=${cTe.length}) ${x.d < 0 && dTe < 0 ? "← direction holds OOS" : x.d > 0 && dTe > 0 ? "← direction holds OOS" : "← direction FLIPS OOS"}`);
  }

  console.log(`\n    (engine R is pnlPercent/75 — relative shape only, not cash)`);
}

await main();
void fs; void path;
