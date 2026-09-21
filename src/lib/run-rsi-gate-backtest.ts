#!/usr/bin/env bun
/**
 * 15M RSI PULLBACK GATE — 6-MONTH BACKTEST (2026-09-21).
 *
 * QUESTION IT ANSWERS
 *   Should the entry read 15m RSI as a pullback filter — block entries into a
 *   blow-off (RSI already extended) or into a broken tape (RSI collapsed and
 *   the pullback resumed) — and if so at which period and which bounds?
 *   Follows run-rsi-pullback-lab.ts, which measured the same idea on the real
 *   paper + live ledgers (short windows: 8 days / 2 days) and found the two
 *   books disagree in sign. This harness is the repo's strongest instrument:
 *   25 pairs × 6 months × ~3,200 spec trades, costs and confirmLag on.
 *
 * SAME HARNESS as run-vol-gate-backtest.ts / run-cooldown-backtest.ts (window,
 * universe, cost model, confirmLag, R conversion), extended with ONE variable:
 * backtest.ts rsiPeriod / rsiLongMin / rsiLongMax / rsiShortMin / rsiShortMax —
 * a side-specific gate on the SIGNAL bar's Wilder RSI, fail-closed on warm-up.
 *
 * TWO ANCHORS before any number is interesting:
 *   1. PARITY  — a gate-free run of THIS harness must reproduce the documented
 *      6-month numbers (lock 3,212t/+0.026 R/t; fixed 3,071t/−0.065 R/t).
 *   2. SHIPPED — every grid arm runs the R-LOCK exit (1.5R / 0.25 / 6R), the
 *      exit policy both books actually run.
 *
 * WHAT THIS DOES NOT MEASURE (stated up front, same as every other lab here):
 *   the SPEC entry (EMA50 break + HL/LH), not the flow-score entry the books
 *   actually trade — the flow/book inputs have no history. A gate that passes
 *   here is a candidate for the books, re-validated on forward paper data; one
 *   that fails here is dead.
 *
 * Promotion bar (repo standard): Δ net/t > 0 AND paired-day |t| ≥ 2.
 *
 * Usage: bun run backtest:rsigate
 *        bun run backtest:rsigate -- --periods=7,14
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

const lockBook = (gate: Partial<BacktestConfig> = {}): Partial<BacktestConfig> => ({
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

/** Paired-day comparison — mean R/trade of A minus B on days where BOTH traded. */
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
  `${label.padEnd(24)} ${String(s.n).padStart(5)} ${pct(s.wr).padStart(7)} ${r3(s.net).padStart(9)} ${r3(s.netPerT).padStart(8)} ` +
  `${num(s.pf, 3).padStart(6)} ${num(s.maxDDr, 1).padStart(7)} ${pct(s.maxDDpct).padStart(8)} ${num(s.sharpe, 2).padStart(7)}`;

/** Gate shapes, applied identically to every period. */
const SHAPES: { key: string; gate: Partial<BacktestConfig> }[] = [
  // LONG ceiling — the user's "don't buy the blow-off" reading.
  { key: "Lmax65", gate: { rsiLongMax: 65 } },
  { key: "Lmax70", gate: { rsiLongMax: 70 } },
  { key: "Lmax75", gate: { rsiLongMax: 75 } },
  // LONG floor — "don't buy a broken tape" (pullback has resumed).
  { key: "Lmin40", gate: { rsiLongMin: 40 } },
  { key: "Lmin45", gate: { rsiLongMin: 45 } },
  { key: "Lmin50", gate: { rsiLongMin: 50 } },
  // LONG band — "only enter mid-range": not extended, not broken.
  { key: "Lband40-70", gate: { rsiLongMin: 40, rsiLongMax: 70 } },
  { key: "Lband40-75", gate: { rsiLongMin: 40, rsiLongMax: 75 } },
  { key: "Lband45-70", gate: { rsiLongMin: 45, rsiLongMax: 70 } },
  // SHORT mirror.
  { key: "Smax60", gate: { rsiShortMax: 60 } },
  { key: "Smin30", gate: { rsiShortMin: 30 } },
  { key: "Sband30-60", gate: { rsiShortMin: 30, rsiShortMax: 60 } },
  // Both sides at once (the "symmetric pullback filter").
  { key: "both70/30", gate: { rsiLongMax: 70, rsiShortMin: 30 } },
];

