#!/usr/bin/env bun
/**
 * LTF CONFLUENCE LAB (2026-09-26): does minute-scale structure at the
 * signal moment improve entries? The 15m engine fires at bar close; this
 * lab reads the last CLOSED 1m bars before each entry and prices six
 * confluence features on the audited engine's trades in a 30-day window
 * (2026-08-20 → 2026-09-19). 1m klines are fetched once from MEXC and
 * cached per pair under data/klines/ (resume-safe).
 *
 *   C1 5m alignment — last 5m close vs its EMA20-of-5m (aggregated from 1m)
 *   C2 micro-momentum — net return of the last 5 1m closes
 *   C3 1m RSI(14) — overbought burst at entry
 *   C4 1m volume trend — last 5m volume vs prior 15m average
 *   C5 drift — entry price vs 15m signal close in 1m-ATR units
 *   C6 5m structure — bars since the 5m close low (freshness)
 * Buckets -> deletion arms (paired-day t, 200-seed control).
 * Usage: bun run src/lib/run-ltf-confluence-lab.ts
 */

import type { Kline } from "./types";
import { getCachedKlines, type CachedKline } from "./kline-cache";
import { runBacktest, type BacktestConfig } from "./backtest";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fetchKlines } from "./mexc/mexcFetchers";

const WINDOW_START = Date.parse("2026-06-19T00:00:00Z");
const WINDOW_END = Date.parse("2026-09-19T00:00:00Z");
const M1_START = Date.parse("2026-08-20T00:00:00Z");
const M1_END = Date.parse("2026-09-19T00:00:00Z");
const BAR_MS = 900_000;
const R_POINTS = 1.5 * 50;
const BASE: Partial<BacktestConfig> = {
  pivotLookback: 5, stopLossPercent: 1.5, takeProfitPercent: 3,
  filterType: "ema", ema15m: 50, leverage: 50, startingCapital: 300,
  riskPct: 0.01, tpMode: "rlock", lockStartR: 1.5, lockStepR: 0.25, maxTargetR: 6,
};

type M1 = { t: number; o: number; h: number; l: number; c: number; v: number };

async function fetchM1(pair: string): Promise<M1[]> {
  const file = `data/klines/${pair}-1m-30d.json`;
  if (existsSync(file)) return JSON.parse(readFileSync(file, "utf8")) as M1[];
  // The project's own fetcher: contract API, symbol map, forming-bar strip,
  // pagination — the same code path the engines use. 44 pages per pair for
  // the 30-day window; cached to disk AFTER the pair completes so a timeout
  // re-fetches only unfinished pairs.
  const raw = await fetchKlines(pair, "1m", 43_200).catch(() => [] as any[]);
  const out: M1[] = raw
    .filter((k: any) => k.openTime >= M1_START)
    .map((k: any) => ({ t: k.openTime, o: k.open, h: k.high, l: k.low, c: k.close, v: k.volume }));
  if (out.length > 1000) writeFileSync(file, JSON.stringify(out));
  return out;
}

