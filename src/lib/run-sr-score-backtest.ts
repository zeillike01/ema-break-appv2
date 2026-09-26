/**
 * SR SCORE BACKTEST — does the A+ signal pay, under the spec's own exit rules?
 *
 * Two modes:
 *
 *   full sample (default)  every configuration priced, with a size-matched
 *                          permutation null and both halves reported.
 *   holdout (--holdout)    the rule and the threshold are chosen on the FIRST
 *                          half, then the second half is reported untouched.
 *                          This is the only version of the test that can
 *                          produce evidence: in the full-sample mode the sweep
 *                          and the threshold both saw the whole window, so its
 *                          halves are not out of sample no matter how they are
 *                          labelled.
 *
 * Rules, exactly the spec's (Step 9): enter at the next candle's open after an
 * A+ close (entering at the signal close would be free hindsight), stop beyond
 * the far zone edge + 0.3 ATR, target the next opposing zone, REQUIRE the 2R
 * minimum rather than re-targeting, 12-candle time stop, one position per
 * symbol. Pessimistic within-bar resolution: a bar touching both levels counts
 * as the stop.
 *
 * Null: each real trade's exact bracket distances, moved to a random entry time
 * on the same symbol, drawn from candles the score REJECTED. It therefore prices
 * the score's selection and not the bracket, which the null shares by design.
 *
 * Excursions: every trade also carries MAE and MFE — how far price went against
 * and for the position while it was open — in R (1R = that trade's own stop
 * distance) and in ATR, split by exit reason. A bracket whose target is never
 * reached and a score that never produces movement look identical in the P&L
 * column; only the excursion tells them apart.
 *
 *   bun run lab:srbacktest                     # full sample, 120 days
 *   bun run lab:srbacktest -- --holdout        # rule + threshold on half 1 only
 */
import * as fs from "node:fs";
import * as path from "node:path";

import { loadAll, scanLoaded, type Loaded, type Row } from "./sr-scan";
import { SR_PARAMS, SR_WEIGHTS, type Side, type SrParams, type Tier } from "./sr-imbalance";
import type { Kline } from "./types";

const DEFAULT_PAIRS = ["BTC", "ETH", "SOL", "XRP", "DOGE"];
/** The deepest window the kline cache was seeded for (CACHE_START_MS ≈ 134d back). */
const DEFAULT_DAYS = 120;
const DEFAULT_PERMS = 500;
/** Step 9's time stop: exit at market if nothing has happened in 12 candles. */
const TIME_STOP_BARS = 12;
/** Step 9's minimum reward:risk before the next opposing zone counts as a target. */
const MIN_RR = 2;
/** Step 10's ceiling: A+ should fire 2-5 times a week, so aim under 5. */
const MAX_TRADES_PER_WEEK = 5;
/** A candidate must beat this on the selection half before it can be chosen. */
const SELECTION_Z_FLOOR = 1.0;
const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;
const SEED = 20260926;
/** Two artifacts: a holdout result must not overwrite the full-sample one. */
const outPath = (holdout: boolean) =>
  path.join(process.cwd(), "data", "lab", holdout ? "sr-backtest-holdout.json" : "sr-backtest.json");

const CANDIDATES: { label: string; params: SrParams }[] = [
  { label: "spec defaults", params: SR_PARAMS },
  { label: "width 0.5 -> 0.15", params: { ...SR_PARAMS, zoneWidthATRMult: 0.15 } },
  { label: "merge 0.25 -> 0.10", params: { ...SR_PARAMS, zoneMergeATRMult: 0.1 } },
  { label: "4H lookback 3 -> 5", params: { ...SR_PARAMS, swingLookback4H: 5 } },
  { label: "width 0.15 + lookback 5", params: { ...SR_PARAMS, zoneWidthATRMult: 0.15, swingLookback4H: 5 } },
  {
    label: "all three thinned",
    params: { ...SR_PARAMS, zoneWidthATRMult: 0.15, zoneMergeATRMult: 0.1, swingLookback4H: 5 },
  },
];

function parseArgs() {
  const argv = process.argv.slice(2);
  const get = (name: string) => argv.find((a) => a.startsWith(`--${name}=`))?.split("=")[1]?.trim();
  const pairs = (get("pairs") ?? DEFAULT_PAIRS.join(","))
    .split(",")
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);
  const days = Number(get("days") ?? DEFAULT_DAYS);
  const perms = Number(get("perms") ?? DEFAULT_PERMS);
  return {
    pairs,
    days: Number.isFinite(days) && days > 0 ? days : DEFAULT_DAYS,
    perms: Number.isFinite(perms) && perms > 0 ? Math.floor(perms) : DEFAULT_PERMS,
    holdout: argv.includes("--holdout"),
  };
}

