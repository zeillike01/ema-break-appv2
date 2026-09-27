#!/usr/bin/env bun
/**
 * D1 SWEEP LAB (2026-09-26): does daily swing-sweep context sharpen the v3
 * wick/dead-zone tags? For each long's signal day (last CLOSED daily bar):
 *   priorHigh20 / priorLow20 = 20-day swing extremes BEFORE that day
 *   highSweep  = day's high > priorHigh20 AND close < priorHigh20 (failed breakout)
 *   lowReclaim = day's low  < priorLow20  AND close > priorLow20  (spring)
 * Buckets vs the v3 wick-45 tag; deletion arms + paired-day t + 200-seed
 * random control + split-half. No look-ahead (closed bars only).
 * Usage: bun run src/lib/run-d1-sweep-lab.ts
 */

import type { Kline } from "./types";
import { getCachedKlines, type CachedKline } from "./kline-cache";
import { runBacktest, type BacktestConfig } from "./backtest";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";

const WINDOW_START = Date.parse("2026-06-19T00:00:00Z");
const WINDOW_END = Date.parse("2026-09-19T00:00:00Z");
const BAR_MS = 900_000;
const R_POINTS = 1.5 * 50;
const SWING_LOOKBACK = 20;
const BASE: Partial<BacktestConfig> = {
  pivotLookback: 5, stopLossPercent: 1.5, takeProfitPercent: 3,
  filterType: "ema", ema15m: 50, leverage: 50, startingCapital: 300,
  riskPct: 0.01, tpMode: "rlock", lockStartR: 1.5, lockStepR: 0.25, maxTargetR: 6,
};

type D1Bar = { openTime: number; closeTime: number; high: number; low: number; close: number; volume: number };

type Feats = {
  upWickPct: number;
  r5Pct: number;
  highSweep: boolean;
  lowReclaim: boolean;
};

function feats(bars: D1Bar[], now: number): Feats | null {
  const closed = bars.filter((b) => b.closeTime <= now);
  if (closed.length < 55) return null;
  const n = closed.length;
  const last = closed[n - 1]!;
  const prior = closed.slice(n - 1 - SWING_LOOKBACK, n - 1);
  if (prior.length < SWING_LOOKBACK) return null;
  const priorHigh = Math.max(...prior.map((b) => b.high));
  const priorLow = Math.min(...prior.map((b) => b.low));
  const prevClose = closed[n - 2]!.close;
  const rng = last.high - last.low;
  const c = (k: number) => closed[n - 1 - k]!.close;
  const r5Ref = c(5);
  return {
    upWickPct: rng > 0 ? ((last.high - Math.max(last.close, prevClose)) / rng) * 100 : 0,
    r5Pct: r5Ref > 0 ? ((last.close - r5Ref) / r5Ref) * 100 : 0,
    highSweep: last.high > priorHigh && last.close < priorHigh,
    lowReclaim: last.low < priorLow && last.close > priorLow,
  };
}

const toK = (bars: CachedKline[]) => bars.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true }) as Kline);
type Row = { r: number; day: number; f: Feats };

const st = (rows: Row[]) => {
  const n = rows.length;
  if (!n) return { n: 0, rT: NaN, wr: NaN, net: 0 };
  const sum = rows.reduce((s, x) => s + x.r, 0);
  return { n, rT: sum / n, wr: (100 * rows.filter((x) => x.r > 0).length) / n, net: sum };
};
const show = (label: string, s: ReturnType<typeof st>) =>
  `  ${label.padEnd(34)} n=${String(s.n).padStart(4)}  R/t ${Number.isFinite(s.rT) ? s.rT.toFixed(3).padStart(7) : "    — "}  WR ${Number.isFinite(s.wr) ? s.wr.toFixed(0).padStart(3) : "—"}%  net ${s.net.toFixed(1)}R`;

