#!/usr/bin/env bun
/**
 * D1 FAMILY SWEEP (2026-09-26) — lab-first search for a daily advisor v3.
 *
 * Deletes nothing yet. Sweeps SEVEN indicator families computed on DAILY
 * bars over the audited full-stack engine's 92-day baseline (same chassis as
 * the h4gate/lsi/d1-structure labs: backtest.ts, R-lock, costs, confirmLag).
 * Each family is bucketed per trade (closed 1d bars only, pointer walk, no
 * look-ahead) and reported as R/t/WR/n per bucket, then every promising band
 * is tested as a static deletion with a paired-day t and the matched-random
 * control as the honest bar.
 *
 * Families (all IGNORED by every existing gate — the orthogonal frontier):
 *   F1 candle anatomy  — body%, upper/lower wick% of the last closed daily bar
 *   F2 momentum        — 5d/10d/20d return (%)
 *   F3 statistical     — z-score of close vs its 20d mean/σ, Connors RSI(2)
 *   F4 persistence     — up-day count in the last 10 closes
 *   F5 flow (pure vol) — up-volume share of the last 10 days (NO OBV/CMF/AD)
 *   F6 distance        — close vs the 20d SMA in ATR units
 *   F7 DCP on daily    — the user's direction-change-pressure indicator
 *                        (theta 1%, K=8 legs, mag 0.6/speed 0.4 weights,
 *                        M=5/S=3 smoothing) ported to daily closes
 *
 * Usage: bun run src/lib/run-d1-family-sweep.ts
 */

import type { Kline } from "./types";
import { getCachedKlines, type CachedKline } from "./kline-cache";
import { runBacktest, type BacktestConfig } from "./backtest";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import { COSTS } from "./costs";

const WINDOW_START = Date.parse("2026-06-19T00:00:00Z");
const WINDOW_END = Date.parse("2026-09-19T00:00:00Z");
const BAR_MS = 900_000;
const WARMUP_15M = 300;
const WARMUP_4H = 300;
const WARMUP_1D = 400;
const SL_PCT = 1.5;
const LEVERAGE = 50;
const R_POINTS = SL_PCT * LEVERAGE;
const BASE: Partial<BacktestConfig> = {
  pivotLookback: 5, stopLossPercent: SL_PCT, takeProfitPercent: SL_PCT * 2,
  filterType: "ema", ema15m: 50, leverage: LEVERAGE, startingCapital: 300,
  riskPct: 0.01, tpMode: "rlock", lockStartR: 1.5, lockStepR: 0.25, maxTargetR: 6,
};

type D1Bar = { openTime: number; closeTime: number; high: number; low: number; close: number; volume: number };
type Feats = {
  bodyPct: number; upWickPct: number; dnWickPct: number;
  r5: number; r10: number; r20: number;
  z20: number; rsi2: number;
  upDays10: number; upVolShare10: number;
  distSma20Atr: number; dcpDaily: number | null;
};

// ── F3: Connors RSI(2) — %rank of today's return in the last 100 returns ──
function rsi2(closes: number[]): number {
  if (closes.length < 4) return 50;
  const chg = closes.map((c, i) => (i ? (c - closes[i - 1]!) / closes[i - 1]! : 0));
  const ret = chg[chg.length - 1]!;
  const win = chg.slice(-101, -1);
  const below = win.filter((r) => r < ret).length;
  return (100 * below) / win.length;
}

// ── F5: up-volume share ──
function upVolShare(bars: D1Bar[]): number {
  let up = 0, tot = 0;
  for (let i = Math.max(1, bars.length - 10); i < bars.length; i++) {
    const prev = bars[i - 1]!, b = bars[i]!;
    tot += b.volume;
    if (b.close > prev.close) up += b.volume;
  }
  return tot > 0 ? up / tot : 0.5;
}

