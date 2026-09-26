/**
 * EMA 7/30 SCORE LAB — measures the pasted "Audited v2" composite against the
 * house pipeline before anyone forms an opinion about it.
 *
 * The prior this lab exists to test: arm-score-lab.json shipped in-sample PF
 * 1.49 and walked forward into a coin flip. The failure mode was weights first,
 * measurement second. So this script does what run-sr-score-lab /
 * run-sr-score-backtest do, on this scorer, with NO tuning:
 *
 *   1. score every cached 15m candle causally (window truncated at the scored
 *      bar; no future leaks into any indicator),
 *   2. report component saturation — how many bars are pinned at a component's
 *      maximum, i.e. which ±20/±10 term is actually load-bearing,
 *   3. report the score histogram and the fire rate each grade/threshold would
 *      imply (composite scores cluster; a threshold that fires 40%/week is a
 *      regime filter, not a signal),
 *   4. price the flip signals against a size-matched random-entry null on the
 *      same bars, with the book's own 1.5% stop / trail semantics absent —
 *      this is a raw drift test, the cheapest thing a composite must clear.
 *
 * Node-only: reads the kline cache off disk. Never import from src/convex.
 */
import * as fs from "node:fs";
import * as path from "node:path";

import {
  computeIndicators,
  scoreAt,
  detectFlipSignals,
  backtestFixedHold,
  DEFAULT_CONFIG,
  type Candle,
  type ScoreBreakdown,
} from "./ema730-score";

const DAY_MS = 86_400_000;
const BAR_MS = 900_000;
const DEFAULT_PAIRS = ["BTC", "ETH", "SOL", "XRP", "DOGE"];
const WINDOW = 400; // longest lookback is EMA30 + ADX(14) chained; 400 bars is generous

const outPath = path.join(process.cwd(), "data", "lab", "ema730-lab.json");

function loadCached(pair: string): Candle[] | null {
  const file = path.join(process.cwd(), "data", "klines", `${pair}-15m.json`);
  if (!fs.existsSync(file)) return null;
  const j = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!Array.isArray(j.time) || j.time.length === 0) return null;
  const out: Candle[] = [];
  for (let i = 0; i < j.time.length; i++) {
    out.push({
      time: j.time[i],
      open: j.open[i],
      high: j.high[i],
      low: j.low[i],
      close: j.close[i],
      volume: j.vol[i] ?? 0,
    });
  }
  return out;
}

/** Causal slice: everything the scorer may see ends at bar `idx`. */
function sliceCandles(candles: Candle[], idx: number): Candle[] {
  const from = Math.max(0, idx - WINDOW + 1);
  return candles.slice(from, idx + 1);
}