function pairedT(kept: Row[], deleted: Row[]): number {
  const A = new Map<number, { s: number; n: number }>();
  const B = new Map<number, { s: number; n: number }>();
  for (const x of deleted) { const e = A.get(x.day) ?? { s: 0, n: 0 }; e.s += x.r; e.n++; A.set(x.day, e); }
  for (const x of kept) { const e = B.get(x.day) ?? { s: 0, n: 0 }; e.s += x.r; e.n++; B.set(x.day, e); }
  const diffs: number[] = [];
  for (const d of new Set([...A.keys(), ...B.keys()])) {
    const a = A.get(d), b = B.get(d);
    if (!a || !b || !a.n || !b.n) continue;
    diffs.push(b.s / b.n - a.s / a.n);
  }
  const D = diffs.length || 1;
  const mu = diffs.reduce((s, v) => s + v, 0) / D;
  const sd = Math.sqrt(diffs.reduce((s, v) => s + (v - mu) ** 2, 0) / Math.max(D - 1, 1));
  return sd > 0 ? mu / (sd / Math.sqrt(D)) : 0;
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

async function main() {
  const t0 = Date.now();
  console.log(`═══ D1 SWEEP LAB · 2026-06-19 → 2026-09-19 · swing lookback ${SWING_LOOKBACK}d ═══\n`);
  const data = new Map<string, { k15: Kline[]; k4h: Kline[]; d1: D1Bar[] }>();
  for (const pair of SEP11_25_SNAPSHOT) {
    try {
      const [b15, b4h, b1d] = await Promise.all([
        getCachedKlines(pair, "15m", { startMs: WINDOW_START - 300 * BAR_MS, endMs: WINDOW_END, localOnly: true }),
        getCachedKlines(pair, "4h", { startMs: WINDOW_START - 300 * 4 * 3_600_000, endMs: WINDOW_END, localOnly: true }),
        getCachedKlines(pair, "1d", { startMs: WINDOW_START - 400 * 86_400_000, endMs: WINDOW_END, localOnly: true }),
      ]);
      if (b15.length < 200 || b1d.length < 60) continue;
      data.set(pair, { k15: toK(b15), k4h: toK(b4h), d1: b1d as D1Bar[] });
    } catch { /* skip */ }
  }
  const rows: Row[] = [];
  for (const [pair, d] of data) {
    const res = runBacktest(d.k15, d.k4h, BASE);
    for (const t of res.trades) {
      if (t.entryTime < WINDOW_START || t.entryTime >= WINDOW_END) continue;
      const sigTime = t.entrySignal?.time ?? Math.floor(t.entryTime / BAR_MS) * BAR_MS;
      const j = Math.floor(sigTime / BAR_MS) - Math.floor(d.k15[0]!.openTime / BAR_MS);
      if (j < 30) continue;
      const f = feats(d.d1, d.k15[j]!.openTime);
      if (!f) continue;
      if (t.entrySignal.type !== "LONG") continue;
      rows.push({ r: (t.pnlPercent ?? 0) / R_POINTS, day: Math.floor(t.entryTime / 86_400_000), f });
    }
  }
  const base = st(rows);
  console.log(`long baseline: n=${base.n} · R/t ${base.rT.toFixed(3)} · WR ${base.wr.toFixed(1)}% · net ${base.net.toFixed(1)}R\n`);

  console.log("── event buckets");
  const sweepHigh = rows.filter((t) => t.f.highSweep);
  const wickOnly = rows.filter((t) => !t.f.highSweep && t.f.upWickPct >= 45);
  const both = rows.filter((t) => t.f.highSweep && t.f.upWickPct >= 45);
  const spring = rows.filter((t) => t.f.lowReclaim);
  const clean = rows.filter((t) => !t.f.highSweep && t.f.upWickPct < 45 && !t.f.lowReclaim);
  console.log(show("highSweep (failed breakout)", st(sweepHigh)));
  console.log(show("  of which wick>=45 too", st(both)));
  console.log(show("wick>=45 NOT sweep", st(wickOnly)));
  console.log(show("lowReclaim (spring)", st(spring)));
  console.log(show("clean (no sweep/wick/spring)", st(clean)));

  console.log("\n── deletion arms (kept − deleted, paired-day t)");
  const r3 = (v: number) => (Number.isFinite(v) ? v.toFixed(3) : "—");
  const arms: Array<{ name: string; pred: (f: Feats) => boolean }> = [
    { name: "del highSweep", pred: (f) => f.highSweep },
    { name: "del highSweep OR wick>=45", pred: (f) => f.highSweep || f.upWickPct >= 45 },
    { name: "del highSweep OR wick>=45 OR deadzone", pred: (f) => f.highSweep || f.upWickPct >= 45 || (f.r5Pct >= -8 && f.r5Pct <= -3) },
    { name: "del v3 pair (wick OR deadzone) [ref]", pred: (f) => f.upWickPct >= 45 || (f.r5Pct >= -8 && f.r5Pct <= -3) },
  ];
  for (const a of arms) {
    const deleted = rows.filter((t) => a.pred(t.f));
    const kept = rows.filter((t) => !a.pred(t.f));
    const k = st(kept);
    const dRts: number[] = [];
    for (let seed = 1; seed <= 200; seed++) {
      const rng = mulberry32(seed);
      const idx = new Set<number>();
      while (idx.size < deleted.length) idx.add(Math.floor(rng() * rows.length));
      dRts.push(st(rows.filter((_, i) => !idx.has(i))).rT - base.rT);
    }
    dRts.sort((x, y) => x - y);
    const p95 = dRts[Math.floor(0.95 * (dRts.length - 1))]!;
    const t = pairedT(kept, deleted);
    const verdict = t >= 2.2 && k.rT - base.rT > p95 ? "  ← PROMOTABLE" : "";
    console.log(`  ${a.name.padEnd(44)} del ${String(deleted.length).padStart(4)} (delR ${deleted.reduce((s, x) => s + x.r, 0).toFixed(1)}) · R/t ${r3(base.rT)}→${r3(k.rT)} · t=${r3(t)} · rand p95 +${r3(p95)}${verdict}`);
  }

  console.log("\n── split-half of the best arm (highSweep OR wick>=45)");
  const mid = Date.parse("2026-08-03T00:00:00Z");
  const armPred = (f: Feats) => f.highSweep || f.upWickPct >= 45;
  for (const [label, sub] of [["H1", rows.filter((x) => x.day * 86_400_000 < mid)], ["H2", rows.filter((x) => x.day * 86_400_000 >= mid)]] as const) {
    const deleted = sub.filter((t) => armPred(t.f));
    const kept = sub.filter((t) => !armPred(t.f));
    console.log(`  ${label}: n=${sub.length} · R/t ${st(sub).rT.toFixed(3)}→${st(kept).rT.toFixed(3)} · del ${deleted.length} (delR ${deleted.reduce((s, x) => s + x.r, 0).toFixed(1)}) · t=${pairedT(kept, deleted).toFixed(2)}`);
  }

  console.log(`\n(${((Date.now() - t0) / 1000).toFixed(1)}s)`);
}
main();
