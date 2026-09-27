#!/usr/bin/env bun
/**
 * D1 EXTENSION VETO LAB (2026-09-27) — "don't buy when price has already run
 * too far above its daily average."
 *
 * THE RULE UNDER TEST
 *   ext(D) = (last CLOSED 1D close − EMA20(1D)) / ATR14(1D)   [units: normal
 *   daily moves]. Family A blocks a side when ext > k (LONG) / ext < −k
 *   (SHORT). Family B blocks only when that has been true for >= n
 *   CONSECUTIVE daily closes — it targets LATE extension (day 3+) and spares
 *   the breakout day itself.
 *
 * WHY (the two live cases that motivated it)
 *   INJ 1D 2026-09-27: close 7.805, EMA20 6.992, ATR14 0.649 → ext = +1.25.
 *   AVAX 1D 2026-09-27: close 10.950, EMA20 9.442, ATR14 0.686 → ext = +2.20.
 *   Both were mid-drift longs entered below a fading high; both would have
 *   been refused by a blunt k in the 1.0–2.0 band. The honest counter-argument
 *   is also in those charts: AVAX's +23% blast bar (09-19) already closed
 *   ~4.7 ATR above its EMA20, so a blunt veto deletes the single best entry of
 *   that move. That is precisely what Family B is for, and why this is a test
 *   and not an install.
 *
 * ENGINE / HARNESS — byte-identical to src/lib/run-rlock-max-audit.ts (25
 * era-frozen pairs, 2026-03-20 → 2026-09-19, EMA50 break + HL/LH, 4H EMA75,
 * confirmLag ON, shipped R-lock 1.5R/0.25R/8R, all costs charged, 1R = 1.5%,
 * r = leveraged pnl% / 75). Baseline must reproduce the audit's 8R arm
 * exactly (+84.9R / 3212 trades) — it is printed as the fidelity check.
 *
 * WHY THIS ENGINE'S `entryVeto` AND NOT A STATIC DELETION
 *   runBacktest's confirmed-entry path evaluates vol-gate → rsi-gate →
 *   `entryVeto` → cooldown → enter, and a veto `continue`s past the signal
 *   (it is not resurrected later). So blocking an entry lets the engine take
 *   the NEXT signal on that pair sooner — the book is genuinely re-simulated
 *   with freed slots, which is the failure mode the earlier gate labs had to
 *   caveat ("kept" stats were an upper bound). Here they are not: the veto is
 *   part of the simulation. The paired-day t on (vetoed − baseline) is still
 *   the promotion bar, same as every deletion lab in the tree.
 *
 * CAUSALITY
 *   The veto reads the newest daily bar with closeTime <= the SIGNAL bar's
 *   closeTime, so the bar forming at entry is never used. The engine's own
 *   confirm-lag (5 bars) means the entry fills up to 75 min after that read —
 *   i.e. the read is never later than a real decision could have had it. No
 *   look-ahead. A trade whose signal predates the daily warm-up (EMA20 + ATR14)
 *   is FAIL-OPEN: no reading, no block, counted in `noRead`.
 *
 * DATA
 *   15m/4h come from the local cache (localOnly — the frozen-era datasets).
 *   1D is fetched from MEXC per pair (400 bars, paged). Fetch only; no cache
 *   file is written.
 *
 * Usage: bun run src/lib/run-d1-extension-veto-lab.ts [arm ...]
 *        (no args = every arm; ids: base k1 k1.25 k1.5d3 k1.5L ...)
 */

import type { Kline } from "./types";
import { getCachedKlines, type CachedKline } from "./kline-cache";
import { runBacktest, atrPctSeries, type BacktestConfig } from "./backtest";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import { ema } from "./layer2-signal";
import { fetchKlines } from "./mexc/mexcFetchers";
import { writeFileSync } from "node:fs";

// ── Window / bracket (byte-identical to run-rlock-max-audit.ts) ─────────────
const WINDOW_START = Date.parse("2026-03-20T00:00:00Z");
const WINDOW_END = Date.parse("2026-09-20T00:00:00Z");
const BAR_MS = 900_000;
const WARMUP_15M_BARS = 300;
const WARMUP_4H_BARS = 300;
const SL_PCT = 1.5;
const RISK_FRACTION = 0.01;
const R_POINTS = SL_PCT * 50; // SL% × LEVERAGE — same R normalisation
const SHIPPED_MAX_R = 8;

