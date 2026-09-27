#!/usr/bin/env bun
/**
 * D1 STRUCTURE 3-MONTH LAB (2026-09-26) — the v2 redesign's backtest.
 *
 * Same chassis as run-h4gate-3month-lab.ts: the audited kline engine
 * (src/lib/backtest.ts), 92-day window 2026-06-19 → 2026-09-19, shipped
 * R-lock exit, COSTS charged, confirmLag ON (no look-ahead), entry selection
 * held constant — the D1 tags are the only variable (static deletions).
 *
 * D1 features are derived per trade from the pair's 1d klines with a
 * closeTime pointer (the last CLOSED daily bar at the signal bar's open —
 * zero look-ahead), then scored by the SAME functions the engine runs:
 * d1StructFromKlines + d1ShadowTags (src/lib/d1-shadow.ts).
 *
 * ARMS: delete each tag's cohort alone, the negative combo, and a
 * matched-random deletion control (same count, 200 seeds) so "any 200
 * deletions" is the honest bar, not zero.
 *
 * Usage: bun run src/lib/run-d1-structure-3month-lab.ts
 */

import type { Kline } from "./types";
import { getCachedKlines, type CachedKline } from "./kline-cache";
import { runBacktest, type BacktestConfig } from "./backtest";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import { COSTS } from "./costs";
import { writeFileSync } from "node:fs";
import { d1StructFromKlines, d1ShadowTags, type D1Bar } from "./d1-shadow";

const WINDOW_START = Date.parse("2026-06-19T00:00:00Z");
const WINDOW_END = Date.parse("2026-09-19T00:00:00Z");
const BAR_MS = 900_000;
const WARMUP_15M_BARS = 300;
const WARMUP_4H_BARS = 300;
const WARMUP_1D_BARS = 400;
const SL_PCT = 1.5;
const LEVERAGE = 50;
const R_POINTS = SL_PCT * LEVERAGE;
const SHIPPED_LOCK = { startR: 1.5, stepR: 0.25, maxR: 6 } as const;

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

type Row = {
  pair: string;
  side: "LONG" | "SHORT";
  entryTime: number;
  exitTime: number;
  r: number;
  day: number;
  j: number;
  // D1 tags on the signal bar (LONG candidates only — tags are LONG-only).
  chaseHigh: boolean;
  volExpanded: boolean;
  volElevated: boolean;
  volSpike: boolean;
  digestion: boolean;
  daysSinceHigh: number | null;
};

type Stats = { n: number; wr: number; net: number; netPerT: number; maxDDr: number; pf: number };

function stats(rows: Row[]): Stats {
  const n = rows.length;
  if (!n) return { n: 0, wr: NaN, net: 0, netPerT: NaN, maxDDr: 0, pf: NaN };
  const chrono = [...rows].sort((a, b) => a.exitTime - b.exitTime);
  let cum = 0, peak = 0, maxDDr = 0, gp = 0, gl = 0, wins = 0;
  for (const t of chrono) {
    cum += t.r;
    if (cum > peak) peak = cum;
    if (peak - cum > maxDDr) maxDDr = peak - cum;
    if (t.r > 0) { wins++; gp += t.r; } else if (t.r < 0) gl += -t.r;
  }
  const net = rows.reduce((s, t) => s + t.r, 0);
  return { n, wr: (wins / n) * 100, net, netPerT: net / n, maxDDr, pf: gl > 0 ? gp / gl : Infinity };
}

function pairedDayDiff(gated: Row[], base: Row[]): { days: number; diff: number; t: number; better: number } {
  const A = new Map<number, { sum: number; n: number }>();
  const B = new Map<number, { sum: number; n: number }>();
  for (const t of gated) { const x = A.get(t.day) ?? { sum: 0, n: 0 }; x.sum += t.r; x.n++; A.set(t.day, x); }
  for (const t of base) { const x = B.get(t.day) ?? { sum: 0, n: 0 }; x.sum += t.r; x.n++; B.set(t.day, x); }
  const diffs: number[] = [];
  let better = 0;
  for (const d of [...new Set([...A.keys(), ...B.keys()])].sort((x, y) => x - y)) {
    const a = A.get(d), b = B.get(d);
    if (!a || !b || !a.n || !b.n) continue;
    const da = a.sum / a.n, db = b.sum / b.n;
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
    t = (t ^ (t >>> 16)) >>> 0;
    return t / 4294967296;
  };
}

const r3 = (v: number) => (Number.isFinite(v) ? `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(3)}` : "  —  ");
const num = (v: number, d = 2) => (Number.isFinite(v) ? v.toFixed(d) : "—");
const line = (label: string, s: Stats) =>
  `${label.padEnd(26)} ${String(s.n).padStart(6)} ${num(s.wr, 1).padStart(6)}% ${r3(s.net).padStart(10)} ${r3(s.netPerT).padStart(8)} ${num(s.pf, 3).padStart(6)} ${num(s.maxDDr, 1).padStart(8)}`;

