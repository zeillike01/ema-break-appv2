#!/usr/bin/env bun
/**
 * 15m EMA200 SUPPORT/RESISTANCE GATE — 3-MONTH BACKTEST  (`bun run lab:ema200`)
 *
 * THE RULE (one trader, 2026-09-25):
 *   "Don't take a LONG when price is below the 200EMA and it is acting as
 *    resistance. Long only if it is acting as support and below the price.
 *    Mirror in SHORT."
 *
 * ENGINE: src/lib/backtest.ts (`runBacktest`) — the audited kline engine the
 * 3-month H4-gate and 1H-rejection labs used: EMA50-break + HL/LH entries,
 * 4H EMA75 filter, confirmLag ON (no look-ahead), shipped R-lock exit
 * (1.5R/0.25/6R), COSTS charged. 1R = 1.5% price stop → r = pnl% / 75.
 *
 * WHAT IS BEING MEASURED. The strategy already has a *positional* higher-
 * timeframe filter (4H EMA75 above/below). The new rule is a positional filter
 * on the ENTRY timeframe (15m EMA200) plus a claim the 4H filter cannot express
 * — that the EMA "acted as support/resistance". So every number below is the
 * INCREMENTAL effect of the 15m EMA200 on top of the shipped 4H EMA75 gate,
 * never a standalone result.
 *
 * THE GATE. src/lib/ema200-structure.ts. Two claims, swept separately because
 * they are different filters:
 *   P position — price on the trade's side of the EMA (close > EMA for LONG)
 *   T role     — a candle wicked into the EMA zone and closed back off it
 *   S slope    — the EMA is rising for a LONG / falling for a SHORT
 *   X extension— refuse entries already stretched away from the EMA
 * Read at the signal candle's close (the earliest honest decision point), with
 * the EMA built by the engine's own calculateEMA. A null read (warm-up) ALLOWS.
 *
 * TWO READING CONVENTIONS, BOTH REPORTED:
 *   · static deletion — the gate priced as a filter over the baseline book.
 *     This is every previous deletion lab's convention and is directly
 *     comparable, but it does NOT let a freed slot fill with the next signal.
 *   · re-simulation — `entryVeto` re-runs the engine so blocked candidates free
 *     their slot for the next signal. This is the honest book-level number.
 *
 * MULTIPLICITY: k cells are swept, so a cell only counts if |t| clears
 * sqrt(2·ln k) — the same bar the arm-score lab applies.
 *
 * APPROXIMATION (honest note): no historical L1 order-book snapshots exist for
 * a 3-month window, so this measures the KLINE-derivable gate only. The L1
 * micro-fields that feed the live score are absent here; entry selection is
 * held constant between the baseline and the gated books.
 *
 * WINDOW: 2026-06-19 → 2026-09-19 (92 days), identical to lab:gate3m and
 * lab:1hrejection so the three gates are comparable.
 */

import { writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import type { Kline } from "./types";
import { getCachedKlines, type CachedKline } from "./kline-cache";
import { runBacktest, type BacktestConfig } from "./backtest";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import { COSTS } from "./costs";
import {
  ema200GateReadAt,
  ema200Series,
  type Ema200GateCfg,
  type Ema200Side,
  type Ema200Verdict,
} from "./ema200-structure";

const WINDOW_START = Date.parse("2026-06-19T00:00:00Z");
const WINDOW_END = Date.parse("2026-09-19T00:00:00Z");
const WINDOW_DAYS = 92;
const BAR_MS = 900_000;
const EMA_PERIOD = 200;
const WARMUP_15M_BARS = 300; // ≥ period + slope lookback, so the gate is warm from day 1
const WARMUP_4H_BARS = 300;
/** A pair must at least reach the window with a warm EMA (plus a day of bars). */
const LEAST_BARS = WARMUP_15M_BARS + 96;
const SL_PCT = 1.5;
const LEVERAGE = 50;
const R_POINTS = SL_PCT * LEVERAGE;
const SHIPPED_LOCK = { startR: 1.5, stepR: 0.25, maxR: 6 } as const;
const OUT = path.join(process.cwd(), "data", "lab", "ema200-gate-3month.json");

/** Identical to run-h4gate-3month-lab BASE so baselines are directly comparable. */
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

type Side = Ema200Side;
type Cell = {
  label: string;
  cfg: Ema200GateCfg;
  /** Restrict the cell to one side (diagnostic; asks which side does the work). */
  sideFilter?: Side;
};
const TOL = 0.35;
const pos = (over: Partial<Ema200GateCfg> = {}): Ema200GateCfg => ({
  period: EMA_PERIOD,
  slopeLookbackBars: 0,
  touchLookbackBars: 0,
  touchTolerancePct: TOL,
  maxTouchAgeBars: 3,
  maxExtensionPct: 0,
  ...over,
});

/**
 * The role arm is the under-specified half of the rule ("it is acting as
 * support") and it needs two readings, because they are different filters:
 *   tight — the EMA is being tested RIGHT NOW: a candle wicked within 0.35% of
 *           it and closed back off it in the last 3 candles.
 *   loose — the EMA was tested as support RECENTLY: within 1% of it, in the
 *           last 10 candles (≈2.5h on 15m).
 * A lookback WIDER than maxTouchAgeBars+1 is inert by construction — only
 * candles the age test can still accept matter — so the two arms differ in
 * age/tolerance, never in window size. That is why an earlier `lookback 10 /
 * age 1` cut reproduced the `lookback 20 / age 3` numbers exactly.
 */
const T_TIGHT = { touchLookbackBars: 20, touchTolerancePct: 0.35, maxTouchAgeBars: 3 };
const T_LOOSE = { touchLookbackBars: 30, touchTolerancePct: 1.0, maxTouchAgeBars: 10 };
const CELLS: Cell[] = [
  { label: "P", cfg: pos() },
  { label: "P+S", cfg: pos({ slopeLookbackBars: 20 }) },
  { label: "P+T(tight)", cfg: pos({ ...T_TIGHT }) },
  { label: "P+T(loose)", cfg: pos({ ...T_LOOSE }) },
  { label: "P+S+T(loose)", cfg: pos({ slopeLookbackBars: 20, ...T_LOOSE }) },
  { label: "P+S+T+X(loose)", cfg: pos({ slopeLookbackBars: 20, maxExtensionPct: 3, ...T_LOOSE }) },
  { label: "T(loose) longs", cfg: pos({ ...T_LOOSE }), sideFilter: "LONG" },
  { label: "T(loose) shorts", cfg: pos({ ...T_LOOSE }), sideFilter: "SHORT" },
];
const FDR_BAR = Math.sqrt(2 * Math.log(CELLS.length));

// ── Rows / stats ─────────────────────────────────────────────────────────────
type Row = {
  pair: string;
  side: Side;
  entryTime: number;
  exitTime: number;
  reason: string;
  r: number;
  day: number;
  sigTime: number;
};
type Stats = { n: number; wr: number; net: number; netPerT: number; maxDDr: number; pf: number };
type PairData = { k15: Kline[]; k4h: Kline[]; ema: number[] };

function stats(rows: Row[]): Stats {
  const n = rows.length;
  if (!n) return { n: 0, wr: NaN, net: 0, netPerT: NaN, maxDDr: 0, pf: NaN };
  let cum = 0, peak = 0, maxDDr = 0, gp = 0, gl = 0, wins = 0, net = 0;
  for (const t of [...rows].sort((a, b) => a.exitTime - b.exitTime)) {
    net += t.r;
    cum += t.r;
    if (cum > peak) peak = cum;
    if (peak - cum > maxDDr) maxDDr = peak - cum;
    if (t.r > 0) { wins++; gp += t.r; } else if (t.r < 0) gl -= t.r;
  }
  return { n, wr: (wins / n) * 100, net, netPerT: net / n, maxDDr, pf: gl > 0 ? gp / gl : gp > 0 ? Infinity : NaN };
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

// ── Formatting ───────────────────────────────────────────────────────────────
const r3 = (v: number) => (Number.isFinite(v) ? `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(3)}` : "  —  ");
const num = (v: number, d = 2) => (Number.isFinite(v) ? v.toFixed(d) : "—");
const pct = (v: number, d = 1) => (Number.isFinite(v) ? `${v.toFixed(d)}%` : "—");
const line = (label: string, s: Stats) =>
  `${label.padEnd(22)} ${String(s.n).padStart(6)} ${pct(s.wr).padStart(7)} ${r3(s.net).padStart(10)} ${r3(s.netPerT).padStart(8)} ${num(s.pf, 3).padStart(6)} ${num(s.maxDDr, 1).padStart(8)}`;

function toK(bars: CachedKline[]): Kline[] {
  return bars.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true }) as Kline);
}

