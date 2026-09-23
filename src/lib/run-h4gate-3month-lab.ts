#!/usr/bin/env bun
/**
 * H4 GATE 3-MONTH LAB (2026-09-23) — "backtest the new gates for at least
 * 3 months."
 *
 * ENGINE: src/lib/backtest.ts (`runBacktest`) — the audited kline engine the
 * 6-month R-lock lab used: EMA50-break + HL/LH entries, 4H EMA75 filter,
 * confirmLag ON (no look-ahead), the shipped R-lock exit (1.5R/0.25/6),
 * COSTS charged (taker/maker/entry-slip/exit-slip/funding). 1R = 1.5% price
 * stop; r = leveraged pnl% / 75, same convention as run-6m-rlock-backtest.
 *
 * WHY THIS ENGINE (not the L1 replay): a 3-month window has no historical
 * L1 order-book snapshots — but the gates' inputs are ALL kline-derivable:
 *   · 4h bar range % + volume vs its prior-20 median  → 15m/4h klines;
 *   · 15m RSI(7) and EMA21 extension (extAtr)        → 15m klines.
 * So the gate evaluation is EXACT on this engine even though the L1 micro
 * fields (imbalance/flow) that feed the full score are absent. Entry
 * selection is held constant between baseline and gated books — the gates
 * are the only variable. Same estimator functions the paper engine runs
 * (h4ShadowFromKlines / rsi7FromCloses / extAtrApprox / h4GateBlocks).
 *
 * APPROXIMATION (honest note): runBacktest is per-pair sequential and
 * single-position, but the gate is evaluated as a static deletion on the
 * baseline trade set — it does not simulate the engine back-filling a freed
 * slot with the NEXT signal. Same convention as every deletion lab this
 * session; the paired-day t and the forward shadow record are the guards.
 *
 * WINDOW: 2026-06-19 → 2026-09-19 (92 days). Cache spans to 2025-09-17.
 *
 * Usage: bun run lab:gate3m
 */

import type { Kline } from "./types";
import { getCachedKlines, type CachedKline } from "./kline-cache";
import { runBacktest, type BacktestConfig } from "./backtest";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import { COSTS } from "./costs";
import { ema } from "./layer2-signal";
import { writeFileSync } from "node:fs";
import { computeAtrPct } from "./mexc/indicators";
import {
  extAtrApprox,
  h4GateBlocks,
  h4ShadowFromKlines,
  rsi7FromCloses,
  type H4GateCfg,
} from "./h4-shadow";

// ── Window / conventions (mirrors run-6m-rlock-backtest.ts) ──────────────────
const WINDOW_START = Date.parse("2026-06-19T00:00:00Z");
const WINDOW_END = Date.parse("2026-09-19T00:00:00Z");
const BAR_MS = 900_000;
const WARMUP_15M_BARS = 300;
const WARMUP_4H_BARS = 300;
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

// ── Gate arms ────────────────────────────────────────────────────────────────
const ALL_ON: H4GateCfg = {
  h4VolClimaxBlock: true,
  h4PullbackBigBlock: true,
  h4PullbackDeadBlock: true,
  rsiHeatMax: 80,
};
const ARMS: Array<{ name: string; cfg: H4GateCfg }> = [
  { name: "climax only", cfg: { ...ALL_ON, h4PullbackBigBlock: false, h4PullbackDeadBlock: false, rsiHeatMax: 0 } },
  { name: "big-pb only", cfg: { ...ALL_ON, h4VolClimaxBlock: false, h4PullbackDeadBlock: false, rsiHeatMax: 0 } },
  { name: "dead-pb only", cfg: { ...ALL_ON, h4VolClimaxBlock: false, h4PullbackBigBlock: false, rsiHeatMax: 0 } },
  { name: "rsi-heat only", cfg: { ...ALL_ON, h4VolClimaxBlock: false, h4PullbackBigBlock: false, h4PullbackDeadBlock: false } },
  // The data-driven combo: keep only the gates whose deleted population is a
  // LOSER on this window; drop the two size gates that delete profitable
  // entries over 3 months.
  { name: "climax+rsi (losers-only)", cfg: { ...ALL_ON, h4PullbackBigBlock: false, h4PullbackDeadBlock: false } },
  { name: "ALL ON (paper default)", cfg: ALL_ON },
];