function featsAt(m1: M1[], at: number, entryPrice: number, sigClose: number): Record<string, number> | null {
  let i = m1.length - 1;
  while (i >= 0 && m1[i]!.t + 60_000 > at) i--; // last CLOSED 1m bar
  if (i < 300) return null;
  // C2: last-5 1m momentum
  const mom5 = (m1[i]!.c - m1[i - 4]!.c) / m1[i - 4]!.c;
  // C3: 1m RSI(14)
  {
    let g = 0, l = 0;
    for (let k = i - 13; k <= i; k++) {
      const ch = m1[k]!.c - m1[k - 1]!.c;
      if (ch > 0) g += ch; else l -= ch;
    }
    var rsi14 = g + l > 0 ? (100 * g) / (g + l) : 50;
  }
  // C4: volume trend — last 5m sum vs prior 15m avg-5m
  const v5 = m1.slice(i - 4, i + 1).reduce((a, b) => a + b.v, 0);
  const vPrior = m1.slice(i - 19, i - 4).reduce((a, b) => a + b.v, 0) / 3;
  const volTrend = vPrior > 0 ? v5 / vPrior : 1;
  // C5: drift since signal close in 1m-ATR units
  let tr = 0;
  for (let k = i - 13; k <= i; k++) tr += Math.max(m1[k]!.h - m1[k]!.l, Math.abs(m1[k]!.c - m1[k - 1]!.c));
  const atr1m = tr / 14;
  const drift = atr1m > 0 ? (entryPrice - sigClose) / atr1m : 0;
  // C1/C6 on 5m bars (aggregate 1m → 5m)
  const m5: { c: number; h: number; l: number }[] = [];
  {
    const take = Math.min(i + 1, 300);
    for (let k = i - take + 1; k <= i; k += 5) {
      const chunk = m1.slice(k, Math.min(k + 5, i + 1));
      if (!chunk.length) continue;
      m5.push({ c: chunk[chunk.length - 1]!.c, h: Math.max(...chunk.map((x) => x.h)), l: Math.min(...chunk.map((x) => x.l)) });
    }
  }
  if (m5.length < 21) return null;
  const e20arr: number[] = [];
  let e = m5[0]!.c;
  for (const b of m5) { e = b.c * (2 / 21) + e * (1 - 2 / 21); e20arr.push(e); }
  const emaNow = e20arr[e20arr.length - 1]!;
  const emaSlope = e20arr[e20arr.length - 1]! - e20arr[e20arr.length - 4]!;
  const aboveEma = m5[m5.length - 1]!.c > emaNow;
  // C6: bars since the 5m close low in the last 20 5m bars
  const c20 = m5.slice(-20).map((b) => b.c);
  let sinceLow = 0;
  for (let k = c20.length - 1; k >= 0; k--) {
    if (c20[k]! <= Math.min(...c20)) break;
    sinceLow++;
  }
  return {
    mom5, rsi14: rsi14!, volTrend, drift,
    aboveEma: aboveEma ? 1 : 0,
    emaSlopeFrac: emaSlope / emaNow,
    sinceLow,
  };
}

