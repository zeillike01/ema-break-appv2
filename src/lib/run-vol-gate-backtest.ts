#!/usr/bin/env bun
/**
 * VOLATILITY GATE BACKTEST — does an ATR floor/ceiling improve the spec entry?
 * (2026-09-21; motivated by the paper stop-out journal: stops entered at mean
 * ATR 1.01% vs 0.86% for wins, and the 09-18 bleed day entered at ~1.35% ATR.)
 *
 * SAME HARNESS as run-6m-rlock-backtest.ts (window, universe, cost model,
 * confirmLag, R conversion), extended with one variable: the engine's new
 * volatility gate (backtest.ts minAtrPct/maxAtrPct — Wilder ATR(14) as % of
 * close, read on the signal bar, fail-closed pre-seed).
 *
 * Two anchors make the numbers trustworthy before they are interesting:
 *   1. PARITY  — a gate-free run of THIS harness must reproduce the 6-month
 *      documented numbers (fixed 2R −0.065 R/t, lock +0.026 R/t). If it does
 *      not, the grid below is measuring a different engine.
 *   2. SHIPPED — every gated arm runs the R-LOCK exit (1.5R / 0.25 / 6R), the
 *      exit policy both books actually run, so improvements are improvements
 *      in shipped terms.
 *
 * Note on what this measures: the SPEC entry (EMA50 break + HL/LH), not the
 * flow-score entry the books actually trade — the flow inputs have no history.
 * A gate that passes here is a candidate for the books, to be re-validated on
 * forward paper data before arming; a gate that fails here is dead.
 *
 * Usage: bun run src/lib/run-vol-gate-backtest.ts
 */

import type { Kline } from "./types";
import { getCachedKlines, type CachedKline } from "./kline-cache";
import { runBacktest, type BacktestConfig } from "./backtest";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";

// ── Window / universe — byte-identical to the 6m harness ─────────────────────
const WINDOW_START = Date.parse("2026-03-20T00:00:00Z");
const WINDOW_END = Date.parse("2026-09-20T00:00:00Z");
const BAR_MS = 900_000;
const WARMUP_15M_BARS = 300;
const WARMUP_4H_BARS = 300;

// ── Shipped layer-2 brackets (identical to the 6m harness) ───────────────────
const SL_PCT = 1.5;
const LEVERAGE = 50;
const RISK_FRACTION = 0.01;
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
  riskPct: RISK_FRACTION,
};

const lockBook = (gate: { minAtrPct?: number; maxAtrPct?: number } = {}): Partial<BacktestConfig> => ({
  ...BASE,
  tpMode: "rlock",
  lockStartR: SHIPPED_LOCK.startR,
  lockStepR: SHIPPED_LOCK.stepR,
  maxTargetR: SHIPPED_LOCK.maxR,
  ...gate,
});

// ── Row / stats — copied from the 6m harness ─────────────────────────────────
type Row = {
  pair: string;
  side: "LONG" | "SHORT";
  entryTime: number;
  exitTime: number;
  reason: string;
  r: number;
  day: number;
};

type Stats = {
  n: number; wr: number; net: number; netPerT: number; maxDDr: number; pf: number;
  avgWinR: number; avgLossR: number; eqEnd: number; maxDDpct: number; sharpe: number;
};

const EMPTY: Stats = {
  n: 0, wr: NaN, net: 0, netPerT: NaN, maxDDr: 0, pf: NaN,
  avgWinR: NaN, avgLossR: NaN, eqEnd: 1, maxDDpct: 0, sharpe: 0,
};

