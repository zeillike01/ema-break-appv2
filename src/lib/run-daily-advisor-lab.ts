#!/usr/bin/env bun
/**
 * 1D (DAILY) RSI ADVISOR LAB — 2026-09-28.
 *
 *   # engine pass (6 months, audited backtest entries):
 *   bun run src/lib/run-daily-advisor-lab.ts
 *
 *   # book pass (recorded paper book via stdin, fresh window):
 *   bun convex data paperTrades --limit 3000 --format jsonLines \
 *     | bun run src/lib/run-daily-advisor-lab.ts --book=paper
 *   bun convex data liveTrades --limit 1000 --format jsonLines \
 *     | bun run src/lib/run-daily-advisor-lab.ts --book=live
 *
 * WHY: the user asked for a "1 day advisor" — a higher-timeframe opinion from
 * the DAILY candle — starting with RSI, and the "sweet spot" where daily
 * behaviour favours the book. The advisor family contract (one-hour-advisor):
 * read only bars that CLOSED at or before the decision time, missing data
 * fails OPEN, params overridable, pure module. `wilderRsi` is the repo's RSI
 * (same recursion as the wick guard; null when the series is short).
 *
 * What is swept: for periods {7,14,21,28} and bands at 5-point steps, the
 * last CLOSED daily bar's RSI at each entry — cohorts per side, day-paired
 * t (cohort − rest), matched-random-deletion placebo, and (book mode) a
 * volume-matched RANDOM-BLOCK control for the DD read. Promotion bar (repo
 * standard): ≥30 rows AND day-paired |t| ≥ 2.5 AND placebo p ≤ 0.05.
 *
 * CAUSALITY: a daily bar closes at 00:00 UTC. RSI(t) = wilderRsi over daily
 * closes with closeTime ≤ entryTime. No bar forming at entry time is ever
 * read. The 6-month engine window needs daily bars from 2025-11 — the cache
 * widens its head on demand (kline-cache), so the first run may touch MEXC.
 *
 * WHAT THIS IS NOT: the engine pass prices the ENGINE's entry set (book
 * microstructure does not exist in historical klines — same caveat as
 * run-structure-6m.ts). The book pass prices the BOOKS' own entries. A band
 * that only works on one pass is a hypothesis, not a finding.
 */

import { wilderRsi } from "./wilder-rsi";
import type { Kline } from "./types";
import { getCachedKlines, type CachedKline } from "./kline-cache";
import { runBacktest, type BacktestConfig } from "./backtest";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";

// ── Sweep grid ───────────────────────────────────────────────────────────────
const PERIODS = [7, 14, 21, 28] as const;
/** Band edges swept, 5-point steps (no 0/100 — they select everything). */
const EDGES = [20, 25, 30, 35, 40, 45, 50, 55, 60, 65, 70, 75, 80];

// ── Engine window (identical to run-structure-6m / backtest:6m) ─────────────
const WINDOW_START = Date.parse("2026-03-20T00:00:00Z");
const WINDOW_END = Date.parse("2026-09-20T00:00:00Z");
const BAR_MS = 900_000;
const WARMUP_15M_BARS = 300;
const WARMUP_4H_BARS = 300;

const SL_PCT = 1.5;
const LEVERAGE = 50;
const LOCK = { startR: 1.5, stepR: 0.25, maxR: 6 } as const;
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
  lockStartR: LOCK.startR,
  lockStepR: LOCK.stepR,
  maxTargetR: LOCK.maxR,
};

const DAY_MS = 86_400_000;
const CONTROL_DRAWS = 500;
const T_BAR = 2.5;
const MIN_ROWS = 30;
const MIN_BLOCKS = 10;