// ── F7: DCP (user's indicator) on daily closes — pure port, no price-vs-volume mix ──
type Leg = { dir: 1 | -1; magnitude: number; duration: number };
function dcpLegs(prices: number[], thetaPct: number): Leg[] {
  const legs: Leg[] = [];
  if (prices.length < 2 || thetaPct <= 0) return legs;
  const th = thetaPct / 100;
  let ref = prices[0]!, ext = prices[0]!, dir: 1 | -1 = 1;
  for (let i = 1; i < prices.length; i++) {
    const p = prices[i]!;
    if (dir === 1) {
      if (p > ext) ext = p;
      else if (p <= ext * (1 - th)) {
        legs.push({ dir: 1, magnitude: Math.abs(ext - ref) / ref, duration: i });
        ref = ext; ext = p; dir = -1;
      }
    } else {
      if (p < ext) ext = p;
      else if (p >= ext * (1 + th)) {
        legs.push({ dir: -1, magnitude: Math.abs(ext - ref) / ref, duration: i });
        ref = ext; ext = p; dir = 1;
      }
    }
  }
  return legs;
}
function dcpDaily(closes: number[], K = 8, wMag = 0.6, wSpd = 0.4): number {
  const legs = dcpLegs(closes, 1.0).slice(-K);
  if (legs.length === 0) return 0;
  let Mu = 0, Md = 0, Tu = 0, Td = 0;
  for (const l of legs) {
    if (l.dir === 1) { Mu += l.magnitude; Tu += l.duration; } else { Md += l.magnitude; Td += l.duration; }
  }
  const mag = Mu + Md > 0 ? (Mu - Md) / (Mu + Md) : 0;
  const su = Tu > 0 ? Mu / Tu : 0, sd = Td > 0 ? Md / Td : 0;
  const spd = su + sd > 0 ? (su - sd) / (su + sd) : 0;
  const w = wMag + wSpd;
  return w > 0 ? (wMag * mag + wSpd * spd) / w : 0;
}

function featsFrom(bars: D1Bar[], now: number): Feats | null {
  const closed = bars.filter((b) => b.closeTime <= now);
  if (closed.length < 55) return null;
  const n = closed.length;
  const last = closed[n - 1]!;
  const rng = last.high - last.low;
  const body = Math.abs(last.close - last.open ?? last.close) ;
  const bodyPct = rng > 0 ? (Math.abs(last.close - (last.close - (last.close - (last.open ?? last.close)))) / rng) * 100 : 0;
  // body % of range (open is not in our bar type; approximate with prior close)
  const prevClose = closed[n - 2]!.close;
  const bodyAbs = Math.abs(last.close - prevClose);
  const bodyP = rng > 0 ? (bodyAbs / rng) * 100 : 0;
  void body; void bodyPct;
  const upWick = last.high - Math.max(last.close, prevClose);
  const dnWick = Math.min(last.close, prevClose) - last.low;
  const upWickPct = rng > 0 ? (upWick / rng) * 100 : 0;
  const dnWickPct = rng > 0 ? (dnWick / rng) * 100 : 0;

  const c = (k: number) => closed[n - 1 - k]!.close;
  const pc = (k: number) => (c(k) > 0 ? ((c(0) - c(k)) / c(k)) * 100 : 0);
  const closes = closed.map((b) => b.close);
  const win20 = closes.slice(-20);
  const mean = win20.reduce((a, b) => a + b, 0) / 20;
  const sd = Math.sqrt(win20.reduce((a, b) => a + (b - mean) ** 2, 0) / 20);
  const z20 = sd > 0 ? (last.close - mean) / sd : 0;
  const upDays10 = closes.slice(-11, -1).filter((v, i) => v < closes.slice(-10)[i]!).length;
  let upCount = 0;
  for (let i = n - 10; i < n; i++) if (closed[i]!.close > closed[i - 1]!.close) upCount++;

  // ATR(14) for the distance gauge
  const trs: number[] = [];
  for (let i = 1; i < n; i++) {
    const b = closed[i]!, p = closed[i - 1]!.close;
    trs.push(Math.max(b.high - b.low, Math.abs(b.high - p), Math.abs(b.low - p)));
  }
  const atr = trs.slice(-14).reduce((a, b) => a + b, 0) / 14;
  const sma20 = mean;
  const distSma20Atr = atr > 0 ? (last.close - sma20) / atr : 0;

  return {
    bodyPct: bodyP, upWickPct, dnWickPct,
    r5: pc(5), r10: pc(10), r20: pc(20),
    z20, rsi2: rsi2(closes),
    upDays10: upCount, upVolShare10: upVolShare(closed),
    distSma20Atr, dcpDaily: dcpDaily(closes),
  };
}

