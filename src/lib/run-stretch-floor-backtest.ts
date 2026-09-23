#!/usr/bin/env bun
/**
 * STRETCH FLOOR BACKTEST — does vetoing entries on the WRONG SIDE of the fast
 * EMA improve the book? (2026-09-23)
 *
 * WHY IT EXISTS. The stretch-floor gate (shipped 2026-09-22, REMOVED 2026-09-23
 * after this lab failed it) was validated only by a COUNTERFACTUAL: the
 * EMA-shape lab filtered the books' own RECORDED trades by the feature and
 * re-read their R (394 closed LONGs, 9 days). That is not a backtest — it
 * cannot free a slot, cannot take the trade that the removed one displaced, and
 * cannot see a bad entry it would have allowed. The chop gate was held to a
 * 6-month A/B on this exact harness and FAILED it; the stretch floor gets the
 * same instrument, so its shipped status is decided by the same bar.
 *
 * SAME HARNESS as run-4h-chop-gate-lab.ts / run-vol-gate-backtest.ts (window,
 * universe, cost model, confirmLag, R-LOCK exit, stats, paired-day test),
 * extended with ONE new variable fed through the audited `entryVeto` hook
 * (backtest.ts) so the book is RE-SIMULATED with freed slots rather than
 * post-hoc subtracted.
 *
 * PRE-REGISTRATION (named before the run):
 *   PRIMARY hypothesis: the shipped gate — block a side when its side-signed
 *   price-vs-EMA7 distance at the SIGNAL bar is below the 0% floor (LONG under
 *   the fast EMA, SHORT above it). EMA7 is the live row's fast EMA and the one
 *   feature the shape lab ranked (+0.132 Spearman); the floor is exactly what
 *   the removed `stretchFloorVerdict` implemented, so the measured arm and the
 *   shipped rule could not drift (the constants are inlined below).
 *
 *   EXPLORATORY (never a promotion basis, labelled as such in the output):
 *     - floor −0.25% / −0.75% (is 0% too strict on this book?)
 *     - per-side 0% (LONG-only / SHORT-only — is one side the bleed?)
 *     - the answer to "is EMA 30 worth anything?": block LONG while the EMA30
 *       slope is non-positive (and the SHORT mirror). The shape lab says the
 *       slope carries no order (+0.016); this asks the 6-month book.
 *
 *   CONTROL: the same rule at a −5% floor must be a near-no-op. If a mostly
 *   unreachable threshold still "improves" the book, the harness is flattering
 *   the gate and every arm below is unreadable.
 *
 * ⚠ WHAT THIS BOOK IS. `ema15m: 50` — the ORIGINAL EMA-break core, not layer2's
 * scored entry. That is the proxy every gate in this project has been judged
 * on (the chop gate included), and it is why `backtest:6m` reports no layer-2
 * score knob. The cohort table below re-reads the shape lab's claim on THIS
 * book; the arms then price the veto on it. Both are stated as such.
 *
 * Causality / fail-open contracts:
 *   - both reads use the SIGNAL bar (already closed at decision time) and a
 *     causal prefix (EMA seeded on the first cached close, exactly like the
 *     engines' `ema()`); a missing/non-finite read → ALLOW, matching
 *     the verdict's fail-open contract.
 *   - entry lag and costs are the harness defaults (confirmLag true, COSTS).
 *
 * Anchors (abort if anchor 1 fails — a grid off the documented engine is not
 * interpretable): gate-OFF must reproduce the documented 6-month numbers
 * (lock 3,212t ±60, +0.026 R/t ±0.005); the fixed-2R book is reported too
 * (3,071t, −0.065).
 *
 * Promotion bar (README): PRIMARY arm Δ net/t > 0 AND paired-day |t| ≥ 2.
 * Nine arms are tested, so any |t| near 2 carries multiple-arm inflation —
 * stated in the output, not hidden.
 *
 * Usage: bun run backtest:stretchfloor
 */

import type { Kline } from "./types";
import { getCachedKlines, type CachedKline } from "./kline-cache";
import { runBacktest, type BacktestConfig } from "./backtest";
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