const BASE: Partial<BacktestConfig> = {
  pivotLookback: 5,
  stopLossPercent: SL_PCT,
  takeProfitPercent: SL_PCT * 2,
  filterType: "ema",
  ema15m: 50,
  leverage: 50,
  startingCapital: 300,
  riskPct: RISK_FRACTION,
  tpMode: "rlock",
  lockStartR: 1.5,
  lockStepR: 0.25,
  maxTargetR: SHIPPED_MAX_R,
};

// ── The daily extension read ────────────────────────────────────────────────
type DailyExt = {
  /** openTime ms per bar, oldest→newest. */
  times: number[];
  /** closeTime ms per bar (times[i] + 86_400_000). */
  closeTimes: number[];
  close: number[];
  ema20: number[];
  /** (close − EMA20) / ATR14, in normal daily moves. NaN when not warmed up. */
  ext: number[];
};

function buildDailyExt(bars: Kline[]): DailyExt {
  const close = bars.map((b) => b.close);
  const ema20 = ema(close, 20);
  // Same Wilder ATR series the engine's volatility gate reads, converted from
  // %-of-close to absolute — one construction, no second implementation.
  const atrPct = atrPctSeries(bars);
  const ext = close.map((c, i) => {
    const a = atrPct[i];
    if (!Number.isFinite(a) || a <= 0 || !Number.isFinite(ema20[i]!) || c <= 0) return NaN;
    return (c - ema20[i]!) / ((a / 100) * c);
  });
  return {
    times: bars.map((b) => b.openTime),
    closeTimes: bars.map((b) => b.closeTime),
    close,
    ema20,
    ext,
  };
}

/** Newest daily index whose bar CLOSED at or before `t`. -1 when none. */
function lastClosedIdx(d: DailyExt, t: number): number {
  for (let i = d.closeTimes.length - 1; i >= 0; i--) if (d.closeTimes[i]! <= t) return i;
  return -1;
}

// ── Arms ────────────────────────────────────────────────────────────────────
type Arm = {
  id: string;
  label: string;
  family: "A" | "B" | "A-long";
  /** ext threshold, in normal daily moves. */
  k: number;
  /** consecutive daily closes required (>1 = Family B). */
  n: number;
  /** restrict the veto to longs (the short book is ~27 rows). */
  longOnly: boolean;
};

const arms: Arm[] = [
  { id: "base", label: "BASELINE (no veto)", family: "A", k: Infinity, n: 1, longOnly: false },
  ...[0.75, 1.0, 1.25, 1.5, 2.0, 2.5, 3.0].map<Arm>((k) => ({
    id: `k${k}`,
    label: `A  ext > ${k.toFixed(2)} both sides`,
    family: "A",
    k,
    n: 1,
    longOnly: false,
  })),
  ...([[1.0, 2], [1.0, 3], [1.25, 2], [1.25, 3], [1.5, 2], [1.5, 3], [2.0, 3]] as const).map<Arm>(
    ([k, n]) => ({
      id: `k${k}d${n}`,
      label: `B  ext > ${k.toFixed(2)} for ${n} straight days`,
      family: "B",
      k,
      n,
      longOnly: false,
    }),
  ),
  ...([[[1.25, 1]], [[1.5, 1]], [[1.5, 3]], [[2.0, 3]]] as const).flat().map<Arm>(([k, n]) => ({
    id: `k${k}d${n}L`,
    label: `L  LONG-only ext > ${k.toFixed(2)}${n > 1 ? ` for ${n} straight days` : ""}`,
    family: "A-long",
    k,
    n,
    longOnly: true,
  })),
];
const armById = new Map(arms.map((a) => [a.id, a]));

// ── Row / stats ─────────────────────────────────────────────────────────────
type Row = {
  pair: string;
  side: "LONG" | "SHORT";
  reason: string;
  r: number;
  day: number;
  entryTime: number;
  exitTime: number;
  /** ext at the signal bar, NaN when no daily reading existed. */
  ext: number;
};