function toK(bars: CachedKline[]): Kline[] {
  return bars.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true }) as Kline);
}

async function main(): Promise<void> {
  const t0 = Date.now();
  console.log("═══ D1 STRUCTURE 3-MONTH BACKTEST · 2026-06-19 → 2026-09-19 (92 days) ═══");
  console.log(`engine : backtest.ts (audited) · EMA50 break + HL/LH · 4H EMA75 · confirmLag ON`);
  console.log(`exit   : shipped R-lock 1.5R/0.25/6 · SL 1.5% · costs ${COSTS.takerFeePct}/${COSTS.makerFeePct}/${COSTS.entrySlipPct}/${COSTS.exitSlipPct}`);
  console.log(`d1     : d1StructFromKlines + d1ShadowTags (same code as the engine)\n`);

  const since15 = WINDOW_START - WARMUP_15M_BARS * BAR_MS;
  const since4h = WINDOW_START - WARMUP_4H_BARS * 4 * 3_600_000;
  const since1d = WINDOW_START - WARMUP_1D_BARS * 86_400_000;

  type PairData = { k15: Kline[]; k4h: Kline[]; d1: D1Bar[]; closes: number[] };
  const data = new Map<string, PairData>();
  let skipped = 0;
  for (const pair of SEP11_25_SNAPSHOT) {
    try {
      const [b15, b4h, b1d] = await Promise.all([
        getCachedKlines(pair, "15m", { startMs: since15, endMs: WINDOW_END, localOnly: true }),
        getCachedKlines(pair, "4h", { startMs: since4h, endMs: WINDOW_END, localOnly: true }),
        getCachedKlines(pair, "1d", { startMs: since1d, endMs: WINDOW_END, localOnly: true }),
      ]);
      const k15 = toK(b15);
      const k4h = toK(b4h);
      const d1: D1Bar[] = b1d.map((x) => ({
        openTime: x.openTime, closeTime: x.closeTime,
        high: x.high, low: x.low, close: x.close, volume: x.volume,
      }));
      if (k15.length < 200 || k4h.length < 90 || d1.length < 60) { skipped++; continue; }
      data.set(pair, { k15, k4h, d1, closes: k15.map((k) => k.close) });
    } catch { skipped++; }
  }
  const barCount = [...data.values()].reduce((a, d) => a + d.k15.length, 0);
  console.log(`loaded ${data.size}/${SEP11_25_SNAPSHOT.length} pairs (${skipped} skipped) · ${barCount.toLocaleString()} 15m bars · ${((Date.now() - t0) / 1000).toFixed(1)}s\n`);

  // ── Baseline entries ──
  const baseline: Row[] = [];
  for (const [pair, d] of data) {
    const res = runBacktest(d.k15, d.k4h, BASE);
    for (const t of res.trades) {
      if (t.entryTime < WINDOW_START || t.entryTime >= WINDOW_END) continue;
      const sigTime = t.entrySignal?.time ?? Math.floor(t.entryTime / BAR_MS) * BAR_MS;
      const j = Math.floor(sigTime / BAR_MS) - Math.floor(d.k15[0]!.openTime / BAR_MS);
      if (j < 30 || j >= d.closes.length) continue;
      baseline.push({
        pair, side: t.entrySignal.type, entryTime: t.entryTime, exitTime: t.exitTime ?? t.entryTime,
        r: (t.pnlPercent ?? 0) / R_POINTS, day: Math.floor(t.entryTime / 86_400_000), j,
        chaseHigh: false, volExpanded: false, volElevated: false, volSpike: false, digestion: false,
        daysSinceHigh: null,
      });
    }
  }
  console.log(`baseline entries: ${baseline.length} · ${((Date.now() - t0) / 1000).toFixed(1)}s\n`);

  // ── Per-trade D1 features (pointer over closed 1d bars) ──
  const byPair = new Map<string, Row[]>();
  for (const t of baseline) { const a = byPair.get(t.pair) ?? []; a.push(t); byPair.set(t.pair, a); }
  for (const [pair, rows] of byPair) {
    const d = data.get(pair)!;
    rows.sort((a, b) => a.j - b.j);
    let ptr = 0;
    for (const t of rows) {
      const sigBarOpen = d.k15[t.j]!.openTime;
      while (ptr + 1 < d.d1.length && d.d1[ptr + 1]!.closeTime <= sigBarOpen) ptr++;
      const panel = d1StructFromKlines(d.d1.slice(0, ptr + 1), sigBarOpen);
      if (!panel) continue;
      const tags = d1ShadowTags(panel, "LONG");
      if (t.side === "LONG") {
        t.chaseHigh = tags.tags.includes("d1-chase-high");
        t.volExpanded = tags.tags.includes("d1-vol-expanded");
        t.volElevated = tags.tags.includes("d1-vol-elevated");
        t.volSpike = tags.tags.includes("d1-vol-spike");
        t.digestion = tags.tags.includes("d1-digestion");
      }
      t.daysSinceHigh = panel.daysSinceHigh;
    }
  }
  const withD1 = baseline.filter((t) => t.daysSinceHigh !== null).length;
  console.log(`trades with a D1 reading: ${withD1}/${baseline.length}\n`);

  const del = (pred: (t: Row) => boolean) => baseline.filter((t) => !pred(t));
  const arms: Array<{ name: string; rows: Row[] }> = [
    { name: "BASELINE (all entries)", rows: baseline },
    { name: "delete d1-chase-high", rows: del((t) => t.chaseHigh) },
    { name: "delete d1-vol-expanded", rows: del((t) => t.volExpanded) },
    { name: "delete d1-vol-elevated", rows: del((t) => t.volElevated) },
    { name: "delete d1-vol-spike", rows: del((t) => t.volSpike) },
    { name: "delete d1-digestion", rows: del((t) => t.digestion) },
    {
      name: "combo: chase+expanded+elev",
      rows: del((t) => t.chaseHigh || t.volExpanded || t.volElevated),
    },
  ];

  console.log("    arm                          n      WR       net     R/t      PF    maxDD");
  for (const a of arms) console.log(line(a.name, stats(a.rows)));

  console.log("\n  paired-day diff vs baseline (gated − base), positive = gate ADDS value:");
  for (const a of arms.slice(1)) {
    const s = stats(a.rows);
    const b = stats(baseline);
    const pd = pairedDayDiff(a.rows, baseline);
    const deleted = b.n - s.n;
    const delR = b.net - s.net;
    console.log(
      `  ${a.name.padEnd(26)} del ${String(deleted).padStart(4)} (R ${r3(delR)}) · R/t ${r3(b.netPerT)}→${r3(s.netPerT)} · Δday ${r3(pd.diff)} t=${num(pd.t, 2)} (${pd.better}/${pd.days} better)`,
    );
  }

  // ── Matched-random deletion control at the combo's count ──
  const combo = arms[arms.length - 1]!;
  const comboCount = baseline.length - combo.rows.length;
  const baseStats = stats(baseline);
  const diffs: number[] = [];
  const delRs: number[] = [];
  for (let seed = 1; seed <= 200; seed++) {
    const rng = mulberry32(seed);
    const idx = new Set<number>();
    while (idx.size < comboCount) idx.add(Math.floor(rng() * baseline.length));
    const kept = baseline.filter((_, i) => !idx.has(i));
    const s = stats(kept);
    diffs.push(s.netPerT - baseStats.netPerT);
    delRs.push(baseStats.net - s.net);
  }
  diffs.sort((a, b) => a - b);
  delRs.sort((a, b) => a - b);
  const q = (arr: number[], p: number) => arr[Math.floor(p * (arr.length - 1))]!;
  console.log(`\n  matched-random control (${comboCount} deletions, 200 seeds):`);
  console.log(`    random ΔR/t p05 ${r3(q(diffs, 0.05))} · median ${r3(q(diffs, 0.5))} · p95 ${r3(q(diffs, 0.95))}`);
  console.log(`    deleted-R p05 ${r3(q(delRs, 0.05))} · median ${r3(q(delRs, 0.5))} · p95 ${r3(q(delRs, 0.95))}`);

  writeFileSync(
    "data/lab/d1-structure-3month-2026-09-26.json",
    JSON.stringify({
      window: { start: WINDOW_START, end: WINDOW_END },
      pairs: data.size,
      baseline: { ...baseStats, rows: baseline.length },
      arms: arms.slice(1).map((a) => ({ name: a.name, ...stats(a.rows), paired: pairedDayDiff(a.rows, baseline) })),
      randomControl: { count: comboCount, seeds: 200, dRtP05: q(diffs, 0.05), dRtMedian: q(diffs, 0.5), dRtP95: q(diffs, 0.95) },
      perTrade: baseline.map((t) => ({ pair: t.pair, side: t.side, entryTime: t.entryTime, r: t.r, chase: t.chaseHigh, exp: t.volExpanded, elev: t.volElevated, dig: t.digestion, dsh: t.daysSinceHigh })),
    }),
  );
  console.log("\nartifact: data/lab/d1-structure-3month-2026-09-26.json");
}

main();