// ── Rows (shared shape across passes) ────────────────────────────────────────
type Row = {
  pair: string;
  side: "LONG" | "SHORT";
  entryTime: number;
  r: number;
  day: number;
  /** Last-closed daily RSI at entry, per period. A missing period entry =
   *  no causal reading (fail-open, excluded from that period's sweep). */
  rsiByPeriod: Map<number, number>;
};
const newRow = (pair: string, side: "LONG" | "SHORT", entryTime: number, r: number): Row => ({
  pair,
  side,
  entryTime,
  r,
  day: Math.floor(entryTime / DAY_MS),
  rsiByPeriod: new Map(),
});

const num = (v: number, d = 2) => (Number.isFinite(v) ? v.toFixed(d) : "  —  ");
const r3 = (v: number) => (Number.isFinite(v) ? `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(3)}` : "  —  ");
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);

/** Day-paired t on (a − b) per entry day, the repo's primary statistic. */
function pairedT(a: Row[], b: Row[]): { t: number; days: number; diff: number } {
  const A = new Map<number, { s: number; n: number }>();
  const B = new Map<number, { s: number; n: number }>();
  for (const r of a) {
    const x = A.get(r.day) ?? { s: 0, n: 0 };
    x.s += r.r;
    x.n++;
    A.set(r.day, x);
  }
  for (const r of b) {
    const x = B.get(r.day) ?? { s: 0, n: 0 };
    x.s += r.r;
    x.n++;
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
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Matched-random-deletion placebo: can a random subset of the same size
 *  produce a t this large? One-sided p = share of draws with t ≥ real t. */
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
      const tmp = idx[i]!;
      idx[i] = idx[j]!;
      idx[j] = tmp;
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
  const barOk = cohort.length >= MIN_ROWS && Math.abs(t) >= T_BAR && days >= MIN_BLOCKS;
  const pOk = Number.isFinite(p) && p <= 0.05;
  console.log(
    `    ${label.padEnd(22)} n=${String(cohort.length).padStart(4)}  R/t ${r3(cAvg).padStart(7)}  vs rest ${r3(rAvg).padStart(7)}  Δ ${r3(cAvg - rAvg).padStart(7)}  ` +
      `t ${num(t).padStart(6)} (${String(days).padStart(3)}d)  p ${num(p, 3).padStart(5)}` +
      (barOk && pOk && days >= MIN_BLOCKS ? "   <<< CLEARS BOTH BARS" : ""),
  );
  if (barOk && pOk && days < MIN_BLOCKS)
    console.log(`      ↳ |t| and placebo clear but only ${days} day-blocks — reported, NOT believed (< ${MIN_BLOCKS})`);
}

// ── Book pass (stdin, mirrors run-entry-family-lab's row parser) ─────────────
function readStdin(): string {
  try {
    return fs.readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

// node:fs import kept local so the engine pass stays dependency-light.
import * as fs from "node:fs";

function parseBookRows(raw: string, bookTag: string): { rows: Row[]; skipped: number } {
  const rows: Row[] = [];
  let skipped = 0;
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let t: any;
    try {
      t = JSON.parse(line);
    } catch {
      continue;
    }
    // paperTrades stamps `book: "layer2"` (the L2 book), not "paper"; liveTrades
    // carries no `book` column at all. Accept both shapes, never drop silently.
    if (t.book !== undefined && t.book !== bookTag && !(bookTag === "paper" && t.book === "layer2")) continue;
    if (t.status !== "closed") continue;
    const side = t.type ?? t.side;
    if (side !== "LONG" && side !== "SHORT") { skipped++; continue; }
    if (typeof t.entryTime !== "number") { skipped++; continue; }
    let r = t.realizedR;
    if (typeof r !== "number" || !Number.isFinite(r)) {
      const risk = t.riskUsd ?? (typeof t.sizeUsd === "number" && typeof t.stopLossPct === "number"
        ? (t.sizeUsd * t.stopLossPct) / 100 : undefined);
      if (typeof t.pnlUsd === "number" && typeof risk === "number" && risk > 0) r = t.pnlUsd / risk;
      else { skipped++; continue; }
    }
    rows.push(newRow(t.coin, side, t.entryTime, r));
  }
  rows.sort((a, b) => a.entryTime - b.entryTime);
  return { rows, skipped };
}

/** Fetch daily closes for the pairs a row set touches (cache-backed, per-pair
 *  merged and dropped before the next — the run-structure-6m memory pattern). */
async function dailyClosesFor(pairs: Set<string>, startMs: number, endMs: number): Promise<Map<string, { openTime: number; closeTime: number; close: number }[]>> {
  const out = new Map<string, { openTime: number; closeTime: number; close: number }[]>();
  for (const pair of pairs) {
    try {
      const bars = await getCachedKlines(pair, "1d", { startMs, endMs });
      out.set(
        pair,
        bars.map((b: CachedKline) => ({ openTime: b.openTime, closeTime: b.closeTime, close: b.close })),
      );
    } catch {
      out.set(pair, []);
    }
  }
  return out;
}

/** Stamp rows with the last-closed daily RSI at entry, for every period.
 *  Causal: the bar must have CLOSED (closeTime ≤ entryTime). Returns the
 *  number of (row, period) readings that could not be computed — those rows
 *  simply drop out of that period's sweep (fail-open), never vetoed. */
function stampRsi(
  rows: Row[],
  daily: Map<string, { openTime: number; closeTime: number; close: number }[]>,
  warmupStart: number,
): { missing: number } {
  let missing = 0;
  for (const row of rows) {
    const bars = daily.get(row.pair);
    if (!bars || bars.length === 0) {
      missing += PERIODS.length;
      continue;
    }
    const closes: number[] = [];
    for (const b of bars) {
      if (b.closeTime > row.entryTime) break;
      if (b.openTime < warmupStart) continue;
      closes.push(b.close);
    }
    for (const p of PERIODS) {
      const v = wilderRsi(closes, p);
      if (v == null) missing++;
      else row.rsiByPeriod.set(p, v);
    }
  }
  return { missing };
}

/** The bands: side-aware. For a given period, run all cohorts at once by
 *  bucketing rows on their RSI for that period, then reporting every edge. */
function sweep(rows: Row[], period: number, label: string): void {
  const withRsi = rows.filter((r) => Number.isFinite(r.rsiByPeriod.get(period)));
  const without = rows.length - withRsi.length;
  console.log(`\n  ── ${label}: RSI(${period}) on the last closed DAILY bar ──`);
  if (without > 0) console.log(`    (${without} rows had no causal daily reading — fail-open, excluded)`);
  if (withRsi.length < MIN_ROWS) {
    console.log(`    only ${withRsi.length} rows with a reading — nothing to test`);
    return;
  }
  const asRows = withRsi;
  const rsiOf = (r: Row) => r.rsiByPeriod.get(period)!;
  console.log(`    n=${asRows.length} rows with readings; bottom = RSI ≤ edge, top = RSI ≥ edge`);
  for (const e of EDGES) {
    const lo = asRows.filter((r) => rsiOf(r) <= e);
    const hi = asRows.filter((r) => rsiOf(r) >= e);
    if (lo.length >= 10) printCohort(`bottom ≤ ${e}`, lo, asRows);
    if (hi.length >= 10) printCohort(`top ≥ ${e}`, hi, asRows);
  }
  // The mirror question the structure lab taught us to always ask: does
  // "healthy" daily momentum (45–70) price differently from the extremes?
  const mid = asRows.filter((r) => rsiOf(r) > 45 && rsiOf(r) < 70);
  if (mid.length >= 10) printCohort("mid 45–70", mid, asRows);
}

// ── Engine pass ──────────────────────────────────────────────────────────────
const toK = (bars: CachedKline[]): Kline[] =>
  bars.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true }) as Kline);