/** Deterministic PRNG so a null can be reproduced exactly (mulberry32). */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Trade = {
  pair: string;
  direction: Side;
  barIndex: number;
  entryTime: number;
  exitTime: number;
  exitIndex: number;
  entry: number;
  stop: number;
  target: number;
  plannedRr: number;
  reason: "stop" | "target" | "time";
  r: number;
  bars: number;
  /** Worst excursion against the position while it was open (negative R). */
  maeR: number;
  maeAtr: number;
  /** Best excursion in favour; `mfeOffset` is how many bars in it happened. */
  mfeR: number;
  mfeAtr: number;
  mfeOffset: number;
};

type Geometry = { direction: Side; stopDistance: number; targetDistance: number; plannedRr: number };

/**
 * Mean true range over the 14 15m bars ending AT THE SIGNAL CANDLE. A scale
 * reference only, so one excursion can be read across BTC and DOGE — it is not
 * the scorer's smoothed ATR and no score depends on it.
 */
function atrAt(m15: readonly Kline[], index: number, period = 14): number {
  if (index < 1) return 0;
  let total = 0;
  let n = 0;
  for (let i = Math.max(1, index - period + 1); i <= index; i++) {
    const b = m15[i]!;
    const prev = m15[i - 1]!;
    total += Math.max(b.high - b.low, Math.abs(b.high - prev.close), Math.abs(b.low - prev.close));
    n++;
  }
  return n > 0 ? total / n : 0;
}

/** `mae`/`mfe` are raw price distances, adverse and favourable, both >= 0. */
type SimExit = {
  exitIndex: number;
  exitPrice: number;
  reason: Trade["reason"];
  r: number;
  mae: number;
  mfe: number;
  mfeOffset: number;
};

/**
 * Walk forward from the entry candle with a fixed bracket. `stopDistance` and
 * `targetDistance` are price distances from the entry, so the same function
 * serves the real arm (distances read off the zone levels) and the null
 * (distances copied from a real trade, applied at a random time).
 */
function simulateAt(m15: readonly Kline[], entryIndex: number, g: Geometry): SimExit | null {
  const entryBar = m15[entryIndex];
  if (!entryBar) return null;
  const entry = entryBar.open;
  const long = g.direction === "long";
  if (!(g.stopDistance > 0) || !(g.targetDistance > 0)) return null;

  const stop = long ? entry - g.stopDistance : entry + g.stopDistance;
  const target = long ? entry + g.targetDistance : entry - g.targetDistance;
  const lastIndex = Math.min(m15.length - 1, entryIndex + TIME_STOP_BARS - 1);

  // Excursions are read off every bar walked, INCLUDING the exit bar: the order
  // of the two levels inside one 15m candle is unknowable, so each extreme the
  // bar printed is a price the position genuinely saw. The entry is the bar's
  // open, so that bar's high and low are both after the fill.
  let mae = 0;
  let mfe = 0;
  let mfeOffset = 0;
  for (let j = entryIndex; j <= lastIndex; j++) {
    const b = m15[j]!;
    const adverse = long ? entry - b.low : b.high - entry;
    const favourable = long ? b.high - entry : entry - b.low;
    if (adverse > mae) mae = adverse;
    if (favourable > mfe) {
      mfe = favourable;
      mfeOffset = j - entryIndex;
    }
    // Pessimistic: both levels touched in one bar counts as the stop.
    if (long ? b.low <= stop : b.high >= stop) {
      return { exitIndex: j, exitPrice: stop, reason: "stop", r: -1, mae, mfe, mfeOffset };
    }
    if (long ? b.high >= target : b.low <= target) {
      return {
        exitIndex: j,
        exitPrice: target,
        reason: "target",
        r: g.targetDistance / g.stopDistance,
        mae,
        mfe,
        mfeOffset,
      };
    }
  }
  const b = m15[lastIndex]!;
  const r = (long ? b.close - entry : entry - b.close) / g.stopDistance;
  return { exitIndex: lastIndex, exitPrice: b.close, reason: "time", r, mae, mfe, mfeOffset };
}

type Arm = {
  trades: Trade[];
  signals: number;
  refusedNoTarget: number;
  refusedUnder2R: number;
  skippedInPosition: number;
  skippedGap: number;
};