const toK = (bars: CachedKline[]) => bars.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true }) as Kline);
type Row = { r: number; day: number; f: Record<string, number> };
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
  console.log(`═══ LTF CONFLUENCE LAB · 1m window 2026-08-20 → 2026-09-19 ═══\n`);
  // STREAMING: one pair's 1m array in memory at a time (25 × 43k bars at once
  // thrashes GC and stalls the run). Backtest first, features immediately, m1 dropped.
  const rows: Row[] = [];
  let fetched = 0;
  for (const pair of SEP11_25_SNAPSHOT) {
    try {
      const [b15, b4h] = await Promise.all([
        getCachedKlines(pair, "15m", { startMs: WINDOW_START - 300 * BAR_MS, endMs: WINDOW_END, localOnly: true }),
        getCachedKlines(pair, "4h", { startMs: WINDOW_START - 300 * 4 * 3_600_000, endMs: WINDOW_END, localOnly: true }),
      ]);
      if (b15.length < 300) continue;
      const k15 = toK(b15);
      const res = runBacktest(k15, toK(b4h), BASE);
      const trades = res.trades.filter(
        (t) => t.entryTime >= M1_START && t.entryTime < M1_END && t.entrySignal.type === "LONG",
      );
      if (!trades.length) continue;
      const m1 = await fetchM1(pair);
      if (m1.length < 5000) { console.error(`${pair}: only ${m1.length} 1m bars, skipped`); continue; }
      fetched++;
      for (const t of trades) {
        const sigTime = t.entrySignal?.time ?? Math.floor(t.entryTime / BAR_MS) * BAR_MS;
        const j = Math.floor(sigTime / BAR_MS) - Math.floor(k15[0]!.openTime / BAR_MS);
        const sigClose = k15[j]?.close ?? t.entryPrice;
        const f = featsAt(m1, t.entryTime, t.entryPrice, sigClose);
        if (!f) continue;
        rows.push({ r: (t.pnlPercent ?? 0) / R_POINTS, day: Math.floor(t.entryTime / 86_400_000), f });
      }
    } catch (e: any) { console.error(`${pair}: ${e.message}`); }
  }
  console.log(`pairs with 1m data: ${fetched} · ${((Date.now() - t0) / 1000).toFixed(0)}s\n`);
  const base = st(rows);
  console.log(`longs in 1m window: n=${base.n} · R/t ${base.rT.toFixed(3)} · WR ${base.wr.toFixed(1)}%\n`);

  const band = (name: string, fn: (f: Record<string, number>) => string | null) => {
    console.log(`── ${name}`);
    const g = new Map<string, Row[]>();
    for (const t of rows) { const k = fn(t.f); if (k === null) continue; const a = g.get(k) ?? []; a.push(t); g.set(k, a); }
    for (const k of [...g.keys()].sort()) console.log(show(k, st(g.get(k)!)));
  };
  band("C1 5m close vs EMA20", (f) => f.aboveEma ? "above (with)" : "below (against)");
  band("C2 micro-momentum 5x1m", (f) => f.mom5 < -0.002 ? "<-0.2% fading" : f.mom5 < 0.002 ? "flat" : f.mom5 < 0.006 ? "+0.2..0.6%" : ">=0.6% bursting");
  band("C3 1m RSI(14)", (f) => f.rsi14 < 30 ? "<30" : f.rsi14 < 70 ? "30-70" : f.rsi14 < 85 ? "70-85" : ">=85 burst");
  band("C4 1m vol trend", (f) => f.volTrend < 0.7 ? "<0.7 drying" : f.volTrend < 1.5 ? "normal" : ">=1.5 surging");
  band("C5 drift since signal", (f) => f.drift < 0 ? "<0 below sig" : f.drift < 1 ? "0-1 ATR" : f.drift < 2.5 ? "1-2.5" : ">=2.5 chased");
  band("C6 5m bars since low", (f) => f.sinceLow <= 3 ? "<=3 fresh" : f.sinceLow <= 8 ? "4-8" : ">=9 extended");

  console.log("\n── deletion arms (kept − deleted)");
  const r3 = (v: number) => (Number.isFinite(v) ? v.toFixed(3) : "—");
  const arms: Array<{ name: string; pred: (f: Record<string, number>) => boolean }> = [
    { name: "del 5m-against (below EMA)", pred: (f) => !f.aboveEma },
    { name: "del bursting mom>=0.6%", pred: (f) => f.mom5 >= 0.006 },
    { name: "del fading mom<=-0.2%", pred: (f) => f.mom5 <= -0.002 },
    { name: "del 1m RSI>=85", pred: (f) => f.rsi14 >= 85 },
    { name: "del vol dry (<0.7)", pred: (f) => f.volTrend < 0.7 },
    { name: "del chased (drift>=2.5 ATR)", pred: (f) => f.drift >= 2.5 },
    { name: "del 5m-extended (>=9)", pred: (f) => f.sinceLow >= 9 },
    { name: "del confluence-AGAINST combo", pred: (f) => !f.aboveEma || f.mom5 <= -0.002 || f.drift >= 2.5 },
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
    console.log(`  ${a.name.padEnd(30)} del ${String(deleted.length).padStart(4)} (delR ${deleted.reduce((s, x) => s + x.r, 0).toFixed(1)}) · R/t ${r3(base.rT)}→${r3(k.rT)} · t=${r3(t)} · rand p95 +${r3(p95)}${t >= 2.2 && k.rT - base.rT > p95 ? "  ← PROMOTABLE" : ""}`);
  }
  // Split-half of the headline arm (5m-against) — window is 30 days.
  {
    const arm = (f: Record<string, number>) => !f.aboveEma;
    const mid = Date.parse("2026-09-04T00:00:00Z");
    console.log("\n── split-half: del 5m-against");
    for (const [label, sub] of [["H1 (Aug20-Sep04)", rows.filter((x) => x.day * 86_400_000 < mid)], ["H2 (Sep04-Sep19)", rows.filter((x) => x.day * 86_400_000 >= mid)]] as const) {
      const dl = sub.filter((x) => arm(x.f));
      const kp = sub.filter((x) => !arm(x.f));
      console.log(`   ${label}: n=${sub.length} · R/t ${st(sub).rT.toFixed(3)}→${st(kp).rT.toFixed(3)} · del ${dl.length} (delR ${dl.reduce((s, x) => s + x.r, 0).toFixed(1)}) · t=${pairedT(kp, dl).toFixed(2)}`);
    }
  }
  console.log(`\n(${((Date.now() - t0) / 1000).toFixed(0)}s) · 1m cached for re-runs`);
}
main();
