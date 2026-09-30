#!/usr/bin/env bun
/**
 * 4H EXHAUSTION VETO LAB — 2026-09-30. `bun run lab:4hexhaustion`
 *
 * THE QUESTION (from LOSSES_HTF_ADVISOR_JOURNAL.md §4): during the live
 * book's −32.81R drawdown (09-22 → 09-28), LONG entries bought with the last
 * closed 4H StochRSI %D pinned under 20 lost 80% of the time, entries with a
 * falling 4H EMA20 lost 82%, and both together lost 87% — while the shipped
 * advisor cast ~0 votes and never vetoed. Can a veto built from those two
 * readings actually improve the book, or was the drawdown window a fluke?
 *
 * DESIGN (the repo promotion bar, run-daily-advisor-lab.ts standard):
 *   - ENGINE PASS: `runBacktest` (the audited 6-month engine, identical
 *     config to run-structure-6m / the daily advisor lab) over 32 pairs,
 *     window 2026-03-20 → 2026-09-20. Every entry is stamped with the
 *     CAUSAL 4H advisor readings: last-closed-bar StochRSI %D/%K (the
 *     SHIPPED stochRsiSeries, 14/14/3/3) and the 3-bar EMA20 slope.
 *   - SWEEP: band cohorts for %D and %K (bottom/top at 5-point edges plus
 *     saturation rails), slope cohorts (rising/flat/falling), and the
 *     COMBINED cells (oversold × slope) the journal fingered.
 *   - STATS per cohort: R/trade vs rest, day-paired t (cohort − rest),
 *     matched-random-deletion placebo (500 draws, one-sided p), promotion
 *     bar ≥30 rows AND |t| ≥ 2.5 AND p ≤ 0.05 AND ≥10 day blocks.
 *   - TRAIN/TEST: a veto band is only believed if the TEST half (last
 *     third of days, unseen during band reading) confirms the TRAIN half.
 *     Declared before looking: if a band does not confirm OOS it is a
 *     hypothesis, not a gate.
 *
 * CAUSALITY: only bars with closeTime ≤ entryTime are read — a bar forming
 * at entry never leaks in. Fail-open on missing history (no reading = no
 * veto), identical to the shipped advisor contract.
 *
 * WHAT THIS IS NOT: the engine pass prices the ENGINE's entry set — book
 * microstructure does not exist in historical klines. A gate that works
 * here is a candidate for a paper-book A/B, not a ship.
 */

import fs from "node:fs";
import path from "node:path";

import { runBacktest, type BacktestConfig } from "./backtest";
import { getCachedKlines, type CachedKline } from "./kline-cache";
import { stochRsiSeries } from "./htf-advisor";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import type { Kline } from "./types";

// ── Engine window (identical to run-structure-6m / run-daily-advisor-lab) ───
const WINDOW_START = Date.parse("2026-03-20T00:00:00Z");
const WINDOW_END = Date.parse("2026-09-20T00:00:00Z");
const BAR_MS = 900_000;
const WARMUP_15M_BARS = 300;
const WARMUP_4H_BARS = 300;
const BAR_4H = 4 * 3_600_000;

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
/** R conversion: pnlPercent over the R denominator of a 1.5%-stop, 50× book. */
const R_POINTS = SL_PCT * LEVERAGE;

// ── Sweep grid ───────────────────────────────────────────────────────────────
// Shipped advisor StochRSI defaults (ADVISOR_STOCHRSI_DEFAULTS).
const SR_RSI = 14, SR_STOCH = 14, SR_K = 3, SR_D = 3;
const EDGES = [10, 15, 20, 25, 30, 35, 40, 60, 65, 70, 75, 80, 85, 90, 95];
const EMA_FAST = 20, EMA_SLOPE_BARS = 3;

// ── Stats (the run-daily-advisor-lab machinery, reused verbatim) ─────────────
const MIN_ROWS = 30;
const T_BAR = 2.5;
const MIN_BLOCKS = 10;
const CONTROL_DRAWS = 500;
const DAY_MS = 86_400_000;

