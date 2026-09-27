#!/usr/bin/env bun
/**
 * D1 PHASE 3 — robustness of the promotable combo (2026-09-26).
 * Splits the window in half, leaves one family out, and wiggles thresholds.
 * A real edge survives all three; a window artifact does not.
 * Usage: bun run src/lib/run-d1-family-robustness.ts
 */

import type { Kline } from "./types";
import { getCachedKlines, type CachedKline } from "./kline-cache";
import { runBacktest, type BacktestConfig } from "./backtest";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";

const WINDOW_START = Date.parse("2026-06-19T00:00:00Z");
const WINDOW_END = Date.parse("2026-09-19T00:00:00Z");
const BAR_MS = 900_000;
const R_POINTS = 1.5 * 50;
const BASE: Partial<BacktestConfig> = {
  pivotLookback: 5, stopLossPercent: 1.5, takeProfitPercent: 3,
  filterType: "ema", ema15m: 50, leverage: 50, startingCapital: 300,
  riskPct: 0.01, tpMode: "rlock", lockStartR: 1.5, lockStepR: 0.25, maxTargetR: 6,
};
type D1Bar = { openTime: number; closeTime: number; high: number; low: number; close: number; volume: number };
type Feats = { bodyPct: number; upWickPct: number; r5: number };
type Th = { body: number; wick: number; dzLo: number; dzHi: number };

function feats(bars: D1Bar[], now: number): Feats | null {
  const closed = bars.filter((b) => b.closeTime <= now);
  if (closed.length < 55) return null;
  const n = closed.length;
  const last = closed[n - 1]!, prev = closed[n - 2]!.close;
  const rng = last.high - last.low;
  const c = (k: number) => closed[n - 1 - k]!.close;
  return {
    bodyPct: rng > 0 ? (Math.abs(last.close - prev) / rng) * 100 : 0,
    upWickPct: rng > 0 ? ((last.high - Math.max(last.close, prev)) / rng) * 100 : 0,
    r5: c(5) > 0 ? ((c(0) - c(5)) / c(5)) * 100 : 0,
  };
}
const toK = (bars: CachedKline[]) => bars.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true }) as Kline);
type Row = { r: number; day: number; f: Feats };
const st = (rows: Row[]) => (rows.length ? rows.reduce((s, x) => s + x.r, 0) / rows.length : NaN);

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

async function main() {
  const data = new Map<string, { k15: Kline[]; k4h: Kline[]; d1: D1Bar[] }>();
  for (const pair of SEP11_25_SNAPSHOT) {
    try {
      const [b15, b4h, b1d] = await Promise.all([
        getCachedKlines(pair, "15m", { startMs: WINDOW_START - 300 * BAR_MS, endMs: WINDOW_END, localOnly: true }),
        getCachedKlines(pair, "4h", { startMs: WINDOW_START - 300 * 4 * 3_600_000, endMs: WINDOW_END, localOnly: true }),
        getCachedKlines(pair, "1d", { startMs: WINDOW_START - 400 * 86_400_000, endMs: WINDOW_END, localOnly: true }),
      ]);
      if (b15.length < 200 || b1d.length < 60) continue;
      data.set(pair, { k15: toK(b15), k4h: toK(b4h), d1: b1d });
    } catch { /* skip */ }
  }
  const rows: Row[] = [];
  for (const [pair, d] of data) {
    const res = runBacktest(d.k15, d.k4h, BASE);
    const d1bars: D1Bar[] = d.d1;
    for (const t of res.trades) {
      if (t.entryTime < WINDOW_START || t.entryTime >= WINDOW_END) continue;
      const sigTime = t.entrySignal?.time ?? Math.floor(t.entryTime / BAR_MS) * BAR_MS;
      const j = Math.floor(sigTime / BAR_MS) - Math.floor(d.k15[0]!.openTime / BAR_MS);
      if (j < 30) continue;
      const f = feats(d1bars, d.k15[j]!.openTime);
      if (!f) continue;
      rows.push({ r: (t.pnlPercent ?? 0) / R_POINTS, day: Math.floor(t.entryTime / 86_400_000), f, side: (t.entrySignal as any).type } as Row & { side: string });
    }
  }
  const all = rows as (Row & { side: string })[];
  const longs = all.filter((t) => t.side === "LONG");
  const base = st(longs);

  const comboAt = (th: Th) => (f: Feats) => f.bodyPct < th.body || f.upWickPct >= th.wick || (f.r5 >= th.dzLo && f.r5 <= th.dzHi);
  const report = (label: string, rowsSub: Row[], th: Th, delPred = comboAt(th)) => {
    const deleted = rowsSub.filter((t) => delPred(t.f));
    const kept = rowsSub.filter((t) => !delPred(t.f));
    const b = st(rowsSub);
    console.log(`${label.padEnd(34)} n=${String(rowsSub.length).padStart(4)} · R/t ${b.toFixed(3)}→${st(kept).toFixed(3)} · del ${String(deleted.length).padStart(3)} (delR ${deleted.reduce((s, x) => s + x.r, 0).toFixed(1)}) · t=${pairedT(kept, deleted).toFixed(2)}`);
  };

  console.log(`baseline (all longs): n=${longs.length} · R/t ${base.toFixed(3)}\n`);
  console.log("── SPLIT-HALF (same thresholds: body<15, wick>=45, r5 -8..-3)");
  const mid = Date.parse("2026-08-03T00:00:00Z");
  const h1 = longs.filter((t) => t.day * 86_400_000 < mid);
  const h2 = longs.filter((t) => t.day * 86_400_000 >= mid);
  const th0: Th = { body: 15, wick: 45, dzLo: -8, dzHi: -3 };
  report("H1 Jun19-Aug03", h1, th0);
  report("H2 Aug03-Sep19", h2, th0);

  console.log("\n── LEAVE-ONE-OUT (full window)");
  report("no doji (wick+dz only)", longs, th0, (f) => f.upWickPct >= 45 || (f.r5 >= -8 && f.r5 <= -3));
  report("no wick (doji+dz only)", longs, th0, (f) => f.bodyPct < 15 || (f.r5 >= -8 && f.r5 <= -3));
  report("no dead-zone (doji+wick)", longs, th0, (f) => f.bodyPct < 15 || f.upWickPct >= 45);

  console.log("\n── THRESHOLD WIGGLE (full window)");
  report("body<12", longs, { ...th0, body: 12 });
  report("body<20", longs, { ...th0, body: 20 });
  report("wick>=40", longs, { ...th0, wick: 40 });
  report("wick>=50", longs, { ...th0, wick: 50 });
  report("dz -6..-3", longs, { ...th0, dzLo: -6 });
  report("dz -10..-3", longs, { ...th0, dzLo: -10 });
  report("dz -8..-4", longs, { ...th0, dzHi: -4 });
  report("dz -8..-2", longs, { ...th0, dzHi: -2 });
}
main();
