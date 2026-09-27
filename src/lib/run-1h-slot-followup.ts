#!/usr/bin/env bun
/** 1H-slot follow-up: the correct composite arms from the bucket scan.
 *  Usage: bun run src/lib/run-1h-slot-followup.ts */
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
type K1 = { openTime: number; closeTime: number; high: number; low: number; close: number; volume: number };
type F = { vpLow: boolean; vpHigh: boolean; deadHour: boolean; hotHour: boolean };

function feats1h(h1: K1[], sigBarOpen: number, entryTime: number): F | null {
  let i = h1.length - 1;
  while (i >= 0 && h1[i]!.closeTime > sigBarOpen) i--;
  if (i < 60) return null;
  const last = h1[i]!;
  const win = h1.slice(i - 47, i + 1);
  const lo = Math.min(...win.map((b) => b.low));
  const hi = Math.max(...win.map((b) => b.high));
  const bins = new Array(24).fill(0);
  const step = (hi - lo) / 24 || 1;
  for (const b of win) {
    const tp = (b.high + b.low + b.close) / 3;
    const bin = Math.min(23, Math.max(0, Math.floor((tp - lo) / step)));
    bins[bin]! += b.volume;
  }
  const pocBin = bins.indexOf(Math.max(...bins));
  const total = bins.reduce((a, b) => a + b, 0);
  let lo0 = pocBin, hi0 = pocBin, acc = bins[pocBin]!;
  while (acc < 0.7 * total && (lo0 > 0 || hi0 < 23)) {
    const down = lo0 > 0 ? bins[lo0 - 1]! : -1;
    const up = hi0 < 23 ? bins[hi0 + 1]! : -1;
    if (up >= down) { hi0++; acc += Math.max(up, 0); } else { lo0--; acc += Math.max(down, 0); }
  }
  const vah = lo + (hi0 + 1) * step;
  const val = lo + lo0 * step;
  const c = last.close;
  const hour = new Date(entryTime).getUTCHours();
  return {
    vpLow: c < val,
    vpHigh: c > vah,
    deadHour: hour >= 20 || hour < 4,
    hotHour: hour >= 8 && hour < 12,
  };
}

const toK = (bars: CachedKline[]) => bars.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true }) as Kline);
type Row = { r: number; day: number; f: F };
const st = (rows: Row[]) => {
  const n = rows.length;
  if (!n) return { n: 0, rT: NaN, net: 0 };
  const sum = rows.reduce((s, x) => s + x.r, 0);
  return { n, rT: sum / n, net: sum };
};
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
  const data = new Map<string, { k15: Kline[]; k4h: Kline[]; h1: K1[] }>();
  for (const pair of SEP11_25_SNAPSHOT) {
    try {
      const [b15, b4h, b1h] = await Promise.all([
        getCachedKlines(pair, "15m", { startMs: WINDOW_START - 300 * BAR_MS, endMs: WINDOW_END, localOnly: true }),
        getCachedKlines(pair, "4h", { startMs: WINDOW_START - 300 * 4 * 3_600_000, endMs: WINDOW_END, localOnly: true }),
        getCachedKlines(pair, "1h", { startMs: WINDOW_START - 400 * 3_600_000, endMs: WINDOW_END, localOnly: true }),
      ]);
      if (b15.length < 300 || b1h.length < 120) continue;
      data.set(pair, { k15: toK(b15), k4h: toK(b4h), h1: b1h as unknown as K1[] });
    } catch { /* skip */ }
  }
  const rows: Row[] = [];
  for (const [pair, d] of data) {
    const res = runBacktest(d.k15, d.k4h, BASE);
    for (const t of res.trades) {
      if (t.entryTime < WINDOW_START || t.entryTime >= WINDOW_END) continue;
      if (t.entrySignal.type !== "LONG") continue;
      const sigTime = t.entrySignal?.time ?? Math.floor(t.entryTime / BAR_MS) * BAR_MS;
      const j = Math.floor(sigTime / BAR_MS) - Math.floor(d.k15[0]!.openTime / BAR_MS);
      const f = feats1h(d.h1, d.k15[j]!.openTime, t.entryTime);
      if (!f) continue;
      rows.push({ r: (t.pnlPercent ?? 0) / R_POINTS, day: Math.floor(t.entryTime / 86_400_000), f });
    }
  }
  const base = st(rows);
  console.log(`baseline: n=${base.n} · R/t ${base.rT.toFixed(3)} · net ${base.net.toFixed(1)}R\n`);
  const r3 = (v: number) => (Number.isFinite(v) ? v.toFixed(3) : "—");
  const arms: Array<{ name: string; pred: (f: F) => boolean }> = [
    { name: "del below-value (VA-lower|below-VAL)", pred: (f) => f.vpLow },
    { name: "del dead hours (20-03 UTC)", pred: (f) => f.deadHour },
    { name: "del below-value OR dead hours", pred: (f) => f.vpLow || f.deadHour },
  ];
  for (const a of arms) {
    const deleted = rows.filter((t) => a.pred(t.f));
    if (!deleted.length) continue;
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
    const promo = t >= 2.2 && k.rT - base.rT > p95;
    console.log(`${a.name.padEnd(40)} del ${String(deleted.length).padStart(4)} (delR ${deleted.reduce((s, x) => s + x.r, 0).toFixed(1)}) · R/t ${r3(base.rT)}→${r3(k.rT)} · t=${r3(t)} · rand p95 +${r3(p95)}${promo ? "  ← PROMOTABLE" : ""}`);
    const mid = Date.parse("2026-08-03T00:00:00Z");
    for (const [label, sub] of [["H1", rows.filter((x) => x.day * 86_400_000 < mid)], ["H2", rows.filter((x) => x.day * 86_400_000 >= mid)]] as const) {
      const dl = sub.filter((x) => a.pred(x.f));
      const kp = sub.filter((x) => !a.pred(x.f));
      console.log(`   ${label}: R/t ${st(sub).rT.toFixed(3)}→${st(kp).rT.toFixed(3)} · del ${dl.length} (delR ${dl.reduce((s, x) => s + x.r, 0).toFixed(1)}) · t=${pairedT(kp, dl).toFixed(2)}`);
    }
  }
}
main();
