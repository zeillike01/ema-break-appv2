#!/usr/bin/env bun
/**
 * PORTFOLIO CIRCUIT BREAKER . 353-DAY LAB  (`bun run lab:breaker`)
 *
 * THE QUESTION. The book is +13.3R over 6,141 trades and 353 days, PF 1.003,
 * maxDD 274.3R. Every entry gate tried so far has failed against a
 * size-matched random-veto null. A breaker is the different tool: it does not
 * need to predict which trades lose, it just stops paying after the book is
 * already down. That is a far weaker claim, so it is the one most likely to
 * survive a null — and worth measuring properly rather than assuming.
 *
 * FIXED-POINT ITERATION (the part that is easy to get wrong). A breaker is
 * STATEFUL: the halts it produces come from the trades that actually closed,
 * and halting changes which trades happen next. Running the breaker once
 * against the baseline book therefore prices a rule against trades the breaker
 * itself would have prevented — it flatters itself by measuring halts on
 * outcomes it then claims to have avoided. So each config is iterated to a
 * fixed point: run -> derive halts -> re-run with those halts -> derive halts
 * again, until the halt set stops changing. The number reported is the last
 * consistent one, which is the only self-consistent book that exists.
 *
 * NULL. A breaker mostly reduces drawdown by trading less, and trading less
 * mechanically shrinks drawdown. So every config is compared against random
 * vetoes run through the SAME engine with the SAME trade-count reduction. A
 * breaker that cannot beat that is just an exposure cut wearing a costume.
 *
 * MULTIPLICITY. |t| on the paired-day diff must clear sqrt(2*ln k) over the
 * k swept cells, the bar the ema200 / full-stack / h4gate labs apply.
 *
 * WALK-FORWARD. Halves reported separately; a breaker that only helps in the
 * half it was chosen on is a fit.
 */

import { writeFileSync } from "node:fs";
import path from "node:path";
import type { Kline } from "./types";
import { getCachedKlines, type CachedKline } from "./kline-cache";
import { runBacktest, type BacktestConfig } from "./backtest";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import { COSTS } from "./costs";
import {
  breakerHaltIntervals,
  haltCoverage,
  isHalted,
  type BreakerTrigger,
  type ClosedLike,
  type HaltInterval,
  type PortfolioBreakerCfg,
} from "./portfolio-breaker";

const DEFAULT_START = "2025-10-01";
const DEFAULT_END = "2026-09-19";
const BAR_MS = 900_000;
const SL_PCT = 1.5;
const LEVERAGE = 50;
const R_POINTS = SL_PCT * LEVERAGE;
const WARMUP_15M_BARS = 1000;
const NULL_ARMS_DEFAULT = 40;
/** A breaker normally converges in 2-3 passes; the cap is a runaway guard. */
const MAX_ITERATIONS_DEFAULT = 8;
/** Nulls are the expensive part, so only the arms that earn them get one. */
const MAX_NULL_CELLS = 4;
const OUT_PATH = path.join(process.cwd(), "data", "lab", "portfolio-breaker-lab.json");

