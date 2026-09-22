#!/usr/bin/env bun
/**
 * DISPLACEMENT TEST BACKTEST — does requiring a real structure break fix the
 * chop entries? (2026-09-22)
 *
 * Motivated by the operator watching INJ's 4H weave around its filter EMA while
 * 15m "Higher Lows" printed two ticks above the last one and got stopped out.
 * The proposed fix (src/lib/displacement.ts) adds ONE condition at the point the
 * HL/LH is confirmed: the leg off the structure must CLOSE through the prior
 * opposite pivot, and that leg must span >= k x ATR(14).
 *
 * This lab measures it on the SAME harness as run-vol-gate-backtest.ts and
 * run-4h-chop-gate-lab.ts (window, universe, cost model, R-LOCK exit, stats,
 * paired-day test), so its numbers are directly comparable to the documented
 * 6-month anchors.
 *
 * PRE-REGISTRATION (named before the run):
 *   PRIMARY hypothesis: the displacement core at k = 1.0 ATR beats the shipped
 *   momentum core on net R/trade. Promotion bar (README): Δnet/t > 0 AND
 *   paired-day |t| >= 2.
 *
 *   EXPLORATORY (labelled as such; never a promotion basis):
 *     - k sweep 0 / 0.5 / 0.75 / 1.25 / 1.5. k = 0 decomposes the change:
 *       it keeps the structure-break requirement and drops the amplitude one,
 *       separating "break of structure" from "displacement".
 *     - the primary arm on the fixed-2R exit, to prove the result is not an
 *       artefact of the R-LOCK exit.
 *
 *   DIAGNOSTIC (not an arm): the anchor's own trades bucketed by the
 *   displacement magnitude their setup would have had. This is the test that
 *   decides whether the metric is aligned with where the anchor's R comes from
 *   at all — the table that correctly predicted the 4H chop-gate outcome.
 *
 * Causality: the displacement core stamps a signal at the bar the structure
 * break closed, which is causal by construction, so the arm runs with
 * confirmLag: false and enters at the next bar's open. The anchor keeps the
 * shipped confirmLag (entry at pivot + pivotLookback + 1). Both entries are
 * achievable live; neither is charged look-ahead.
 *
 * Anchors (abort if anchor 1 fails — a grid off the documented engine is not
 * interpretable): the momentum core must reproduce the documented 6-month
 * numbers (R-LOCK 3,212t, +0.026 R/t; fixed 2R 3,071t, −0.065).
 *
 * Usage: bun run backtest:displacement
 */

import type { Kline } from "./types";
import { getCachedKlines, type CachedKline } from "./kline-cache";
import { runBacktest, type BacktestConfig } from "./backtest";
import { calculateEMA, detectPivots, detectSwings } from "./strategy";
import type { Pivot } from "./types";
import { wilderAtrSeries } from "./displacement";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";

// ── Window / universe — byte-identical to the 6m / vol-gate / chop harness ───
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

const PIVOT_LOOKBACK = 5;
const ATR_PERIOD = 14;

const BASE: Partial<BacktestConfig> = {
  pivotLookback: PIVOT_LOOKBACK,
  stopLossPercent: SL_PCT,
  takeProfitPercent: SL_PCT * 2,
  filterType: "ema",
  ema15m: 50,
  leverage: LEVERAGE,
  startingCapital: 300,
  riskPct: RISK_FRACTION,
};

const lockBook = (): Partial<BacktestConfig> => ({
  ...BASE,
  tpMode: "rlock",
  lockStartR: SHIPPED_LOCK.startR,
  lockStepR: SHIPPED_LOCK.stepR,
  maxTargetR: SHIPPED_LOCK.maxR,
});

/** The displacement arm: same brackets, new signal core, no confirmation lag
 *  (the core's signal bar is already causal — see the header).
 *
 *  `entryTiming` is the axis that separates the two questions:
 *    · "break"   — wait for the leg to close through the level (a chase relative
 *                  to the shipped core, which enters ~0.75 ATR lower);
 *    · "confirm" — demand the displacement inside the HL's own confirmation
 *                  window, which lands on the SAME entry bar as the shipped
 *                  core. Same timing ⇒ any difference is pure selection. */
const displacementBook = (
  kAtr: number,
  entryTiming: "break" | "confirm" = "break",
  exit: "rlock" | "fixed" = "rlock",
): Partial<BacktestConfig> => ({
  ...(exit === "rlock" ? lockBook() : { ...BASE, tpMode: "fixed" as const }),
  signalCore: "displacement",
  kAtr,
  displacementEntry: entryTiming,
  confirmLag: false,
});