type Stats = { n: number; wr: number; net: number; netPerT: number; pf: number; maxDDr: number; bestR: number };

function stats(rows: Row[]): Stats {
  const n = rows.length;
  if (!n) return { n: 0, wr: NaN, net: 0, netPerT: NaN, pf: NaN, maxDDr: 0, bestR: NaN };
  const chrono = [...rows].sort((a, b) => a.exitTime - b.exitTime);
  let cum = 0, peak = 0, maxDDr = 0;
  for (const t of chrono) {
    cum += t.r;
    if (cum > peak) peak = cum;
    if (peak - cum > maxDDr) maxDDr = peak - cum;
  }
  const net = rows.reduce((s, t) => s + t.r, 0);
  const wins = rows.filter((t) => t.r > 0);
  const gp = wins.reduce((s, t) => s + t.r, 0);
  const gl = Math.abs(rows.filter((t) => t.r <= 0).reduce((s, t) => s + t.r, 0));
  return {
    n,
    wr: (wins.length / n) * 100,
    net,
    netPerT: net / n,
    pf: gl > 0 ? gp / gl : NaN,
    maxDDr,
    bestR: Math.max(...rows.map((t) => t.r)),
  };
}

function pairedDayDiff(a: Row[], b: Row[]): { days: number; diff: number; t: number; aDays: number } {
  const A = new Map<number, { sum: number; n: number }>();
  const B = new Map<number, { sum: number; n: number }>();
  for (const t of a) { const x = A.get(t.day) ?? { sum: 0, n: 0 }; x.sum += t.r; x.n++; A.set(t.day, x); }
  for (const t of b) { const x = B.get(t.day) ?? { sum: 0, n: 0 }; x.sum += t.r; x.n++; B.set(t.day, x); }
  const diffs: number[] = [];
  let aDays = 0;
  for (const d of [...new Set([...A.keys(), ...B.keys()])].sort((x, y) => x - y)) {
    const x = A.get(d), y = B.get(d);
    if (!x || !y || !x.n || !y.n) continue;
    diffs.push(x.sum / x.n - y.sum / y.n);
    if (x.sum / x.n > y.sum / y.n) aDays++;
  }
  const D = diffs.length;
  if (!D) return { days: 0, diff: NaN, t: 0, aDays: 0 };
  const mu = diffs.reduce((s, v) => s + v, 0) / D;
  const sd = Math.sqrt(diffs.reduce((s, v) => s + (v - mu) ** 2, 0) / (D > 1 ? D - 1 : 1));
  return { days: D, diff: mu, t: sd > 0 ? mu / (sd / Math.sqrt(D)) : 0, aDays };
}

/**
 * Paired-day NET R difference and its t. This is the money statistic, and a
 * veto needs it: `pairedDayDiff` above compares mean R PER TRADE per day, which
 * is nearly blind to a rule whose whole effect is that fewer trades happen — a
 * veto can lift mean-R-per-trade while halving the book's net. Here every day
 * either book traded contributes its summed R (0 for a book that sat out), so
 * the difference answers "did the book make more money per trading day".
 */
function pairedDayNetDiff(a: Row[], b: Row[]): { days: number; diff: number; t: number } {
  const A = new Map<number, number>();
  const B = new Map<number, number>();
  for (const t of a) A.set(t.day, (A.get(t.day) ?? 0) + t.r);
  for (const t of b) B.set(t.day, (B.get(t.day) ?? 0) + t.r);
  const days = [...new Set([...A.keys(), ...B.keys()])].sort((x, y) => x - y);
  const diffs = days.map((d) => (A.get(d) ?? 0) - (B.get(d) ?? 0));
  const D = diffs.length;
  if (!D) return { days: 0, diff: NaN, t: 0 };
  const mu = diffs.reduce((s, v) => s + v, 0) / D;
  const sd = Math.sqrt(diffs.reduce((s, v) => s + (v - mu) ** 2, 0) / (D > 1 ? D - 1 : 1));
  return { days: D, diff: mu, t: sd > 0 ? mu / (sd / Math.sqrt(D)) : 0 };
}