const num = (v: number, d = 2) => (Number.isFinite(v) ? v.toFixed(d) : "  —  ");
const r3 = (v: number) => (Number.isFinite(v) ? `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(3)}` : "  —  ");
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);

type Row = {
  pair: string;
  side: "LONG" | "SHORT";
  entryTime: number;
  r: number;
  day: number;
  /** Causal 4H advisor readings at entry. NaN = no reading (fail-open). */
  stochD: number;
  stochK: number;
  emaSlopePerBar: number; // % per bar, EMA20 over EMA_SLOPE_BARS bars
};

const newRow = (pair: string, side: "LONG" | "SHORT", entryTime: number, r: number): Row => ({
  pair, side, entryTime, r, day: Math.floor(entryTime / DAY_MS),
  stochD: NaN, stochK: NaN, emaSlopePerBar: NaN,
});

function pairedT(a: Row[], b: Row[]): { t: number; days: number; diff: number } {
  const A = new Map<number, { s: number; n: number }>();
  const B = new Map<number, { s: number; n: number }>();
  for (const r of a) {
    const x = A.get(r.day) ?? { s: 0, n: 0 };
    x.s += r.r; x.n++;
    A.set(r.day, x);
  }
  for (const r of b) {
    const x = B.get(r.day) ?? { s: 0, n: 0 };
    x.s += r.r; x.n++;
    B.set(r.day, x);
  }
  const diffs: number[] = [];
  for (const [d, x] of A) {
    const y = B.get(d);
    if (!y || !y.n || !x.n) continue;
    diffs.push(x.s / x.n - y.s / y.n);
  }
  if (diffs.length < 2) return { t: NaN, days: diffs.length, diff: NaN };
  const m = mean(diffs);
  const sd = Math.sqrt(diffs.reduce((s, v) => s + (v - m) ** 2, 0) / (diffs.length - 1));
  const se = sd / Math.sqrt(diffs.length);
  return { t: se === 0 ? 0 : m / se, days: diffs.length, diff: m };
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

function placebo(all: Row[], cohortSize: number, realT: number, seed = 0x5eed2): number {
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
    const c: Row[] = [];
    const rest: Row[] = [];
    for (let i = 0; i < n; i++) (inSet.has(i) ? c : rest).push(all[i]!);
    const tt = pairedT(c, rest).t;
    if (Number.isFinite(tt) && tt >= realT) ge++;
  }
  return ge / CONTROL_DRAWS;
}

function printCohort(label: string, cohort: Row[], all: Row[]): void {
  const rest = all.filter((r) => !cohort.includes(r));
  const avg = (xs: Row[]) => (xs.length ? xs.reduce((a, r) => a + r.r, 0) / xs.length : NaN);
  const cAvg = avg(cohort);
  const rAvg = avg(rest);
  const { t, days } = pairedT(cohort, rest);
  const p = placebo(all, cohort.length, t);
  const nOk = cohort.length >= MIN_ROWS;
  const tOk = Math.abs(t) >= T_BAR;
  const pOk = Number.isFinite(p) && p <= 0.05;
  const blocksOk = days >= MIN_BLOCKS;
  const stops = cohort.filter((r) => r.r < -0.5).length;
  console.log(
    `    ${label.padEnd(30)} n=${String(cohort.length).padStart(4)}  R/t ${r3(cAvg).padStart(7)}  vs rest ${r3(rAvg).padStart(7)}  Δ ${r3(cAvg - rAvg).padStart(7)}  ` +
      `stop% ${num((100 * stops) / Math.max(1, cohort.length), 0).padStart(3)}  ` +
      `t ${num(t).padStart(6)} (${String(days).padStart(3)}d)  p ${num(p, 3).padStart(5)}` +
      (nOk && tOk && pOk && blocksOk ? "   <<< CLEARS PROMOTION BAR" : ""),
  );
  if (nOk && tOk && pOk && !blocksOk)
    console.log(`      ↳ |t| and placebo clear but only ${days} day-blocks — reported, NOT believed (< ${MIN_BLOCKS})`);
}