const lockBook = (): Partial<BacktestConfig> => ({
  ...BASE,
  tpMode: "rlock",
  lockStartR: SHIPPED_LOCK.startR,
  lockStepR: SHIPPED_LOCK.stepR,
  maxTargetR: SHIPPED_LOCK.maxR,
});

// ── The two EMA reads (pure, causal-prefix) ──────────────────────────────────

/** EMA seeded on the FIRST close, then recursed — the engines' `ema()`. */
function emaSeedFirst(closes: number[], period: number): number[] {
  const out = new Array<number>(closes.length).fill(NaN);
  if (closes.length === 0) return out;
  const k = 2 / (period + 1);
  let e = closes[0];
  out[0] = e;
  for (let i = 1; i < closes.length; i++) {
    e = closes[i] * k + e * (1 - k);
    out[i] = e;
  }
  return out;
}

/**
 * The measured arm, INLINED because the gate this lab tested was removed from
 * the tree on 2026-09-23 — after this lab failed it (`STRETCH_FLOOR_JOURNAL.md`
 * §7/§8). It is kept as the falsification record for the EMA-shape family: any
 * future version of this idea must clear this harness before it is believed.
 *   FAST_EMA = 7  — the live row's fast EMA, the period the arm was fitted on
 *                   (the lab reads it directly; the removed gate read cfg.emaFast)
 *   FLOOR    = 0  — block only what sits UNDER the fast EMA
 */
const FAST_EMA = 7;
/** The period the USER asked about, for the slope arm. */
const SLOW_EMA = 30;
/** Slope lookback in closed 15m bars (6 = 90 min). */
const SLOPE_LOOKBACK = 6;

/**
 * SIDE-SIGNED price-vs-fast-EMA distance in %, the engine's exact convention
 * (computeLayer2Signal): LONG = (close − ema)/ema, SHORT = (ema − close)/ema.
 * Positive = price is on the side the entry wants it. undefined when the read
 * is not knowable (short history / non-finite) → caller ALLOWS.
 */
function stretchAt(pre: Precomp, i: number, side: "LONG" | "SHORT"): number | undefined {
  const e = pre.eFast[i];
  const c = pre.closes15[i];
  if (!Number.isFinite(e) || e <= 0 || !Number.isFinite(c) || c <= 0) return undefined;
  return side === "LONG" ? ((c - e) / e) * 100 : ((e - c) / e) * 100;
}

/** EMA30 slope over the last `SLOPE_LOOKBACK` closed 15m bars, %. */
function slope30At(pre: Precomp, i: number): number | undefined {
  const j = i - SLOPE_LOOKBACK;
  if (j < 0) return undefined;
  const now = pre.eSlow[i];
  const ago = pre.eSlow[j];
  if (!Number.isFinite(now) || !Number.isFinite(ago) || ago <= 0) return undefined;
  return ((now - ago) / ago) * 100;
}

// ── Arms ─────────────────────────────────────────────────────────────────────

/** The BOOK-RUN WINDOW the session journal fixed: 17:00 → 12:59Z (1:00 AM – 8:59 PM
 *  PHT). Entries at 13:00–16:59Z are the blocked `ldn-ny` bucket. */
function inRunWindow(ms: number): boolean {
  const h = new Date(ms).getUTCHours();
  return h >= 17 || h <= 12;
}

const windowName = (inWin: boolean) => (inWin ? "17:00-12:59Z KEPT" : "13:00-16:59Z BLOCKED");

type Arm = {
  label: string;
  /** Blocks when the side-signed stretch is below this % (the shipped shape). */
  floor?: number;
  /** Restrict the arm to one side; the other is never blocked. */
  only?: "LONG" | "SHORT";
  /** EMA30-slope arm: block the side that fights the slow EMA's slope. */
  slope?: "counter" | "with";
  /** Only act inside the run window (the gate the user asked about). */
  onlyInWindow?: boolean;
  /** Near-unreachable floor — the harness sanity control. */
  control?: boolean;
};

const FLOOR = 0;
const PRIMARY: Arm = { label: "stretch < 0% · both", floor: FLOOR };