/** Deterministic PRNG (mulberry32) so the null is reproducible. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function median(nums: number[]): number {
  if (nums.length === 0) return NaN;
  const s = nums.slice().sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
}

function main() {
  const since = Date.now() - 120 * DAY_MS;
  const pairs = process.argv.slice(2).length
    ? process.argv.slice(2).map((s) => s.toUpperCase())
    : DEFAULT_PAIRS;

  console.log(`\nEMA 7/30 SCORE LAB — cache-only, last 120 days, causal windows (${WINDOW} bars)`);
  console.log(`pairs: ${pairs.join(" ")} | no tuning: DEFAULT_CONFIG as pasted\n`);

  type BarRow = {
    pair: string;
    idx: number;
    time: number;
    close: number;
    bd: ScoreBreakdown;
  };
  const rows: BarRow[] = [];
  const componentSaturation = { esv: 0, vweb: 0, atq: 0, rsi: 0 };
  let total = 0;
  let warmup = 0;

  for (const pair of pairs) {
    const all = loadCached(pair);
    if (!all) {
      console.log(`  ${pair.padEnd(6)} no cache — skipped`);
      continue;
    }
    const first = all.findIndex((c) => c.time + BAR_MS > since);
    if (first < 0) continue;

    for (let i = Math.max(first, 40); i < all.length; i++) {
      const sliced = sliceCandles(all, i);
      const indicators = computeIndicators(sliced, DEFAULT_CONFIG);
      const bd = scoreAt(sliced, indicators, sliced.length - 1, DEFAULT_CONFIG);
      if (!bd) {
        warmup++;
        continue;
      }
      total++;
      if (bd.esvScore === 20 || bd.esvScore === -20) componentSaturation.esv++;
      if (Math.abs(bd.vwebScore) === 20) componentSaturation.vweb++;
      if (Math.abs(bd.atqScore) === 20) componentSaturation.atq++;
      if (Math.abs(bd.rsiScore) === 10) componentSaturation.rsi++;
      rows.push({ pair, idx: i, time: all[i]!.time, close: all[i]!.close, bd });
    }
  }

  if (total === 0) {
    console.log("No scoreable candles. Check data/klines.");
    return;
  }

  console.log(`scored ${total} candles (${warmup} warmup nulls) over ${new Set(rows.map((r) => r.pair)).size} pairs`);

  // ── Component saturation ────────────────────────────────────────────────
  console.log(`\n── COMPONENT SATURATION (share of bars pinned at the term's max) ──`);
  for (const [k, v] of Object.entries(componentSaturation)) {
    console.log(`  ${k.padEnd(5)} ${(v / total * 100).toFixed(1)}%`);
  }

  // ── Score histogram ─────────────────────────────────────────────────────
  const hist = new Map<number, number>();
  for (const r of rows) hist.set(r.bd.totalScore, (hist.get(r.bd.totalScore) ?? 0) + 1);
  const buckets = [...hist.entries()].sort((a, b) => a[0] - b[0]);
  console.log(`\n── SCORE HISTOGRAM (top 15 buckets) ──`);
  for (const [score, n] of buckets.sort((a, b) => b[1] - a[1]).slice(0, 15)) {
    console.log(`  ${String(score).padStart(4)}  ${String(n).padStart(6)}  ${"█".repeat(Math.round(n / total * 400))}`);
  }

  // ── Grade fire rates ────────────────────────────────────────────────────
  const weeks = 120 / 7;
  const byGrade = new Map<string, number>();
  for (const r of rows) byGrade.set(r.bd.grade, (byGrade.get(r.bd.grade) ?? 0) + 1);
  console.log(`\n── GRADE FIRE RATES (over ${weeks.toFixed(1)} weeks) ──`);
  for (const [g, n] of [...byGrade.entries()].sort()) {
    console.log(`  ${g.padEnd(8)} ${String(n).padStart(6)}  ${(n / weeks).toFixed(0)}/wk`);
  }

  // ── Threshold inversion: what each cutoff implies ──────────────────────
  console.log(`\n── THRESHOLD SCAN (score >= t, longs only) ──`);
  for (const t of [40, 50, 60, 70, 80, 90]) {
    const n = rows.filter((r) => r.bd.totalScore >= t).length;
    console.log(`  >= ${t}  ${String(n).padStart(6)} bars  ${(n / weeks).toFixed(0)}/wk`);
  }

  // ── Flip signals + fixed-hold backtest, priced against a null ──────────
  console.log(`\n── FLIP SIGNALS (threshold 40, default 20-bar hold) ──`);
  const allTrades: { pair: string; r: number }[] = [];
  const nullR: number[][] = [];
  const SEED = 20260926;
  const PERMS = 300;

  for (const pair of pairs) {
    const all = loadCached(pair);
    if (!all) continue;
    const first = all.findIndex((c) => c.time + BAR_MS > since);
    if (first < 0) continue;
    const candles = all.slice(Math.max(first, 60));
    const entries = detectFlipSignals(candles, DEFAULT_CONFIG, 40);
    const bt = backtestFixedHold(candles, DEFAULT_CONFIG, 40, 20);
    console.log(`  ${pair.padEnd(6)} signals ${String(entries.length).padStart(4)}  WR ${(bt.winRate * 100).toFixed(1)}%  avg ${(bt.avgPnlPct).toFixed(3)}%`);
    for (const e of entries) {
      const exitIdx = Math.min(e.index + 20, candles.length - 1);
      if (exitIdx <= e.index) continue;
      const isLong = e.breakdown.side === "long";
      const r = isLong
        ? (candles[exitIdx]!.close - e.price) / e.price
        : (e.price - candles[exitIdx]!.close) / e.price;
      allTrades.push({ pair, r });
    }

    // size-matched null: same number of random-time entries, same hold
    const rand = rng(SEED + pair.length * 7919 + (pair.charCodeAt(0) | 0));
    const ns: number[] = [];
    for (let p = 0; p < PERMS; p++) {
      let net = 0;
      let count = 0;
      const used = new Set<number>();
      while (count < entries.length) {
        const i = 60 + Math.floor(rand() * (candles.length - 80));
        if (used.has(i)) continue;
        used.add(i);
        const exitIdx = Math.min(i + 20, candles.length - 1);
        if (exitIdx <= i) continue;
        const dir = rand() < 0.5 ? 1 : -1;
        net += dir * ((candles[exitIdx]!.close - candles[i]!.close) / candles[i]!.close);
        count++;
      }
      ns.push(net);
    }
    nullR.push(ns);
  }

  if (allTrades.length > 0) {
    const rs = allTrades.map((t) => t.r);
    const realNet = rs.reduce((a, b) => a + b, 0);
    const wins = rs.filter((r) => r > 0);
    const flat = rs.filter((r) => r === 0).length;
    const losses = rs.filter((r) => r < 0);
    const gross = wins.reduce((a, b) => a + b, 0);
    const bad = Math.abs(losses.reduce((a, b) => a + b, 0));
    const nullFlat = nullR.flat();
    const nullMean = nullFlat.reduce((a, b) => a + b, 0) / nullFlat.length;
    const nullVar = nullFlat.reduce((a, b) => a + (b - nullMean) ** 2, 0) / Math.max(1, nullFlat.length - 1);
    const nullSd = Math.sqrt(nullVar);
    const z = nullSd > 0 ? (realNet - nullMean) / nullSd : null;
    console.log(`\n  TOTAL: ${allTrades.length} trades  net ${(realNet * 100).toFixed(2)}%  R-like avg ${(realNet / allTrades.length * 100).toFixed(3)}%/trade`);
    console.log(`  WR ${(wins.length / rs.length * 100).toFixed(1)}%  (flat ${flat})  PF ${bad > 0 ? (gross / bad).toFixed(2) : "∞"}`);
    console.log(`  null (random entries, size-matched): mean ${(nullMean * 100).toFixed(2)}%  sd ${(nullSd * 100).toFixed(2)}%`);
    console.log(`  z = ${z == null ? "degenerate" : z.toFixed(2)}${z != null && Math.abs(z) > 1.96 ? "  ← clears 95%" : ""}`);
    console.log(`  median bar range over hold: ${median(rs.map(Math.abs) ).toFixed(4)}`);
  }

  const out = {
    generatedAt: new Date().toISOString(),
    note: "past EMA 7/30 composite, DEFAULT_CONFIG, no tuning",
    candles: total,
    componentSaturation,
    gradeRates: Object.fromEntries(byGrade),
    flipTrades: allTrades.length,
  };
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(out, null, 2));
  console.log(`\nWrote ${path.relative(process.cwd(), outPath)}\n`);
}

main();