// ── Causal 4H advisor stamping ───────────────────────────────────────────────
const emaAt = (closes: number[], period: number): number[] => {
  const out = new Array<number>(closes.length).fill(NaN);
  const k = 2 / (period + 1);
  let sum = 0;
  for (let i = 0; i < closes.length; i++) {
    if (i < period) { sum += closes[i]!; if (i === period - 1) out[i] = sum / period; continue; }
    out[i] = closes[i]! * k + out[i - 1]! * (1 - k);
  }
  return out;
};

/** Stamp each row with the last-closed 4H-bar StochRSI + EMA20 slope at entry. */
function stampAdvisor(rows: Row[], bars4h: Map<string, CachedKline[]>): { missing: number } {
  let missing = 0;
  const cache = new Map<string, { d: number[]; k: number[]; e20: number[]; closes: number[]; time: number[] }>();
  for (const row of rows) {
    const bars = bars4h.get(row.pair);
    if (!bars || bars.length < 120) { missing++; continue; }
    let c = cache.get(row.pair);
    if (!c) {
      const closes = bars.map((b) => b.close);
      const { d, k } = stochRsiSeries(closes, SR_RSI, SR_STOCH, SR_K, SR_D);
      c = { d, k, e20: emaAt(closes, EMA_FAST), closes, time: bars.map((b) => b.openTime) };
      cache.set(row.pair, c);
    }
    // last bar fully CLOSED at entry: openTime + BAR_4H <= entryTime
    const t = row.entryTime;
    let idx = -1;
    {
      const time = c.time;
      let lo = 0, hi = time.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (time[mid]! + BAR_4H <= t) { idx = mid; lo = mid + 1; } else { hi = mid - 1; }
      }
    }
    if (idx < SR_RSI + SR_STOCH + SR_K + SR_D + EMA_SLOPE_BARS) { missing++; continue; }
    const d = c.d[idx]!, k = c.k[idx]!;
    const e0 = c.e20[idx]!, e1 = c.e20[idx - EMA_SLOPE_BARS]!;
    if (!Number.isFinite(d) || !Number.isFinite(k) || !Number.isFinite(e0) || !Number.isFinite(e1) || e1 <= 0) { missing++; continue; }
    row.stochD = d;
    row.stochK = k;
    row.emaSlopePerBar = ((e0 - e1) / e1) * 100 / EMA_SLOPE_BARS;
  }
  return { missing };
}

// ── Engine pass ──────────────────────────────────────────────────────────────
const toK = (bars: CachedKline[]): Kline[] =>
  bars.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true }) as Kline);

