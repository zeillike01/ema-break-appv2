#!/usr/bin/env bun
/**
 * 6-MONTH STRUCTURE REPLAY — 2026-03-20 → 2026-09-20 (2026-09-28).
 *
 *   bun run lab:structure6m
 *
 * WHY: `lab:structure` (2026-09-28) priced the `struct-*` cohorts against the
 * live books' 2-week forward record — 509 paper / 135 live rows and only 8–15
 * day-paired blocks. That is a hypothesis generator, not a test: nothing can
 * clear a t ≥ 2.5 bar on 8 blocks, and "cannot be promoted" was the strongest
 * claim its sample could support. This lab re-runs the SAME cohort questions
 * over SIX MONTHS of entries so day-paired blocks go from ~10 to ~180 and a
 * verdict becomes possible in either direction.
 *
 * ══ WHAT ENTRY SET THIS IS (read before quoting any number) ══
 * A 6-month replay cannot use the live book's entries. `computeLayer2Signal`
 * scores on order-book imbalance, flow bias and spread — microstructure that
 * simply does not exist in historical klines (same limitation the 6-month
 * R-lock lab documents). So entries come from the project's audited engine,
 * `runBacktest` (src/lib/backtest.ts):
 *   EMA50 break → HL/LH confirmation → 4H EMA75 filter → confirmLag ON.
 * Exits are the shipped R-lock (1.5R / 0.25 step / 6R max), SL 1.5%, and
 * COSTS are charged by the engine (0.06% taker / 0.02% maker, entry + exit
 * slippage, 0.01%/8h funding).
 *
 * CONSEQUENCE, stated plainly: a cohort finding here is evidence about the
 * ENGINE'S entry set, not about the book's. The two share a directional thesis
 * (price vs a slow EMA) but not a single entry bar. `lab:structure` prices the
 * books; this prices the engine. They are complementary, not comparable.
 *
 * ══ CAUSALITY ══
 * Structure is read AT the entry bar with bars[0..idx] only — `structureAt`
 * satisfies this by construction and `structure.test.ts` pins it (a truncated
 * series must give identical labels at t). The engine stamps
 * `entryTime = bar.closeTime`, so the entry bar has genuinely closed and no
 * later bar is ever read. No look-ahead, here or upstream (`confirmLag` ON).
 *
 * ══ I/O AND MEMORY ══
 * Zero MEXC, zero Convex, zero writes: klines come from the local disk cache
 * (`localOnly: true`), pair-by-pair, and each pair's bars are dropped before
 * the next loads. This is deliberately NOT `lab-replay`'s `allBars` map, which
 * held every pair resident and is the lab that makes the 2 GiB sandbox sweat.
 *
 * ══ THE BAR ══
 * Project standard: ≥30 priced rows AND day-paired t ≥ 2.5 (t on cohort −
 * rest, so POSITIVE means the cohort priced BETTER). A gate that DELETES a
 * cohort needs t ≤ −2.5; a gate that FAVORS one needs t ≥ +2.5. Second,
 * independent check: a matched-random-deletion placebo — 500 random subsets
 * of the same size, one-sided p. A real cohort must beat ~95% of them.
 */

import type { Kline } from "./types";
import { getCachedKlines, type CachedKline } from "./kline-cache";
import { runBacktest, type BacktestConfig } from "./backtest";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import { COSTS } from "./costs";
import {
  STRUCT_LOOKBACK,
  STRUCT_ZONE_TOL_ATR,
  atLevel,
  rToNextOpposingLevel,
  structAgrees,
  structureAt,
  type StructBar,
} from "./structure";

// ── Window (identical to run-6m-rlock-backtest) ──────────────────────────────
const WINDOW_START = Date.parse("2026-03-20T00:00:00Z");
const WINDOW_END = Date.parse("2026-09-20T00:00:00Z");
const BAR_MS = 900_000;
const WARMUP_15M_BARS = 300;
const WARMUP_4H_BARS = 300;

// ── Shipped layer-2 brackets (identical to the 6-month R-lock lab) ───────────
const SL_PCT = 1.5;
const LEVERAGE = 50;
const R_POINTS = SL_PCT * LEVERAGE;
const LOCK = { startR: 1.5, stepR: 0.25, maxR: 6 } as const;

