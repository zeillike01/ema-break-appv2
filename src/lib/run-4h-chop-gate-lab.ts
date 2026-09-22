#!/usr/bin/env bun
/**
 * 4H CHOP GATE BACKTEST — does avoiding a choppy 4H improve the spec entry?
 * (2026-09-22; motivated by the operator watching INJ's 4H weave around its
 * EMA75 — price crosses the filter line repeatedly, the 4H gate flips which
 * side is allowed, and 15m HL/LH signals inside the range get stopped out.)
 *
 * SAME HARNESS as run-vol-gate-backtest.ts (window, universe, cost model,
 * confirmLag, R-LOCK exit, stats, paired-day test), extended with ONE new
 * variable fed through the audited `entryVeto` hook (backtest.ts) so the book
 * is re-simulated with freed slots instead of post-hoc subtraction.
 *
 * PRE-REGISTRATION (2026-09-22 rewrite — named before the run; journal counts it):
 *   PRIMARY hypothesis: a 4H Kaufman ER(period) FLOOR blocks the trade. ER =
 *   net move ÷ path length over the last `period` CLOSED 4H bars (1 = straight
 *   line, 0 = pure weave); INJ sat at 0.14 while the operator watched it chop
 *   its EMA75. The shipped gate is chop-gate.ts (chopGateVerdict); this lab
 *   imports the SAME `efficiencyRatio`, so the measured arm and the shipped
 *   gate cannot drift. Floor 0.25, BOTH sides — chop is not directional, and
 *   that is the default the config doc ships.
 *
 *   EXPLORATORY (labelled as such in the output; never a promotion basis):
 *     - floor sweep 0.20 / 0.30 / 0.35 (is 0.25 loose or strict?)
 *     - per-side ER(10) 0.25 LONG-only / SHORT-only (is one cohort the bleed?)
 *     - slope-label classifiers from the first pass (EMA50 ±0.3%/6 bars = the
 *       label the books already store; EMA75 ±0.5%/18 bars). The label ran as
 *       PRIMARY once and did not clear; it stays here as context, not a claim.
 *
 * Causality / fail-open contracts:
 *   - regime for a signal is read from the last 4H bar CLOSED at or before
 *     the signal bar's closeTime (closed candles only), EMA seeded on the
 *     first cached close exactly like classifyRegime4h — causal prefix, no
 *     lookahead.
 *   - insufficient history (prefix < 60 bars for the shipped label, < 95 for
 *     the EMA75 variant) → undefined → ALLOW. Fail-open, matching the
 *     enrichment's "leave missing" behaviour; a blackout must not freeze the
 *     book.
 *
 * Anchors (abort if anchor 1 fails — a grid off the documented engine is not
 * interpretable): gate-OFF run must reproduce the documented 6-month numbers
 * (lock 3,212t ±60, +0.026 R/t ±0.005); the fixed-2R book is reported too
 * (3,071t, −0.065).
 *
 * Promotion bar (README): PRIMARY arm Δ net/t > 0 AND paired-day |t| ≥ 2.
 * Eight arms are tested, so any |t| near 2 carries multiple-arm inflation —
 * stated in the output, not hidden.
 *
 * Usage: bun run backtest:chopgate
 */

import type { Kline } from "./types";
import { getCachedKlines, type CachedKline } from "./kline-cache";
import { runBacktest, type BacktestConfig } from "./backtest";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import { CHOP_GATE_DEFAULTS, efficiencyRatio } from "./chop-gate";

// ── Window / universe — byte-identical to the 6m / vol-gate harness ──────────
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

// ── The pair's own 4H regime classifiers (pure, causal-prefix reads) ─────────

type Regime = "trend-up" | "trend-down" | "chop";