const ARMS: Arm[] = [
  PRIMARY,
  { label: "stretch < −0.25% · both", floor: -0.25 },
  { label: "stretch < −0.75% · both", floor: -0.75 },
  { label: "stretch < 0% · LONG", floor: 0, only: "LONG" },
  { label: "stretch < 0% · SHORT", floor: 0, only: "SHORT" },
  // The user's EMA 30 question, on the 6-month book: a non-positive EMA30
  // slope blocks the side that fights it (LONG = counter to a flat/falling
  // slow EMA). The shape lab measured this feature at Spearman +0.016 on the
  // recorded book; this is what it does to a re-simulated one.
  { label: "EMA30 slope · block LONG", slope: "counter", only: "LONG" },
  { label: "EMA30 slope · block SHORT", slope: "counter", only: "SHORT" },
  // Control: 5% below the fast EMA. On this book that is a near-no-op; if it
  // still lifts the book, the harness is flattering every arm above.
  { label: "CONTROL floor −5% · both", floor: -5, control: true },
  // ── WINDOW-CONDITIONAL (the user's question: the live book only runs
  //    17:00–12:59Z, so does the floor work THERE, where the entries actually
  //    are? A gate that only earns its keep outside the run window is not a
  //    scoring change — it is a session cut the session journal already made.)
  { label: "stretch < 0% · both · IN-WINDOW", floor: 0, onlyInWindow: true },
  { label: "stretch < 0% · LONG · IN-WINDOW", floor: 0, only: "LONG", onlyInWindow: true },
  { label: "stretch < 0% · SHORT · IN-WINDOW", floor: 0, only: "SHORT", onlyInWindow: true },
  { label: "stretch < −0.75% · both · IN-WINDOW", floor: -0.75, onlyInWindow: true },
  { label: "CONTROL −5% · both · IN-WINDOW", floor: -5, onlyInWindow: true, control: true },
  // ── The ONE positive in-window cohort (see the behaviour table below): entry
  //    bars sitting ≥ +0.25% ABOVE the fast EMA, inside the run window, read
  //    ~+0.31 net/t. That is a MINIMUM-stretch rule — the opposite sign to the
  //    floor — so it is priced here rather than described. n is small (77 in
  //    the anchor) and its neighbour band (0…+0.25%) is NEGATIVE, i.e. no
  //    gradient, so this is a sparse bucket until the A/B says otherwise.
  { label: "stretch < +0.25% · LONG · IN-WINDOW", floor: 0.25, only: "LONG", onlyInWindow: true },
  { label: "stretch < +0.25% · both · IN-WINDOW", floor: 0.25, onlyInWindow: true },
];

type Precomp = {
  k15: Kline[];
  k4h: Kline[];
  closes15: number[];
  eFast: number[];
  eSlow: number[];
};

/** Build the entryVeto for one pair + arm. Reads the SIGNAL bar (closed by
 *  decision time); any missing read fails OPEN (allow). */
function makeVeto(pre: Precomp, arm: Arm): NonNullable<BacktestConfig["entryVeto"]> {
  return ({ side, signalIndex, signalTime }) => {
    // Window-conditional arms: outside the run window the gate does not exist
    // (the book is not trading there anyway — the session cut handles that).
    if (arm.onlyInWindow && !inRunWindow(signalTime)) return false;
    if (arm.only && side !== arm.only) return false;
    if (arm.slope) {
      const sl = slope30At(pre, signalIndex);
      if (sl === undefined) return false; // fail-open
      // "counter": the side that fights the slope is blocked.
      return arm.slope === "counter" ? sl <= 0 : sl > 0;
    }
    const st = stretchAt(pre, signalIndex, side);
    if (st === undefined) return false; // fail-open
    return st < (arm.floor ?? FLOOR);
  };
}

