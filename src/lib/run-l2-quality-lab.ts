#!/usr/bin/env bun
/**
 * L2 SIGNAL-BAR QUALITY LAB (2026-09-26): 15m entry-quality candidates from
 * the LuxAlgo 853-concept triage, tested on the audited 92-day full-stack
 * baseline. Features computed on the 15m series AT the signal bar (no
 * look-ahead): anatomy, volume character, thrust, contraction, %B, VWAP dist.
 * Buckets -> deletion arms (paired-day t, 200-seed control) -> split-half.
 * Usage: bun run src/lib/run-l2-quality-lab.ts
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

type Q = {
  bodyPct: number; upWickPct: number; closePos: number;
  volLog2: number; thrust: number;
  contraction: number; pB: number; vwapDistAtr: number;
};

function featsAt(k: Kline[], j: number): Q | null {
  if (j < 60 || j >= k.length) return null;
  const bar = k[j]!;
  const prev = k[j - 1]!;
  const rng = bar.high - bar.low;
  if (!(rng > 0)) return null;
  const bodyPct = (Math.abs(bar.close - prev.close) / rng) * 100;
  const upWickPct = ((bar.high - Math.max(bar.close, prev.close)) / rng) * 100;
  const closePos = (bar.close - bar.low) / rng;
  const vols = k.slice(j - 20, j).map((x) => x.volume).sort((a, b) => a - b);
  const med = vols[10] ?? 0;
  const volLog2 = med > 0 ? Math.log2(Math.max(bar.volume / med, 1e-9)) : 0;
  let thrust = 0;
  for (let i = j; i > j - 10 && i > 0; i--) {
    if (k[i]!.close > k[i - 1]!.close) thrust++;
    else break;
  }
  const r5 = k.slice(j - 4, j + 1).reduce((a, x) => a + (x.high - x.low), 0) / 5;
  const r20 = k.slice(j - 24, j - 4).reduce((a, x) => a + (x.high - x.low), 0) / 20;
  const contraction = r20 > 0 ? r5 / r20 : 1;
  const c20 = k.slice(j - 19, j + 1).map((x) => x.close);
  const mean = c20.reduce((a, b) => a + b, 0) / 20;
  const sd = Math.sqrt(c20.reduce((a, b) => a + (b - mean) ** 2, 0) / 20);
  const pB = sd > 0 ? (bar.close - (mean - 2 * sd)) / (4 * sd) : 0.5;
  let pv = 0, vv = 0;
  for (let i = j - 47; i <= j; i++) {
    const x = k[i]!;
    const tp = (x.high + x.low + x.close) / 3;
    pv += tp * x.volume; vv += x.volume;
  }
  const vwap = vv > 0 ? pv / vv : bar.close;
  let trSum = 0;
  for (let i = j - 13; i <= j; i++) {
    const x = k[i]!, p = k[i - 1]!.close;
    trSum += Math.max(x.high - x.low, Math.abs(x.high - p), Math.abs(x.low - p));
  }
  const atr = trSum / 14;
  const vwapDistAtr = atr > 0 ? (bar.close - vwap) / atr : 0;
  return { bodyPct, upWickPct, closePos, volLog2, thrust, contraction, pB, vwapDistAtr };
}

const toK = (bars: CachedKline[]) => bars.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true }) as Kline);
type Row = { r: number; day: number; q: Q };
const st = (rows: Row[]) => {
  const n = rows.length;
  if (!n) return { n: 0, rT: NaN, wr: NaN, net: 0 };
  const sum = rows.reduce((s, x) => s + x.r, 0);
  return { n, rT: sum / n, wr: (100 * rows.filter((x) => x.r > 0).length) / n, net: sum };
};
const show = (label: string, s: ReturnType<typeof st>) =>
  `  ${label.padEnd(26)} n=${String(s.n).padStart(4)}  R/t ${Number.isFinite(s.rT) ? s.rT.toFixed(3).padStart(7) : "    — "}  WR ${Number.isFinite(s.wr) ? s.wr.toFixed(0).padStart(3) : "—"}%`;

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
  console.log(`═══ L2 SIGNAL-BAR QUALITY LAB · 92-day full-stack baseline ═══\n`);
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
  console.log(`long baseline: n=${base.n} · R/t ${base.rT.toFixed(3)} · WR ${base.wr.toFixed(1)}%\n`);

  const band = (name: string, fn: (q: Q) => string | null) => {
    console.log(`── ${name}`);
    const g = new Map<string, Row[]>();
    for (const t of rows) { const k = fn(t.q); if (k === null) continue; const a = g.get(k) ?? []; a.push(t); g.set(k, a); }
    for (const k of [...g.keys()].sort()) console.log(show(k, st(g.get(k)!)));
  };
  band("Q1 body % of range", (q) => q.bodyPct < 15 ? "<15 doji" : q.bodyPct < 40 ? "15-40" : q.bodyPct < 70 ? "40-70" : ">=70 marubozu");
  band("Q1 upper wick %", (q) => q.upWickPct < 10 ? "<10" : q.upWickPct < 25 ? "10-25" : q.upWickPct < 45 ? "25-45" : ">=45");
  band("Q1 close pos in range", (q) => q.closePos < 0.3 ? "<0.3 weak close" : q.closePos < 0.6 ? "0.3-0.6" : q.closePos < 0.85 ? "0.6-0.85" : ">=0.85 strong");
  band("Q2 vol vs 20-med", (q) => q.volLog2 < -0.6 ? "<0.7x quiet" : q.volLog2 < 0.6 ? "normal" : q.volLog2 < 2 ? "1.5-4x" : ">=4x spike");
  band("Q3 up-thrust bars", (q) => q.thrust <= 1 ? "<=1" : q.thrust <= 3 ? "2-3" : q.thrust <= 5 ? "4-5" : ">=6 extended");
  band("Q4 contraction r5/r20", (q) => q.contraction < 0.6 ? "<0.6 tight" : q.contraction < 1 ? "0.6-1" : q.contraction < 1.5 ? "1-1.5" : ">=1.5 expanded");
  band("Q5 %B BB(20,2)", (q) => q.pB < 0.2 ? "<0.2" : q.pB < 0.5 ? "0.2-0.5" : q.pB < 0.8 ? "0.5-0.8" : q.pB < 1 ? "0.8-1.0" : ">=1.0 outside");
  band("Q6 VWAP dist (ATR)", (q) => q.vwapDistAtr < 0 ? "<0 below" : q.vwapDistAtr < 1 ? "0-1" : q.vwapDistAtr < 2 ? "1-2" : q.vwapDistAtr < 3 ? "2-3" : ">=3 stretched");

  console.log("\n── deletion arms (kept − deleted)");
  const r3 = (v: number) => (Number.isFinite(v) ? v.toFixed(3) : "—");
  const arms: Array<{ name: string; pred: (q: Q) => boolean }> = [
    { name: "del doji (body<15%)", pred: (q) => q.bodyPct < 15 },
    { name: "del upWick>=45%", pred: (q) => q.upWickPct >= 45 },
    { name: "del weak close (<0.3)", pred: (q) => q.closePos < 0.3 },
    { name: "del vol spike (>=4x)", pred: (q) => q.volLog2 >= 2 },
    { name: "del vol dry (<0.7x)", pred: (q) => q.volLog2 < -0.6 },
    { name: "del thrust>=6", pred: (q) => q.thrust >= 6 },
    { name: "del expanded (r5/r20>=1.5)", pred: (q) => q.contraction >= 1.5 },
    { name: "del %B>=1.0 (outside BB)", pred: (q) => q.pB >= 1 },
    { name: "del VWAP>=3 ATR", pred: (q) => q.vwapDistAtr >= 3 },
    { name: "del ALL listed", pred: (q) => q.bodyPct < 15 || q.upWickPct >= 45 || q.closePos < 0.3 || q.volLog2 >= 2 || q.volLog2 < -0.6 || q.thrust >= 6 || q.contraction >= 1.5 || q.pB >= 1 || q.vwapDistAtr >= 3 },
  ];
  const survivors: string[] = [];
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
    if (promo) survivors.push(a.name);
    console.log(`  ${a.name.padEnd(30)} del ${String(deleted.length).padStart(4)} (delR ${deleted.reduce((s, x) => s + x.r, 0).toFixed(1)}) · R/t ${r3(base.rT)}→${r3(k.rT)} · t=${r3(t)} · rand p95 +${r3(p95)}${promo ? "  ← PROMOTABLE" : ""}`);
  }

  if (survivors.length) {
    console.log("\n── split-half of promotable arms");
    const mid = Date.parse("2026-08-03T00:00:00Z");
    for (const a of arms.filter((x) => survivors.includes(x.name))) {
      for (const [label, sub] of [["H1", rows.filter((x) => x.day * 86_400_000 < mid)], ["H2", rows.filter((x) => x.day * 86_400_000 >= mid)]] as const) {
        const dl = sub.filter((t) => a.pred(t.q));
        const kp = sub.filter((t) => !a.pred(t.q));
        console.log(`  ${a.name} ${label}: R/t ${st(sub).rT.toFixed(3)}→${st(kp).rT.toFixed(3)} · del ${dl.length} (delR ${dl.reduce((s, x) => s + x.r, 0).toFixed(1)}) · t=${pairedT(kp, dl).toFixed(2)}`);
      }
    }
  }
  console.log(`\n(${((Date.now() - t0) / 1000).toFixed(1)}s)`);
}
main();