/**
 * EMA seeded on the FIRST close, then recursed — the exact convention of the
 * books' classifyRegime4h() (paperTrading) and regimeFrom4hBars() (enrichment
 * backfill), so this lab's label is the SAME label every stored trade carries.
 */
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
 * Shipped label: EMA50 slope over the last 6 closed 4H bars, ±0.3%.
 * `i` is the index of the newest CLOSED 4H bar (the causal prefix is
 * bars 0..i, length L = i+1). Mirrors regimeFrom4hBars: `now` = EMA after
 * bar i, `ago` = EMA after bar i−6, < 60 bars → undefined (fail-open).
 */
function labelRegimeAt(e50: number[], i: number): Regime | undefined {
  if (i < 59 || i - 6 < 0) return undefined;
  const now = e50[i];
  const ago = e50[i - 6];
  if (!Number.isFinite(now) || !Number.isFinite(ago) || ago <= 0) return undefined;
  const slopePct = ((now - ago) / ago) * 100;
  if (slopePct > 0.3) return "trend-up";
  if (slopePct < -0.3) return "trend-down";
  return "chop";
}

/**
 * Exploratory classifier: EMA75 slope over 18 closed 4H bars, ±0.5% — the
 * BTC-regime gate's params transplanted onto the traded pair (the same EMA
 * the strategy's 4H filter reads; flat slope = the filter line is drifting
 * sideways = the chop the operator sees on INJ). Needs prefix ≥ 95 bars
 * (75 seed + 18 lookback + slack), else undefined → fail-open.
 */
function ema75RegimeAt(e75: number[], i: number): Regime | undefined {
  if (i < 94 || i - 18 < 0) return undefined;
  const now = e75[i];
  const ago = e75[i - 18];
  if (!Number.isFinite(now) || !Number.isFinite(ago) || ago <= 0) return undefined;
  const slopePct = ((now - ago) / ago) * 100;
  if (slopePct > 0.5) return "trend-up";
  if (slopePct < -0.5) return "trend-down";
  return "chop";
}

/**
 * ER classifier — the SHIPPED rule (chop-gate.ts). `i` is the index of the
 * newest 4H bar CLOSED at or before the signal, so the prefix bars 0..i is
 * causal. undefined (short history / non-finite) → caller fail-opens, exactly
 * like chopGateVerdict does.
 */
function erAt(closes: number[], i: number, period: number): number | undefined {
  if (i < 0) return undefined;
  return efficiencyRatio(closes.slice(0, i + 1), period);
}

type Arm = {
  label: string;
  cls: "er" | "label" | "ema75";
  block: "both" | "long" | "short" | "counter";
  floor?: number; // ER arms only
};

const ER_PERIOD: number = CHOP_GATE_DEFAULTS.period; // 10
const PRIMARY: Arm = { label: `ER(${ER_PERIOD}) < 0.25 · both`, cls: "er", block: "both", floor: 0.25 };

const ARMS: Arm[] = [
  PRIMARY,
  { label: `ER(${ER_PERIOD}) < 0.20 · both`, cls: "er", block: "both", floor: 0.20 },
  { label: `ER(${ER_PERIOD}) < 0.30 · both`, cls: "er", block: "both", floor: 0.30 },
  { label: `ER(${ER_PERIOD}) < 0.35 · both`, cls: "er", block: "both", floor: 0.35 },
  { label: `ER(${ER_PERIOD}) < 0.25 · LONG`, cls: "er", block: "long", floor: 0.25 },
  { label: `ER(${ER_PERIOD}) < 0.25 · SHORT`, cls: "er", block: "short", floor: 0.25 },
  { label: "label chop · both", cls: "label", block: "both" },
  { label: "EMA75 slope · both", cls: "ema75", block: "both" },
  // POST-HOC (added after the ER pass failed, derived from THIS window's
  // cohort table — the single biggest asymmetry in the anchor: trend-down
  // SHORT +0.087 net/t (1,063t) vs trend-down LONG −0.092 (125t), and
  // trend-up SHORT −0.192 (106t). Blocks only the side that fights the 4H
  // slope; chop is NOT blocked (it was never the bleed). Being post-hoc, the
  // IS/OOS split it prints is the only evidence that counts, and the arm has
  // no promotion standing on its own — it exists to size the idea honestly.
  { label: "counter-regime · block", cls: "label", block: "counter" },
  { label: "counter-regime · EMA75", cls: "ema75", block: "counter" },
];