function toK(bars: CachedKline[]): Kline[] {
  return bars.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true }) as Kline);
}

type Row = { side: "LONG" | "SHORT"; r: number; day: number; f: Feats };

function bucketStats(rows: Row[]): { n: number; rT: number; wr: number } {
  const n = rows.length;
  if (!n) return { n: 0, rT: NaN, wr: NaN };
  const sum = rows.reduce((a, b) => a + b.r, 0);
  return { n, rT: sum / n, wr: (100 * rows.filter((x) => x.r > 0).length) / n };
}
const show = (label: string, s: { n: number; rT: number; wr: number }) =>
  `  ${label.padEnd(24)} n=${String(s.n).padStart(5)}  R/t ${Number.isFinite(s.rT) ? s.rT.toFixed(3) : "  — "}  WR ${Number.isFinite(s.wr) ? s.wr.toFixed(0) : "—"}%`;

function pairedT(deleted: Row[], kept: Row[]): { t: number; days: number } {
  const A = new Map<number, { s: number; n: number }>();
  const B = new Map<number, { s: number; n: number }>();
  for (const x of deleted) { const e = A.get(x.day) ?? { s: 0, n: 0 }; e.s += x.r; e.n++; A.set(x.day, e); }
  for (const x of kept) { const e = B.get(x.day) ?? { s: 0, n: 0 }; e.s += x.r; e.n++; B.set(x.day, e); }
  const diffs: number[] = [];
  for (const d of new Set([...A.keys(), ...B.keys()])) {
    const a = A.get(d), b = B.get(d);
    if (!a || !b || !a.n || !b.n) continue;
    diffs.push(b.s / b.n - a.s / a.n); // kept − deleted
  }
  const D = diffs.length;
  if (!D) return { t: NaN, days: 0 };
  const mu = diffs.reduce((s, v) => s + v, 0) / D;
  const sd = Math.sqrt(diffs.reduce((s, v) => s + (v - mu) ** 2, 0) / (D > 1 ? D - 1 : 1));
  return { t: sd > 0 ? mu / (sd / Math.sqrt(D)) : 0, days: D };
}