function stats(rows: Row[]): Stats {
  const n = rows.length;
  if (!n) return EMPTY;
  const chrono = [...rows].sort((a, b) => a.exitTime - b.exitTime);
  let cum = 0, peak = 0, maxDDr = 0;
  for (const t of chrono) {
    cum += t.r;
    if (cum > peak) peak = cum;
    if (peak - cum > maxDDr) maxDDr = peak - cum;
  }
  const wins = rows.filter((t) => t.r > 0);
  const losses = rows.filter((t) => t.r <= 0);
  const gp = wins.reduce((a, t) => a + t.r, 0);
  const gl = Math.abs(losses.reduce((a, t) => a + t.r, 0));
  let eq = 1, eqPeak = 1, maxDDpct = 0;
  for (const t of chrono) {
    eq *= 1 + RISK_FRACTION * t.r;
    if (eq > eqPeak) eqPeak = eq;
    maxDDpct = Math.max(maxDDpct, (eqPeak - eq) / eqPeak);
    if (eq <= 0) { eq = 0; break; }
  }
  const mean = rows.reduce((a, t) => a + t.r, 0) / n;
  const sd = Math.sqrt(rows.reduce((a, t) => a + (t.r - mean) ** 2, 0) / (n > 1 ? n - 1 : 1));
  const years = (WINDOW_END - WINDOW_START) / (365.25 * 86_400_000);
  return {
    n, wr: (wins.length / n) * 100, net: cum, netPerT: mean, maxDDr,
    pf: gl > 0 ? gp / gl : gp > 0 ? Infinity : NaN,
    avgWinR: wins.length ? gp / wins.length : NaN,
    avgLossR: losses.length ? -gl / losses.length : NaN,
    eqEnd: eq, maxDDpct: maxDDpct * 100,
    sharpe: sd > 0 ? (mean / sd) * Math.sqrt(n / years) : 0,
  };
}

const r3 = (x: number) => (Number.isFinite(x) ? x.toFixed(3) : "—");
const num = (x: number, d = 2) => (Number.isFinite(x) ? x.toFixed(d) : "—");
const pct = (x: number) => (Number.isFinite(x) ? `${x.toFixed(1)}%` : "—");
const monthOf = (ms: number) => new Date(ms).toISOString().slice(0, 7);

/**
 * Paired-day comparison — the mean R/trade of A minus B on each day where BOTH
 * books traded. Day pairing cancels market-regime noise; it is the same test
 * the 6m lab used as its primary measure.
 */
function pairedDayDiff(a: Row[], b: Row[]) {
  const da = new Map<number, { sum: number; n: number }>();
  const db = new Map<number, { sum: number; n: number }>();
  for (const t of a) { const x = da.get(t.day) ?? { sum: 0, n: 0 }; x.sum += t.r; x.n++; da.set(t.day, x); }
  for (const t of b) { const x = db.get(t.day) ?? { sum: 0, n: 0 }; x.sum += t.r; x.n++; db.set(t.day, x); }
  const diffs: number[] = [];
  for (const [day, xa] of da) {
    const xb = db.get(day);
    if (!xb) continue;
    diffs.push(xa.sum / xa.n - xb.sum / xb.n);
  }
  const n = diffs.length;
  if (!n) return { days: 0, diff: NaN, se: NaN, t: NaN, better: 0 };
  const mean = diffs.reduce((x, y) => x + y, 0) / n;
  const sd = Math.sqrt(diffs.reduce((x, y) => x + (y - mean) ** 2, 0) / (n - 1));
  const se = sd / Math.sqrt(n);
  return { days: n, diff: mean, se, t: se > 0 ? mean / se : 0, better: diffs.filter((d) => d > 0).length };
}

function toK(bars: CachedKline[]): Kline[] {
  return bars.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true }) as Kline);
}

function runUniverse(
  cfg: Partial<BacktestConfig>,
  data: Map<string, { k15: Kline[]; k4h: Kline[] }>,
): Row[] {
  const rows: Row[] = [];
  for (const [pair, { k15, k4h }] of data) {
    const res = runBacktest(k15, k4h, cfg);
    for (const t of res.trades) {
      if (t.entryTime < WINDOW_START || t.entryTime >= WINDOW_END) continue;
      rows.push({
        pair,
        side: t.entrySignal.type,
        entryTime: t.entryTime,
        exitTime: t.exitTime ?? t.entryTime,
        reason: t.reason ?? "?",
        r: (t.pnlPercent ?? 0) / R_POINTS,
        day: Math.floor(t.entryTime / 86_400_000),
      });
    }
  }
  return rows;
}

const line = (label: string, s: Stats) =>
  `${label.padEnd(26)} ${String(s.n).padStart(5)} ${pct(s.wr).padStart(7)} ${r3(s.net).padStart(9)} ${r3(s.netPerT).padStart(8)} ` +
  `${num(s.avgWinR).padStart(6)} ${num(s.avgLossR).padStart(6)} ${num(s.pf, 3).padStart(6)} ${num(s.maxDDr, 1).padStart(7)} ${pct(s.maxDDpct).padStart(8)} ${num(s.sharpe, 2).padStart(7)}`;