type Precomp = { k15: Kline[]; k4h: Kline[]; e50: number[]; e75: number[]; closes4h: number[] };

/** Build the entryVeto for one pair + arm. Reads the last 4H bar CLOSED at
 *  or before the signal closeTime (closed candles only), fail-open. */
function makeVeto(
  pre: Precomp,
  arm: Arm,
): NonNullable<BacktestConfig["entryVeto"]> {
  return ({ side, signalTime }) => {
    let x = -1;
    for (let j = pre.k4h.length - 1; j >= 0; j--) {
      if (pre.k4h[j].closeTime <= signalTime) {
        x = j;
        break;
      }
    }
    if (x < 0) return false; // no closed 4H bar yet → fail-open (allow)
    let blocks: boolean;
    if (arm.cls === "er") {
      const er = erAt(pre.closes4h, x, ER_PERIOD);
      if (er === undefined) return false; // short history → fail-open
      blocks = er < (arm.floor ?? CHOP_GATE_DEFAULTS.floor);
    } else {
      const r = arm.cls === "label" ? labelRegimeAt(pre.e50, x) : ema75RegimeAt(pre.e75, x);
      if (r === undefined) return false; // fail-open
      // counter-regime: only the side fighting the 4H slope is blocked.
      if (arm.block === "counter") {
        return (side === "LONG" && r === "trend-down") || (side === "SHORT" && r === "trend-up");
      }
      blocks = r === "chop";
    }
    if (!blocks) return false;
    if (arm.block === "both") return true;
    if (arm.block === "long") return side === "LONG";
    return side === "SHORT";
  };
}

// ── Row / stats — copied from the vol-gate harness ───────────────────────────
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

/** Paired-day comparison — mean R/trade of A minus B on days BOTH traded.
 *  Same primary measure the 6m and vol-gate labs used. */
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
  `${label.padEnd(28)} ${String(s.n).padStart(5)} ${pct(s.wr).padStart(7)} ${r3(s.net).padStart(9)} ${r3(s.netPerT).padStart(8)} ` +
  `${num(s.avgWinR).padStart(6)} ${num(s.avgLossR).padStart(6)} ${num(s.pf, 3).padStart(6)} ${num(s.maxDDr, 1).padStart(7)} ${pct(s.maxDDpct).padStart(8)} ${num(s.sharpe, 2).padStart(7)}`;