/** The R-LOCK book from `backtest:6m` — same entries, same exits, so this
 *  lab's trade count and net/t are a parity anchor against that run. */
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

const CONTROL_DRAWS = 500;
const T_BAR = 2.5;
const MIN_ROWS = 30;
/** Block count below which a t is reported but explicitly not believed. */
const MIN_BLOCKS = 10;

type Row = {
  pair: string;
  side: "LONG" | "SHORT";
  entryTime: number;
  exitTime: number;
  reason: string;
  r: number;
  day: number;
  // ── structure read at the entry bar (causal) ──
  trend: "up" | "down" | "range";
  agrees: boolean;
  onLevel: boolean;
  touchN: number | null;
  rToLevel: number | null;
  sweep: "high" | "low" | null;
  bos: "up" | "down" | null;
  choch: "up" | "down" | null;
  freshCross: boolean;
};

// ── Stats ────────────────────────────────────────────────────────────────────
const num = (v: number, d = 2) => (Number.isFinite(v) ? v.toFixed(d) : "  —  ");
const r3 = (v: number) => (Number.isFinite(v) ? `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(3)}` : "  —  ");
const pct = (v: number, d = 1) => (Number.isFinite(v) ? `${(v * 100).toFixed(d)}%` : "  —  ");
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);

/**
 * Day-paired t on (a − b). Both sets trade the SAME days, so the per-day
 * difference in mean R/trade cancels day-level market noise — that is the
 * repo's primary statistic. Days with only one side present are dropped.
 * Keyed on ENTRY day, matching run-6m-rlock-backtest's pairedDayDiff.
 */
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

type Split = {
  n: number;
  net: number;
  rPerT: number;
  wr: number;
  stopShare: number;
  restN: number;
  restRPerT: number;
  delta: number;
  t: number;
  days: number;
  /** one-sided p: share of matched random subsets with t ≥ the real t. */
  p: number;
};

const statsOf = (rows: Row[]) => {
  const n = rows.length;
  const net = rows.reduce((a, r) => a + r.r, 0);
  return {
    n,
    net,
    rPerT: n ? net / n : NaN,
    wr: n ? rows.filter((r) => r.r > 0).length / n : NaN,
    stopShare: n ? rows.filter((r) => r.reason === "Stop Loss").length / n : NaN,
  };
};

/**
 * The promotion test for one cohort: its price vs everything else, the
 * day-paired t, and a matched-random-deletion placebo. The placebo is the
 * honest null — it asks whether a SUBSET OF THE SAME SIZE, drawn at random,
 * would have produced a t this large. If yes, the cohort carries no
 * information and we are reading noise.
 */
function split(all: Row[], pick: (r: Row) => boolean, draws = CONTROL_DRAWS): Split {
  const cohort = all.filter(pick);
  const rest = all.filter((r) => !pick(r));
  const cs = statsOf(cohort);
  const rs = statsOf(rest);
  const t = pairedT(cohort, rest);

  const n = all.length;
  const k = cohort.length;
  const idx: number[] = new Array(n);
  const rand = mulberry32(0x5eed1);
  let ge = 0;
  if (k > 0 && k < n) {
    for (let d = 0; d < draws; d++) {
      for (let i = 0; i < n; i++) idx[i] = i;
      for (let i = 0; i < k; i++) {
        const j = i + Math.floor(rand() * (n - i));
        const tmp = idx[i]!;
        idx[i] = idx[j]!;
        idx[j] = tmp;
      }
      const inSet = new Set(idx.slice(0, k));
      const c: Row[] = [];
      const rest2: Row[] = [];
      for (let i = 0; i < n; i++) (inSet.has(i) ? c : rest2).push(all[i]!);
      const tt = pairedT(c, rest2).t;
      if (Number.isFinite(tt) && Number.isFinite(t.t) && tt >= t.t) ge++;
    }
  }
  return {
    n: cs.n,
    net: cs.net,
    rPerT: cs.rPerT,
    wr: cs.wr,
    stopShare: cs.stopShare,
    restN: rs.n,
    restRPerT: rs.rPerT,
    delta: cs.rPerT - rs.rPerT,
    t: t.t,
    days: t.days,
    p: k > 0 && k < n ? ge / draws : NaN,
  };
}