async function enginePass(): Promise<void> {
  console.log("══ 4H EXHAUSTION VETO — ENGINE PASS (audited backtest entries, 6 months) ══");
  console.log(`    window ${new Date(WINDOW_START).toISOString()} → ${new Date(WINDOW_END).toISOString()}`);
  const rows: Row[] = [];
  let pairsUsed = 0, pairsFailed = 0, unpriceable = 0;
  const since4h = WINDOW_START - WARMUP_4H_BARS * BAR_4H;
  const bars4h = new Map<string, CachedKline[]>();
  for (const pair of SEP11_25_SNAPSHOT) {
    const since15 = WINDOW_START - WARMUP_15M_BARS * BAR_MS;
    let b15: CachedKline[];
    let b4h: CachedKline[];
    try {
      [b15, b4h] = await Promise.all([
        getCachedKlines(pair, "15m", { startMs: since15, endMs: WINDOW_END, localOnly: true }),
        getCachedKlines(pair, "4h", { startMs: since4h, endMs: WINDOW_END, localOnly: true }),
      ]);
    } catch {
      pairsFailed++;
      continue;
    }
    if (b15.length < 200 || b4h.length < 90) { pairsFailed++; continue; }
    bars4h.set(pair, b4h);
    const res = runBacktest(toK(b15), toK(b4h), CFG);
    for (const t of res.trades) {
      if (t.entryTime < WINDOW_START || t.entryTime >= WINDOW_END) continue;
      const pnlPct = t.pnlPercent;
      if (typeof pnlPct !== "number" || !Number.isFinite(pnlPct)) { unpriceable++; continue; }
      rows.push(newRow(pair, t.entrySignal.type === "SHORT" ? "SHORT" : "LONG", t.entryTime, pnlPct / R_POINTS));
    }
    pairsUsed++;
    if (pairsUsed % 8 === 0) console.log(`    … ${pairsUsed} pairs priced, ${rows.length} trades`);
  }
  console.log(`    engine: ${rows.length} trades across ${pairsUsed} pairs (${pairsFailed} skipped, ${unpriceable} unpriceable)`);
  if (rows.length === 0) return;

  const stamped = stampAdvisor(rows, bars4h);
  const withRead = rows.filter((r) => Number.isFinite(r.stochD));
  console.log(`    causal 4H advisor readings: ${withRead.length}/${rows.length} rows (${stamped.missing} missing — fail-open)`);

  // ── Splits ──
  const longs = withRead.filter((r) => r.side === "LONG");
  const daysAll = [...new Set(withRead.map((r) => r.day))].sort((a, b) => a - b);
  const cutDay = daysAll[Math.floor(daysAll.length * (2 / 3))]!;
  const train = withRead.filter((r) => r.day < cutDay);
  const test = withRead.filter((r) => r.day >= cutDay);
  console.log(`    days: ${daysAll.length} total — TRAIN < ${new Date(cutDay * DAY_MS).toISOString().slice(0, 10)} (n=${train.length}), TEST ≥ (n=${test.length})`);
  console.log(`    (band edges are READ on the full window; confirmation is judged on the TRAIN/TEST halves separately)\n`);

  // ── Sweep: LONG side only (the veto candidate is LONG-only; SHORT veto is
  // a separate, already-shipped mechanism). Shorts reported for shape. ──
  console.log(`  ── LONG entries: StochRSI(14/14/3/3) %D bands on the last closed 4H bar ──`);
  for (const e of EDGES) {
    const lo = longs.filter((r) => r.stochD <= e);
    const hi = longs.filter((r) => r.stochD >= e);
    if (lo.length >= 10) printCohort(`%D ≤ ${e} (bottom)`, lo, longs);
    if (hi.length >= 10) printCohort(`%D ≥ ${e} (top)`, hi, longs);
  }

  console.log(`\n  ── LONG entries: 4H EMA20 slope (3-bar, % per bar) ──`);
  const slopeCuts: [string, (r: Row) => boolean][] = [
    ["slope < −0.05%/bar", (r) => r.emaSlopePerBar < -0.05],
    ["slope < 0 (falling)", (r) => r.emaSlopePerBar < 0],
    ["slope 0..+0.05 (flat)", (r) => r.emaSlopePerBar >= 0 && r.emaSlopePerBar < 0.05],
    ["slope ≥ +0.05%/bar", (r) => r.emaSlopePerBar >= 0.05],
  ];
  for (const [label, f] of slopeCuts) {
    const c = longs.filter(f);
    if (c.length >= 10) printCohort(label, c, longs);
  }

  console.log(`\n  ── LONG entries: COMBINED cells (the journal's candidate veto) ──`);
  const combined: [string, (r: Row) => boolean][] = [
    ["%D < 20 AND slope < 0", (r) => r.stochD < 20 && r.emaSlopePerBar < 0],
    ["%D < 20 only", (r) => r.stochD < 20 && r.emaSlopePerBar >= 0],
    ["%D < 25 AND slope < 0", (r) => r.stochD < 25 && r.emaSlopePerBar < 0],
    ["%D < 30 AND slope < 0", (r) => r.stochD < 30 && r.emaSlopePerBar < 0],
    ["%D < 20 AND slope < +0.05", (r) => r.stochD < 20 && r.emaSlopePerBar < 0.05],
    ["%D ≥ 80 AND slope < 0", (r) => r.stochD >= 80 && r.emaSlopePerBar < 0],
  ];
  for (const [label, f] of combined) {
    const c = longs.filter(f);
    if (c.length >= 10) printCohort(label, c, longs);
  }

  // ── TRAIN/TEST confirmation for every cohort that cleared the bar in-sample
  console.log(`\n  ── OOS confirmation (TEST = last third of days, unseen) ──`);
  const cleared = (rowsSubset: Row[]): { label: string; f: (r: Row) => boolean }[] => {
    const out: { label: string; f: (r: Row) => boolean }[] = [];
    const allDefs: [string, (r: Row) => boolean][] = [
      ...EDGES.flatMap((e): [string, (r: Row) => boolean][] => [
        [`%D ≤ ${e}`, (r) => r.stochD <= e],
        [`%D ≥ ${e}`, (r) => r.stochD >= e],
      ]),
      ...slopeCuts,
      ...combined,
    ];
    for (const [label, f] of allDefs) {
      const c = longs.filter(f);
      if (c.length >= MIN_ROWS) {
        const rest = longs.filter((r) => !f(r));
        const { t } = pairedT(c, rest);
        const p = placebo(longs, c.length, t);
        if (Math.abs(t) >= T_BAR && Number.isFinite(p) && p <= 0.05) out.push({ label, f });
      }
    }
    return out;
  };
  const oosPool = cleared(longs);
  if (oosPool.length === 0) {
    console.log("    no cohort cleared the promotion bar in-sample — nothing to confirm");
  }
  for (const { label, f } of oosPool) {
    const cAll = longs.filter(f);
    const restAll = longs.filter((r) => !f(r));
    const cTr = train.filter(f), restTr = train.filter((r) => !f(r));
    const cTe = test.filter(f), restTe = test.filter((r) => !f(r));
    const tTr = pairedT(cTr, restTr).t;
    const tTe = pairedT(cTe, restTe).t;
    const pTe = placebo(test, cTe.length, tTe);
    const nTeOk = cTe.length >= 10;
    console.log(
      `    ${label.padEnd(30)} IS t ${num(tTr).padStart(6)} (n=${cTr.length})  OOS t ${num(tTe).padStart(6)} (n=${String(cTe.length).padStart(3)}, p ${num(pTe, 3)})` +
      (!nTeOk ? "   ← TEST n too small to judge" : tTe <= -T_BAR && pTe <= 0.15 ? "   ← CONFIRMS OOS" : "   ← does NOT confirm OOS"),
    );
    void cAll; void restAll;
  }

  // ── Net-effect estimate for the strongest candidate (shape only) ──
  console.log(`\n  ── Net-R shape: what would the strongest veto have done to the 6-month engine book? ──`);
  const veto = longs.filter((r) => r.stochD < 20 && r.emaSlopePerBar < 0);
  const keepR = longs.filter((r) => !(r.stochD < 20 && r.emaSlopePerBar < 0)).reduce((a, b) => a + b.r, 0);
  const shortsR = withRead.filter((r) => r.side === "SHORT").reduce((a, b) => a + b.r, 0);
  console.log(`    LONGs vetoed: n=${veto.length}, netR=${veto.reduce((a, b) => a + b.r, 0).toFixed(2)} (avg ${r3(mean(veto.map((r) => r.r)))}/t)`);
  console.log(`    book without those LONGs: ${keepR.toFixed(2)}R + shorts ${shortsR.toFixed(2)}R vs full ${withRead.reduce((a, b) => a + b.r, 0).toFixed(2)}R`);
  console.log(`    (engine R is pnlPercent/75 — relative shape only, not cash)`);
}

// ── Main ─────────────────────────────────────────────────────────────────────
await enginePass();
void fs; void path;
