#!/usr/bin/env bun
/**
 * VOLR — VOLATILITY REGIME GATE · 92-DAY VALIDATION  (`bun run lab:volr`)
 *
 * THE INDICATOR. src/lib/volatility-regime.ts. Rank the pair's current ATR%
 * against its own trailing distribution at the signal bar's close; refuse
 * entries while the pair is unusually volatile FOR ITSELF.
 *
 * WHY IT WAS INVENTED. The Layer 2 loss diagnosis
 * (run-layer2-loss-diagnosis.ts) ran on the real 2-sided population
 * (5,054 setups, +0.233R/trade) and found entry-time volatility to be the
 * strongest causal separator: mean R/trade +0.361R in the 0.077–0.106% ATR
 * band decaying to +0.142R above 0.135%, with the stop-out rate climbing
 * 48% → 59% monotonically, and the effect holding on both walk-forward
 * halves. The live book has a real-time ATR%; this gate is expressed from
 * klines so it can actually be validated over 92 days instead of guessed at.
 *
 * ENGINE. src/lib/backtest.ts (audited) — identical BASE to
 * run-ema200-gate-3month / run-h4gate-3month-lab so the baseline row is
 * directly comparable to those labs: EMA50 break + HL/LH entries, 4H EMA75
 * filter, confirmLag ON, shipped R-lock exit (1.5R/0.25/6R), costs charged,
 * 1R = 1.5% price stop.
 *
 * TWO READING CONVENTIONS, BOTH REPORTED:
 *   · static deletion — the gate priced as a filter over the baseline book.
 *     Comparable to the other deletion labs, but it does NOT let a freed slot
 *     fill with the next signal.
 *   · re-simulation — `entryVeto` re-runs the engine so a blocked candidate
 *     frees its slot. This is the honest book-level number and the one the
 *     drawdown / profit-factor claims are read from.
 *
 * MULTIPLICITY. k cells are swept, so a cell only counts if |t| clears
 * sqrt(2·ln k) — the same bar the ema200 / full-stack / h4gate labs apply —
 * AND a random-veto control with a matched block rate is reported, so a
 * "profitable" arm can be compared against what pure luck produces.
 *
 * WALK-FORWARD. Reported on the first and second half of the window
 * separately. A gate that only helps in the half it was chosen on is a fit.
 *
 * APPROXIMATION (honest note): no historical L1 order-book snapshots exist
 * for this window, so this measures the KLINE-derivable gate only. Entry
 * selection is held constant between the baseline and the gated books.
 */

import { writeFileSync } from "node:fs";
import path from "node:path";
import type { Kline } from "./types";
import { getCachedKlines, type CachedKline } from "./kline-cache";
import { runBacktest, atrPctSeries, type BacktestConfig } from "./backtest";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import { COSTS } from "./costs";
import { volatilityRegimeAt, type VolatilityRegimeCfg, type VolatilityRegimeRead } from "./volatility-regime";

const DEFAULT_START = "2026-06-19";
const DEFAULT_END = "2026-09-19";
const BAR_MS = 900_000;
const SL_PCT = 1.5;
const LEVERAGE = 50;
const R_POINTS = SL_PCT * LEVERAGE;
const SHIPPED_LOCK = { startR: 1.5, stepR: 0.25, maxR: 6 } as const;
const WARMUP_15M_BARS = 1000;
const OUT_PATH = path.join(process.cwd(), "data", "lab", "volatility-regime-lab.json");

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
  lockStartR: SHIPPED_LOCK.startR,
  lockStepR: SHIPPED_LOCK.stepR,
  maxTargetR: SHIPPED_LOCK.maxR,
};