// ── Main ─────────────────────────────────────────────────────────────────────
async function main(): Promise<void> {
  const t0 = Date.now();
  console.log("══════ 4H CHOP GATE BACKTEST · 2026-03-20 → 2026-09-19 · R-LOCK exit ══════");
  console.log(`PRIMARY (pre-registered): ER(${ER_PERIOD}) < 0.25 blocks BOTH sides — the`);
  console.log("shipped gate (chop-gate.ts), same efficiencyRatio. Exploratory: floors");
  console.log("0.20/0.30/0.35, per-side 0.25, slope labels. Bar: Δnet/t > 0 AND paired-|t| ≥ 2.\n");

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
      const closes4h = k4h.map((k) => k.close);
      const pre: Precomp = {
        k15: kk15,
        k4h,
        e50: emaSeedFirst(closes4h, 50),
        e75: emaSeedFirst(closes4h, 75),
        closes4h,
      };
      data.set(pair, pre);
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

  // ── Anchor 2: the fixed-2R book, reported like the vol-gate lab ────────────
  const fixed = runUniverse(() => ({ ...BASE, tpMode: "fixed" }), data);
  const sFixed = stats(fixed);
  console.log(`  fixed 2R: ${sFixed.n} trades, net/t ${r3(sFixed.netPerT)}   (documented: 3,071 trades, −0.065)\n`);

  // ── Descriptive: what does the chop-labelled cohort of the ANCHOR look like? ─
  console.log("── ANCHOR COHORTS by the shipped 4H label at entry (descriptive only) ──");
  {
    const buckets = new Map<string, Row[]>();
    for (const t of off) {
      const pre = data.get(t.pair)!;
      let x = -1;
      for (let j = pre.k4h.length - 1; j >= 0; j--) {
        if (pre.k4h[j].closeTime <= t.entryTime) { x = j; break; }
      }
      const r = x >= 0 ? labelRegimeAt(pre.e50, x) ?? "unknown" : "unknown";
      const key = `${r}|${t.side}`;
      const arr = buckets.get(key) ?? [];
      arr.push(t);
      buckets.set(key, arr);
    }
    console.log("regime        side    n     WR      net R  net/t");
    for (const key of [...buckets.keys()].sort()) {
      const s = stats(buckets.get(key)!);
      const [r, side] = key.split("|");
      console.log(`${r.padEnd(13)} ${side.padEnd(7)} ${String(s.n).padStart(4)} ${pct(s.wr).padStart(7)} ${r3(s.net).padStart(8)} ${r3(s.netPerT).padStart(6)}`);
    }
    const chopShare = (() => {
      // % of the window each pair's 4H spends in chop — context for the operator
      let total = 0, chop = 0;
      for (const pre of data.values()) {
        for (let i = 59; i < pre.k4h.length; i++) {
          total++;
          if (labelRegimeAt(pre.e50, i) === "chop") chop++;
        }
      }
      return total ? (100 * chop) / total : NaN;
    })();
    console.log(`4H time in chop across the universe: ${pct(chopShare)} of closed bars (shipped label)\n`);

    // ── ER bands of the ANCHOR's own trades — exactly the cohort a floor
    //    removes, so the operator can see WHICH band the bleed lives in ───────
    const bands: Array<[string, (er: number) => boolean]> = [
      [`ER < 0.20`, (er) => er < 0.2],
      [`0.20 ≤ ER < 0.25`, (er) => er >= 0.2 && er < 0.25],
      [`0.25 ≤ ER < 0.30`, (er) => er >= 0.25 && er < 0.3],
      [`0.30 ≤ ER < 0.35`, (er) => er >= 0.3 && er < 0.35],
      [`ER ≥ 0.35`, (er) => er >= 0.35],
    ];
    const erOf = (t: Row): number | undefined => {
      const pre = data.get(t.pair)!;
      let x = -1;
      for (let j = pre.k4h.length - 1; j >= 0; j--) {
        if (pre.k4h[j].closeTime <= t.entryTime) { x = j; break; }
      }
      return erAt(pre.closes4h, x, ER_PERIOD);
    };
    const byBand = new Map<string, Row[]>();
    for (const t of off) {
      const er = erOf(t);
      const key = er === undefined ? "unknown" : bands.find(([, f]) => f(er))?.[0] ?? "unknown";
      const arr = byBand.get(key) ?? [];
      arr.push(t);
      byBand.set(key, arr);
    }
    console.log(`── ANCHOR COHORTS by 4H ER(${ER_PERIOD}) at entry (the cohort a floor removes) ──`);
    console.log("band                 n     WR      net R  net/t");
    for (const band of ["unknown", ...bands.map((b) => b[0])]) {
      const rows = byBand.get(band);
      if (!rows?.length) continue;
      const s = stats(rows);
      console.log(`${band.padEnd(18)} ${String(s.n).padStart(5)} ${pct(s.wr).padStart(7)} ${r3(s.net).padStart(8)} ${r3(s.netPerT).padStart(6)}`);
    }
    let qTotal = 0, qChop = 0;
    for (const pre of data.values()) {
      for (let i = ER_PERIOD; i < pre.k4h.length; i++) {
        const er = erAt(pre.closes4h, i, ER_PERIOD);
        if (er === undefined) continue;
        qTotal++;
        if (er < CHOP_GATE_DEFAULTS.floor) qChop++;
      }
    }
    console.log(`4H time below ER(${ER_PERIOD}) ${CHOP_GATE_DEFAULTS.floor}: ${pct(qTotal ? (100 * qChop) / qTotal : NaN)} of closed bars\n`);
  }

  // ── The arms ───────────────────────────────────────────────────────────────
  console.log("── ARMS · R-LOCK exit, chop gate as the only variable ──");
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

  // ── PRIMARY verdict (the only pre-registered arm) ──────────────────────────
  const prim = ranked.find((x) => x.k === PRIMARY.label)!;
  const primClears = prim.dT > 0 && Math.abs(prim.p.t) >= 2;
  console.log(`\n── PRIMARY VERDICT · ${PRIMARY.label} ──`);
  console.log(
    `  Δnet/t ${r3(prim.dT)} · Δnet R ${r3(prim.dNet)} · ${prim.blocked} trades blocked · paired-day t ${num(prim.p.t, 2)} over ${prim.p.days} days → ` +
    `${primClears ? "CLEARS the promotion bar (Δ>0 & |t|≥2)" : "DOES NOT clear the promotion bar"}`,
  );

  // Sign check across halves (sanity — a sign flip means the mean is fragile)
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
      console.log(`  ${name}: Δnet/t ${r3(dT)} (${a.length} anchor days' trades)`);
    }
  }

  // ── Autopsy of the best arm ────────────────────────────────────────────────
  const best = ranked[0];
  if (best) {
    const keptKeys = new Set(results.get(best.k)!.rows.map((t) => `${t.pair}|${t.entryTime}`));
    const removed = off.filter((t) => !keptKeys.has(`${t.pair}|${t.entryTime}`));
    const removedNet = removed.reduce((a, t) => a + t.r, 0);
    const removedWinners = removed.filter((t) => t.r > 0);
    console.log(`\n── AUTOPSY · ${best.k} (best Δ net/t) ──`);
    console.log(`  removed ${removed.length} anchor trades worth ${r3(removedNet)}R  (positive = dropped LOSERS, negative = dropped WINNERS)`);
    console.log(`  removed by side: LONG ${removed.filter((t) => t.side === "LONG").length} / SHORT ${removed.filter((t) => t.side === "SHORT").length}`);
    console.log(`  removed WINNERS: ${removedWinners.length} worth ${r3(removedWinners.reduce((a, t) => a + t.r, 0))}R — the price of the gate`);
    const removedLosers = removed.filter((t) => t.r <= 0);
    console.log(`  removed LOSERS:  ${removedLosers.length} worth ${r3(removedLosers.reduce((a, t) => a + t.r, 0))}R — the bleed it stops`);
    const pairs = new Map<string, { n: number; r: number }>();
    for (const t of removed) {
      const x = pairs.get(t.pair) ?? { n: 0, r: 0 };
      x.n++; x.r += t.r;
      pairs.set(t.pair, x);
    }
    const worst = [...pairs.entries()].sort((a, b) => a[1].r - b[1].r).slice(0, 5);
    console.log(`  worst affected pairs: ${worst.map(([p, x]) => `${p} ${x.n}t ${r3(x.r)}R`).join(" · ")}`);
  }

  // ── Monthly stability of the PRIMARY arm ───────────────────────────────────
  {
    console.log("\n── PRIMARY ARM BY MONTH (net/t: anchor → gated) ──");
    const g = results.get(PRIMARY.label)!.rows;
    const months = [...new Set(off.map((t) => monthOf(t.entryTime)))].sort();
    for (const m of months) {
      const a = off.filter((t) => monthOf(t.entryTime) === m);
      const b = g.filter((t) => monthOf(t.entryTime) === m);
      if (!a.length) continue;
      const aT = a.reduce((x, t) => x + t.r, 0) / a.length;
      const bT = b.length ? b.reduce((x, t) => x + t.r, 0) / b.length : NaN;
      console.log(`  ${m}  ${String(a.length).padStart(4)}t ${r3(aT)} → ${String(b.length).padStart(4)}t ${r3(bT)}   Δ ${r3(bT - aT)}`);
    }
  }

  console.log(`\n(${((Date.now() - t0) / 1000).toFixed(1)}s total)`);
}

main();