/**
 * Run one arm across all symbols in time order, one position per symbol.
 * `eligible` decides which rows may signal — a tier, or a bare score cutoff
 * once the threshold itself is being chosen.
 */
function runArm(rows: readonly Row[], bars: Map<string, Kline[]>, eligible: (r: Row) => boolean): Arm {
  const bySymbol = new Map<string, Row[]>();
  for (const r of rows) {
    if (!eligible(r)) continue;
    const list = bySymbol.get(r.pair);
    if (list) list.push(r);
    else bySymbol.set(r.pair, [r]);
  }

  const trades: Trade[] = [];
  let signals = 0;
  let refusedNoTarget = 0;
  let refusedUnder2R = 0;
  let skippedInPosition = 0;
  let skippedGap = 0;

  for (const [pair, list] of bySymbol) {
    const m15 = bars.get(pair)!;
    let openUntilIndex = -1;
    for (const r of list) {
      signals++;
      const { direction, stopPrice, targetPrice, rr } = r.row;
      if (direction === "none" || stopPrice == null || targetPrice == null) {
        refusedNoTarget++;
        continue;
      }
      if (rr == null || rr < MIN_RR) {
        refusedUnder2R++;
        continue;
      }
      if (r.barIndex <= openUntilIndex) {
        skippedInPosition++;
        continue;
      }
      const entryBar = m15[r.barIndex + 1];
      if (!entryBar) {
        skippedGap++;
        continue;
      }
      const entry = entryBar.open;
      const long = direction === "long";
      // A gap past either level at the open means the setup the score priced is
      // already gone; the arm does not chase it.
      if (long ? entry >= targetPrice || entry <= stopPrice : entry <= targetPrice || entry >= stopPrice) {
        skippedGap++;
        continue;
      }
      const g: Geometry = {
        direction,
        stopDistance: Math.abs(entry - stopPrice),
        targetDistance: Math.abs(targetPrice - entry),
        plannedRr: rr,
      };
      const out = simulateAt(m15, r.barIndex + 1, g);
      if (!out) {
        skippedGap++;
        continue;
      }
      const atr = atrAt(m15, r.barIndex);
      trades.push({
        pair,
        direction,
        barIndex: r.barIndex,
        entryTime: entryBar.openTime,
        exitTime: m15[out.exitIndex]!.openTime,
        exitIndex: out.exitIndex,
        entry,
        stop: long ? entry - g.stopDistance : entry + g.stopDistance,
        target: long ? entry + g.targetDistance : entry - g.targetDistance,
        plannedRr: rr,
        reason: out.reason,
        r: out.r,
        bars: out.exitIndex - r.barIndex,
        maeR: out.mae / g.stopDistance,
        maeAtr: atr > 0 ? out.mae / atr : 0,
        mfeR: out.mfe / g.stopDistance,
        mfeAtr: atr > 0 ? out.mfe / atr : 0,
        mfeOffset: out.mfeOffset,
      });
      openUntilIndex = out.exitIndex;
    }
  }
  trades.sort((a, b) => a.entryTime - b.entryTime);
  return { trades, signals, refusedNoTarget, refusedUnder2R, skippedInPosition, skippedGap };
}

function median(nums: number[]): number {
  if (nums.length === 0) return NaN;
  const s = nums.slice().sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
}

function pct(nums: readonly number[], p: number): number {
  if (nums.length === 0) return NaN;
  const s = nums.slice().sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(p * s.length))]!;
}

/**
 * MAE and MFE per trade, as distributions and as what the bracket did with them.
 * Signed: MAE is negative R, MFE positive, so `mfeR - r` reads as the R a trade
 * reached and then handed back.
 */