function printSplit(label: string, s: Split): void {
  const gateOk = s.n >= MIN_ROWS && Number.isFinite(s.t) && Math.abs(s.t) >= T_BAR;
  const placeboOk = Number.isFinite(s.p) && s.p <= 0.05;
  const thin = s.days < MIN_BLOCKS;
  const direction = !Number.isFinite(s.t) || s.t < 0 ? "delete-shaped" : "favour-shaped";
  console.log(
    `  ${label.padEnd(24)} n=${String(s.n).padStart(4)}  net ${r3(s.net).padStart(8)}R  ` +
      `R/t ${r3(s.rPerT).padStart(7)}  vs rest ${r3(s.restRPerT).padStart(7)}  Δ ${r3(s.delta).padStart(7)}  ` +
      `t ${num(s.t).padStart(6)} (${String(s.days).padStart(3)}d)  placebo p ${num(s.p, 3).padStart(5)}`,
  );
  if (s.n < MIN_ROWS) console.log(`      ↳ ${s.n} rows — below the ${MIN_ROWS}-row floor; not promotable`);
  else if (thin) console.log(`      ↳ only ${s.days} paired day-blocks — t reported, not believed`);
  else if (!gateOk)
    console.log(
      `      ↳ ${direction} but |t| ${num(Math.abs(s.t))} < ${T_BAR} — does NOT clear the bar`,
    );
  else if (!placeboOk)
    console.log(`      ↳ clears t but a matched random subset beats it (p ${num(s.p, 3)})`);
  else console.log(`      ↳ CLEARS BOTH bars (|t| ≥ ${T_BAR} and placebo p ≤ 0.05)`);
}

// ── Load + replay one pair, price structure at each entry bar ────────────────
const toK = (bars: CachedKline[]): Kline[] =>
  bars.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true }) as Kline);

/** EMA over an explicit series (local, so this lab stays dependency-free). */
function emaSeries(values: number[], period: number): number[] {
  const k = 2 / (period + 1);
  const out: number[] = new Array(values.length);
  for (let i = 0; i < values.length; i++) {
    out[i] = i === 0 ? (values[0] ?? 0) : (values[i] ?? 0) * k + (out[i - 1] ?? 0) * (1 - k);
  }
  return out;
}

type PairResult = { rows: Row[]; trades: number; bars: number; unpriceable: number; warmupDropped: number };

async function runPair(pair: string): Promise<PairResult | null> {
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
    return null;
  }
  if (b15.length < 200 || b4h.length < 90) return null;

  const k15 = toK(b15);
  const k4h = toK(b4h);
  const res = runBacktest(k15, k4h, CFG);

  // Entry-bar lookup. The engine stamps entryTime = the entry bar's closeTime,
  // so this is an exact hit almost always; the scan is the (causal) fallback.
  const bars = b15 as StructBar[];
  const idxByClose = new Map<number, number>();
  for (let i = 0; i < bars.length; i++) idxByClose.set(bars[i]!.closeTime, i);
  const closes = bars.map((b) => b.close);
  const fast = emaSeries(closes, 5);
  const slow = emaSeries(closes, 20);

  const rows: Row[] = [];
  let unpriceable = 0;
  let warmupDropped = 0;
  for (const t of res.trades) {
    if (t.entryTime < WINDOW_START || t.entryTime >= WINDOW_END) continue;
    let idx = idxByClose.get(t.entryTime) ?? -1;
    if (idx < 0) {
      for (let i = bars.length - 1; i >= 0; i--) {
        if (bars[i]!.closeTime <= t.entryTime) {
          idx = i;
          break;
        }
      }
    }
    // 60 bars of structural history, or the read is noise — same floor the
    // 2-week lab uses.
    if (idx < 60) {
      warmupDropped++;
      continue;
    }
    const side: "LONG" | "SHORT" = t.entrySignal.type === "SHORT" ? "SHORT" : "LONG";
    const st = structureAt(bars, idx);
    const lv = atLevel(st, t.entryPrice, STRUCT_ZONE_TOL_ATR);
    const stop =
      t.entryPrice > 0 ? t.entryPrice * (side === "LONG" ? 1 - SL_PCT / 100 : 1 + SL_PCT / 100) : 0;
    let freshCross = false;
    for (let k = idx; k > Math.max(0, idx - 3); k--) {
      const up = (fast[k - 1] ?? NaN) <= (slow[k - 1] ?? NaN) && (fast[k] ?? NaN) > (slow[k] ?? NaN);
      const dn = (fast[k - 1] ?? NaN) >= (slow[k - 1] ?? NaN) && (fast[k] ?? NaN) < (slow[k] ?? NaN);
      if (up || dn) {
        freshCross = true;
        break;
      }
    }
    if (!Number.isFinite(t.pnlPercent ?? NaN)) {
      unpriceable++;
      continue;
    }
    rows.push({
      pair,
      side,
      entryTime: t.entryTime,
      exitTime: t.exitTime ?? t.entryTime,
      reason: t.reason ?? "?",
      r: (t.pnlPercent ?? 0) / R_POINTS,
      day: Math.floor(t.entryTime / 86_400_000),
      trend: st.trend,
      agrees: structAgrees(st, side),
      onLevel: lv != null,
      touchN: lv ? lv.touches : null,
      rToLevel: rToNextOpposingLevel(st, side, t.entryPrice, stop),
      sweep: st.sweep,
      bos: st.bos,
      choch: st.choch,
      freshCross,
    });
  }
  return { rows, trades: res.trades.length, bars: b15.length, unpriceable, warmupDropped };
}