type Cell = { label: string; cfg: VolatilityRegimeCfg };
const CELL = (label: string, lookbackBars: number, blockAboveRank: number, minBars = 100): Cell => ({
  label,
  cfg: { lookbackBars, blockAboveRank, minBars },
});
/** Two lookbacks × five rank cuts. No post-hoc re-picking: the sweep is the deliverable. */
const CELLS: Cell[] = [
  CELL("L480 r>0.5", 480, 0.5),
  CELL("L480 r>0.6", 480, 0.6),
  CELL("L480 r>0.7", 480, 0.7),
  CELL("L480 r>0.8", 480, 0.8),
  CELL("L480 r>0.9", 480, 0.9),
  CELL("L960 r>0.5", 960, 0.5),
  CELL("L960 r>0.6", 960, 0.6),
  CELL("L960 r>0.7", 960, 0.7),
  CELL("L960 r>0.8", 960, 0.8),
  CELL("L960 r>0.9", 960, 0.9),
];
const FDR_BAR = Math.sqrt(2 * Math.log(CELLS.length));
const RANDOM_ARMS = 40;

type Row = { pair: string; side: "LONG" | "SHORT"; entryTime: number; exitTime: number; reason: string; r: number; day: number; sigTime: number };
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

/** Paired-day diff in mean R/trade (a − b) over shared days. */
function pairedDayDiff(a: Row[], b: Row[]): { days: number; diff: number; t: number; better: number } {
  const mean = (rows: Row[]) => {
    const m = new Map<number, { sum: number; n: number }>();
    for (const t of rows) { const x = m.get(t.day) ?? { sum: 0, n: 0 }; x.sum += t.r; x.n++; m.set(t.day, x); }
    return m;
  };
  const A = mean(a), B = mean(b), diffs: number[] = [];
  let better = 0;
  for (const d of [...new Set([...A.keys(), ...B.keys()])].sort((x, y) => x - y)) {
    const x = A.get(d), y = B.get(d);
    if (!x || !y || !x.n || !y.n) continue;
    const da = x.sum / x.n, db = y.sum / y.n;
    diffs.push(da - db);
    if (da > db) better++;
  }
  const D = diffs.length;
  if (!D) return { days: 0, diff: NaN, t: 0, better: 0 };
  const mu = diffs.reduce((s, v) => s + v, 0) / D;
  const sd = Math.sqrt(diffs.reduce((s, v) => s + (v - mu) ** 2, 0) / (D > 1 ? D - 1 : 1));
  return { days: D, diff: mu, t: sd > 0 ? mu / (sd / Math.sqrt(D)) : 0, better };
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

function toK(bars: CachedKline[]): Kline[] {
  return bars.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true }) as Kline);
}

const r3 = (v: number) => (Number.isFinite(v) ? `${v >= 0 ? "+" : "-"}${Math.abs(v).toFixed(3)}` : "  -  ");
const num = (v: number, d = 2) => (Number.isFinite(v) ? v.toFixed(d) : "-");
const pct = (v: number, d = 1) => (Number.isFinite(v) ? `${v.toFixed(d)}%` : "-");
const line = (label: string, s: Stats) =>
  `${label.padEnd(20)} ${String(s.n).padStart(5)} ${pct(s.wr).padStart(7)} ${r3(s.net).padStart(10)} ${r3(s.netPerT).padStart(8)} ${num(s.pf, 3).padStart(6)} ${num(s.maxDD, 1).padStart(8)}`;