// ── Row / stats ──────────────────────────────────────────────────────────────
type Row = {
  pair: string;
  side: "LONG" | "SHORT";
  entryTime: number;
  exitTime: number;
  reason: string;
  r: number;
  day: number;
  j: number; // signal-bar index into the pair's 15m close series
};

type Stats = {
  n: number;
  wr: number;
  net: number;
  netPerT: number;
  maxDDr: number;
  pf: number;
};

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
  return {
    n,
    wr: (wins / n) * 100,
    net,
    netPerT: net / n,
    maxDDr,
    pf: gl > 0 ? gp / gl : gp > 0 ? Infinity : NaN,
  };
}

/** Paired-day diff in mean R/trade (gated − baseline) across shared days. */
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

// ── RNG for the matched-random-deletion control ──────────────────────────────
function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t ^ (t >>> 16)) >>> 0;
    return t / 4294967296;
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

// ── Main ─────────────────────────────────────────────────────────────────────
async function main(): Promise<void> {
  const t0 = Date.now();
  console.log("═══ H4 GATE 3-MONTH BACKTEST · 2026-06-19 → 2026-09-19 (92 days) ═══");
  console.log(`engine  : backtest.ts (audited) · EMA50 break + HL/LH · 4H EMA75 · confirmLag ON`);
  console.log(`exit    : shipped R-lock 1.5R/0.25/6 · SL 1.5% · costs ${COSTS.takerFeePct}/${COSTS.makerFeePct}/${COSTS.entrySlipPct}/${COSTS.exitSlipPct} bp-model`);
  console.log(`gates   : h4GateBlocks (same code as the paper engine) · estimators: h4ShadowFromKlines / rsi7FromCloses / extAtrApprox\n`);

  // ── Load ───────────────────────────────────────────────────────────────────
  const since15 = WINDOW_START - WARMUP_15M_BARS * BAR_MS;
  const since4h = WINDOW_START - WARMUP_4H_BARS * 4 * 3_600_000;
  type PairData = { k15: Kline[]; k4h: Kline[]; closes: number[]; emaSlowArr: number[]; volPrefix: number[] };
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
      if (k15.length < 200 || k4h.length < 90) { skipped++; continue; }
      const closes = k15.map((k) => k.close);
      const emaSlowArr = ema(closes, 21);
      const volPrefix: number[] = [];
      let acc = 0;
      for (const b of k4h) { acc += b.volume ?? 0; volPrefix.push(acc); }
      data.set(pair, { k15, k4h, closes, emaSlowArr, volPrefix });
    } catch { skipped++; }
  }
  const barCount = [...data.values()].reduce((a, d) => a + d.k15.length, 0);
  console.log(`loaded ${data.size}/${SEP11_25_SNAPSHOT.length} pairs (${skipped} skipped) · ${barCount.toLocaleString()} 15m bars · ${((Date.now() - t0) / 1000).toFixed(1)}s\n`);

  // ── Baseline entries + per-trade gate features ─────────────────────────────
  // One engine pass per pair; every window trade is kept with its signal-bar
  // index so the gate features are derived per trade below.
  const baseline: Row[] = [];
  for (const [pair, d] of data) {
    const res = runBacktest(d.k15, d.k4h, BASE);
    for (let i = 0; i < res.trades.length; i++) {
      const t = res.trades[i]!;
      if (t.entryTime < WINDOW_START || t.entryTime >= WINDOW_END) continue;
      // Signal-bar index: the engine enters on bar close after confirmation;
      // entryTime falls inside the entry bar. The signal bar's OPEN time is
      // what the engine used (curEntryTime > signal time when lagged). Use the
      // trade's recorded signal time when present, else floor entryTime.
      const sigTime = t.entrySignal?.time ?? Math.floor(t.entryTime / BAR_MS) * BAR_MS;
      const j = Math.floor(sigTime / BAR_MS) - Math.floor(d.k15[0]!.openTime / BAR_MS);
      if (j < 30 || j >= d.closes.length) continue;
      baseline.push({
        pair,
        side: t.entrySignal.type,
        entryTime: t.entryTime,
        exitTime: t.exitTime ?? t.entryTime,
        reason: t.reason ?? "?",
        r: (t.pnlPercent ?? 0) / R_POINTS,
        day: Math.floor(t.entryTime / 86_400_000),
        j,
      });
    }
  }
  console.log(`baseline entries (pre-gate): ${baseline.length} across ${data.size} pairs · ${((Date.now() - t0) / 1000).toFixed(1)}s\n`);

  // Per-trade gate inputs (exact runtime estimators).
  type Feat = { h4: ReturnType<typeof h4ShadowFromKlines>; extAtr: number; rsi7: number | null };
  const feats = new Map<Row, Feat>();
  {
    // Walk pairs; per-pair pointer over the 4h prefix for chronological trades.
    const byPair = new Map<string, Row[]>();
    for (const t of baseline) { const a = byPair.get(t.pair) ?? []; a.push(t); byPair.set(t.pair, a); }
    for (const [pair, rows] of byPair) {
      const d = data.get(pair)!;
      rows.sort((a, b) => a.j - b.j);
      let ptr = 0; // last 4h index with closeTime <= current trade's signal-bar open
      for (const t of rows) {
        const sigBarOpen = d.k15[t.j]!.openTime;
        while (ptr + 1 < d.k4h.length && d.k4h[ptr + 1]!.closeTime <= sigBarOpen) ptr++;
        const h4 = h4ShadowFromKlines(d.k4h.slice(0, ptr + 1), sigBarOpen);
        const closesThrough = d.closes.slice(0, t.j + 1);
        const rsi7 = rsi7FromCloses(closesThrough);
        const atrPct = computeAtrPct(d.k15.slice(Math.max(0, t.j - 20), t.j + 1));
        const extAtr = extAtrApprox(t.side, d.closes[t.j]!, d.emaSlowArr[t.j]!, atrPct);
        feats.set(t, { h4, extAtr, rsi7 });
      }
    }
  }
  console.log(`gate features computed · ${((Date.now() - t0) / 1000).toFixed(1)}s\n`);

  const applyGates = (cfg: H4GateCfg): Row[] =>
    baseline.filter((t) => {
      const f = feats.get(t)!;
      return h4GateBlocks({ h4: f.h4, extAtr: f.extAtr, rsi7: f.rsi7, side: t.side, cfg }) == null;
    });

  // ── Per-gate deleted-population pricing (the money table) ──────────────────
  console.log("── PER-GATE DELETED POPULATION · 3 months, this engine ──");
  console.log("gate            n     WR     net R    R/t     PF   (kept−deleted R/t, paired-day t)");
  const soloDefs: Array<{ label: string; cfg: H4GateCfg }> = [
    { label: "h4-vol-climax", cfg: ARMS[0]!.cfg },
    { label: "h4-big-before-pb", cfg: ARMS[1]!.cfg },
    { label: "h4-dead-before-pb", cfg: ARMS[2]!.cfg },
    { label: "rsi-heat-80", cfg: ARMS[3]!.cfg },
  ];
  for (const solo of soloDefs) {
    const kept = applyGates(solo.cfg);
    const keptIds = new Set(kept);
    const deleted = baseline.filter((t) => !keptIds.has(t));
    const sDel = stats(deleted);
    const pd = pairedDayDiff(kept, baseline);
    console.log(
      `${solo.label.padEnd(16)} ${String(sDel.n).padStart(5)} ${pct(sDel.wr).padStart(6)} ${r3(sDel.net).padStart(8)} ${r3(sDel.netPerT).padStart(7)} ${num(sDel.pf, 2).padStart(6)}   ${r3(pd.diff)} (t ${num(pd.t, 2)}, ${pd.days}d)`,
    );
  }

  // ── Arms headline ──────────────────────────────────────────────────────────
  console.log("\n── ARMS · identical entries engine, gates the only variable ──");
  console.log("arm                        n     WR      net R   net/t     PF   maxDD(R)");
  const sBase = stats(baseline);
  console.log(line("BASELINE (gates off)", sBase));
  const armRows = new Map<string, Row[]>();
  for (const arm of ARMS) {
    const rows = applyGates(arm.cfg);
    armRows.set(arm.name, rows);
    console.log(line(arm.name, stats(rows)));
  }

  // ── Paired-day test: ALL ON vs baseline ────────────────────────────────────
  const allOn = armRows.get("ALL ON (paper default)")!;
  const pdAll = pairedDayDiff(allOn, baseline);
  console.log(`\npaired-day (ALL ON − baseline, mean R/t per shared day): ${r3(pdAll.diff)} ± — t = ${num(pdAll.t, 2)} over ${pdAll.days} shared days · better on ${pdAll.better}/${pdAll.days}`);
  console.log(`  bar: t ≥ 2 → ${Math.abs(pdAll.t) >= 2 ? "CLEARS" : "does NOT clear"}`);
  const losersOnly = armRows.get("climax+rsi (losers-only)")!;
  const pdLosers = pairedDayDiff(losersOnly, baseline);
  console.log(`paired-day (climax+rsi − baseline): ${r3(pdLosers.diff)} ± — t = ${num(pdLosers.t, 2)} over ${pdLosers.days} shared days · better on ${pdLosers.better}/${pdLosers.days}`);
  console.log(`  bar: t ≥ 2 → ${Math.abs(pdLosers.t) >= 2 ? "CLEARS" : "does NOT clear"}`);

  // ── Matched-random-deletion control (same n deleted, 500 draws) ────────────
  const randomTarget = armRows.get("ALL ON (paper default)")!;
  const nDel = baseline.length - randomTarget.length;
  const keptNet = stats(randomTarget).net;
  const keptDD = stats(randomTarget).maxDDr;
  const draws = 500;
  const rng = mulberry32(0x6d2b1f);
  let netBetter = 0, ddBetter = 0;
  for (let d = 0; d < draws; d++) {
    const idx = new Set<number>();
    while (idx.size < nDel) idx.add(Math.floor(rng() * baseline.length));
    let net = 0;
    const chrono: number[] = [];
    for (let i = 0; i < baseline.length; i++) {
      if (idx.has(i)) continue;
      net += baseline[i]!.r;
      chrono.push(baseline[i]!.r);
    }
    if (net >= keptNet) netBetter++;
    let cum = 0, peak = 0, dd = 0;
    for (const r of chrono) { cum += r; if (cum > peak) peak = cum; if (peak - cum > dd) dd = peak - cum; }
    if (dd <= keptDD) ddBetter++;
  }
  console.log(`\nmatched-random-deletion control (delete ${nDel} at random, ${draws} draws):`);
  console.log(`  kept netR ${num(keptNet, 1)}: random deletes beat it ${pct((netBetter / draws) * 100)} of the time`);
  console.log(`  kept maxDD ${num(keptDD, 1)}R: ${pct((ddBetter / draws) * 100)} of random deletes end with maxDD ≤ this — if that number is HIGH, the DD cut is just "fewer trades", not gate skill`);

  // ── Monthly stability (ALL ON vs baseline) ─────────────────────────────────
  const MONTHS = ["01", "02", "03", "04", "05", "06", "07", "08", "09", "10", "11", "12"];
  const monthOf = (ms: number) => { const d = new Date(ms); return `${d.getUTCFullYear()}-${MONTHS[d.getUTCMonth()]}`; };
  console.log("\n── MONTHLY (entry month) · baseline vs ALL ON ──");
  console.log("month     n(B/A)    net/t base   net/t gated     Δ net/t");
  const months = [...new Set([...baseline, ...allOn].map((t) => monthOf(t.entryTime)))].sort();
  for (const m of months) {
    const b = baseline.filter((t) => monthOf(t.entryTime) === m);
    const a = allOn.filter((t) => monthOf(t.entryTime) === m);
    const sb = stats(b), sa = stats(a);
    console.log(
      `${m}  ${String(sb.n).padStart(4)}/${String(sa.n).padStart(4)}   ${r3(sb.netPerT).padStart(9)}   ${r3(sa.netPerT).padStart(9)}   ${r3(sa.netPerT - sb.netPerT).padStart(9)}`,
    );
  }

  // ── Persist ────────────────────────────────────────────────────────────────
  const out = {
    window: { start: new Date(WINDOW_START).toISOString(), end: new Date(WINDOW_END).toISOString(), days: 92 },
    pairs: data.size,
    baseline: sBase,
    arms: ARMS.map((a) => ({ name: a.name, stats: stats(armRows.get(a.name)!) })),
    pairedDayAllOn: pdAll,
    randomControl: { nDeleted: nDel, draws, netBeatPct: (netBetter / draws) * 100, ddMatchBeatPct: (ddBetter / draws) * 100 },
  };
  writeFileSync("data/lab/h4gate-3month-lab.json", JSON.stringify(out, null, 2));
  console.log(`\nwrote data/lab/h4gate-3month-lab.json · total ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}

main().catch((e) => { console.error(e); process.exit(1); });