// ── Main ─────────────────────────────────────────────────────────────────────
async function main(): Promise<void> {
  const t0 = Date.now();
  console.log("═".repeat(84));
  console.log("6-MONTH STRUCTURE REPLAY · 2026-03-20 → 2026-09-20");
  console.log("═".repeat(84));
  console.log(`universe : ${SEP11_25_SNAPSHOT.length} era-frozen pairs (SEP11_25_SNAPSHOT)`);
  console.log(`entries  : ENGINE, not the book — EMA50 break + HL/LH, 4H EMA75, confirmLag ON`);
  console.log(`exits    : SL ${SL_PCT}% + shipped R-lock ${LOCK.startR}/${LOCK.stepR}/${LOCK.maxR}R, COSTS charged`);
  console.log(
    `costs    : taker ${COSTS.takerFeePct}% · maker ${COSTS.makerFeePct}% · entry slip ${COSTS.entrySlipPct}% · exit slip ${COSTS.exitSlipPct}% · funding ${COSTS.fundingPctPer8h}%/8h`,
  );
  console.log(
    `structure: lookback ${STRUCT_LOOKBACK} bars · ${STRUCT_ZONE_TOL_ATR}× ATR zone · read at the entry bar, bars ≤ t only`,
  );
  console.log(`bar      : n ≥ ${MIN_ROWS} AND day-paired |t| ≥ ${T_BAR} AND placebo p ≤ 0.05\n`);

  const all: Row[] = [];
  let skipped = 0;
  let trades = 0;
  let barsTotal = 0;
  let unpriceable = 0;
  let warmupDropped = 0;
  for (const pair of SEP11_25_SNAPSHOT) {
    const res = await runPair(pair);
    if (!res) {
      skipped++;
      console.log(`  · ${pair}: insufficient local 15m/4h cache — skipped`);
      continue;
    }
    all.push(...res.rows);
    trades += res.trades;
    barsTotal += res.bars;
    unpriceable += res.unpriceable;
    warmupDropped += res.warmupDropped;
  }
  all.sort((a, b) => a.entryTime - b.entryTime);

  const days = new Set(all.map((r) => r.day)).size;
  const bs = statsOf(all);
  console.log(
    `\nloaded ${SEP11_25_SNAPSHOT.length - skipped}/${SEP11_25_SNAPSHOT.length} pairs · ` +
      `${barsTotal.toLocaleString()} 15m bars · ${trades.toLocaleString()} engine trades in ${((Date.now() - t0) / 1000).toFixed(0)}s`,
  );
  const outside = Math.max(0, trades - all.length - warmupDropped - unpriceable);
  console.log(
    `priced   : ${all.length.toLocaleString()} of ${trades.toLocaleString()} engine trades · ` +
      `${outside} outside the window · ${warmupDropped} dropped for <60 warmup bars · ${unpriceable} unpriceable`,
  );
  console.log(
    `book     : ${bs.n} trades · net ${r3(bs.net)}R · R/t ${r3(bs.rPerT)} · WR ${pct(bs.wr)} · ` +
      `stops ${pct(bs.stopShare)} · ${days} trading days  ← parity anchor vs backtest:6m R-LOCK`,
  );

  // ── Parity anchor ──────────────────────────────────────────────────────────
  // r-lock.ts records the shipped lock measured 2026-05-28 → 09-13 on 25
  // pairs: fixed 2R −0.062 R/t, R-lock +0.038 R/t. This lab runs the same
  // BASE (EMA50 break + HL/LH, 4H EMA75, confirmLag ON, COSTS charged), so on
  // that sub-window it must reproduce the lock anchor — if it does not, no
  // number above is comparable to the repo's journal.
  const A0 = Date.parse("2026-05-28T00:00:00Z");
  const A1 = Date.parse("2026-09-13T12:00:00Z");
  const sub = all.filter((r) => r.entryTime >= A0 && r.entryTime <= A1);
  const ss = statsOf(sub);
  console.log(
    `parity   : documented R-lock anchor 2026-05-28 → 09-13 = +0.038 R/t · this harness reads ` +
      `${r3(ss.rPerT)} on ${ss.n} trades (${(r3(ss.rPerT - 0.038)).trim()} vs anchor)`,
  );
  console.log(`rerun    : backtest:6m runs the identical config as its R-LOCK row \u2014 ${bs.n} trades / ${r3(bs.rPerT)} R/t is that parity value`);

  // ── Cohorts ────────────────────────────────────────────────────────────────
  const cohortLine = (label: string, pick: (r: Row) => boolean) => {
    const g = all.filter(pick);
    const s = statsOf(g);
    const t = pairedT(g, all.filter((r) => !pick(r)));
    console.log(
      `  ${label.padEnd(24)} n=${String(s.n).padStart(4)}  net ${r3(s.net).padStart(8)}R  ` +
        `R/t ${r3(s.rPerT).padStart(7)}  WR ${pct(s.wr).padStart(6)}  stops ${pct(s.stopShare).padStart(6)}  ` +
        `t ${num(t.t).padStart(6)}`,
    );
  };

  console.log(`\n── COHORTS (t is cohort − rest: positive = this cohort priced BETTER) ──`);
  cohortLine("all", () => true);
  cohortLine("structure agrees", (r) => r.agrees);
  cohortLine("structure against", (r) => !r.agrees);
  cohortLine("at a level", (r) => r.onLevel);
  cohortLine("  level, 1st touch", (r) => r.onLevel && (r.touchN ?? 1) === 1);
  cohortLine("  level, Nth touch", (r) => r.onLevel && (r.touchN ?? 1) >= 2);
  cohortLine("sweep on entry bar", (r) => r.sweep != null);
  cohortLine("BOS on entry bar", (r) => r.bos != null);
  cohortLine("CHoCH on entry bar", (r) => r.choch != null);
  cohortLine("fresh EMA5/20 cross ≤3b", (r) => r.freshCross);
  cohortLine("LONG", (r) => r.side === "LONG");
  cohortLine("SHORT", (r) => r.side === "SHORT");

  // ── Runway bands ───────────────────────────────────────────────────────────
  console.log(`\n── RUNWAY · R of room to the nearest opposing level ──`);
  console.log(`  ${"band".padEnd(24)} ${"n".padStart(4)} ${"R/t".padStart(8)} ${"net R".padStart(9)} ${"WR".padStart(7)} ${"stops".padStart(7)} ${"t".padStart(7)}`);
  const bands: [string, (v: number | null) => boolean][] = [
    ["< 0.5R (blocked in)", (v) => v != null && v < 0.5],
    ["0.5 – 1R", (v) => v != null && v >= 0.5 && v < 1],
    ["1 – 2R", (v) => v != null && v >= 1 && v < 2],
    ["2 – 3R", (v) => v != null && v >= 2 && v < 3],
    ["≥ 3R", (v) => v != null && v >= 3],
    ["no level at all (clear)", (v) => v == null],
  ];
  for (const [label, f] of bands) {
    const g = all.filter((r) => f(r.rToLevel));
    const s = statsOf(g);
    const t = pairedT(g, all.filter((r) => !f(r.rToLevel)));
    console.log(
      `  ${label.padEnd(24)} ${String(s.n).padStart(4)} ${r3(s.rPerT).padStart(8)} ` +
        `${r3(s.net).padStart(9)} ${pct(s.wr).padStart(7)} ${pct(s.stopShare).padStart(7)} ${num(t.t).padStart(7)}`,
    );
  }

  // ── Promotion tests ────────────────────────────────────────────────────────
  console.log(`\n── PROMOTION TESTS (n ≥ ${MIN_ROWS}, |t| ≥ ${T_BAR}, placebo ${CONTROL_DRAWS} matched draws) ──`);
  const tests: [string, (r: Row) => boolean][] = [
    ["delete structure-against", (r) => !r.agrees],
    ["delete at-a-level", (r) => r.onLevel],
    ["delete 1st-touch", (r) => r.onLevel && (r.touchN ?? 1) === 1],
    ["delete sweep-bar", (r) => r.sweep != null],
    ["delete BOS-bar", (r) => r.bos != null],
    ["delete CHoCH-bar", (r) => r.choch != null],
    ["delete non-fresh-cross", (r) => !r.freshCross],
    ["delete low-runway <1R", (r) => r.rToLevel != null && r.rToLevel < 1],
    ["favour CHoCH-bar", (r) => r.choch != null],
    ["favour fresh-cross", (r) => r.freshCross],
    ["favour sweep-bar", (r) => r.sweep != null],
    ["favour low-runway <0.5R", (r) => r.rToLevel != null && r.rToLevel < 0.5],
  ];
  for (const [label, pick] of tests) printSplit(label, split(all, pick));

  // ── Per-month stability ────────────────────────────────────────────────────
  const monthOf = (ms: number) => new Date(ms).toISOString().slice(0, 7);
  const months = [...new Set(all.map((r) => monthOf(r.entryTime)))].sort();
  const monthly = (label: string, pick: (r: Row) => boolean) => {
    const g = all.filter(pick);
    if (g.length < MIN_ROWS) {
      console.log(`  ${label.padEnd(24)} n=${g.length} — below the ${MIN_ROWS}-row floor, no monthly read`);
      return;
    }
    const rest = all.filter((r) => !pick(r));
    let better = 0;
    const cells: string[] = [];
    for (const m of months) {
      const cm = g.filter((r) => monthOf(r.entryTime) === m);
      const rm = rest.filter((r) => monthOf(r.entryTime) === m);
      if (cm.length === 0) {
        cells.push(`${m.slice(5)}: —`);
        continue;
      }
      const cs = statsOf(cm);
      const rs = statsOf(rm);
      const d = cs.rPerT - rs.rPerT;
      if (Number.isFinite(d) && d > 0) better++;
      cells.push(`${m.slice(5)}: ${r3(cs.rPerT)}/${r3(rs.rPerT)}${d > 0 ? "+" : ""}`);
    }
    console.log(`  ${label.padEnd(24)} cohort/rest R/t per month · better in ${better}/${months.length}`);
    console.log(`      ${cells.join("  ")}`);
  };
  console.log(`\n── MONTHLY STABILITY (cohort R/t / rest R/t) ──`);
  monthly("CHoCH on entry bar", (r) => r.choch != null);
  monthly("sweep on entry bar", (r) => r.sweep != null);
  monthly("at a level", (r) => r.onLevel);
  monthly("structure against", (r) => !r.agrees);
  monthly("low runway <1R", (r) => r.rToLevel != null && r.rToLevel < 1);

  // ── Verdict ────────────────────────────────────────────────────────────────
  console.log(`\n${"═".repeat(84)}`);
  console.log("HONEST VERDICT");
  console.log(`  · Entry set is the ENGINE's (EMA50/HL-LH/4H EMA75), not the book's — see the header.`);
  console.log(`  · ${bs.n} trades over ${months.length} months and ${days} days: day-paired blocks are now`);
  console.log(`    large enough that "does not clear the bar" is a real negative, not a thin sample.`);
  console.log(`  · Nothing here is armed. No config was read or written; no gate exists yet.`);
  console.log(`elapsed ${((Date.now() - t0) / 1000).toFixed(0)}s`);
  console.log("═".repeat(84));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