async function main() {
  const t0 = Date.now();
  console.log("═══ D1 FAMILY SWEEP · 2026-06-19 → 2026-09-19 · full-stack baseline ═══\n");
  const since15 = WINDOW_START - WARMUP_15M * BAR_MS;
  const since4h = WINDOW_START - WARMUP_4H * 4 * 3_600_000;
  const since1d = WINDOW_START - WARMUP_1D * 86_400_000;

  type PD = { k15: Kline[]; k4h: Kline[]; d1: D1Bar[] };
  const data = new Map<string, PD>();
  for (const pair of SEP11_25_SNAPSHOT) {
    try {
      const [b15, b4h, b1d] = await Promise.all([
        getCachedKlines(pair, "15m", { startMs: since15, endMs: WINDOW_END, localOnly: true }),
        getCachedKlines(pair, "4h", { startMs: since4h, endMs: WINDOW_END, localOnly: true }),
        getCachedKlines(pair, "1d", { startMs: since1d, endMs: WINDOW_END, localOnly: true }),
      ]);
      if (b15.length < 200 || b1d.length < 60) continue;
      data.set(pair, {
        k15: toK(b15), k4h: toK(b4h),
        d1: b1d.map((x) => ({ openTime: x.openTime, closeTime: x.closeTime, high: x.high, low: x.low, close: x.close, volume: x.volume })),
      });
    } catch { /* skip */ }
  }
  console.log(`loaded ${data.size} pairs · ${((Date.now() - t0) / 1000).toFixed(1)}s\n`);

  const rows: Row[] = [];
  let noFeat = 0;
  for (const [pair, d] of data) {
    const res = runBacktest(d.k15, d.k4h, BASE);
    for (const t of res.trades) {
      if (t.entryTime < WINDOW_START || t.entryTime >= WINDOW_END) continue;
      const sigTime = t.entrySignal?.time ?? Math.floor(t.entryTime / BAR_MS) * BAR_MS;
      const j = Math.floor(sigTime / BAR_MS) - Math.floor(d.k15[0]!.openTime / BAR_MS);
      if (j < 30) continue;
      const f = featsFrom(d.d1, d.k15[j]!.openTime);
      if (!f) { noFeat++; continue; }
      rows.push({ side: t.entrySignal.type, r: (t.pnlPercent ?? 0) / R_POINTS, day: Math.floor(t.entryTime / 86_400_000), f });
    }
  }
  const longs = rows.filter((t) => t.side === "LONG");
  console.log(`trades: ${rows.length} (long ${longs.length}, no-feat ${noFeat}) · baseline R/t ${bucketStats(longs).rT.toFixed(3)}\n`);

  const band = (name: string, fn: (f: Feats) => string | null) => {
    console.log(`── ${name}`);
    const g = new Map<string, Row[]>();
    for (const t of longs) { const k = fn(t.f); if (k === null) continue; const a = g.get(k) ?? []; a.push(t); g.set(k, a); }
    for (const k of [...g.keys()].sort()) console.log(show(k, bucketStats(g.get(k)!)));
  };

  band("F1 body % of range", (f) => f.bodyPct < 15 ? "<15 doji" : f.bodyPct < 40 ? "15-40" : f.bodyPct < 70 ? "40-70" : ">=70 marubozu");
  band("F1 upper wick %", (f) => f.upWickPct < 10 ? "<10" : f.upWickPct < 25 ? "10-25" : f.upWickPct < 45 ? "25-45" : ">=45 rejection");
  band("F1 lower wick %", (f) => f.dnWickPct < 10 ? "<10" : f.dnWickPct < 25 ? "10-25" : f.dnWickPct < 45 ? "25-45" : ">=45 support");
  band("F2 5d return %", (f) => f.r5 < -8 ? "<-8" : f.r5 < -3 ? "-8..-3" : f.r5 < 3 ? "-3..3" : f.r5 < 8 ? "3..8" : ">=8 hot");
  band("F2 10d return %", (f) => f.r10 < -10 ? "<-10" : f.r10 < -3 ? "-10..-3" : f.r10 < 5 ? "-3..5" : f.r10 < 15 ? "5..15" : ">=15 hot");
  band("F2 20d return %", (f) => f.r20 < -15 ? "<-15" : f.r20 < -5 ? "-15..-5" : f.r20 < 10 ? "-5..10" : f.r20 < 25 ? "10..25" : ">=25 hot");
  band("F3 z-score(20)", (f) => f.z20 < -2 ? "<-2" : f.z20 < -1 ? "-2..-1" : f.z20 < 1 ? "-1..1" : f.z20 < 2 ? "1..2" : ">=2");
  band("F3 Connors RSI(2) rank", (f) => f.rsi2 < 10 ? "<10 oversold" : f.rsi2 < 30 ? "10-30" : f.rsi2 < 70 ? "30-70" : f.rsi2 < 90 ? "70-90" : ">=90 overbought");
  band("F4 up-days of last 10", (f) => f.upDays10 <= 3 ? "<=3 faded" : f.upDays10 <= 6 ? "4-6" : ">=7 trended");
  band("F5 up-vol share 10d", (f) => f.upVolShare10 < 0.4 ? "<0.4 selling" : f.upVolShare10 < 0.6 ? "0.4-0.6 mixed" : f.upVolShare10 < 0.75 ? "0.6-0.75" : ">=0.75 buying");
  band("F6 dist SMA20 in ATR", (f) => f.distSma20Atr < -2 ? "<-2 below" : f.distSma20Atr < -0.5 ? "-2..-0.5" : f.distSma20Atr < 0.5 ? "-0.5..0.5" : f.distSma20Atr < 2 ? "0.5..2" : ">=2 extended");
  band("F7 DCP daily", (f) => f.dcpDaily === null ? null : f.dcpDaily < -0.4 ? "<-0.4 down-press" : f.dcpDaily < -0.1 ? "-0.4..-0.1" : f.dcpDaily < 0.1 ? "-0.1..0.1" : f.dcpDaily < 0.4 ? "0.1..0.4" : ">=0.4 up-press");

  // Deletion candidates: the bands the sweep nominates (fill after reading output)
  console.log(`\n(${((Date.now() - t0) / 1000).toFixed(1)}s) — bands are descriptive; deletion tests run in phase 2`);
}

main();