async function main(): Promise<void> {
  const t0 = Date.now();
  const arg = (name: string, dflt: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? dflt;
  const WINDOW_START = Date.parse(`${arg("start", DEFAULT_START)}T00:00:00Z`);
  const WINDOW_END = Date.parse(`${arg("end", DEFAULT_END)}T00:00:00Z`);
  const MID = WINDOW_START + Math.floor((WINDOW_END - WINDOW_START) / 2);
  const WINDOW_DAYS = Math.round((WINDOW_END - WINDOW_START) / 86_400_000);
  const OUT = OUT_PATH.replace(/\.json$/, WINDOW_DAYS === 92 ? ".json" : `-${WINDOW_DAYS}d.json`);
  // A pair only qualifies if it covers the whole window PLUS the warm-up that
  // precedes it. A pair that starts late would otherwise contribute a partial
  // window that looks like a pair that simply stopped trading.
  const windowBars = Math.ceil((WINDOW_DAYS * 86_400_000) / BAR_MS);
  const need15 = WARMUP_15M_BARS + windowBars;
  console.log(`=== VOLR VOLATILITY REGIME GATE . ${WINDOW_DAYS} DAYS . ${arg("start", DEFAULT_START)} -> ${arg("end", DEFAULT_END)} ===`);
  console.log(`engine: backtest.ts (audited) . EMA50 break + HL/LH . 4H EMA75 . confirmLag ON`);
  console.log(`exit  : shipped R-lock 1.5R/0.25/6 . SL 1.5% . costs ${COSTS.takerFeePct}/${COSTS.makerFeePct}bp`);
  console.log(`gate  : ATR% rank vs own trailing window . read at signal candle close`);
  console.log(`test  : |t| >= ${num(FDR_BAR, 3)} (k=${CELLS.length} cells) + ${RANDOM_ARMS} random-veto arms\n`);

  const since15 = WINDOW_START - WARMUP_15M_BARS * BAR_MS;
  const since4h = WINDOW_START - 300 * 4 * 3_600_000;
  const data = new Map<string, { k15: Kline[]; k4h: Kline[]; atr: number[] }>();
  const skipReasons: Record<string, string> = {};
  let skipped = 0;
  for (const pair of SEP11_25_SNAPSHOT) {
    try {
      const [b15, b4h] = await Promise.all([
        getCachedKlines(pair, "15m", { startMs: since15, endMs: WINDOW_END, localOnly: true }),
        getCachedKlines(pair, "4h", { startMs: since4h, endMs: WINDOW_END, localOnly: true }),
      ]);
      const k15 = toK(b15), k4h = toK(b4h);
      if (k15.length < need15) {
        skipReasons[pair] = `15m ${k15.length} bars < ${need15} needed (window ${WINDOW_DAYS}d + ${WARMUP_15M_BARS} warm-up)`;
        skipped++;
        continue;
      }
      if (k4h.length < 90) {
        skipReasons[pair] = `4h ${k4h.length} bars < 90`;
        skipped++;
        continue;
      }
      data.set(pair, { k15, k4h, atr: atrPctSeries(k15) });
    } catch { skipped++; }
  }
  console.log(`loaded ${data.size}/${SEP11_25_SNAPSHOT.length} pairs (${skipped} skipped) . ${[...data.values()].reduce((a, d) => a + d.k15.length, 0).toLocaleString()} 15m bars . ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  if (skipped) {
    console.log(`need ${need15} 15m bars for a ${WINDOW_DAYS}-day window. Skip reasons:`);
    for (const [p, why] of Object.entries(skipReasons).slice(0, 6)) console.log(`  ${p.padEnd(10)} ${why}`);
    if (skipped > 6) console.log(`  ... and ${skipped - 6} more`);
    console.log("");
  }
  if (data.size === 0) throw new Error(`no pair covers a ${WINDOW_DAYS}-day window from ${arg("start", DEFAULT_START)}; shorten the window or fetch more klines`);

  const runEngine = (veto?: (pair: string, side: "LONG" | "SHORT", sigTime: number) => boolean): Row[] => {
    const rows: Row[] = [];
    for (const [pair, d] of data) {
      const res = runBacktest(d.k15, d.k4h, veto ? { ...BASE, entryVeto: (c) => veto(pair, c.side, c.signalTime) } : BASE);
      for (const t of res.trades) {
        if (t.entryTime < WINDOW_START || t.entryTime >= WINDOW_END) continue;
        rows.push({
          pair, side: t.entrySignal.type as "LONG" | "SHORT", entryTime: t.entryTime,
          exitTime: t.exitTime ?? t.entryTime, reason: t.reason ?? "?", r: (t.pnlPercent ?? 0) / R_POINTS,
          day: Math.floor(t.entryTime / 86_400_000), sigTime: t.entrySignal?.time ?? Math.floor(t.entryTime / BAR_MS) * BAR_MS,
        });
      }
    }
    return rows.sort((a, b) => a.entryTime - b.entryTime);
  };

  const baseline = runEngine();
  const sBase = stats(baseline);
  console.log(`BASELINE (gate off): ${line("", sBase)}   . ${((Date.now() - t0) / 1000).toFixed(1)}s\n`);

  // Gate read once per baseline entry, per cell, at the signal candle close.
  const reads = new Map<Row, VolatilityRegimeRead[]>();
  for (const row of baseline) {
    const d = data.get(row.pair)!;
    reads.set(row, CELLS.map((c) => volatilityRegimeAt(d.k15, row.sigTime + BAR_MS, c.cfg, d.atr)));
  }
  console.log(`gate reads computed for ${reads.size} baseline entries . ${((Date.now() - t0) / 1000).toFixed(1)}s\n`);

  const blockedBy = (i: number) => baseline.filter((row) => reads.get(row)![i]!.verdict === "blocked");

  const out: Record<string, unknown> = {
    generatedAt: new Date().toISOString(),
    window: { start: new Date(WINDOW_START).toISOString(), end: new Date(WINDOW_END).toISOString(), days: WINDOW_DAYS, splitAt: new Date(MID).toISOString() },
    engine: { ...BASE, rPoints: R_POINTS, costs: COSTS },
    pairsLoaded: data.size, pairsSkipped: skipped,
    fdrBar: FDR_BAR, cells: CELLS.length, randomArms: RANDOM_ARMS,
    baseline: { ...sBase, halves: { firstHalf: stats(baseline.filter((r) => r.entryTime < MID)), secondHalf: stats(baseline.filter((r) => r.entryTime >= MID)) } },
    staticDeletion: [],
    reSimulation: [],
    randomControl: null as unknown,
  };

  console.log("--- STATIC DELETION . blocked population priced against the kept one ---");
  console.log("cell            nBlk   WR    net R     R/t  | kept R/t  kept PF  kept DD | blocked-kept R/t (paired-day t)");
  for (const [i, cell] of CELLS.entries()) {
    const blocked = blockedBy(i);
    const bs = new Set(blocked);
    const kept = baseline.filter((r) => !bs.has(r));
    const sB = stats(blocked), sK = stats(kept);
    const pd = pairedDayDiff(blocked, kept);
    const clears = Math.abs(pd.t) >= FDR_BAR;
    console.log(`${cell.label.padEnd(14)} ${String(sB.n).padStart(5)} ${pct(sB.wr).padStart(6)} ${r3(sB.net).padStart(9)} ${r3(sB.netPerT).padStart(7)} | ${r3(sK.netPerT).padStart(8)} ${num(sK.pf, 3).padStart(7)} ${num(sK.maxDD, 1).padStart(7)} | ${r3(pd.diff).padStart(8)} (t ${num(pd.t, 2)}, ${pd.days}d) ${clears ? "CLEARS" : ""}`);
    (out.staticDeletion as unknown[]).push({
      cell: cell.label, cfg: cell.cfg, blocked: sB, kept: sK, blockedVsKept: pd, clearsFdrBar: clears,
      halves: {
        firstHalf: { blocked: stats(blocked.filter((r) => r.entryTime < MID)), kept: stats(kept.filter((r) => r.entryTime < MID)) },
        secondHalf: { blocked: stats(blocked.filter((r) => r.entryTime >= MID)), kept: stats(kept.filter((r) => r.entryTime >= MID)) },
      },
      rankHistogram: blocked.reduce<Record<string, number>>((acc, row) => {
        const rk = reads.get(row)![i]!.rank;
        const b = rk == null ? "null" : rk.toFixed(2);
        acc[b] = (acc[b] ?? 0) + 1;
        return acc;
      }, {}),
    });
  }

  // Re-simulation only for arms that cleared the static bar, plus the control.
  const passing = CELLS.map((_, i) => i).filter((i) => {
    const blocked = blockedBy(i);
    if (blocked.length < 30) return false;
    return Math.abs(pairedDayDiff(blocked, baseline.filter((r) => !new Set(blocked).has(r))).t) >= FDR_BAR;
  });
  console.log(`\n--- RE-SIMULATION (entryVeto frees the slot) . ${passing.length} arm(s) cleared the static bar ---\n`);
  console.log("cell            trades    WR     net R     R/t      PF   maxDD  | vs baseline net / PF / DD");
  for (const i of passing) {
    const cell = CELLS[i]!;
    const res = runEngine((pair, side, sigTime) => {
      const d = data.get(pair)!;
      return volatilityRegimeAt(d.k15, sigTime + BAR_MS, cell.cfg, d.atr).verdict === "blocked";
    });
    const s = stats(res);
    const better = s.net > sBase.net && s.pf > sBase.pf && s.maxDD < sBase.maxDD;
    console.log(`${cell.label.padEnd(14)} ${String(s.n).padStart(6)} ${pct(s.wr).padStart(6)} ${r3(s.net).padStart(9)} ${r3(s.netPerT).padStart(8)} ${num(s.pf, 3).padStart(6)} ${num(s.maxDD, 1).padStart(7)}  | ${r3(s.net - sBase.net).padStart(8)} / ${num(s.pf - sBase.pf, 3).padStart(6)} / ${num(s.maxDD - sBase.maxDD, 1).padStart(7)} ${better ? "BETTER ON ALL THREE" : ""}`);
    (out.reSimulation as unknown[]).push({
      cell: cell.label, cfg: cell.cfg, stats: s,
      vsBaseline: { netR: s.net - sBase.net, pf: s.pf - sBase.pf, maxDD: s.maxDD - sBase.maxDD, betterOnAllThree: better },
      halves: { firstHalf: stats(res.filter((r) => r.entryTime < MID)), secondHalf: stats(res.filter((r) => r.entryTime >= MID)) },
    });
  }

  // Random-veto control, built the SAME way as the real arm: through the engine
  // with a veto, so freed slots refill. A null built from static deletion would
  // be an unfair comparison in the real arm's favour, because re-simulation
  // changes which trades follow the blocked one.
  const controlFor = (blockCount: number, resim: boolean) => {
    const targetRate = blockCount / Math.max(1, baseline.length);
    const want = Math.max(1, Math.round(baseline.length * targetRate));
    const arms: { net: number; pf: number; maxDD: number }[] = [];
    for (let a = 0; a < RANDOM_ARMS; a++) {
      const rnd = mulberry32(0x5eed + a * 7919);
      if (!resim) {
        const pick = new Set<Row>();
        let guard = 0;
        while (pick.size < want && guard++ < want * 20) pick.add(baseline[Math.floor(rnd() * baseline.length)]!);
        const bs = new Set(pick);
        const s = stats(baseline.filter((r) => !bs.has(r)));
        arms.push({ net: s.net, pf: Number.isFinite(s.pf) ? s.pf : 0, maxDD: s.maxDD });
        continue;
      }
      // Re-simulated null: veto a RANDOM SUBSET OF CANDIDATE SIGNALS, not of
      // taken trades, so the slot-refill dynamic matches a real gate.
      const keepProb = 1 - targetRate;
      const s = stats(runEngine((_pair, _side, sigTime) => rnd() > keepProb));
      arms.push({ net: s.net, pf: Number.isFinite(s.pf) ? s.pf : 0, maxDD: s.maxDD });
    }
    return { targetRate, arms };
  };
  const pctOf = (values: number[], v: number) => (values.filter((x) => x <= v).length / Math.max(1, values.length)) * 100;

  const controlRows: Record<string, unknown>[] = [];
  for (const [i, cell] of CELLS.entries()) {
    const blockCount = blockedBy(i).length;
    if (blockCount < 100) continue;
    const { targetRate, arms } = controlFor(blockCount, false);
    const nets = arms.map((a) => a.net).sort((a, b) => a - b);
    const pfs = arms.map((a) => a.pf).sort((a, b) => a - b);
    const dds = arms.map((a) => a.maxDD).sort((a, b) => a - b);
    const q = (arr: number[], p: number) => (arr.length ? arr[Math.min(arr.length - 1, Math.floor(p * arr.length))]! : NaN);
    const row: Record<string, unknown> = {
      matchedTo: cell.label, blockRate: Number(targetRate.toFixed(4)), arms: RANDOM_ARMS,
      net: { p05: q(nets, 0.05), median: q(nets, 0.5), p95: q(nets, 0.95), best: nets[nets.length - 1] },
      pf: { p05: q(pfs, 0.05), median: q(pfs, 0.5), p95: q(pfs, 0.95), best: pfs[pfs.length - 1] },
      maxDD: { p05: q(dds, 0.05), median: q(dds, 0.5), best: dds[dds.length - 1] },
    };
    const sim = (out.reSimulation as Array<{ cell: string; stats: Stats }>).find((r) => r.cell === cell.label);
    if (sim) {
      // The decisive read: where does the REAL arm sit inside a null built the
      // same way it was built? Above the 95th percentile is the only claim
      // worth making. The re-simulated null is the one that counts.
      const resim = controlFor(blockCount, true);
      const rNets = resim.arms.map((a) => a.net).sort((a, b) => a - b);
      const rPfs = resim.arms.map((a) => a.pf).sort((a, b) => a - b);
      const rDds = resim.arms.map((a) => a.maxDD).sort((a, b) => a - b);
      const rq = (arr: number[], p: number) => (arr.length ? arr[Math.min(arr.length - 1, Math.floor(p * arr.length))]! : NaN);
      row.resimulatedNull = {
        arms: RANDOM_ARMS,
        net: { p05: rq(rNets, 0.05), median: rq(rNets, 0.5), p95: rq(rNets, 0.95), best: rNets[rNets.length - 1] },
        pf: { p05: rq(rPfs, 0.05), median: rq(rPfs, 0.5), p95: rq(rPfs, 0.95), best: rPfs[rPfs.length - 1] },
        maxDD: { p05: rq(rDds, 0.05), median: rq(rDds, 0.5) },
      };
      row.realArm = {
        cell: cell.label, net: sim.stats.net, pf: sim.stats.pf, maxDD: sim.stats.maxDD,
        resimNetPercentile: Number(pctOf(rNets, sim.stats.net).toFixed(1)),
        resimPfPercentile: Number(pctOf(rPfs, sim.stats.pf).toFixed(1)),
        beatsResimNullP95: sim.stats.net > rq(rNets, 0.95) && sim.stats.pf > rq(rPfs, 0.95),
        staticNetPercentile: Number(pctOf(nets, sim.stats.net).toFixed(1)),
      };
    }
    controlRows.push(row);
  }
  out.randomControl = {
    armsPerCell: RANDOM_ARMS,
    note: "Random entry vetoes at each cell's own block rate. A real arm that is not above the 95th percentile of its own null is inside the range chance produces.",
    cells: controlRows,
  };
  console.log(`\n--- RANDOM-VETO CONTROL (${RANDOM_ARMS} arms/cell, block rate matched; RE-SIMULATED null for the arms that won) ---`);
  console.log("cell            block%   real net  resim p95  pctile |  real PF  resim p95  pctile | beats p95");
  for (const row of controlRows) {
    const c = row as { matchedTo: string; blockRate: number; net: { p95: number }; pf: { p95: number }; resimulatedNull?: { net: { p95: number }; pf: { p95: number } }; realArm?: { net: number; resimNetPercentile: number; pf: number; resimPfPercentile: number; beatsResimNullP95: boolean } };
    const r = c.realArm;
    if (!r || !c.resimulatedNull) {
      console.log(`${c.matchedTo.padEnd(14)} ${(c.blockRate * 100).toFixed(1).padStart(6)}   (static only)`);
      continue;
    }
    console.log(`${c.matchedTo.padEnd(14)} ${(c.blockRate * 100).toFixed(1).padStart(6)} ${num(r.net, 1).padStart(9)} ${num(c.resimulatedNull.net.p95, 1).padStart(10)} ${num(r.resimNetPercentile, 1).padStart(6)}% | ${num(r.pf, 3).padStart(7)} ${num(c.resimulatedNull.pf.p95, 3).padStart(10)} ${num(r.resimPfPercentile, 1).padStart(6)}% | ${r.beatsResimNullP95 ? "YES" : "no"}`);
  }

  writeFileSync(OUT, JSON.stringify(out, null, 2));
  console.log(`\nwrote ${OUT} . ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