// ── Row / stats — copied from the chop-gate harness ──────────────────────────
type Row = {
  pair: string;
  side: "LONG" | "SHORT";
  entryTime: number;
  exitTime: number;
  reason: string;
  r: number;
  day: number;
  /** side-signed stretch at the SIGNAL bar (undefined = fail-open read) */
  stretch: number | undefined;
  /** EMA30 slope at the SIGNAL bar (for the cohort split) */
  slope30: number | undefined;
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

function runUniverse(
  cfgFor: (pair: string, pre: Precomp) => Partial<BacktestConfig>,
  data: Map<string, Precomp>,
): Row[] {
  const rows: Row[] = [];
  for (const [pair, pre] of data) {
    const res = runBacktest(pre.k15, pre.k4h, cfgFor(pair, pre));
    for (const t of res.trades) {
      if (t.entryTime < WINDOW_START || t.entryTime >= WINDOW_END) continue;
      const idx = t.entrySignal.index;
      const side = t.entrySignal.type;
      rows.push({
        pair,
        side,
        entryTime: t.entryTime,
        exitTime: t.exitTime ?? t.entryTime,
        reason: t.reason ?? "?",
        r: (t.pnlPercent ?? 0) / R_POINTS,
        day: Math.floor(t.entryTime / 86_400_000),
        stretch: stretchAt(pre, idx, side),
        slope30: slope30At(pre, idx),
      });
    }
  }
  return rows;
}

const line = (label: string, s: Stats) =>
  `${label.padEnd(28)} ${String(s.n).padStart(5)} ${pct(s.wr).padStart(7)} ${r3(s.net).padStart(9)} ${r3(s.netPerT).padStart(8)} ` +
  `${num(s.avgWinR).padStart(6)} ${num(s.avgLossR).padStart(6)} ${num(s.pf, 3).padStart(6)} ${num(s.maxDDr, 1).padStart(7)} ${pct(s.maxDDpct).padStart(8)} ${num(s.sharpe, 2).padStart(7)}`;

// ── Main ─────────────────────────────────────────────────────────────────────
async function main(): Promise<void> {
  const t0 = Date.now();
  console.log("══════ STRETCH FLOOR BACKTEST · 2026-03-20 → 2026-09-19 · R-LOCK exit ══════");
  console.log(`PRIMARY (pre-registered): side-signed close-vs-EMA${FAST_EMA} < 0% blocks that side —`);
  console.log("the arm the gate shipped with (now removed; floor 0%). Exploratory: floors −0.25/−0.75, per-side");
  console.log("0%, EMA30-slope arms. Control: a −5% floor, which must be a near-no-op.");
  console.log("Bar: Δnet/t > 0 AND paired-|t| ≥ 2.\n");
  console.log(`⚠ The measured book is the EMA50-break core (ema15m 50) — the proxy every gate here`);
  console.log("  has been judged on, NOT layer2's scored entry. Stated, not hidden.\n");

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
      const kk15 = toK(b15);
      const k4h = toK(b4h);
      if (kk15.length < 200 || k4h.length < 90) { skipped++; continue; }
      const closes15 = kk15.map((k) => k.close);
      data.set(pair, {
        k15: kk15,
        k4h,
        closes15,
        eFast: emaSeedFirst(closes15, FAST_EMA),
        eSlow: emaSeedFirst(closes15, SLOW_EMA),
      });
    } catch { skipped++; }
  }
  const barCount = [...data.values()].reduce((a, d) => a + d.k15.length, 0);
  console.log(`loaded ${data.size}/${SEP11_25_SNAPSHOT.length} pairs · ${barCount.toLocaleString()} 15m bars · ${skipped} skipped · ${((Date.now() - t0) / 1000).toFixed(1)}s\n`);

  // ── Anchor 1: parity with the documented 6-month numbers (gate OFF) ────────
  const off = runUniverse(() => lockBook(), data);
  const sOff = stats(off);
  console.log("── ANCHOR · gate OFF vs documented 6-month run ──");
  console.log(`  this harness: ${sOff.n} trades, net/t ${r3(sOff.netPerT)}   (documented: 3,212 trades, +0.026)`);
  const parityOk = Math.abs(sOff.netPerT - 0.026) < 0.005 && Math.abs(sOff.n - 3212) < 60;
  console.log(`  ${parityOk ? "PARITY OK — the harness reproduces the documented engine" : "PARITY FAILED — do not trust the grid below"}`);
  if (!parityOk) { console.log("\naborting: arm results would not be interpretable."); return; }

  // ── Anchor 2: the fixed-2R book ────────────────────────────────────────────
  const fixed = runUniverse(() => ({ ...BASE, tpMode: "fixed" }), data);
  const sFixed = stats(fixed);
  console.log(`  fixed 2R: ${sFixed.n} trades, net/t ${r3(sFixed.netPerT)}   (documented: 3,071 trades, −0.065)\n`);

  // ── Cohort table: the shape lab's claim, re-read on THIS book ──────────────
  console.log(`── ANCHOR COHORTS by side-signed stretch at the signal bar (the cohort the floor removes) ──`);
  {
    const bands: Array<[string, (s: number) => boolean]> = [
      ["s < −0.75%", (s) => s < -0.75],
      ["−0.75 ≤ s < −0.25%", (s) => s >= -0.75 && s < -0.25],
      ["−0.25 ≤ s < 0%", (s) => s >= -0.25 && s < 0],
      ["0 ≤ s < +0.25%", (s) => s >= 0 && s < 0.25],
      ["+0.25 ≤ s < +0.75%", (s) => s >= 0.25 && s < 0.75],
      ["s ≥ +0.75%", (s) => s >= 0.75],
    ];
    console.log("band                 side      n     WR      net R  net/t");
    for (const side of ["LONG", "SHORT"] as const) {
      for (const [name, f] of bands) {
        const rows = off.filter((t) => t.side === side && t.stretch !== undefined && f(t.stretch));
        if (!rows.length) continue;
        const s = stats(rows);
        console.log(`${name.padEnd(18)} ${side.padEnd(7)} ${String(s.n).padStart(4)} ${pct(s.wr).padStart(7)} ${r3(s.net).padStart(8)} ${r3(s.netPerT).padStart(6)}`);
      }
    }
    const unknown = off.filter((t) => t.stretch === undefined).length;
    if (unknown) console.log(`(fail-open reads on ${unknown} trades — short history; never blocked)`);
    // The EMA30 question, measured the same way on the same book.
    console.log(`\nband (EMA${SLOW_EMA} slope, ${SLOPE_LOOKBACK} bars)  side      n     WR      net R  net/t`);
    for (const side of ["LONG", "SHORT"] as const) {
      for (const [name, f] of [
        ["slope ≤ 0", (s: number) => s <= 0],
        ["slope > 0", (s: number) => s > 0],
      ] as Array<[string, (s: number) => boolean]>) {
        const rows = off.filter((t) => t.side === side && t.slope30 !== undefined && f(t.slope30));
        if (!rows.length) continue;
        const s = stats(rows);
        console.log(`${name.padEnd(24)} ${side.padEnd(7)} ${String(s.n).padStart(4)} ${pct(s.wr).padStart(7)} ${r3(s.net).padStart(8)} ${r3(s.netPerT).padStart(6)}`);
      }
    }
    console.log("");
  }

  // ── EMA 7 BEHAVIOUR BY WINDOW — the user's actual question ─────────────────
  // Is the fast EMA doing something different in the hours the book runs
  // (17:00–12:59Z) from the hours it blocks (13:00–16:59Z)? Everything below is
  // read on the SAME anchor trades, so the only variable is the clock.
  console.log("── EMA7 BEHAVIOUR BY RUN WINDOW · anchor trades, no gate applied ──");
  console.log("window              side      n     WR      net R  net/t   meanStretch  %underEMA");
  for (const win of [true, false]) {
    for (const side of ["LONG", "SHORT"] as const) {
      const rows = off.filter((t) => inRunWindow(t.entryTime) === win && t.side === side);
      if (!rows.length) continue;
      const s = stats(rows);
      const reads = rows.filter((t) => t.stretch !== undefined).map((t) => t.stretch!);
      const mean = reads.length ? reads.reduce((a, b) => a + b, 0) / reads.length : NaN;
      const under = reads.length ? (100 * reads.filter((v) => v < 0).length) / reads.length : NaN;
      console.log(
        `${windowName(win).padEnd(19)} ${side.padEnd(7)} ${String(s.n).padStart(4)} ${pct(s.wr).padStart(7)} ${r3(s.net).padStart(8)} ${r3(s.netPerT).padStart(6)} ${num(mean, 3).padStart(12)} ${pct(under).padStart(10)}`,
      );
    }
  }
  console.log("\n(coarse stretch bands per window — the cohort shape, inside vs outside the run window)");
  console.log("window              side      band            n     WR      net/t");
  for (const win of [true, false]) {
    for (const side of ["LONG", "SHORT"] as const) {
      for (const [name, f] of [
        ["under EMA7 (<0%)", (v: number) => v < 0],
        ["0…+0.25%", (v: number) => v >= 0 && v < 0.25],
        ["≥ +0.25%", (v: number) => v >= 0.25],
      ] as Array<[string, (v: number) => boolean]>) {
        const rows = off.filter(
          (t) => inRunWindow(t.entryTime) === win && t.side === side && t.stretch !== undefined && f(t.stretch),
        );
        if (!rows.length) continue;
        const s = stats(rows);
        console.log(
          `${windowName(win).padEnd(19)} ${side.padEnd(7)} ${name.padEnd(16)} ${String(s.n).padStart(4)} ${pct(s.wr).padStart(7)} ${r3(s.netPerT).padStart(6)}`,
        );
      }
    }
  }
  console.log("");

  // ── The arms ───────────────────────────────────────────────────────────────
  console.log("── ARMS · R-LOCK exit, the stretch floor as the only variable ──");
  console.log("arm                            n     WR      net R  net/t  avgW   avgL    PF  maxDD(R)  maxDD%   Sharpe");
  const results = new Map<string, { rows: Row[]; s: Stats }>();
  results.set("gate OFF (anchor)", { rows: off, s: sOff });
  for (const arm of ARMS) {
    const rows = runUniverse((_pair, pre) => ({ ...lockBook(), entryVeto: makeVeto(pre, arm) }), data);
    const s = stats(rows);
    results.set(arm.label, { rows, s });
    console.log(line(arm.label, s));
  }

  // ── Promotion table ────────────────────────────────────────────────────────
  console.log("\n── PROMOTION TABLE · gated vs gate-OFF anchor ──");
  console.log("arm                            Δtrades   Δ net R   Δ net/t  blocked  paired-days  t       better%");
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
      `${x.k.padEnd(28)} ${String(-x.blocked).padStart(8)} ${r3(x.dNet).padStart(9)} ${r3(x.dT).padStart(9)} ${String(x.blocked).padStart(8)} ${String(x.p.days).padStart(13)} ${num(x.p.t, 2).padStart(7)} ${(Number.isFinite(x.p.days) ? (100 * x.p.better) / x.p.days : NaN).toFixed(0).padStart(7)}% ${clears ? "← clears bar" : ""}`,
    );
  }
  console.log(
    `(${ARMS.length + 1} arms tested — a |t| near 2 carries multiple-arm inflation; the PRIMARY arm is the only promotion basis.)`,
  );

  // ── Control check (must be a no-op, else the grid is unreadable) ───────────
  const control = ranked.find((x) => x.k.startsWith("CONTROL"))!;
  console.log(`\n── CONTROL · ${control.k} ──`);
  console.log(
    `  blocked ${control.blocked} of ${sOff.n} trades (${pct((100 * control.blocked) / sOff.n)}) · Δnet/t ${r3(control.dT)} → ` +
    `${Math.abs(control.dT) < 0.005 && control.blocked < sOff.n * 0.02 ? "NO-OP as designed — the harness is not manufacturing a lift" : "⚠ NOT a no-op: read every arm above with suspicion"}`,
  );

  // ── PRIMARY verdict (the only pre-registered arm) ──────────────────────────
  const prim = ranked.find((x) => x.k === PRIMARY.label)!;
  const primClears = prim.dT > 0 && Math.abs(prim.p.t) >= 2;
  console.log(`\n── PRIMARY VERDICT · ${PRIMARY.label} ──`);
  console.log(
    `  Δnet/t ${r3(prim.dT)} · Δnet R ${r3(prim.dNet)} · ${prim.blocked} trades blocked · paired-day t ${num(prim.p.t, 2)} over ${prim.p.days} days → ` +
    `${primClears ? "CLEARS the promotion bar (Δ>0 & |t|≥2)" : "DOES NOT clear the promotion bar"}`,
  );

  {
    const days = [...new Set(off.map((t) => t.day))].sort((a, b) => a - b);
    const mid = days[Math.floor(days.length / 2)];
    const g = results.get(PRIMARY.label)!.rows;
    for (const [name, lo, hi] of [
      ["IS  (first half)", days[0], mid],
      ["OOS (second half)", mid + 1, days[days.length - 1]],
    ] as const) {
      const a = off.filter((t) => t.day >= lo && t.day <= hi);
      const b = g.filter((t) => t.day >= lo && t.day <= hi);
      if (!a.length) continue;
      const dT = (b.length ? b.reduce((x, t) => x + t.r, 0) / b.length : NaN) - a.reduce((x, t) => x + t.r, 0) / a.length;
      console.log(`  ${name}: Δnet/t ${r3(dT)} (${a.length} anchor trades)`);
    }
  }

  // ── Autopsy of the PRIMARY arm (not the best arm — the SHIPPED rule) ───────
  {
    const keptKeys = new Set(results.get(PRIMARY.label)!.rows.map((t) => `${t.pair}|${t.entryTime}`));
    const removed = off.filter((t) => !keptKeys.has(`${t.pair}|${t.entryTime}`));
    const removedNet = removed.reduce((a, t) => a + t.r, 0);
    const removedWinners = removed.filter((t) => t.r > 0);
    const removedLosers = removed.filter((t) => t.r <= 0);
    console.log(`\n── AUTOPSY · ${PRIMARY.label} (the shipped rule) ──`);
    console.log(`  removed ${removed.length} anchor trades worth ${r3(removedNet)}R  (positive = dropped LOSERS, negative = dropped WINNERS)`);
    console.log(`  removed by side: LONG ${removed.filter((t) => t.side === "LONG").length} / SHORT ${removed.filter((t) => t.side === "SHORT").length}`);
    console.log(`  removed WINNERS: ${removedWinners.length} worth ${r3(removedWinners.reduce((a, t) => a + t.r, 0))}R — the price of the gate`);
    console.log(`  removed LOSERS:  ${removedLosers.length} worth ${r3(removedLosers.reduce((a, t) => a + t.r, 0))}R — the bleed it stops`);
    const pairs = new Map<string, { n: number; r: number }>();
    for (const t of removed) {
      const x = pairs.get(t.pair) ?? { n: 0, r: 0 };
      x.n++; x.r += t.r;
      pairs.set(t.pair, x);
    }
    const sorted = [...pairs.entries()].sort((a, b) => a[1].r - b[1].r);
    console.log(`  worst affected pairs: ${sorted.slice(0, 5).map(([p, x]) => `${p} ${x.n}t ${r3(x.r)}R`).join(" · ")}`);
    console.log(`  best affected pairs:  ${sorted.slice(-5).reverse().map(([p, x]) => `${p} ${x.n}t ${r3(x.r)}R`).join(" · ")}`);
  }

  // ── Monthly stability of the PRIMARY arm ───────────────────────────────────
  {
    console.log("\n── PRIMARY ARM BY MONTH (net/t: anchor → gated) ──");
    const g = results.get(PRIMARY.label)!.rows;
    const months = [...new Set(off.map((t) => monthOf(t.entryTime)))].sort();
    let pos = 0, neg = 0;
    for (const m of months) {
      const a = off.filter((t) => monthOf(t.entryTime) === m);
      const b = g.filter((t) => monthOf(t.entryTime) === m);
      if (!a.length) continue;
      const aT = a.reduce((x, t) => x + t.r, 0) / a.length;
      const bT = b.length ? b.reduce((x, t) => x + t.r, 0) / b.length : NaN;
      const d = bT - aT;
      if (Number.isFinite(d)) { if (d > 0) pos++; else neg++; }
      console.log(`  ${m}  ${String(a.length).padStart(4)}t ${r3(aT)} → ${String(b.length).padStart(4)}t ${r3(bT)}   Δ ${r3(d)}`);
    }
    console.log(`  months positive: ${pos} / negative: ${neg}`);
  }

  console.log(`\n(${((Date.now() - t0) / 1000).toFixed(1)}s total)`);
}

main();