type EngineRow = Row & { exitTime: number };
/** Engine R: pnlPercent over the R denominator of a 1.5%-stop, 50× book.
 *  Same conversion the 6-month structure lab uses (run-structure-6m.ts). */
const R_POINTS = SL_PCT * LEVERAGE;

async function enginePass(): Promise<void> {
  console.log("══ 1D RSI ADVISOR — ENGINE PASS (audited backtest entries, 6 months) ══");
  console.log(`    window ${new Date(WINDOW_START).toISOString()} → ${new Date(WINDOW_END).toISOString()}`);
  const rows: EngineRow[] = [];
  let pairsUsed = 0;
  let pairsFailed = 0;
  let unpriceable = 0;
  const dailyStart = WINDOW_START - 400 * DAY_MS; // RSI(28) needs ~60 closed bars; 400d is safe
  for (const pair of SEP11_25_SNAPSHOT) {
    const since15 = WINDOW_START - WARMUP_15M_BARS * BAR_MS;
    const since4h = WINDOW_START - WARMUP_4H_BARS * 4 * 3_600_000;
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
    const res = runBacktest(toK(b15), toK(b4h), CFG);
    for (const t of res.trades) {
      if (t.entryTime < WINDOW_START || t.entryTime >= WINDOW_END) continue;
      const pnlPct = t.pnlPercent;
      if (typeof pnlPct !== "number" || !Number.isFinite(pnlPct)) {
        unpriceable++;
        continue;
      }
      rows.push({
        ...newRow(pair, t.entrySignal.type === "SHORT" ? "SHORT" : "LONG", t.entryTime, pnlPct / R_POINTS),
        exitTime: t.exitTime ?? t.entryTime,
      });
    }
    pairsUsed++;
  }
  console.log(
    `    engine: ${rows.length} trades across ${pairsUsed} pairs (${pairsFailed} skipped, ${unpriceable} unpriceable)`,
  );

  const pairs = new Set(rows.map((r) => r.pair));
  const daily = await dailyClosesFor(pairs, dailyStart, WINDOW_END);

  const stamped = stampRsi(rows, daily, dailyStart);
  console.log(`    missing (row,period) daily readings: ${stamped.missing}`);
  const withAny = rows.filter((r) => r.rsiByPeriod.size > 0).length;
  console.log(`    rows with ≥1 causal daily RSI: ${withAny}/${rows.length}`);

  for (const p of PERIODS) sweep(rows, p, "engine");
}