function excursions(trades: readonly Trade[]) {
  if (trades.length === 0) return null;
  const mae = trades.map((t) => -t.maeR);
  const mfe = trades.map((t) => t.mfeR);
  const shareAtLeast = (nums: readonly number[], r: number) => nums.filter((v) => v >= r).length / nums.length;
  const byReason = (reason: Trade["reason"]) => {
    const g = trades.filter((t) => t.reason === reason);
    if (g.length === 0) return null;
    return {
      n: g.length,
      medianMaeR: -median(g.map((t) => t.maeR)),
      medianMfeR: median(g.map((t) => t.mfeR)),
      medianBookedR: median(g.map((t) => t.r)),
      medianMfeAtr: median(g.map((t) => t.mfeAtr)),
    };
  };
  return {
    n: trades.length,
    maeR: { p25: pct(mae, 0.25), median: pct(mae, 0.5), p75: pct(mae, 0.75), p90: pct(mae, 0.9), worst: Math.min(...mae) },
    mfeR: { p25: pct(mfe, 0.25), median: pct(mfe, 0.5), p75: pct(mfe, 0.75), p90: pct(mfe, 0.9), best: Math.max(...mfe) },
    maeAtrMedian: -median(trades.map((t) => t.maeAtr)),
    mfeAtrMedian: median(trades.map((t) => t.mfeAtr)),
    shareMfeAtLeast: {
      "0.5R": shareAtLeast(mfe, 0.5),
      "1R": shareAtLeast(mfe, 1),
      "1.5R": shareAtLeast(mfe, 1.5),
      "2R": shareAtLeast(mfe, 2),
      plannedTarget: shareAtLeast(trades.map((t) => t.mfeR / t.plannedRr), 1),
    },
    medianMfeOffset: median(trades.map((t) => t.mfeOffset)),
    byReason: { stop: byReason("stop"), target: byReason("target"), time: byReason("time") },
  };
}

function f2(v: number): string {
  return Number.isFinite(v) ? v.toFixed(2) : "n/a";
}

function printExcursions(trades: readonly Trade[]) {
  const e = excursions(trades);
  if (!e) return;
  console.log(
    `    MAE (R)  p25 ${f2(e.maeR.p25)}  med ${f2(e.maeR.median)}  p75 ${f2(e.maeR.p75)}  p90 ${f2(e.maeR.p90)}  worst ${f2(e.maeR.worst)}` +
      `   |  med ${f2(e.maeAtrMedian)} ATR`,
  );
  console.log(
    `    MFE (R)  p25 ${f2(e.mfeR.p25)}  med ${f2(e.mfeR.median)}  p75 ${f2(e.mfeR.p75)}  p90 ${f2(e.mfeR.p90)}  best ${f2(e.mfeR.best)}` +
      `   |  med ${f2(e.mfeAtrMedian)} ATR   |  best excursion at bar ${f2(e.medianMfeOffset)} of ${TIME_STOP_BARS - 1}`,
  );
  const s = e.shareMfeAtLeast;
  console.log(
    `    MFE reached: ${(s["0.5R"] * 100).toFixed(0)}% ≥0.5R · ${(s["1R"] * 100).toFixed(0)}% ≥1R · ${(s["1.5R"] * 100).toFixed(0)}% ≥1.5R · ` +
      `${(s["2R"] * 100).toFixed(0)}% ≥2R · ${(s.plannedTarget * 100).toFixed(0)}% ≥ their own planned target`,
  );
  for (const reason of ["stop", "target", "time"] as const) {
    const g = e.byReason[reason];
    if (!g) continue;
    console.log(
      `      ${reason.padEnd(6)} n=${String(g.n).padStart(4)}   MAE med ${f2(g.medianMaeR)}R   MFE med ${f2(g.medianMfeR)}R   ` +
        `booked med ${f2(g.medianBookedR)}R   (MFE − booked ${f2(g.medianMfeR - g.medianBookedR)}R)`,
    );
  }
}

function metrics(trades: readonly Trade[]) {
  const n = trades.length;
  const netR = trades.reduce((a, t) => a + t.r, 0);
  const wins = trades.filter((t) => t.r > 0);
  const gross = wins.reduce((a, t) => a + t.r, 0);
  const bad = Math.abs(trades.filter((t) => t.r <= 0).reduce((a, t) => a + t.r, 0));
  let equity = 0;
  let peak = 0;
  let maxDD = 0;
  for (const t of trades) {
    equity += t.r;
    peak = Math.max(peak, equity);
    maxDD = Math.max(maxDD, peak - equity);
  }
  return {
    n,
    netR,
    rPerTrade: n ? netR / n : 0,
    winRate: n ? wins.length / n : 0,
    profitFactor: bad > 0 ? gross / bad : null,
    maxDrawdownR: maxDD,
    medianBars: median(trades.map((t) => t.bars)),
    stops: trades.filter((t) => t.reason === "stop").length,
    targets: trades.filter((t) => t.reason === "target").length,
    timeStops: trades.filter((t) => t.reason === "time").length,
    medianRrPlanned: median(trades.map((t) => t.plannedRr)),
  };
}

type SymbolNullInput = { pair: string; m15: Kline[]; pool: number[]; geometry: Geometry[] };