// ── Main ─────────────────────────────────────────────────────────────────────
async function main(): Promise<void> {
  const t0 = Date.now();
  console.log("══════ VOLATILITY GATE BACKTEST · 2026-03-20 → 2026-09-19 · R-LOCK exit ══════");

  const data = new Map<string, { k15: Kline[]; k4h: Kline[] }>();
  let skipped = 0;
  const since15 = WINDOW_START - WARMUP_15M_BARS * BAR_MS;
  const since4h = WINDOW_START - WARMUP_4H_BARS * 4 * 3_600_000;
  for (const pair of SEP11_25_SNAPSHOT) {
    try {
      const [b15, b4h] = await Promise.all([
        getCachedKlines(pair, "15m", { startMs: since15, endMs: WINDOW_END, localOnly: true }),
        getCachedKlines(pair, "4h", { startMs: since4h, endMs: WINDOW_END, localOnly: true }),
      ]);
      const k15 = toK(b15);
      const k4h = toK(b4h);
      if (k15.length < 200 || k4h.length < 90) { skipped++; continue; }
      data.set(pair, { k15, k4h });
    } catch { skipped++; }
  }
  const barCount = [...data.values()].reduce((a, d) => a + d.k15.length, 0);
  console.log(`loaded ${data.size}/${SEP11_25_SNAPSHOT.length} pairs · ${barCount.toLocaleString()} 15m bars · ${skipped} skipped · ${((Date.now() - t0) / 1000).toFixed(1)}s\n`);

  // ── Anchor 1: parity with the documented 6m numbers (gate OFF) ──────────────
  const off = runUniverse(lockBook(), data);
  const sOff = stats(off);
  console.log("── ANCHOR · gate OFF vs documented 6-month run ──");
  console.log(
    `  this harness: ${sOff.n} trades, net/t ${r3(sOff.netPerT)}   (documented: 3,212 trades, +0.026)`,
  );
  const parityOk = Math.abs(sOff.netPerT - 0.026) < 0.005 && Math.abs(sOff.n - 3212) < 60;
  console.log(`  ${parityOk ? "PARITY OK — the harness reproduces the documented engine" : "PARITY FAILED — do not trust the grid below"}`);
  if (!parityOk) { console.log("\naborting: grid results would not be interpretable."); return; }

  // ── Anchor 2: parity vs the FIXED book too (exact reproduction of the doc) ──
  const fixed = runUniverse({ ...BASE, tpMode: "fixed" }, data);
  const sFixed = stats(fixed);
  console.log(`  fixed 2R: ${sFixed.n} trades, net/t ${r3(sFixed.netPerT)}   (documented: 3,071 trades, −0.065)\n`);

  // ── The grid ────────────────────────────────────────────────────────────────
  // Floor first (journal motivation #1: dead tape), then the ceiling (09-18),
  // then the diagonal. Thresholds bracket the paper book's observed entries
  // (median ATR ~0.93%, bleed day ~1.35%); step 0.1pp ≈ 1 step of the observed
  // spread between the stop cohort (1.01%) and the win cohort (0.86%).
  const FLOORS = [0, 0.3, 0.45, 0.6, 0.75];
  const CEILS = [0, 1.1, 1.25, 1.4, 1.75];
  const arms: { label: string; cfg: Partial<BacktestConfig> }[] = [];
  for (const f of FLOORS) for (const c of CEILS) {
    if (!f && !c) continue; // 0/0 == the anchor
    const parts: string[] = [];
    if (f) parts.push(`floor ${f.toFixed(2)}`);
    if (c) parts.push(`ceil ${c.toFixed(2)}`);
    arms.push({ label: parts.join(" · "), cfg: lockBook({ minAtrPct: f || undefined, maxAtrPct: c || undefined }) });
  }

  console.log("── GRID · R-LOCK exit, gate as the only variable ──");
  console.log("arm                            n     WR      net R  net/t  avgW   avgL    PF  maxDD(R)  maxDD%   Sharpe");
  const results = new Map<string, { rows: Row[]; s: Stats }>();
  results.set("gate OFF (anchor)", { rows: off, s: sOff });
  for (const arm of arms) {
    const rows = runUniverse(arm.cfg, data);
    const s = stats(rows);
    results.set(arm.label, { rows, s });
    console.log(line(arm.label, s));
  }

  // ── Promotion table: vs the anchor, with the paired-day test ────────────────
  console.log("\n── PROMOTION TABLE · gated vs gate-OFF anchor ──");
  console.log("arm                            Δtrades   Δ net R   Δ net/t   blocked-t  paired-days  t       better%");
  const ranked = [...results.entries()]
    .filter(([k]) => k !== "gate OFF (anchor)")
    .map(([k, v]) => {
      const p = pairedDayDiff(v.rows, off);
      return { k, s: v.s, p, dNet: v.s.net - sOff.net, dT: v.s.netPerT - sOff.netPerT, blocked: sOff.n - v.s.n };
    })
    .sort((x, y) => y.dT - x.dT);
  for (const x of ranked) {
    const clears = x.dT > 0 && Math.abs(x.p.t) >= 2;
    console.log(
      `${x.k.padEnd(26)} ${String(-x.blocked).padStart(8)} ${r3(x.dNet).padStart(9)} ${r3(x.dT).padStart(9)} ${String(x.blocked).padStart(10)} ${String(x.p.days).padStart(12)} ${num(x.p.t, 2).padStart(7)} ${(Number.isFinite(x.p.days) ? (100 * x.p.better) / x.p.days : NaN).toFixed(0).padStart(7)}% ${clears ? "← clears bar" : ""}`,
    );
  }

  // ── What the best arm actually removed (winners lost vs bleed saved) ─────────
  const best = ranked[0];
  if (best && best.dT > 0) {
    const offKeys = new Set(off.map((t) => `${t.pair}|${t.entryTime}`));
    const keptKeys = new Set(results.get(best.k)!.rows.map((t) => `${t.pair}|${t.entryTime}`));
    const removed = off.filter((t) => !keptKeys.has(`${t.pair}|${t.entryTime}`));
    const added = results.get(best.k)!.rows.filter((t) => !offKeys.has(`${t.pair}|${t.entryTime}`));
    const removedNet = removed.reduce((a, t) => a + t.r, 0);
    console.log(`\n── AUTOPSY · ${best.k} (best Δ net/t) ──`);
    console.log(`  removed ${removed.length} anchor trades worth ${r3(removedNet)}R  (positive = we dropped LOSSES, negative = we dropped WINNERS)`);
    console.log(`  newly entered ${added.length} trades worth ${r3(added.reduce((a, t) => a + t.r, 0))}R (second-order: freed slots)`);
    console.log(`  removed by side: LONG ${removed.filter((t) => t.side === "LONG").length} / SHORT ${removed.filter((t) => t.side === "SHORT").length}`);
    const removedWinners = removed.filter((t) => t.r > 0);
    console.log(`  removed trades that were WINNERS: ${removedWinners.length} worth ${r3(removedWinners.reduce((a, t) => a + t.r, 0))}R — the price of the gate`);
    console.log(`  removed trades that were LOSERS: ${removed.length - removedWinners.length} worth ${r3(removed.reduce((a, t) => a + t.r, 0) - removedWinners.reduce((a, t) => a + t.r, 0))}R`);
  }

  // ── Monthly stability of the best arm ────────────────────────────────────────
  if (best && best.dT > 0) {
    console.log("\n── BEST ARM BY MONTH (Δ net/t vs anchor) ──");
    const months = [...new Set(off.map((t) => monthOf(t.entryTime)))].sort();
    const rowsB = results.get(best.k)!.rows;
    for (const m of months) {
      const a = off.filter((t) => monthOf(t.entryTime) === m);
      const b = rowsB.filter((t) => monthOf(t.entryTime) === m);
      if (!a.length) continue;
      const dT = (b.length ? b.reduce((x, t) => x + t.r, 0) / b.length : NaN) - a.reduce((x, t) => x + t.r, 0) / a.length;
      console.log(`  ${m}  anchor ${String(a.length).padStart(4)}t ${r3(a.reduce((x, t) => x + t.r, 0) / a.length)}  gated ${String(b.length).padStart(4)}t ${r3(b.length ? b.reduce((x, t) => x + t.r, 0) / b.length : NaN)}  Δ ${r3(dT)}`);
    }
  }

  console.log(`\n(${((Date.now() - t0) / 1000).toFixed(1)}s total)`);
}

main();