function parseArgs(argv: string[]) {
  const get = (name: string, fallback: string) => {
    const hit = argv.find((a) => a.startsWith(`--${name}=`));
    return hit ? hit.slice(name.length + 3) : fallback;
  };
  return {
    periods: get("periods", "5,7,14,21")
      .split(",")
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n) && n >= 2),
    shapes: get("shapes", "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  };
}

// ── Main ─────────────────────────────────────────────────────────────────────
async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const t0 = Date.now();
  console.log("══════ 15M RSI PULLBACK GATE · 2026-03-20 → 2026-09-19 · R-LOCK exit ══════");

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

  // ── Anchor 1: parity with the documented 6m numbers (gate OFF) ─────────────
  const off = runUniverse(lockBook(), data);
  const sOff = stats(off);
  console.log("── ANCHOR · RSI gate OFF vs documented 6-month run ──");
  console.log(`  this harness: ${sOff.n} trades, net/t ${r3(sOff.netPerT)}   (documented: 3,212 trades, +0.026)`);
  const parityOk = Math.abs(sOff.netPerT - 0.026) < 0.005 && Math.abs(sOff.n - 3212) < 60;
  console.log(`  ${parityOk ? "PARITY OK — the harness reproduces the documented engine" : "PARITY FAILED — do not trust the grid below"}`);
  if (!parityOk) { console.log("\naborting: grid results would not be interpretable."); return; }

  // ── Anchor 2: the FIXED book parity (exact reproduction of the doc) ────────
  const fixed = runUniverse({ ...BASE, tpMode: "fixed" }, data);
  const sFixed = stats(fixed);
  console.log(`  fixed 2R: ${sFixed.n} trades, net/t ${r3(sFixed.netPerT)}   (documented: 3,071 trades, −0.065)\n`);
  console.log(`  side mix: LONG ${off.filter((t) => t.side === "LONG").length} · SHORT ${off.filter((t) => t.side === "SHORT").length}\n`);

  const shapes = args.shapes.length
    ? SHAPES.filter((s) => args.shapes.includes(s.key))
    : SHAPES;

  type Arm = { key: string; period: number; rows: Row[]; s: Stats };
  const arms: Arm[] = [];
  for (const period of args.periods) {
    for (const shape of shapes) {
      const cfg = lockBook({ rsiPeriod: period, ...shape.gate });
      const rows = runUniverse(cfg, data);
      arms.push({ key: `${shape.key}@p${period}`, period, rows, s: stats(rows) });
    }
  }

  console.log("── GRID · R-LOCK exit, 15m RSI gate as the only variable ──");
  console.log("arm                     n     WR      net R  net/t     PF  maxDD(R)   maxDD%   Sharpe");
  for (const a of arms) console.log(line(a.key, a.s));

  // ── Promotion table ───────────────────────────────────────────────────────
  console.log("\n── PROMOTION TABLE · gated vs gate-OFF anchor ──");
  console.log("arm                     Δtrades   Δ net R   Δ net/t   Δ maxDD(R)  days   t      better%  verdict");
  const ranked = arms
    .map((a) => {
      const p = pairedDayDiff(a.rows, off);
      const dT = a.s.netPerT - sOff.netPerT;
      const clears = dT > 0 && Math.abs(p.t) >= 2;
      const harms = dT < 0 && Math.abs(p.t) >= 2;
      return {
        a, p, dT,
        dNet: a.s.net - sOff.net,
        dDD: a.s.maxDDr - sOff.maxDDr,
        verdict: clears ? "← clears bar" : harms ? "← reliably WORSE" : "",
      };
    })
    .sort((x, y) => y.dT - x.dT);
  for (const x of ranked) {
    console.log(
      `${x.a.key.padEnd(22)} ${String(x.a.s.n - sOff.n).padStart(8)} ${r3(x.dNet).padStart(9)} ${r3(x.dT).padStart(9)} ${r3(x.dDD).padStart(11)} ` +
      `${String(x.p.days).padStart(5)} ${num(x.p.t, 2).padStart(6)} ${(x.p.days ? ((100 * x.p.better) / x.p.days).toFixed(0) : "—").padStart(6)}%  ${x.verdict}`,
    );
  }

  // ── Per-period best, to locate a "sweet spot" ─────────────────────────────
  console.log("\n── BEST ARM PER PERIOD ──");
  console.log("period  best shape        Δ net/t    t    | worst shape       Δ net/t    t");
  for (const period of args.periods) {
    const inP = ranked.filter((x) => x.a.period === period);
    if (!inP.length) continue;
    const best = inP[0];
    const worst = inP[inP.length - 1];
    console.log(
      String(period).padEnd(8) + best.a.key.replace(/@p\d+$/, "").padEnd(18) +
      r3(best.dT).padStart(7) + num(best.p.t, 2).padStart(7) + "  | " +
      worst.a.key.replace(/@p\d+$/, "").padEnd(18) + r3(worst.dT).padStart(7) + num(worst.p.t, 2).padStart(7),
    );
  }

  // ── Drawdown ranking (does it help the DD the way the vol floor did?) ─────
  console.log("\n── DRAWDOWN RANKING (most DD removed first, top 6) ──");
  for (const x of [...ranked].sort((a, b) => a.dDD - b.dDD).slice(0, 6)) {
    console.log(
      `${x.a.key.padEnd(22)} maxDD ${num(x.a.s.maxDDr, 1)}R (${pct(x.a.s.maxDDpct)})  Δ ${r3(x.dDD)}R  net/t ${r3(x.a.s.netPerT)} (${r3(x.dT)})`,
    );
  }

  // ── Autopsy of the best arm ───────────────────────────────────────────────
  const best = ranked[0];
  if (best) {
    const offKeys = new Set(off.map((t) => `${t.pair}|${t.entryTime}`));
    const keptKeys = new Set(best.a.rows.map((t) => `${t.pair}|${t.entryTime}`));
    const removed = off.filter((t) => !keptKeys.has(`${t.pair}|${t.entryTime}`));
    const added = best.a.rows.filter((t) => !offKeys.has(`${t.pair}|${t.entryTime}`));
    const remWinners = removed.filter((t) => t.r > 0);
    const remLosers = removed.filter((t) => t.r <= 0);
    console.log(`\n── AUTOPSY · ${best.a.key} (best Δ net/t) ──`);
    console.log(`  removed ${removed.length} anchor trades worth ${r3(removed.reduce((x, t) => x + t.r, 0))}R (positive = dropped LOSSES)`);
    console.log(`    of those: ${remWinners.length} winners ${r3(remWinners.reduce((x, t) => x + t.r, 0))}R — the price of the gate`);
    console.log(`              ${remLosers.length} losers  ${r3(remLosers.reduce((x, t) => x + t.r, 0))}R — the bleed it saved`);
    console.log(`  removed by side: LONG ${removed.filter((t) => t.side === "LONG").length} / SHORT ${removed.filter((t) => t.side === "SHORT").length}`);
    console.log(`  newly entered ${added.length} trades worth ${r3(added.reduce((x, t) => x + t.r, 0))}R (second-order: freed slots)`);

    console.log("\n── BEST ARM BY MONTH (Δ net/t vs anchor) ──");
    const months = [...new Set(off.map((t) => monthOf(t.entryTime)))].sort();
    for (const m of months) {
      const a = off.filter((t) => monthOf(t.entryTime) === m);
      const b = best.a.rows.filter((t) => monthOf(t.entryTime) === m);
      if (!a.length) continue;
      const dT = (b.length ? b.reduce((x, t) => x + t.r, 0) / b.length : NaN) - a.reduce((x, t) => x + t.r, 0) / a.length;
      console.log(`  ${m}  anchor ${String(a.length).padStart(4)}t ${r3(a.reduce((x, t) => x + t.r, 0) / a.length)}  gated ${String(b.length).padStart(4)}t ${r3(b.length ? b.reduce((x, t) => x + t.r, 0) / b.length : NaN)}  Δ ${r3(dT)}`);
    }
  }

  console.log(`\n(${((Date.now() - t0) / 1000).toFixed(1)}s total)`);
}

main().catch((e) => { console.error(e); process.exit(1); });