async function main(): Promise<void> {
  const t0 = Date.now();
  console.log("═══ 15m EMA200 SUPPORT/RESISTANCE GATE · 3 MONTHS · 2026-06-19 → 2026-09-19 ═══");
  console.log(`engine : backtest.ts (audited) · EMA50 break + HL/LH · 4H EMA75 · confirmLag ON`);
  console.log(`exit   : shipped R-lock 1.5R/0.25/6 · SL 1.5% · costs ${COSTS.takerFeePct}/${COSTS.makerFeePct}/${COSTS.entrySlipPct}/${COSTS.exitSlipPct} bp-model`);
  console.log(`gate   : 15m EMA200 · position on the trade's side · touch-and-hold in the EMA zone (tol ${TOL}%)`);
  console.log(`read at: signal candle close · null warm-up read ALLOWS · test bar |t| ≥ ${num(FDR_BAR)} (k=${CELLS.length} cells)\n`);

  // ── Load ───────────────────────────────────────────────────────────────────
  const since15 = WINDOW_START - WARMUP_15M_BARS * BAR_MS;
  const since4h = WINDOW_START - WARMUP_4H_BARS * 4 * 3_600_000;
  const data = new Map<string, PairData>();
  let skipped = 0;
  for (const pair of SEP11_25_SNAPSHOT) {
    try {
      const [b15, b4h] = await Promise.all([
        getCachedKlines(pair, "15m", { startMs: since15, endMs: WINDOW_END, localOnly: true }),
        getCachedKlines(pair, "4h", { startMs: since4h, endMs: WINDOW_END, localOnly: true }),
      ]);
      const k15 = toK(b15);
      const k4h = toK(b4h);
      // Need the window's worth of history PLUS enough 15m bars for EMA200 warm-up.
      if (k15.length < LEAST_BARS || k4h.length < 90) { skipped++; continue; }
      const ema = ema200Series(k15, EMA_PERIOD);
      if (!Number.isFinite(ema[WARMUP_15M_BARS - 1]!)) { skipped++; continue; }
      data.set(pair, { k15, k4h, ema });
    } catch { skipped++; }
  }
  const bars = [...data.values()].reduce((a, d) => a + d.k15.length, 0);
  console.log(`loaded ${data.size}/${SEP11_25_SNAPSHOT.length} pairs (${skipped} skipped) · ${bars.toLocaleString()} 15m bars · ${((Date.now() - t0) / 1000).toFixed(1)}s\n`);

  // ── Engine passes ──────────────────────────────────────────────────────────
  /** One engine pass over the universe, with an optional veto, keeping window trades. */
  const runEngine = (veto?: (pair: string, side: Side, sigTime: number) => boolean): Row[] => {
    const rows: Row[] = [];
    for (const [pair, d] of data) {
      const res = runBacktest(d.k15, d.k4h, veto ? { ...BASE, entryVeto: (c) => veto(pair, c.side, c.signalTime) } : BASE);
      for (const t of res.trades) {
        if (t.entryTime < WINDOW_START || t.entryTime >= WINDOW_END) continue;
        rows.push({
          pair,
          side: t.entrySignal.type as Side,
          entryTime: t.entryTime,
          exitTime: t.exitTime ?? t.entryTime,
          reason: t.reason ?? "?",
          r: (t.pnlPercent ?? 0) / R_POINTS,
          day: Math.floor(t.entryTime / 86_400_000),
          sigTime: t.entrySignal?.time ?? Math.floor(t.entryTime / BAR_MS) * BAR_MS,
        });
      }
    }
    return rows.sort((a, b) => a.entryTime - b.entryTime);
  };

  const baseline = runEngine();
  const sBase = stats(baseline);
  console.log(`baseline (gate off): ${line("BASELINE", sBase)}   · ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  console.log(`(cross-check: lab:gate3m uses this identical BASE and window — the baseline row must match it exactly)\n`);

  // ── Gate reads, computed once per trade ────────────────────────────────────
  // at = signal candle closeTime = the first moment the decision is knowable.
  const reads = new Map<Row, { verdict: Ema200Verdict; touchAgo: number | null; distPct: number; slopePct: number }[]>();
  for (const row of baseline) {
    const d = data.get(row.pair)!;
    const perCell = CELLS.map((cell) =>
      ema200GateReadAt(d.k15, row.sigTime + BAR_MS, row.side, cell.cfg, d.ema),
    );
    reads.set(row, perCell.map((r) => ({
      verdict: r?.verdict ?? "allowed",
      touchAgo: r?.touchAgoBars ?? null,
      distPct: r?.distPct ?? NaN,
      slopePct: r?.slopePct ?? NaN,
    })));
  }
  console.log(`gate reads computed for ${reads.size} baseline entries · ${((Date.now() - t0) / 1000).toFixed(1)}s\n`);

  /** Static deletion: which baseline entries the cell would block. */
  const blockedBy = (cell: Cell): Row[] =>
    baseline.filter((row) => {
      if (cell.sideFilter && row.side !== cell.sideFilter) return false;
      const i = CELLS.indexOf(cell);
      return reads.get(row)![i]!.verdict !== "allowed";
    });

  // ── The money table: is the blocked population actually a loser? ───────────
  console.log("── STATIC DELETION · blocked population priced against the kept one ──");
  console.log("cell                 nBlk   WR    net R    R/t   | kept R/t   kept DD │ blocked−kept R/t (paired-day t)");
  const cellOut: Record<string, unknown>[] = [];
  for (const cell of CELLS) {
    const blocked = blockedBy(cell);
    const blockedSet = new Set(blocked);
    const kept = baseline.filter((t) => !blockedSet.has(t));
    const sB = stats(blocked), sK = stats(kept);
    const pd = pairedDayDiff(blocked, kept);
    const clears = Math.abs(pd.t) >= FDR_BAR;
    console.log(
      `${cell.label.padEnd(18)} ${String(sB.n).padStart(5)} ${pct(sB.wr).padStart(6)} ${r3(sB.net).padStart(9)} ${r3(sB.netPerT).padStart(7)} │ ${r3(sK.netPerT).padStart(8)} ${num(sK.maxDDr, 1).padStart(7)} │ ${r3(pd.diff).padStart(8)} (t ${num(pd.t, 2)}, ${pd.days}d) ${clears ? "CLEARS" : ""}`,
    );
    cellOut.push({
      label: cell.label,
      cfg: cell.cfg,
      sideFilter: cell.sideFilter ?? null,
      blocked: { ...sB, longs: blocked.filter((r) => r.side === "LONG").length, shorts: blocked.filter((r) => r.side === "SHORT").length },
      kept: sK,
      blockedVsKept: pd,
      clearsFdrBar: clears,
      verdicts: blocked.reduce<Record<string, number>>((acc, row) => {
        const v = reads.get(row)![CELLS.indexOf(cell)]!.verdict;
        acc[v] = (acc[v] ?? 0) + 1;
        return acc;
      }, {}),
    });
  }

  // ── Per-side pricing: does the gate do its work on the live (long) side? ───
  console.log("\n── PER-SIDE · the same gate priced on each side alone ──");
  console.log("cell                 LONG nBlk / R/t    SHORT nBlk / R/t");
  for (const cell of CELLS.filter((c) => !c.sideFilter)) {
    const blocked = blockedBy(cell);
    const L = blocked.filter((r) => r.side === "LONG");
    const S = blocked.filter((r) => r.side === "SHORT");
    console.log(
      `${cell.label.padEnd(18)} ${String(L.length).padStart(5)} / ${r3(stats(L).netPerT).padStart(7)}    ${String(S.length).padStart(5)} / ${r3(stats(S).netPerT).padStart(7)}`,
    );
  }

  // ── The live book's shape: the long half, priced on its own ────────────────
  // The live book has run 115 rows and ZERO shorts, so the long half is the
  // only book this gate could actually have gated. A gate that helps the short
  // half is not a gate for this account yet.
  const baseLongs = baseline.filter((r) => r.side === "LONG");
  console.log("\n── LONG HALF ONLY (the live book's shape) ──");
  console.log("cell                nLong  WR%      net R    R/t    maxDD(R)");
  console.log(line("BASELINE longs", stats(baseLongs)));
  for (const cell of CELLS) {
    const blockedLongs = new Set(blockedBy(cell).filter((r) => r.side === "LONG"));
    const keptLongs = baseLongs.filter((r) => !blockedLongs.has(r));
    if (keptLongs.length === baseLongs.length) continue; // cell does not touch longs
    console.log(line(cell.label, stats(keptLongs)));
  }

  // ── Why: is the blocked cohort just "the entries that ran away from the EMA"? ─
  // `idx` reads at entry are arm-free, so bucket 0's distPct is the same for
  // every cell: how far (signed, %) the entry sat from the 15m EMA200. If R/t
  // rises with distance on the long half, the touch arm is not a structure
  // filter — it is a momentum/mean-reversion switch wearing structure clothes.
  console.log("\n── LONG HALF by distance from the 15m EMA200 at entry ──");
  // The entry distribution is the whole story of why the role arm behaves the
  // way it does: if the book only ever enters far from the EMA200, then "the
  // EMA200 acted as support at this entry" is a statement about a different
  // (deep-pullback) tape than the one the shipped rules trade.
  const distOf = (row: Row) => reads.get(row)![0]!.distPct;
  const barDist: number[] = [];
  for (const d of data.values()) {
    for (let i = 0; i < d.k15.length; i++) {
      const b = d.k15[i]!;
      if (b.openTime < WINDOW_START || !Number.isFinite(d.ema[i]!)) continue;
      barDist.push((Math.abs(b.close - d.ema[i]!) / d.ema[i]!) * 100);
    }
  }
  const entryDist = baseLongs.map((r) => Math.abs(distOf(r))); // distPct is ALREADY in %
  const pctile = (arr: number[], p: number) => [...arr].sort((a, b) => a - b)[Math.floor(arr.length * p)]!;
  console.log(`all 15m bars   n=${barDist.length.toLocaleString()}  p50 ${num(pctile(barDist, 0.5))}%  p90 ${num(pctile(barDist, 0.9))}%  p99 ${num(pctile(barDist, 0.99))}%  · share >8%: ${pct(barDist.filter((x) => x > 8).length / barDist.length * 100)}`);
  console.log(`traded LONGS   n=${entryDist.length}  p50 ${num(pctile(entryDist, 0.5))}%  p90 ${num(pctile(entryDist, 0.9))}%  p99 ${num(pctile(entryDist, 0.99))}%  · share >8%: ${pct(entryDist.filter((x) => x > 8).length / entryDist.length * 100)}`);
  console.log("|close−EMA200|/EMA   nLong     WR%      net R     R/t");
  const BUCKETS = [0.5, 1, 2, 4, 8] as const;
  for (let i = 0; i <= BUCKETS.length; i++) {
    const lo = i === 0 ? -Infinity : BUCKETS[i - 1]!;
    const hi = i === BUCKETS.length ? Infinity : BUCKETS[i]!;
    const inBucket = baseLongs.filter((r) => { const d = Math.abs(distOf(r)); return d >= lo && d < hi; });
    const label = i === BUCKETS.length ? `≥${BUCKETS[BUCKETS.length - 1]}%` : i === 0 ? `<${BUCKETS[0]}%` : `${lo}–${hi}%`;
    console.log(line(label, stats(inBucket)));
  }

  // ── Honest book: re-simulate with the veto so freed slots refill ───────────
  // Δ net R is split into its two causes, because only one of them is gate
  // skill: the DELETED cohort's own P&L, and whatever the freed slot refilled
  // with. The refill is a path-dependent lottery (the next signal in that pair)
  // and must never be read as the gate being good.
  console.log("\n── RE-SIMULATED BOOK · blocked candidates free their slot for the next signal ──");
  console.log("arm                        n     WR      net R   net/t     PF   maxDD(R)   Δ net R  = deleted + refill");
  const reArms = ["P", "P+T(loose)", "P+S+T+X(loose)"];
  const reOut: Record<string, unknown>[] = [];
  for (const label of reArms) {
    const cell = CELLS.find((c) => c.label === label)!;
    const vetoed = runEngine((pair, side, sigTime) => {
      if (cell.sideFilter && side !== cell.sideFilter) return false;
      const d = data.get(pair)!;
      const read = ema200GateReadAt(d.k15, sigTime + BAR_MS, side, cell.cfg, d.ema);
      return read ? !read.allow : false; // null warm-up read → allow
    });
    const s = stats(vetoed);
    const deletedNet = stats(blockedBy(cell)).net;
    const total = s.net - sBase.net;
    const refill = total - deletedNet;
    console.log(`${line(label, s)}   ${r3(total).padStart(9)}  ${r3(deletedNet).padStart(9)} ${r3(refill).padStart(9)}`);
    reOut.push({ label, stats: s, deltaNetR: total, deletedCohortNetR: deletedNet, refillNetR: refill, deltaNetPerT: s.netPerT - sBase.netPerT });
  }
  console.log(`${line("BASELINE", sBase)}   ${r3(0).padStart(9)}`);

  // ── Matched-random-deletion control ────────────────────────────────────────
  const headline = CELLS.find((c) => c.label === "P+T(loose)")!;
  const nDel = blockedBy(headline).length;
  const keptRows = baseline.filter((t) => !new Set(blockedBy(headline)).has(t));
  const keptNet = stats(keptRows).net;
  const keptDD = stats(keptRows).maxDDr;
  const keptRt = stats(keptRows).netPerT;
  const draws = 500;
  const rng = mulberry32(0x6d2b1f);
  let netBetter = 0, ddBetter = 0, rtBetter = 0;
  for (let d = 0; d < draws; d++) {
    const idx = new Set<number>();
    while (idx.size < nDel) idx.add(Math.floor(rng() * baseline.length));
    const kept: Row[] = [];
    for (let i = 0; i < baseline.length; i++) if (!idx.has(i)) kept.push(baseline[i]!);
    const s = stats(kept);
    if (s.net >= keptNet) netBetter++;
    if (s.maxDDr <= keptDD) ddBetter++;
    if (s.netPerT >= keptRt) rtBetter++;
  }
  console.log(`\nmatched-random-deletion control (delete ${nDel} at random, ${draws} draws) · arm = ${headline.label}:`);
  console.log(`  kept netR ${num(keptNet, 1)}: random deletion beats it ${pct((netBetter / draws) * 100)} of the time`);
  console.log(`  kept R/t  ${r3(keptRt)}: random deletion beats it ${pct((rtBetter / draws) * 100)} of the time`);
  console.log(`  kept maxDD ${num(keptDD, 1)}R: random deletion lands ≤ this ${pct((ddBetter / draws) * 100)} of the time — a HIGH number means the DD cut is just "fewer trades", not gate skill`);

  // ── Monthly stability ──────────────────────────────────────────────────────
  const MONTHS = ["01", "02", "03", "04", "05", "06", "07", "08", "09", "10", "11", "12"];
  const monthOf = (ms: number) => { const d = new Date(ms); return `${d.getUTCFullYear()}-${MONTHS[d.getUTCMonth()]}`; };
  console.log(`\n── MONTHLY (entry month) · baseline vs static ${headline.label} ──`);
  console.log("month     n(B/A)    net/t base   net/t gated     Δ net/t");
  const pPlusT = keptRows;
  for (const m of [...new Set(baseline.map((t) => monthOf(t.entryTime)))].sort()) {
    const b = baseline.filter((t) => monthOf(t.entryTime) === m);
    const a = pPlusT.filter((t) => monthOf(t.entryTime) === m);
    const sb = stats(b), sa = stats(a);
    console.log(`${m}  ${String(sb.n).padStart(4)}/${String(sa.n).padStart(4)}   ${r3(sb.netPerT).padStart(9)}   ${r3(sa.netPerT).padStart(9)}   ${r3(sa.netPerT - sb.netPerT).padStart(9)}`);
  }

  // ── Persist ────────────────────────────────────────────────────────────────
  const payload = {
    window: { start: new Date(WINDOW_START).toISOString(), end: new Date(WINDOW_END).toISOString(), days: WINDOW_DAYS },
    pairs: data.size,
    skipped,
    gateReadAt: "signal candle close",
    fdrBar: FDR_BAR,
    baseline: sBase,
    cells: cellOut,
    reSimulated: reOut,
    randomControl: { arm: headline.label, nDeleted: nDel, draws, netBeatPct: (netBetter / draws) * 100, ddMatchPct: (ddBetter / draws) * 100, rtBeatPct: (rtBetter / draws) * 100 },
  };
  mkdirSync(path.dirname(OUT), { recursive: true });
  writeFileSync(OUT, JSON.stringify(payload, null, 2));
  console.log(`\nwrote ${path.relative(process.cwd(), OUT)} · total ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}

main().catch((e) => { console.error(e); process.exit(1); });