const BASE: Partial<BacktestConfig> = {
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

type Row = { pair: string; side: "LONG" | "SHORT"; entryTime: number; exitTime: number; r: number; day: number; sigTime: number };
type Stats = { n: number; wr: number; net: number; netPerT: number; maxDD: number; pf: number };

function stats(rows: Row[]): Stats {
  const n = rows.length;
  if (!n) return { n: 0, wr: NaN, net: 0, netPerT: NaN, maxDD: 0, pf: NaN };
  let cum = 0, peak = 0, maxDD = 0, gp = 0, gl = 0, wins = 0, net = 0;
  for (const t of [...rows].sort((a, b) => a.exitTime - b.exitTime)) {
    net += t.r; cum += t.r;
    if (cum > peak) peak = cum;
    if (peak - cum > maxDD) maxDD = peak - cum;
    if (t.r > 0) { wins++; gp += t.r; } else if (t.r < 0) gl -= t.r;
  }
  return { n, wr: (wins / n) * 100, net, netPerT: net / n, maxDD, pf: gl > 0 ? gp / gl : gp > 0 ? Infinity : NaN };
}

function pairedDayDiff(a: Row[], b: Row[]): { days: number; diff: number; t: number } {
  const mean = (rows: Row[]) => {
    const m = new Map<number, { sum: number; n: number }>();
    for (const t of rows) { const x = m.get(t.day) ?? { sum: 0, n: 0 }; x.sum += t.r; x.n++; m.set(t.day, x); }
    return m;
  };
  const A = mean(a), B = mean(b), diffs: number[] = [];
  for (const d of [...new Set([...A.keys(), ...B.keys()])].sort((x, y) => x - y)) {
    const x = A.get(d), y = B.get(d);
    if (!x || !y || !x.n || !y.n) continue;
    diffs.push(x.sum / x.n - y.sum / y.n);
  }
  const D = diffs.length;
  if (!D) return { days: 0, diff: NaN, t: 0 };
  const mu = diffs.reduce((s, v) => s + v, 0) / D;
  const sd = Math.sqrt(diffs.reduce((s, v) => s + (v - mu) ** 2, 0) / (D > 1 ? D - 1 : 1));
  return { days: D, diff: mu, t: sd > 0 ? mu / (sd / Math.sqrt(D)) : 0 };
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

const toK = (bars: CachedKline[]): Kline[] => bars.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true }) as Kline);
const r3 = (v: number) => (Number.isFinite(v) ? `${v >= 0 ? "+" : "-"}${Math.abs(v).toFixed(3)}` : "  -  ");
const num = (v: number, d = 2) => (Number.isFinite(v) ? v.toFixed(d) : "-");
const pct = (v: number, d = 1) => (Number.isFinite(v) ? `${v.toFixed(d)}%` : "-");

/** The design space. Deliberately small: each cell must be defensible a priori. */
type Cell = { label: string; cfg: PortfolioBreakerCfg };
const cell = (label: string, trigger: BreakerTrigger, threshold: number, over: Partial<PortfolioBreakerCfg> = {}): Cell => ({
  label,
  cfg: { trigger, threshold, window: 20, cooldownBars: 96, scope: "portfolio", ...over },
});
const CELLS: Cell[] = [
  cell("daily -5R", "daily_loss_r", 5),
  cell("daily -2R", "daily_loss_r", 2),
  cell("daily -3R", "daily_loss_r", 3),
  cell("daily -4R", "daily_loss_r", 4),
  cell("daily -6R", "daily_loss_r", 6),
  cell("streak 3 / 1d", "loss_streak", 3, { cooldownBars: 96 }),
  cell("streak 4 / 1d", "loss_streak", 4, { cooldownBars: 96 }),
  cell("rollDD -5R / 20", "rolling_dd_r", 5, { window: 20 }),
  cell("rollDD -8R / 20", "rolling_dd_r", 8, { window: 20 }),
  cell("rollWR 30% / 20", "rolling_wr", 0.3, { window: 20 }),
  cell("rollDD -5R / 40", "rolling_dd_r", 5, { window: 40 }),
  cell("rollDD -6R / 30", "rolling_dd_r", 6, { window: 30 }),
  cell("daily -4R pair", "daily_loss_r", 4, { scope: "pair" }),
  cell("session -3R", "session_loss_r", 3),
];
const FDR_BAR = Math.sqrt(2 * Math.log(CELLS.length));

