#!/usr/bin/env bun
/** Focused follow-up: thrust>=2, chase cluster (%B>=1 OR vwapDist>=3), split-halves.
 *  Usage: bun run src/lib/run-l2-quality-followup.ts */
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
type Q = { thrust: number; pB: number; vwapDistAtr: number };

function featsAt(k: Kline[], j: number): Q | null {
  if (j < 60 || j >= k.length) return null;
  const bar = k[j]!;
  let thrust = 0;
  for (let i = j; i > j - 10 && i > 0; i--) {
    if (k[i]!.close > k[i - 1]!.close) thrust++;
    else break;
  }
  const c20 = k.slice(j - 19, j + 1).map((x) => x.close);
  const mean = c20.reduce((a, b) => a + b, 0) / 20;
  const sd = Math.sqrt(c20.reduce((a, b) => a + (b - mean) ** 2, 0) / 20);
  const pB = sd > 0 ? (bar.close - (mean - 2 * sd)) / (4 * sd) : 0.5;
  let pv = 0, vv = 0;
  for (let i = j - 47; i <= j; i++) {
    const x = k[i]!;
    pv += ((x.high + x.low + x.close) / 3) * x.volume;
    vv += x.volume;
  }
  const vwap = vv > 0 ? pv / vv : bar.close;
  let trSum = 0;
  for (let i = j - 13; i <= j; i++) {
    const x = k[i]!, p = k[i - 1]!.close;
    trSum += Math.max(x.high - x.low, Math.abs(x.high - p), Math.abs(x.low - p));
  }
  const atr = trSum / 14;
  return { thrust, pB, vwapDistAtr: atr > 0 ? (bar.close - vwap) / atr : 0 };
}

const toK = (bars: CachedKline[]) => bars.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true }) as Kline);
type Row = { r: number; day: number; q: Q };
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
  const data = new Map<string, { k15: Kline[]; k4h: Kline[] }>();
  for (const pair of SEP11_25_SNAPSHOT) {
    try {
      const [b15, b4h] = await Promise.all([
        getCachedKlines(pair, "15m", { startMs: WINDOW_START - 300 * BAR_MS, endMs: WINDOW_END, localOnly: true }),
        getCachedKlines(pair, "4h", { startMs: WINDOW_START - 300 * 4 * 3_600_000, endMs: WINDOW_END, localOnly: true }),
      ]);
      if (b15.length < 300) continue;
      data.set(pair, { k15: toK(b15), k4h: toK(b4h) });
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
      const q = featsAt(d.k15, j);
      if (!q) continue;
      rows.push({ r: (t.pnlPercent ?? 0) / R_POINTS, day: Math.floor(t.entryTime / 86_400_000), q });
    }
  }
  const base = st(rows);
  console.log(`baseline: n=${base.n} · R/t ${base.rT.toFixed(3)} · net ${base.net.toFixed(1)}R\n`);
  const r3 = (v: number) => (Number.isFinite(v) ? v.toFixed(3) : "—");
  const arms: Array<{ name: string; pred: (q: Q) => boolean }> = [
    { name: "del thrust>=2 (extended break)", pred: (q) => q.thrust >= 2 },
    { name: "del thrust>=3", pred: (q) => q.thrust >= 3 },
    { name: "del chase (pB>=1 OR vwap>=3)", pred: (q) => q.pB >= 1 || q.vwapDistAtr >= 3 },
    { name: "del thrust>=2 OR chase", pred: (q) => q.thrust >= 2 || q.pB >= 1 || q.vwapDistAtr >= 3 },
  ];
  for (const a of arms) {
    const deleted = rows.filter((t) => a.pred(t.q));
    if (!deleted.length) continue;
    const kept = rows.filter((t) => !a.pred(t.q));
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
    console.log(`${a.name.padEnd(38)} del ${String(deleted.length).padStart(4)} (delR ${deleted.reduce((s, x) => s + x.r, 0).toFixed(1)}) · R/t ${r3(base.rT)}→${r3(k.rT)} · t=${r3(t)} · rand p95 +${r3(p95)}${promo ? "  ← PROMOTABLE" : ""}`);
    const mid = Date.parse("2026-08-03T00:00:00Z");
    for (const [label, sub] of [["H1", rows.filter((x) => x.day * 86_400_000 < mid)], ["H2", rows.filter((x) => x.day * 86_400_000 >= mid)]] as const) {
      const dl = sub.filter((x) => a.pred(x.q));
      const kp = sub.filter((x) => !a.pred(x.q));
      console.log(`   ${label}: R/t ${st(sub).rT.toFixed(3)}→${st(kp).rT.toFixed(3)} · del ${dl.length} (delR ${dl.reduce((s, x) => s + x.r, 0).toFixed(1)}) · t=${pairedT(kp, dl).toFixed(2)}`);
    }
  }
}
main();