/**
 * The null's inputs: per symbol, the control pool of candles this window's score
 * REJECTED, and the real trades' bracket distances in time order. Drawing from
 * every candle would put a flagged candle under a third of the null's entries,
 * comparing the arm against a diluted copy of itself.
 */
function buildNullInputs(rows: readonly Row[], arm: Arm, bars: Map<string, Kline[]>): SymbolNullInput[] {
  const inputs: SymbolNullInput[] = [];
  for (const [pair, m15] of bars) {
    inputs.push({
      pair,
      m15,
      pool: rows.filter((r) => r.pair === pair && r.row.tier === "skip").map((r) => r.barIndex),
      geometry: arm.trades
        .filter((t) => t.pair === pair)
        .slice()
        .sort((a, b) => a.entryTime - b.entryTime)
        .map((t) => ({
          direction: t.direction,
          stopDistance: Math.abs(t.entry - t.stop),
          targetDistance: Math.abs(t.target - t.entry),
          plannedRr: t.plannedRr,
        })),
    });
  }
  return inputs;
}

/** One permutation: every real bracket moved to a random rejected-candle time. */
function permutationNetR(inputs: readonly SymbolNullInput[], rand: () => number, pass: (t: number) => boolean): number {
  let net = 0;
  for (const s of inputs) {
    const k = s.geometry.length;
    if (k === 0 || s.pool.length === 0) continue;
    const picks: number[] = [];
    for (let i = 0; i < k; i++) picks.push(s.pool[Math.floor(rand() * s.pool.length)]!);
    picks.sort((a, b) => a - b);
    let openUntil = -1;
    for (let i = 0; i < k; i++) {
      const barIndex = picks[i]!;
      if (barIndex <= openUntil) continue;
      const bar = s.m15[barIndex];
      if (!bar || !pass(bar.openTime)) continue;
      const out = simulateAt(s.m15, barIndex + 1, s.geometry[i]!);
      if (!out) continue;
      if (!pass(s.m15[out.exitIndex]!.openTime)) continue;
      net += out.r;
      openUntil = out.exitIndex;
    }
  }
  return net;
}

function runNull(inputs: readonly SymbolNullInput[], perms: number, pass: (t: number) => boolean): number[] {
  const rand = rng(SEED);
  const draws: number[] = [];
  for (let p = 0; p < perms; p++) draws.push(permutationNetR(inputs, rand, pass));
  return draws;
}

function sum(values: readonly number[]): number {
  return values.reduce((a, b) => a + b, 0);
}

function describeNull(netR: readonly number[], realNet: number) {
  const mean = sum(netR) / netR.length;
  const variance = sum(netR.map((v) => (v - mean) ** 2)) / Math.max(1, netR.length - 1);
  const sd = Math.sqrt(variance);
  const sorted = netR.slice().sort((a, b) => a - b);
  const pct = (p: number) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]!;
  return {
    mean,
    sd,
    degenerateSd: sd < 1e-9,
    p05: pct(0.05),
    p50: pct(0.5),
    p95: pct(0.95),
    realPercentile: netR.filter((v) => v <= realNet).length / netR.length,
    z: sd < 1e-9 ? null : (realNet - mean) / sd,
  };
}

function line(
  label: string,
  m: ReturnType<typeof metrics>,
  d: ReturnType<typeof describeNull>,
  weeks: number,
  bar: number,
  trades: readonly Trade[],
) {
  console.log(
    `    trades ${String(m.n).padStart(4)}  (${(m.n / weeks).toFixed(1)}/wk)   WR ${(m.winRate * 100).toFixed(1)}%   R/trade ${m.rPerTrade.toFixed(3)}   ` +
      `PF ${m.profitFactor == null ? "n/a" : m.profitFactor.toFixed(2)}   net ${m.netR.toFixed(1)}R   maxDD ${m.maxDrawdownR.toFixed(1)}R`,
  );
  console.log(
    `    exits: ${m.stops} stops / ${m.targets} targets / ${m.timeStops} time stops   median hold ${m.medianBars} bars   ` +
      `null mean ${d.mean.toFixed(1)}R  sd ${d.sd.toFixed(1)}   real percentile ${(d.realPercentile * 100).toFixed(1)}%   ` +
      `z ${d.z == null ? "degenerate sd" : d.z.toFixed(2)}${d.z != null && Math.abs(d.z) > bar ? "  clears the screen" : ""}`,
  );
  console.log(`    ${label}`);
  printExcursions(trades);
}