async function main(): Promise<void> {
  const t0 = Date.now();
  const arg = (name: string, dflt: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? dflt;
  const WINDOW_START = Date.parse(`${arg("start", DEFAULT_START)}T00:00:00Z`);
  const WINDOW_END = Date.parse(`${arg("end", DEFAULT_END)}T00:00:00Z`);
  const WINDOW_DAYS = Math.round((WINDOW_END - WINDOW_START) / 86_400_000);
  const NULL_ARMS = Number(arg("null-arms", String(NULL_ARMS_DEFAULT)));
  const MAX_ITERATIONS = Number(arg("iters", String(MAX_ITERATIONS_DEFAULT)));
  const MID = WINDOW_START + Math.floor((WINDOW_END - WINDOW_START) / 2);
  const OUT = OUT_PATH.replace(/\.json$/, `${arg("cells", "") ? "-finalists" : ""}-${WINDOW_DAYS}d.json`);
  const windowBars = Math.ceil((WINDOW_DAYS * 86_400_000) / BAR_MS);
  const need15 = WARMUP_15M_BARS + windowBars;

  console.log(`=== PORTFOLIO CIRCUIT BREAKER . ${WINDOW_DAYS} DAYS . ${arg("start", DEFAULT_START)} -> ${arg("end", DEFAULT_END)} ===`);
  console.log(`baseline book: backtest.ts (audited) . EMA50 break + HL/LH . 4H EMA75 . R-lock 1.5/0.25/6 . costs ${COSTS.takerFeePct}bp`);
  console.log(`cells ${CELLS.length} . |t| bar ${num(FDR_BAR, 3)} . ${NULL_ARMS} null arms/cell . fixed-point to ${MAX_ITERATIONS} iters\n`);

  const since15 = WINDOW_START - WARMUP_15M_BARS * BAR_MS;
  const since4h = WINDOW_START - 300 * 4 * 3_600_000;
  const data = new Map<string, { k15: Kline[]; k4h: Kline[] }>();
  const skipReasons: Record<string, string> = {};
  for (const pair of SEP11_25_SNAPSHOT) {
    try {
      const [b15, b4h] = await Promise.all([
        getCachedKlines(pair, "15m", { startMs: since15, endMs: WINDOW_END, localOnly: true }),
        getCachedKlines(pair, "4h", { startMs: since4h, endMs: WINDOW_END, localOnly: true }),
      ]);
      const k15 = toK(b15), k4h = toK(b4h);
      if (k15.length < need15) { skipReasons[pair] = `15m ${k15.length} < ${need15}`; continue; }
      if (k4h.length < 90) { skipReasons[pair] = `4h ${k4h.length} < 90`; continue; }
      data.set(pair, { k15, k4h });
    } catch (e) { skipReasons[pair] = String(e).slice(0, 60); }
  }
  if (data.size === 0) throw new Error(`no pair covers ${WINDOW_DAYS} days from ${arg("start", DEFAULT_START)}`);
  console.log(`loaded ${data.size}/${SEP11_25_SNAPSHOT.length} pairs . ${[...data.values()].reduce((a, d) => a + d.k15.length, 0).toLocaleString()} 15m bars . ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  for (const [p, why] of Object.entries(skipReasons)) console.log(`  skip ${p.padEnd(10)} ${why}`);
  console.log("");

  const runEngine = (veto?: (pair: string, sigTime: number) => boolean): Row[] => {
    const rows: Row[] = [];
    for (const [pair, d] of data) {
      const res = runBacktest(d.k15, d.k4h, veto ? { ...BASE, entryVeto: (c) => veto(pair, c.signalTime) } : BASE);
      for (const t of res.trades) {
        if (t.entryTime < WINDOW_START || t.entryTime >= WINDOW_END) continue;
        rows.push({
          pair, side: t.entrySignal.type as "LONG" | "SHORT", entryTime: t.entryTime, exitTime: t.exitTime ?? t.entryTime,
          r: (t.pnlPercent ?? 0) / R_POINTS, day: Math.floor(t.entryTime / 86_400_000),
          sigTime: t.entrySignal?.time ?? Math.floor(t.entryTime / BAR_MS) * BAR_MS,
        });
      }
    }
    return rows.sort((a, b) => a.entryTime - b.entryTime);
  };

  // Finalist re-runs pass the exact cell labels they care about, so the two
  // halves of this lab (broad sweep vs deep verification) cannot drift.
  const only = arg("cells", "").split(",").map((x) => x.trim()).filter(Boolean);
  const CELLS_IN = only.length ? CELLS.filter((c) => only.includes(c.label)) : CELLS;
  if (only.length && CELLS_IN.length !== only.length) {
    throw new Error(`--cells did not match: ${only.filter((l) => !CELLS.some((c) => c.label === l)).join(", ")}`);
  }

  const baseline = runEngine();
  const sBase = stats(baseline);
  console.log(`BASELINE  ${sBase.n}t  net ${r3(sBase.net)}  PF ${num(sBase.pf, 3)}  DD ${num(sBase.maxDD, 1)}R  WR ${pct(sBase.wr)}`);
  console.log(`  1st half ${stats(baseline.filter((r) => r.entryTime < MID)).net.toFixed(1)}R   2nd half ${stats(baseline.filter((r) => r.entryTime >= MID)).net.toFixed(1)}R\n`);

  /** Iterate a breaker config to its self-consistent book. */
  const solve = (cfg: PortfolioBreakerCfg) => {
    let halts: HaltInterval[] = [];
    let rows = baseline;
    let iterations = 0;
    for (; iterations < MAX_ITERATIONS; iterations++) {
      const next = breakerHaltIntervals(rows.map((r) => ({ pair: r.pair, exitTime: r.exitTime, r: r.r })), cfg);
      const rerun = runEngine((_pair, sigTime) => isHalted(next, sigTime) != null);
      const converged = fingerprint(next) === fingerprint(halts) && rerun.length === rows.length && rerun.every((r, i) => r.entryTime === rows[i]?.entryTime);
      halts = next;
      rows = rerun;
      if (converged) { iterations++; break; }
    }
    return { halts, rows, iterations };
  };
  const fingerprint = (h: HaltInterval[]) => h.map((x) => `${x.from}:${x.until}`).join("|");

  const results: Array<Record<string, unknown>> = [];
  console.log("cell                trades  blocked%   net R      PF    maxDD   DD cut |  1st half R  2nd half R | paired-day t");
  for (const c of CELLS_IN) {
    const { halts, rows, iterations } = solve(c.cfg);
    const s = stats(rows);
    const coverage = haltCoverage(halts, WINDOW_START, WINDOW_END);
    const ddCut = sBase.maxDD > 0 ? (1 - s.maxDD / sBase.maxDD) * 100 : 0;
    const h1 = stats(rows.filter((r) => r.entryTime < MID));
    const h2 = stats(rows.filter((r) => r.entryTime >= MID));
    const pd = pairedDayDiff(rows, baseline);
    console.log(
      `${c.label.padEnd(17)} ${String(s.n).padStart(5)} ${(coverage * 100).toFixed(1).padStart(8)}% ${r3(s.net).padStart(9)} ${num(s.pf, 3).padStart(6)} ${num(s.maxDD, 1).padStart(8)} ${(ddCut >= 0 ? ddCut.toFixed(0) + "%" : "-" + (-ddCut).toFixed(0) + "%").padStart(8)} | ${h1.net.toFixed(1).padStart(11)} ${h2.net.toFixed(1).padStart(11)} | ${num(pd.t, 2).padStart(13)} ${Math.abs(pd.t) >= FDR_BAR ? "CLEARS" : ""} (it ${iterations})`,
    );
    results.push({
      cell: c.label, cfg: c.cfg, iterations, haltIntervals: halts.length, haltCoverage: Number(coverage.toFixed(4)),
      stats: s, vsBaseline: {
        netR: Number((s.net - sBase.net).toFixed(2)),
        pf: Number((s.pf - sBase.pf).toFixed(3)),
        maxDD: Number((s.maxDD - sBase.maxDD).toFixed(1)),
        ddCutPct: Number(ddCut.toFixed(1)),
        tradeCutPct: Number(((1 - s.n / Math.max(1, sBase.n)) * 100).toFixed(1)),
        betterOnAllThree: s.net > sBase.net && s.pf > sBase.pf && s.maxDD < sBase.maxDD,
      },
      halves: { firstHalf: h1, secondHalf: h2, bothHalvesPositive: h1.net > 0 && h2.net > 0 },
      pairedDayVsBaseline: pd, clearsFdrBar: Math.abs(pd.t) >= FDR_BAR,
    });
  }

  // Null: same engine, same trade-count reduction, entries chosen at random.
  const pctOf = (values: number[], v: number) => (values.filter((x) => x <= v).length / Math.max(1, values.length)) * 100;
  // Only the arms that actually did something get a null — a breaker that cut
  // no trades cannot be an exposure cut, and a breaker that cut everything has
  // nothing left to price.
  const nullTargets = results
    .map((r) => ({ r, rate: (r as { vsBaseline: { tradeCutPct: number } }).vsBaseline.tradeCutPct / 100 }))
    .filter(({ rate }) => rate > 0.02 && rate < 0.95)
    .sort((a, b) => (b.r as { vsBaseline: { ddCutPct: number } }).vsBaseline.ddCutPct - (a.r as { vsBaseline: { ddCutPct: number } }).vsBaseline.ddCutPct)
    .slice(0, CELLS_IN.length <= MAX_NULL_CELLS ? CELLS_IN.length : MAX_NULL_CELLS);
  console.log(`\n--- NULL: ${NULL_ARMS} random-veto arms for the top ${nullTargets.length} arms by drawdown cut, trade-count matched, same engine ---`);
  console.log("cell                block%   real DD   null DD p05   pctile |  real net   null net p95   pctile | beats p95");
  const nullOut: Array<Record<string, unknown>> = [];
  for (const { r, rate } of nullTargets) {
    const rows = (r as { stats: Stats }).stats;
    const keep = 1 - rate;
    const arms: Stats[] = [];
    for (let a = 0; a < NULL_ARMS; a++) {
      const rnd = mulberry32(0xbeef + a * 6151);
      arms.push(stats(runEngine((_p, _s) => rnd() > keep)));
    }
    const dds = arms.map((x) => x.maxDD).sort((x, y) => x - y);
    const nets = arms.map((x) => x.net).sort((x, y) => x - y);
    const q = (arr: number[], p: number) => arr[Math.min(arr.length - 1, Math.floor(p * arr.length))]!;
    // Lower drawdown is better, so the percentile is of the null being WORSE.
    const ddPctile = 100 - pctOf(dds, rows.maxDD);
    const netPctile = pctOf(nets, rows.net);
    const beats = rows.maxDD < q(dds, 0.05) || rows.net > q(nets, 0.95);
    console.log(
      `${(r as { cell: string }).cell.padEnd(17)} ${(rate * 100).toFixed(1).padStart(6)}% ${num(rows.maxDD, 1).padStart(9)} ${num(q(dds, 0.05), 1).padStart(12)} ${num(ddPctile, 1).padStart(8)} | ${num(rows.net, 1).padStart(10)} ${num(q(nets, 0.95), 1).padStart(12)} ${num(netPctile, 1).padStart(8)} | ${beats ? "YES" : "no"}`,
    );
    nullOut.push({
      cell: (r as { cell: string }).cell, blockRate: Number(rate.toFixed(4)), arms: NULL_ARMS,
      maxDD: { p05: q(dds, 0.05), median: q(dds, 0.5), p95: q(dds, 0.95) },
      net: { p05: q(nets, 0.05), median: q(nets, 0.5), p95: q(nets, 0.95) },
      real: { maxDD: rows.maxDD, net: rows.net },
      realDdPercentile: Number(ddPctile.toFixed(1)), realNetPercentile: Number(netPctile.toFixed(1)),
      beatsNull: beats,
    });
  }

  const out = {
    generatedAt: new Date().toISOString(),
    window: { start: new Date(WINDOW_START).toISOString(), end: new Date(WINDOW_END).toISOString(), days: WINDOW_DAYS, splitAt: new Date(MID).toISOString() },
    engine: { ...BASE, rPoints: R_POINTS, costs: COSTS },
    pairsLoaded: data.size, pairsSkipped: skipReasons,
    fdrBar: FDR_BAR,    cellCount: CELLS_IN.length, fullSweepSize: CELLS.length, nullArmsPerCell: NULL_ARMS, nullCellsTested: nullTargets.length, maxIterations: MAX_ITERATIONS,
    baseline: { ...sBase, halves: { firstHalf: stats(baseline.filter((r) => r.entryTime < MID)), secondHalf: stats(baseline.filter((r) => r.entryTime >= MID)) } },
    cells: results,
    null: nullOut,
    method: {
      fixedPoint: "Halts are re-derived from each pass's own closes and the book re-run, until the halt set and trade sequence stop changing. A single pass measures halts against trades the breaker would have prevented.",
      null: "Random entry vetoes at each cell's own trade-count reduction, run through the same re-simulating engine. A breaker that cannot beat this is an exposure cut, not risk control.",
      multiplicity: `|t| on the paired-day diff must clear sqrt(2*ln ${CELLS_IN.length}) = ${Math.sqrt(2 * Math.log(CELLS_IN.length)).toFixed(3)}.`,
      pairedDayCaveat: "The paired-day mean only compares days where BOTH books traded. A breaker deliberately stops trading on some days, so this statistic is structurally biased against it and is reported as a diagnostic, not as the verdict. The trade-count-matched null is the fair test for a breaker.",
    },
  };
  writeFileSync(OUT, JSON.stringify(out, null, 2));
  console.log(`\nwrote ${OUT} . ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