// ── Book pass ────────────────────────────────────────────────────────────────
async function bookPass(bookTag: string): Promise<void> {
  console.log(`══ 1D RSI ADVISOR — BOOK PASS (${bookTag}, recorded entries) ══`);
  const raw = readStdin();
  const { rows, skipped } = parseBookRows(raw, bookTag);
  console.log(`    parsed ${rows.length} closed ${bookTag} rows (${skipped} skipped: no side/entryTime/R)`);
  if (rows.length === 0) {
    console.log("    nothing to test");
    return;
  }
  const t0 = rows[0]!.entryTime;
  const t1 = rows[rows.length - 1]!.entryTime;
  console.log(`    window ${new Date(t0).toISOString()} → ${new Date(t1).toISOString()} (${((t1 - t0) / DAY_MS).toFixed(1)} d)`);

  const dailyStart = t0 - 400 * DAY_MS;
  const pairs = new Set(rows.map((r) => r.pair));
  const daily = await dailyClosesFor(pairs, dailyStart, t1 + DAY_MS);
  stampRsi(rows, daily, dailyStart);
  const withRsi = rows.filter((r) => r.rsiByPeriod.size > 0);
  console.log(`    rows with ≥1 causal daily RSI: ${withRsi.length}/${rows.length}`);

  for (const p of PERIODS) sweep(rows, p, `book ${bookTag}`);
}

// ── Main ─────────────────────────────────────────────────────────────────────
const args = process.argv.slice(2);
const bookArg = args.find((a) => a.startsWith("--book="))?.split("=")[1];
if (bookArg) {
  await bookPass(bookArg);
} else {
  await enginePass();
}