function weeksBetween(times: readonly number[]): number {
  return Math.max(1, (Math.max(...times) - Math.min(...times)) / WEEK_MS);
}

async function main() {
  const { pairs, days, perms, holdout } = parseArgs();
  const since = Date.now() - days * DAY_MS;
  const multiplicityBar = Math.sqrt(2 * Math.log(CANDIDATES.length));

  console.log(
    `\nSR SCORE BACKTEST — ${holdout ? "HOLDOUT (rule + threshold chosen on half 1 only)" : "full sample (every configuration priced)"}`,
  );
  console.log(`symbols  : ${pairs.join(" ")}`);
  console.log(`window   : last ${days} days of 15m candles (cache-only) | seeds per null: ${perms}`);
  console.log(`rules    : entry next open, stop = zone far edge + 0.3 ATR, target = next opposing zone,`);
  console.log(`           refusing anything under ${MIN_RR}R, ${TIME_STOP_BARS}-candle time stop, one position per symbol`);
  console.log(`null     : size-matched permutation — same bracket distances, entry times drawn at`);
  console.log(`           random from candles the score REJECTED`);
  console.log(`screen   : |z| > ${multiplicityBar.toFixed(2)} for ${CANDIDATES.length} candidates on one dataset\n`);

  const loaded = await loadAll(pairs);
  if (loaded.length === 0) {
    console.log("No cached klines — nothing to test.\n");
    return;
  }
  const bars = new Map<string, Kline[]>(loaded.map((l) => [l.pair, l.m15]));

  const scans = new Map<string, Row[]>();
  for (const c of CANDIDATES) scans.set(c.label, scanLoaded(loaded, since, c.params).rows);
  const allTimes = scans.get(CANDIDATES[0]!.label)!.map((r) => r.openTime);
  const cutoff = median(allTimes);
  const iso = (t: number) => new Date(t).toISOString().slice(0, 16);

  const out: Record<string, unknown> = {
    generatedAt: new Date().toISOString(),
    mode: holdout ? "holdout" : "full-sample",
    params: SR_PARAMS,
    weights: SR_WEIGHTS,
    request: { pairs, days, since: new Date(since).toISOString(), perms, minRr: MIN_RR, timeStopBars: TIME_STOP_BARS },
    multiplicityBar,
  };

  if (holdout) {
    const inHalf1 = (t: number) => t < cutoff;
    const inHalf2 = (t: number) => t >= cutoff;
    const half1 = (r: Row) => inHalf1(r.openTime);
    const half2 = (r: Row) => inHalf2(r.openTime);
    console.log(`  selection half : ${iso(Math.min(...allTimes))} → ${iso(cutoff)}`);
    console.log(`  holdout half   : ${iso(cutoff)} → ${iso(Math.max(...allTimes))}`);
    console.log(`  the holdout half is not looked at until the rule and threshold are fixed below\n`);

    // ── 1. Choose the rule, on the selection half only ─────────────────────
    console.log(`═══ SELECTION HALF — A+ at the spec's threshold, one row per candidate ═══`);
    console.log(`  rule                          signals   trades    net R       z`);
    const candidateRows: { label: string; trades: number; netR: number; z: number | null }[] = [];
    const selWeeks = weeksBetween(scans.get(CANDIDATES[0]!.label)!.filter(half1).map((r) => r.openTime));
    for (const c of CANDIDATES) {
      const rows = scans.get(c.label)!.filter(half1);
      const arm = runArm(rows, bars, (r) => r.row.tier === "A+");
      const kept = arm.trades.filter((t) => inHalf1(t.entryTime) && inHalf1(t.exitTime));
      const realNet = sum(kept.map((t) => t.r));
      const d = describeNull(runNull(buildNullInputs(rows, arm, bars), perms, (t) => t < cutoff), realNet);
      candidateRows.push({ label: c.label, trades: arm.trades.length, netR: realNet, z: d.z });
      console.log(
        `  ${c.label.padEnd(28)} ${String(arm.signals).padStart(7)} ${String(arm.trades.length).padStart(8)} ${realNet.toFixed(1).padStart(9)} ` +
          `${(d.z == null ? "degenerate" : d.z.toFixed(2)).padStart(7)}${d.z != null && d.z > SELECTION_Z_FLOOR ? "  ←" : ""}`,
      );
    }
    const selected = candidateRows
      .filter((c) => c.z != null && c.z > SELECTION_Z_FLOOR)
      .sort((a, b) => (b.z as number) - (a.z as number))[0];
    if (selected) {
      console.log(`\n  selected: ${selected.label} (highest z above the ${SELECTION_Z_FLOOR} floor on the selection half)`);
    } else {
      const best = candidateRows.filter((c) => c.z != null).sort((a, b) => (b.z as number) - (a.z as number))[0];
      console.log(
        `\n  NOTHING SELECTED: no candidate beat z > ${SELECTION_Z_FLOOR} on the selection half. The holdout below is\n` +
          `  reported for the best of them (${best?.label ?? "n/a"}) as a single draw, not as a confirmation.`,
      );
    }
    const chosen = selected ?? candidateRows.filter((c) => c.z != null).sort((a, b) => (b.z as number) - (a.z as number))[0]!;
    const chosenConfig = CANDIDATES.find((c) => c.label === chosen.label)!;
    const chosenRows = scans.get(chosen.label)!;

    // ── 2. Choose the threshold, on the selection half only ────────────────
    const selRows = chosenRows.filter(half1);
    let threshold = 100;
    let selTrades = 0;
    for (let t = 0; t <= 100; t++) {
      const arm = runArm(selRows, bars, (r) => r.row.score >= t);
      if (arm.trades.length / selWeeks <= MAX_TRADES_PER_WEEK) {
        threshold = t;
        selTrades = arm.trades.length;
        break;
      }
    }
    console.log(
      `\n═══ THRESHOLD (Step 14 Phase 3, on the selection half only) ═══\n` +
        `  loosest score that keeps the traded rate at or under ${MAX_TRADES_PER_WEEK}/week: ` +
        `score >= ${threshold} → ${selTrades} trades in half 1 (${(selTrades / selWeeks).toFixed(1)}/wk)`,
    );

    // ── 3. Report both halves at that rule and threshold ───────────────────
    const evaluate = (label: string, rows: Row[], pass: (t: number) => boolean) => {
      const arm = runArm(rows, bars, (r) => r.row.score >= threshold && r.row.direction !== "none");
      const kept = arm.trades.filter((t) => pass(t.entryTime) && pass(t.exitTime));
      const realNet = sum(kept.map((t) => t.r));
      const m = metrics(kept);
      const d = describeNull(runNull(buildNullInputs(rows, arm, bars), perms, pass), realNet);
      const weeks = weeksBetween(rows.map((r) => r.openTime));
      line(label, m, d, weeks, multiplicityBar, kept);
      return {
        trades: m.n,
        netR: realNet,
        metrics: m,
        null: d,
        weeks,
        excursions: excursions(kept),
        // Small enough to read trade by trade — this is the arm that decided the
        // result, so its excursions belong in the artifact and not only in a
        // summary line.
        ledger: kept.map((t) => ({
          pair: t.pair,
          side: t.direction,
          entryTime: new Date(t.entryTime).toISOString(),
          heldBars: t.bars,
          plannedRr: t.plannedRr,
          r: t.r,
          reason: t.reason,
          maeR: t.maeR,
          mfeR: t.mfeR,
          maeAtr: t.maeAtr,
          mfeAtr: t.mfeAtr,
          mfeBar: t.mfeOffset,
        })),
      };
    };

    console.log(`\n═══ SELECTION HALF at score >= ${threshold} (the half that chose all of this) ═══`);
    const selEval = evaluate(`in-sample by construction`, selRows, (t) => t < cutoff);

    console.log(`\n═══ HOLDOUT HALF at score >= ${threshold} (untouched until now) ═══`);
    const holdEval = evaluate(`out of sample`, chosenRows.filter(half2), (t) => t >= cutoff);

    const verdict =
      holdEval.null.z == null
        ? "degenerate null sd — unreadable"
        : Math.abs(holdEval.null.z) > multiplicityBar
          ? "clears the screen out of sample"
          : "does not clear the screen out of sample";
    console.log(
      `\n  VERDICT: ${verdict}.\n` +
        `  Selection-half net ${selEval.netR.toFixed(1)}R → holdout net ${holdEval.netR.toFixed(1)}R (z ${holdEval.null.z == null ? "n/a" : holdEval.null.z.toFixed(2)}).\n` +
        `  A holdout is one draw: even a positive one needs the bracket and the frequency re-checked\n` +
        `  before anything trades, and this arm already fails ${MIN_RR}R on the majority of its signals.`,
    );

    out.selection = {
      cutoff: new Date(cutoff).toISOString(),
      candidates: candidateRows,
      selectedRule: chosen.label,
      selectedByFloor: Boolean(selected),
      threshold,
      maxTradesPerWeek: MAX_TRADES_PER_WEEK,
      selectionHalf: selEval,
      holdoutHalf: holdEval,
      verdict,
    };
  } else {
    const fullResults: unknown[] = [];
    for (const config of CANDIDATES.slice(0, 2)) {
      const times = scans.get(config.label)!.map((r) => r.openTime);
      const weeks = weeksBetween(times);
      const mid = median(times);
      console.log(`\n════════════════════════════════════════════════════════════\n  ${config.label}\n════════════════════════════════════════════════════════════`);

      const scanRows = scans.get(config.label)!;
      for (const tier of ["A+", "B"] as const) {
        const arm = runArm(scanRows, bars, (r) => r.row.tier === tier);
        const m = metrics(arm.trades);
        const refused = arm.refusedNoTarget + arm.refusedUnder2R + arm.skippedInPosition + arm.skippedGap;
        console.log(
          `\n  ${tier} — ${arm.signals} signals → ${refused} not taken (${arm.refusedUnder2R} under ${MIN_RR}R, ` +
            `${arm.skippedInPosition} already in a position, ${arm.refusedNoTarget} no zone target, ${arm.skippedGap} gapped past a level)`,
        );
        if (m.n === 0) {
          console.log(`    No trades taken at all — that is the ${MIN_RR}R minimum binding, and it is a result.`);
          continue;
        }
        console.log(
          `    trades ${String(m.n).padStart(4)}  (${(m.n / weeks).toFixed(1)}/week)   WR ${(m.winRate * 100).toFixed(1)}%   R/trade ${m.rPerTrade.toFixed(3)}   ` +
            `PF ${m.profitFactor == null ? "n/a" : m.profitFactor.toFixed(2)}   net ${m.netR.toFixed(1)}R   maxDD ${m.maxDrawdownR.toFixed(1)}R`,
        );
        console.log(
          `    exits: ${m.stops} stops / ${m.targets} targets / ${m.timeStops} time stops   median hold ${m.medianBars} bars   median planned rr ${m.medianRrPlanned.toFixed(2)}`,
        );
        printExcursions(arm.trades);

        const halves: Record<string, unknown> = {};
        const nulls = new Map<string, number[]>();
        for (const w of ["full", "first half", "second half"]) {
          const pass =
            w === "full" ? () => true : w === "first half" ? (t: number) => t < mid : (t: number) => t >= mid;
          nulls.set(w, runNull(buildNullInputs(scanRows, arm, bars), perms, pass));
        }
        for (const w of ["full", "first half", "second half"]) {
          const pass =
            w === "full" ? () => true : w === "first half" ? (t: number) => t < mid : (t: number) => t >= mid;
          const kept = arm.trades.filter((t) => pass(t.entryTime) && pass(t.exitTime));
          const realNet = sum(kept.map((t) => t.r));
          const d = describeNull(nulls.get(w)!, realNet);
          console.log(
            `    ${w.padEnd(11)} real ${realNet.toFixed(1).padStart(7)}R (n=${String(kept.length).padStart(4)})   ` +
              `null mean ${d.mean.toFixed(1).padStart(7)}R  sd ${d.sd.toFixed(1).padStart(6)}   p95 ${d.p95.toFixed(1).padStart(7)}R   ` +
              `percentile ${(d.realPercentile * 100).toFixed(1)}%   z ${d.z == null ? "degenerate" : d.z.toFixed(2)}`,
          );
          halves[w] = { realNetR: realNet, trades: kept.length, ...d };
        }
        fullResults.push({
          config: config.label,
          tier,
          weeks,
          metrics: m,
          excursions: excursions(arm.trades),
          halves,
          counts: {
            signals: arm.signals,
            refusedUnder2R: arm.refusedUnder2R,
            skippedInPosition: arm.skippedInPosition,
            refusedNoTarget: arm.refusedNoTarget,
            skippedGap: arm.skippedGap,
          },
        });
      }
    }
    out.results = fullResults;
    console.log(
      `\n  Read the halves as a hint, not a test: in this mode the candidates AND their halves all saw the\n` +
        `  whole window. Run --holdout for the version that can actually confirm anything.`,
    );
  }

  const outFile = outPath(holdout);
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, JSON.stringify(out, null, 2));
  console.log(`\nWrote ${path.relative(process.cwd(), outFile)}\n`);
}

main().catch((err) => {
  console.error("\nSR score backtest failed:", err);
  process.exit(1);
});