const r3 = (v: number) => (Number.isFinite(v) ? `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(3)}` : "  —  ");
const num = (v: number, d = 2) => (Number.isFinite(v) ? v.toFixed(d) : "—");

function toK(bars: CachedKline[]): Kline[] {
  return bars.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true }) as Kline);
}

// ── Main ────────────────────────────────────────────────────────────────────
async function main(): Promise<void> {
  const t0 = Date.now();
  const wanted = process.argv.slice(2).filter((a) => !a.startsWith("-"));
  const runArms = wanted.length ? wanted.map((id) => {
    const a = armById.get(id);
    if (!a) throw new Error(`unknown arm "${id}" — have: ${arms.map((x) => x.id).join(" ")}`);
    return a;
  }) : arms;

  console.log("═══ D1 EXTENSION VETO LAB · 2026-03-20 → 2026-09-19 · 25 era-frozen pairs ═══");
  console.log("rule : block LONG when (1D close − EMA20) / ATR14 > k   [k in normal daily moves]");
  console.log("       Family B: block only after `n` CONSECUTIVE daily closes agree");
  console.log(`exit : shipped R-lock 1.5R/0.25R/${SHIPPED_MAX_R}R · SL ${SL_PCT}% · all costs charged · 1R = ${SL_PCT}%\n`);

  // ── Load 15m/4h (local era cache) + 1D (fresh fetch) ──────────────────────
  const since15 = WINDOW_START - WARMUP_15M_BARS * BAR_MS;
  const since4h = WINDOW_START - WARMUP_4H_BARS * 4 * 3_600_000;
  const data = new Map<string, { k15: Kline[]; k4h: Kline[] }>();
  const daily = new Map<string, DailyExt>();
  let noDaily = 0;
  for (const pair of SEP11_25_SNAPSHOT) {
    try {
      const [b15, b4h] = await Promise.all([
        getCachedKlines(pair, "15m", { startMs: since15, endMs: WINDOW_END, localOnly: true }),
        getCachedKlines(pair, "4h", { startMs: since4h, endMs: WINDOW_END, localOnly: true }),
      ]);
      const k15 = toK(b15), k4h = toK(b4h);
      if (k15.length < 200 || k4h.length < 90) continue;
      data.set(pair, { k15, k4h });
    } catch { continue; }
    try {
      // 400 daily bars back from now: ample warm-up (EMA20 + ATR14) for a
      // window that starts 2026-03-20, and the veto only ever reads bars
      // whose closeTime <= the signal bar's.
      const d1 = await fetchKlines(pair, "1d", 400);
      if (d1.length >= 60) daily.set(pair, buildDailyExt(d1));
      else noDaily++;
    } catch { noDaily++; }
  }
  console.log(`loaded ${data.size}/${SEP11_25_SNAPSHOT.length} pairs (15m+4h) · 1D for ${daily.size} (${noDaily} missing) · ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  // Warm-up sanity: the daily read must be live before the window opens.
  {
    const sample = daily.get(SEP11_25_SNAPSHOT[0]!);
    if (sample) {
      const firstWindowIdx = lastClosedIdx(sample, WINDOW_START);
      console.log(`daily warm-up @ window start: ${SEP11_25_SNAPSHOT[0]} ext = ${num(sample.ext[firstWindowIdx] ?? NaN, 3)} (idx ${firstWindowIdx}/${sample.ext.length})`);
    }
  }
  console.log();

  // ── One engine pass per arm ───────────────────────────────────────────────
  const vetoCounts = new Map<string, { fired: number; noRead: number }>();
  const books = new Map<string, Row[]>();

  for (const arm of runArms) {
    const counter = { fired: 0, noRead: 0 };
    vetoCounts.set(arm.id, counter);
    const rows: Row[] = [];
    for (const [pair, { k15, k4h }] of data) {
      const d = daily.get(pair);
      const veto = arm.k === Infinity ? undefined : (ctx: { side: "LONG" | "SHORT"; signalIndex: number; signalTime: number }): boolean => {
        if (arm.longOnly && ctx.side !== "LONG") return false;
        if (!d) { counter.noRead++; return false; }
        const i = lastClosedIdx(d, ctx.signalTime);
        if (i < 0) { counter.noRead++; return false; }
        const test = (e: number) => (ctx.side === "LONG" ? e > arm.k : e < -arm.k);
        const here = d.ext[i]!;
        if (!Number.isFinite(here)) { counter.noRead++; return false; }
        if (!test(here)) return false;
        for (let q = 1; q < arm.n; q++) {
          const e = d.ext[i - q];
          if (e === undefined || !Number.isFinite(e) || !test(e)) return false;
        }
        counter.fired++;
        return true;
      };
      const res = runBacktest(k15, k4h, veto ? { ...BASE, entryVeto: veto } : BASE);
      for (const t of res.trades) {
        if (t.entryTime < WINDOW_START || t.entryTime >= WINDOW_END) continue;
        const sigTime = t.entrySignal?.time ?? Math.floor(t.entryTime / BAR_MS) * BAR_MS;
        const idx = d ? lastClosedIdx(d, sigTime) : -1;
        rows.push({
          pair,
          side: t.entrySignal.type,
          reason: t.reason ?? "?",
          r: (t.pnlPercent ?? 0) / R_POINTS,
          day: Math.floor(t.entryTime / 86_400_000),
          entryTime: t.entryTime,
          exitTime: t.exitTime ?? t.entryTime,
          ext: d && idx >= 0 ? (d.ext[idx] ?? NaN) : NaN,
        });
      }
    }
    books.set(arm.id, rows);
    console.log(`ran ${arm.id.padEnd(9)} ${arm.label.padEnd(42)} n=${String(rows.length).padStart(5)} · vetoed ${String(counter.fired).padStart(5)} signal(s) · no-read ${counter.noRead} · ${((Date.now() - t0) / 1000).toFixed(0)}s`);
  }

  const base = books.get("base");
  if (!base) {
    console.log("\n(no baseline in this chunk — pass `base` to get the paired-day deltas)");
    return;
  }

  // ── Baselines ─────────────────────────────────────────────────────────────
  const sBase = stats(base);
  console.log("\n═══ HEALTH CHECK — baseline vs run-rlock-max-audit 8R arm ═══");
  console.log(`baseline: n=${sBase.n} WR=${num(sBase.wr, 1)}% net=${r3(sBase.net)} R/t=${r3(sBase.netPerT)} PF=${num(sBase.pf, 3)} bestR=${num(sBase.bestR, 2)}`);
  console.log(`expected: n=3212 net=+84.9R PF=1.040 bestR=7.88  →  ${sBase.n === 3212 && Math.abs(sBase.net - 84.9) < 1 ? "MATCH (harness faithful)" : "MISMATCH — investigate before reading any arm"}`);

  // ── THE DIAGNOSTIC: baseline book bucketed by extension at entry ──────────
  console.log("\n═══ BASELINE BOOK BY EXTENSION AT ENTRY (the question that matters) ═══");
  const EDGES: Array<[string, number, number]> = [
    ["< −1.0", -Infinity, -1.0],
    ["−1.0…−0.5", -1.0, -0.5],
    ["−0.5…0", -0.5, 0],
    ["0…0.5", 0, 0.5],
    ["0.5…1.0", 0.5, 1.0],
    ["1.0…1.5", 1.0, 1.5],
    ["1.5…2.0", 1.5, 2.0],
    ["2.0…3.0", 2.0, 3.0],
    ["> 3.0", 3.0, Infinity],
  ];
  for (const side of ["LONG", "SHORT"] as const) {
    console.log(`\n${side} (n=${base.filter((t) => t.side === side).length})`);
    console.log("  ext bucket      n     WR      net R     R/t      PF    avg ext");
    for (const [label, lo, hi] of EDGES) {
      const rows = base.filter((t) => t.side === side && Number.isFinite(t.ext) && t.ext >= lo && t.ext < hi);
      if (!rows.length) continue;
      const s = stats(rows);
      const avgExt = rows.reduce((a, t) => a + t.ext, 0) / rows.length;
      console.log(
        `  ${label.padEnd(12)} ${String(s.n).padStart(5)} ${num(s.wr, 1).padStart(6)}% ${r3(s.net).padStart(9)} ${r3(s.netPerT).padStart(8)} ${num(s.pf, 2).padStart(6)}   ${num(avgExt, 2).padStart(6)}`,
      );
    }
    // Unbucketed tail: everything past the candidate thresholds.
    console.log("  — cumulative tail (deleted population if this were a static cut) —");
    for (const k of [1.0, 1.25, 1.5, 2.0, 2.5, 3.0]) {
      const rows = base.filter((t) => t.side === side && Number.isFinite(t.ext) && (side === "LONG" ? t.ext > k : t.ext < -k));
      if (!rows.length) continue;
      const s = stats(rows);
      console.log(
        `  ext ${side === "LONG" ? ">" : "<"} ${(-k * (side === "LONG" ? -1 : 1)).toFixed(2)}        ${String(s.n).padStart(5)} ${num(s.wr, 1).padStart(6)}% ${r3(s.net).padStart(9)} ${r3(s.netPerT).padStart(8)} ${num(s.pf, 2).padStart(6)}`,
      );
    }
  }
  const noRead = base.filter((t) => !Number.isFinite(t.ext)).length;
  console.log(`\ntrades with no daily reading (fail-open, never vetoable): ${noRead}`);

  // ── Rule identity check — the two live charts that motivated the rule ───────
  // Confirms the lab's `ext` is the same quantity the verdict was argued with:
  // INJ +1.25 and AVAX +2.20 normal daily moves on 2026-09-27.
  console.log("\n── RULE IDENTITY CHECK (newest daily bar) ──");
  for (const pair of ["INJ", "AVAX"]) {
    const d = daily.get(pair);
    if (!d) { console.log(`  ${pair}: no daily data`); continue; }
    const i = d.ext.length - 1;
    console.log(
      `  ${pair.padEnd(4)} close ${num(d.close[i]!, 3)} · EMA20 ${num(d.ema20[i]!, 3)} · ext ${r3(d.ext[i]!)} normal daily moves`,
    );
  }

  // ── Robustness of the stretched-LONG cohort ────────────────────────────────
  // The bin table says the most-stretched longs were the BEST longs. Before
  // that is believed it has to survive the checks that killed the previous
  // candidate family (run-d1-family-robustness.ts): month-by-month stability
  // and concentration in one pair / one month.
  const stretched = base.filter((t) => t.side === "LONG" && Number.isFinite(t.ext) && t.ext > 2.0);
  const bl = base.filter((t) => t.side === "LONG");
  console.log(`\n── ROBUSTNESS · LONG cohort ext > 2.0 (n=${stretched.length}, ${r3(stats(stretched).net)}R, ${r3(stats(stretched).netPerT)} R/t vs book ${r3(stats(bl).netPerT)}) ──`);
  const monthOf = (ms: number) => new Date(ms).toISOString().slice(0, 7);
  console.log("  month    n     net R     R/t");
  for (const m of [...new Set(stretched.map((t) => monthOf(t.entryTime)))].sort()) {
    const rows = stretched.filter((t) => monthOf(t.entryTime) === m);
    const s = stats(rows);
    console.log(`  ${m}  ${String(s.n).padStart(4)} ${r3(s.net).padStart(9)} ${r3(s.netPerT).padStart(8)}`);
  }
  const months = [...new Set(stretched.map((t) => monthOf(t.entryTime)))].sort();
  let lo = Infinity, hi = -Infinity;
  for (const m of months) {
    const others = stretched.filter((t) => monthOf(t.entryTime) !== m);
    const rt = others.length ? stats(others).netPerT : NaN;
    if (Number.isFinite(rt)) { lo = Math.min(lo, rt); hi = Math.max(hi, rt); }
  }
  console.log(`  leave-one-month-out R/t range: ${r3(lo)} … ${r3(hi)}`);
  const byPair = new Map<string, number>();
  for (const t of stretched) byPair.set(t.pair, (byPair.get(t.pair) ?? 0) + t.r);
  const top = [...byPair.entries()].sort((a, b) => b[1] - a[1]);
  const netStretched = stats(stretched).net;
  console.log(
    `  pair concentration: ${byPair.size} pairs · top 3 ` +
    top.slice(0, 3).map(([p, v]) => `${p} ${r3(v)}`).join(" · ") +
    ` · top pair = ${netStretched > 0 ? ((top[0]![1] / netStretched) * 100).toFixed(0) : "n/a"}% of the cohort's net`,
  );
  for (const pair of ["INJ", "AVAX"]) {
    const rows = stretched.filter((t) => t.pair === pair);
    if (rows.length) { const s = stats(rows); console.log(`  ${pair} inside the cohort: n=${s.n} net ${r3(s.net)} (${r3(s.netPerT)} R/t)`); }
  }

  // ── Arms headline ─────────────────────────────────────────────────────────
  console.log("\n═══ ARMS — re-simulated with freed slots (entryVeto), paired-day vs baseline ═══");
  console.log("             ── per-trade stat (repo convention) ──   ── money stat (net R/day) ──");
  console.log("arm          n     WR      net R    R/t     PF    maxDD(R)  ΔR/t     t      ΔnetR/day    t   verdict");
  for (const arm of runArms.filter((a) => a.id !== "base")) {
    const rows = books.get(arm.id)!;
    const s = stats(rows);
    const pd = pairedDayDiff(rows, base);
    const net = pairedDayNetDiff(rows, base);
    const verdict =
      Math.abs(net.t) >= 2 ? (net.diff > 0 ? "PASS" : "SIGNIFICANTLY WORSE") : "within noise";
    console.log(
      `${arm.id.padEnd(11)} ${String(s.n).padStart(5)} ${num(s.wr, 1).padStart(6)}% ${r3(s.net).padStart(9)} ${r3(s.netPerT).padStart(8)} ${num(s.pf, 3).padStart(6)} ${num(s.maxDDr, 1).padStart(8)}  ${r3(pd.diff).padStart(7)} ${num(pd.t, 2).padStart(6)}  ${r3(net.diff).padStart(9)} ${num(net.t, 2).padStart(6)}   ${verdict}   · ${arm.label}`,
    );
  }

  // ── By side ───────────────────────────────────────────────────────────────
  console.log("\n═══ PER-SIDE NET R (baseline → arm) ═══");
  for (const arm of runArms.filter((a) => a.id !== "base")) {
    const rows = books.get(arm.id)!;
    const L = stats(rows.filter((t) => t.side === "LONG"));
    const S = stats(rows.filter((t) => t.side === "SHORT"));
    const BL = stats(base.filter((t) => t.side === "LONG"));
    const BS = stats(base.filter((t) => t.side === "SHORT"));
    console.log(
      `${arm.id.padEnd(11)} LONG ${r3(BL.net).padStart(9)} → ${r3(L.net).padStart(9)} (n ${BL.n}→${L.n})   SHORT ${r3(BS.net).padStart(8)} → ${r3(S.net).padStart(8)} (n ${BS.n}→${S.n})`,
    );
  }

  // ── Persist ───────────────────────────────────────────────────────────────
  const out = {
    window: { start: new Date(WINDOW_START).toISOString(), end: new Date(WINDOW_END).toISOString() },
    pairs: data.size,
    dailyPairs: daily.size,
    baseline: sBase,
    arms: runArms.map((a) => ({
      id: a.id,
      label: a.label,
      k: Number.isFinite(a.k) ? a.k : null,
      n: a.n,
      longOnly: a.longOnly,
      vetoed: vetoCounts.get(a.id)?.fired ?? 0,
      stats: stats(books.get(a.id)!),
      pairedDayVsBaseline: a.id === "base" ? null : pairedDayDiff(books.get(a.id)!, base),
      pairedDayNetVsBaseline: a.id === "base" ? null : pairedDayNetDiff(books.get(a.id)!, base),
    })),
  };
  writeFileSync("data/lab/d1-extension-veto-lab.json", JSON.stringify(out, null, 2));
  console.log(`\nwrote data/lab/d1-extension-veto-lab.json · total ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

main().catch((e) => { console.error(e); process.exit(1); });