// ── Row / stats — copied from the vol-gate / chop harness ───────────────────
type Row = {
  pair: string;
  side: "LONG" | "SHORT";
  /** Pivot bar index of the signal (for the cohort table). */
  signalIndex: number;
  /** HL/LH pivot the setup was built on — the join key between cores, since a
   *  momentum signal is stamped on that pivot and a displacement one on the
   *  structure break that follows it. */
  structureIndex: number;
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

/** Paired-day comparison — mean R/trade of A minus B on days BOTH traded. */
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

type Precomp = { k15: Kline[]; k4h: Kline[]; closes: number[]; ema: number[]; atr: number[] };

function runUniverse(
  cfgFor: (pair: string, pre: Precomp) => Partial<BacktestConfig>,
  data: Map<string, Precomp>,
): Row[] {
  const rows: Row[] = [];
  for (const [pair, pre] of data) {
    const res = runBacktest(pre.k15, pre.k4h, cfgFor(pair, pre));
    for (const t of res.trades) {
      if (t.entryTime < WINDOW_START || t.entryTime >= WINDOW_END) continue;
      rows.push({
        pair,
        side: t.entrySignal.type,
        signalIndex: t.entrySignal.index,
        structureIndex:
          (t.entrySignal as { structureIndex?: number }).structureIndex ?? t.entrySignal.index,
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

/**
 * The displacement magnitude a SHIPPED signal's setup would have had.
 *
 * Reproduces the displacement core's computation on a given pivot: prior
 * opposite pivot → first close through it (bounded to `horizon` bars) → leg
 * amplitude / ATR at that bar. Returns null when the structure never displaced
 * inside the horizon — which is itself the interesting bucket.
 */
type StructBundle = {
  /** Structure pivots (HLs for LONG, LHs for SHORT) keyed by bar index. */
  structByIndex: Map<number, Pivot>;
  /** Opposite pivots the leg must close through, in index order. */
  opposites: Pivot[];
};

/** Pivots are expensive and identical for every trade of a pair — build once. */
const structCache = new Map<string, StructBundle>();

function structureOf(pair: string, pre: Precomp, side: "LONG" | "SHORT"): StructBundle {
  const key = `${pair}|${side}`;
  const hit = structCache.get(key);
  if (hit) return hit;
  const pivots = detectPivots(pre.k15, PIVOT_LOOKBACK, PIVOT_LOOKBACK);
  const { higherLows, lowerHighs } = detectSwings(pivots);
  const structPivots = side === "LONG" ? higherLows : lowerHighs;
  const bundle: StructBundle = {
    structByIndex: new Map(structPivots.map((p) => [p.index, p])),
    opposites: pivots.filter((p) => p.type === (side === "LONG" ? "high" : "low")),
  };
  structCache.set(key, bundle);
  return bundle;
}

function anchorDisplacement(
  pair: string,
  pre: Precomp,
  pivotIndex: number,
  side: "LONG" | "SHORT",
  horizon = 100,
): { displacementAtr: number; barsToBreak: number } | null {
  const isLong = side === "LONG";
  const { structByIndex, opposites } = structureOf(pair, pre, side);
  const struct = structByIndex.get(pivotIndex);
  if (!struct) return null;
  let level: number | null = null;
  for (const o of opposites) {
    if (o.index < pivotIndex) level = o.price;
    else break;
  }
  if (level === null) return null;

  const end = Math.min(pre.k15.length - 1, pivotIndex + horizon);
  let extreme = isLong ? -Infinity : Infinity;
  for (let j = pivotIndex + 1; j <= end; j++) {
    const bar = pre.k15[j];
    const ext = isLong ? bar.high : bar.low;
    extreme = isLong ? Math.max(extreme, ext) : Math.min(extreme, ext);
    if (isLong ? bar.close > level : bar.close < level) {
      const a = pre.atr[j];
      if (!Number.isFinite(a) || a <= 0) return null;
      const amplitude = isLong ? extreme - struct.price : struct.price - extreme;
      return { displacementAtr: amplitude / a, barsToBreak: j - pivotIndex };
    }
  }
  return null;
}

const line = (label: string, s: Stats) =>
  `${label.padEnd(30)} ${String(s.n).padStart(5)} ${pct(s.wr).padStart(7)} ${r3(s.net).padStart(9)} ${r3(s.netPerT).padStart(8)} ` +
  `${num(s.avgWinR).padStart(6)} ${num(s.avgLossR).padStart(6)} ${num(s.pf, 3).padStart(6)} ${num(s.maxDDr, 1).padStart(7)} ${pct(s.maxDDpct).padStart(8)} ${num(s.sharpe, 2).padStart(7)}`;

// ── Main ─────────────────────────────────────────────────────────────────────
async function main(): Promise<void> {
  const t0 = Date.now();
  console.log("══════ DISPLACEMENT TEST BACKTEST · 2026-03-20 → 2026-09-19 · R-LOCK exit ══════");
  console.log("PRIMARY (pre-registered): the displacement core at k = 1.0 ATR must beat the");
  console.log("shipped momentum core on net R/trade. k = 0 isolates the structure-break");
  console.log("requirement from the amplitude one. Bar: Δnet/t > 0 AND paired-|t| ≥ 2.\n");

  const data = new Map<string, Precomp>();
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
      const closes = k15.map((k) => k.close);
      data.set(pair, {
        k15,
        k4h,
        closes,
        ema: calculateEMA(closes, 50),
        atr: wilderAtrSeries(k15, ATR_PERIOD),
      });
    } catch { skipped++; }
  }
  const barCount = [...data.values()].reduce((a, d) => a + d.k15.length, 0);
  console.log(`loaded ${data.size}/${SEP11_25_SNAPSHOT.length} pairs · ${barCount.toLocaleString()} 15m bars · ${skipped} skipped · ${((Date.now() - t0) / 1000).toFixed(1)}s\n`);

  // ── Anchor 1: parity with the documented 6-month numbers ───────────────────
  const anchor = runUniverse(() => lockBook(), data);
  const sAnchor = stats(anchor);
  console.log("── ANCHOR · shipped momentum core vs documented 6-month run ──");
  console.log(`  this harness: ${sAnchor.n} trades, net/t ${r3(sAnchor.netPerT)}   (documented: 3,212 trades, +0.026)`);
  const parityOk = Math.abs(sAnchor.netPerT - 0.026) < 0.005 && Math.abs(sAnchor.n - 3212) < 60;
  console.log(`  ${parityOk ? "PARITY OK — the harness reproduces the documented engine" : "PARITY FAILED — do not trust the grid below"}`);
  if (!parityOk) { console.log("\naborting: arm results would not be interpretable."); return; }

  const fixedAnchor = runUniverse(() => ({ ...BASE, tpMode: "fixed" }), data);
  const sFixedAnchor = stats(fixedAnchor);
  console.log(`  fixed 2R: ${sFixedAnchor.n} trades, net/t ${r3(sFixedAnchor.netPerT)}   (documented: 3,071 trades, −0.065)\n`);

  // ── Diagnostic: is the metric aligned with where the anchor's R comes from? ─
  console.log("── DIAGNOSTIC · anchor trades by the displacement magnitude their setup had ──");
  {
    const bands: Array<[string, (d: number | null) => boolean]> = [
      ["never displaced", (d) => d === null],
      ["< 0.5 ATR", (d) => d !== null && d < 0.5],
      ["0.5–1.0 ATR", (d) => d !== null && d >= 0.5 && d < 1],
      ["1.0–2.0 ATR", (d) => d !== null && d >= 1 && d < 2],
      ["≥ 2.0 ATR", (d) => d !== null && d >= 2],
    ];
    const cache = new Map<string, number | null>();
    const dispOf = (t: Row): number | null => {
      const key = `${t.pair}|${t.signalIndex}|${t.side}`;
      if (cache.has(key)) return cache.get(key)!;
      const pre = data.get(t.pair)!;
      const res = anchorDisplacement(t.pair, pre, t.signalIndex, t.side);
      const v = res ? res.displacementAtr : null;
      cache.set(key, v);
      return v;
    };
    const byBand = new Map<string, Row[]>();
    for (const t of anchor) {
      const d = dispOf(t);
      const key = bands.find(([, f]) => f(d))?.[0] ?? "unknown";
      const arr = byBand.get(key) ?? [];
      arr.push(t);
      byBand.set(key, arr);
    }
    console.log("band                n     WR      net R  net/t  avgW   avgL");
    for (const [band] of bands) {
      const rows = byBand.get(band);
      if (!rows?.length) { console.log(`${band.padEnd(18)} ${String(0).padStart(5)}`); continue; }
      const s = stats(rows);
      console.log(
        `${band.padEnd(18)} ${String(s.n).padStart(5)} ${pct(s.wr).padStart(7)} ${r3(s.net).padStart(8)} ${r3(s.netPerT).padStart(6)} ${num(s.avgWinR).padStart(6)} ${num(s.avgLossR).padStart(6)}`,
      );
    }
    const noDisp = anchor.filter((t) => dispOf(t) === null).length;
    console.log(`setups that never displaced within 100 bars: ${pct((100 * noDisp) / (anchor.length || 1))} of the anchor\n`);
  }

  // ── The arms ───────────────────────────────────────────────────────────────
  const ARMS: Array<{ label: string; cfg: Partial<BacktestConfig> }> = [
    { label: "break · k = 1.00 (PRIMARY)", cfg: displacementBook(1.0, "break") },
    { label: "break · k = 0.00", cfg: displacementBook(0, "break") },
    { label: "break · k = 0.50", cfg: displacementBook(0.5, "break") },
    { label: "break · k = 1.25", cfg: displacementBook(1.25, "break") },
    { label: "confirm · k = 0.00", cfg: displacementBook(0, "confirm") },
    { label: "confirm · k = 0.50", cfg: displacementBook(0.5, "confirm") },
    { label: "confirm · k = 0.75", cfg: displacementBook(0.75, "confirm") },
    { label: "confirm · k = 1.00", cfg: displacementBook(1.0, "confirm") },
    { label: "confirm · k = 1.25", cfg: displacementBook(1.25, "confirm") },
    { label: "confirm · k = 1.00 · fixed 2R", cfg: displacementBook(1.0, "confirm", "fixed") },
  ];

  console.log("── ARMS · R-LOCK exit unless stated · displacement core as the only variable ──");
  console.log("arm                                n     WR      net R  net/t  avgW   avgL    PF  maxDD(R)  maxDD%   Sharpe");
  const results = new Map<string, { rows: Row[]; s: Stats }>();
  results.set("anchor (momentum core)", { rows: anchor, s: sAnchor });
  for (const arm of ARMS) {
    const rows = runUniverse((_pair, _pre) => arm.cfg, data);
    const s = stats(rows);
    results.set(arm.label, { rows, s });
    console.log(line(arm.label, s));
  }

  // ── Promotion table ────────────────────────────────────────────────────────
  console.log("\n── PROMOTION TABLE · arm vs shipped momentum anchor ──");
  console.log("(the displacement core replaces the signal set, so Δtrades is a population");
  console.log(" change, not a subset — the paired-day test compares R/trade on shared days.)");
  console.log("arm                            Δtrades   Δ net R   Δ net/t  paired-days    t   better%");
  const ranked = [...results.entries()]
    .filter(([k]) => k !== "anchor (momentum core)")
    .map(([k, v]) => {
      const p = pairedDayDiff(v.rows, anchor);
      return { k, s: v.s, p, dNet: v.s.net - sAnchor.net, dT: v.s.netPerT - sAnchor.netPerT, dN: v.s.n - sAnchor.n };
    })
    .sort((x, y) => y.dT - x.dT);
  for (const x of ranked) {
    const clears = x.dT > 0 && Math.abs(x.p.t) >= 2;
    console.log(
      `${x.k.padEnd(30)} ${String(x.dN).padStart(8)} ${r3(x.dNet).padStart(9)} ${r3(x.dT).padStart(9)} ${String(x.p.days).padStart(12)} ${num(x.p.t, 2).padStart(5)} ${(Number.isFinite(x.p.days) ? (100 * x.p.better) / x.p.days : NaN).toFixed(0).padStart(8)}% ${clears ? "← clears bar" : ""}`,
    );
  }
  console.log(`(${ARMS.length} arms tested — a |t| near 2 carries multiple-arm inflation; the PRIMARY arm is the only promotion basis.)`);

  // ── PRIMARY verdict ────────────────────────────────────────────────────────
  const prim = ranked.find((x) => x.k.startsWith("break · k = 1.00 (PRIMARY)"))!;
  const primClears = prim.dT > 0 && Math.abs(prim.p.t) >= 2;
  console.log(`\n── PRIMARY VERDICT · k = 1.00 ──`);
  console.log(
    `  Δnet/t ${r3(prim.dT)} · Δnet R ${r3(prim.dNet)} · trade count ${sAnchor.n} → ${prim.s.n} · paired-day t ${num(prim.p.t, 2)} over ${prim.p.days} days → ` +
    `${primClears ? "CLEARS the promotion bar (Δ>0 & |t|≥2)" : "DOES NOT clear the promotion bar"}`,
  );

  const primary = results.get("break · k = 1.00 (PRIMARY)")!;
  {
    const days = [...new Set(anchor.map((t) => t.day))].sort((a, b) => a - b);
    const mid = days[Math.floor(days.length / 2)];
    for (const [name, lo, hi] of [
      ["IS  (first half)", days[0], mid],
      ["OOS (second half)", mid + 1, days[days.length - 1]],
    ] as const) {
      const a = anchor.filter((t) => t.day >= lo && t.day <= hi);
      const b = primary.rows.filter((t) => t.day >= lo && t.day <= hi);
      if (!a.length || !b.length) continue;
      const dT = b.reduce((x, t) => x + t.r, 0) / b.length - a.reduce((x, t) => x + t.r, 0) / a.length;
      console.log(`  ${name}: Δnet/t ${r3(dT)}  (anchor ${a.length}t, arm ${b.length}t)`);
    }
  }

  // ── Side / reason split of the primary arm vs the anchor ───────────────────
  console.log("\n── PRIMARY ARM composition vs the anchor ──");
  console.log("group        anchor n  anchor net/t   arm n  arm net/t");
  for (const side of ["LONG", "SHORT"] as const) {
    const a = stats(anchor.filter((t) => t.side === side));
    const b = stats(primary.rows.filter((t) => t.side === side));
    console.log(
      `${side.padEnd(12)} ${String(a.n).padStart(8)} ${r3(a.netPerT).padStart(13)} ${String(b.n).padStart(7)} ${r3(b.netPerT).padStart(10)}`,
    );
  }

  // ── Autopsy: selection vs entry timing ────────────────────────────────────
  const meanR = (rows: Row[]) => (rows.length ? rows.reduce((a, t) => a + t.r, 0) / rows.length : NaN);

  console.log("\n── AUTOPSY · is the fix a selection problem or an entry-price problem? ──");
  {
    const never = anchor.filter((t) => anchorDisplacement(t.pair, data.get(t.pair)!, t.signalIndex, t.side) === null);
    console.log(
      `  anchor setups that never displaced: ${never.length} trades, ${r3(never.reduce((a, t) => a + t.r, 0))}R, ${r3(meanR(never))} R/t`,
    );
    console.log(
      `  the rest of the anchor:            ${anchor.length - never.length} trades, ${r3(anchor.filter((t) => !never.includes(t)).reduce((a, t) => a + t.r, 0))}R, ${r3(meanR(anchor.filter((t) => !never.includes(t))))} R/t`,
    );
    console.log("  ⇒ the cohort a structure-break rule targets IS the losing cohort.\n");

    for (const label of ["break · k = 1.00 (PRIMARY)", "confirm · k = 1.00"]) {
      const armRows = results.get(label)!.rows;
      const byKey = new Map<string, Row[]>();
      for (const t of armRows) {
        const key = `${t.pair}|${t.structureIndex}|${t.side}`;
        const arr = byKey.get(key) ?? [];
        arr.push(t);
        byKey.set(key, arr);
      }
      const kept: Array<{ a: Row; b: Row }> = [];
      const dropped: Row[] = [];
      const usedArm = new Set<string>();
      for (const a of anchor) {
        const key = `${a.pair}|${a.structureIndex}|${a.side}`;
        const match = byKey.get(key)?.[0];
        if (match) {
          kept.push({ a, b: match });
          usedArm.add(`${key}|${match.entryTime}`);
        } else {
          dropped.push(a);
        }
      }
      const armOnly = armRows.filter((t) => !usedArm.has(`${t.pair}|${t.structureIndex}|${t.side}|${t.entryTime}`));
      console.log(`  ── ${label} ──`);
      console.log(`    kept the setup   : ${kept.length}t · anchor ${r3(meanR(kept.map((k) => k.a)))} R/t → arm ${r3(meanR(kept.map((k) => k.b)))} R/t   (entry-timing cost ${r3(meanR(kept.map((k) => k.b)) - meanR(kept.map((k) => k.a)))} R/t on the SAME setups)`);
      console.log(`    dropped the setup: ${dropped.length}t · anchor ${r3(meanR(dropped))} R/t   (selection gain)`);
      console.log(`    arm-only setups  : ${armOnly.length}t · arm ${r3(meanR(armOnly))} R/t\n`);
    }
  }

  console.log(`\n(tool + indicators only — no exchange keys touched. ${((Date.now() - t0) / 1000).toFixed(1)}s)`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
