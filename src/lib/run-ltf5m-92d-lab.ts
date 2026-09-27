#!/usr/bin/env bun
/**
 * LTF 5M CONFLUENCE — FULL 92-DAY WINDOW (2026-09-26).
 * The 1m/30-day lab's headline finding (5m-EMA20 alignment at entry, t=3.96)
 * re-tested on native 5m klines over the full audited window. 5m bars are
 * ~27 pages/pair (vs 430 for 1m) so the whole 92 days fits. Cached per pair
 * (data/klines/{pair}-5m-92d.json), streamed one pair at a time.
 *
 * Features at each long entry (last CLOSED 5m bar, no look-ahead):
 *   F1 close vs EMA20(5m)   — the headline alignment state
 *   F2 EMA20 slope (3 bars)
 *   F3 RSI(14) on 5m closes
 *   F4 5m volume vs 20-bar median
 *   F5 drift: entry px vs 15m signal close, in 5m-ATR(14) units
 *   F6 5m bars since the 20-bar close low
 * Buckets -> deletion arms (paired-day t, 200-seed control) -> split-half.
 * Usage: bun run src/lib/run-ltf5m-92d-lab.ts
 */

import type { Kline } from "./types";
import { getCachedKlines, type CachedKline } from "./kline-cache";
import { runBacktest, type BacktestConfig } from "./backtest";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import { fetchKlines } from "./mexc/mexcFetchers";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const WINDOW_START = Date.parse("2026-06-19T00:00:00Z");
const WINDOW_END = Date.parse("2026-09-19T00:00:00Z");
const BAR_MS = 900_000;
const R_POINTS = 1.5 * 50;
const BASE: Partial<BacktestConfig> = {
  pivotLookback: 5, stopLossPercent: 1.5, takeProfitPercent: 3,
  filterType: "ema", ema15m: 50, leverage: 50, startingCapital: 300,
  riskPct: 0.01, tpMode: "rlock", lockStartR: 1.5, lockStepR: 0.25, maxTargetR: 6,
};

type B5 = { t: number; c: number; h: number; l: number; v: number };
type F = { above: boolean; slopeFrac: number; rsi: number; volLog2: number; drift: number; sinceLow: number };

async function fetch5m(pair: string): Promise<B5[]> {
  const file = `data/klines/${pair}-5m-92d.json`;
  if (existsSync(file)) return JSON.parse(readFileSync(file, "utf8")) as B5[];
  const raw = await fetchKlines(pair, "5m", 28_000).catch(() => [] as any[]);
  const out: B5[] = raw
    .filter((k: any) => k.openTime >= WINDOW_START - 400 * 300_000)
    .map((k: any) => ({ t: k.openTime, c: k.close, h: k.high, l: k.low, v: k.volume }));
  if (out.length > 5000) writeFileSync(file, JSON.stringify(out));
  return out;
}

function featsAt(b5: B5[], at: number, entryPrice: number, sigClose: number): F | null {
  let i = b5.length - 1;
  while (i >= 0 && b5[i]!.t + 300_000 > at) i--; // last CLOSED 5m bar
  if (i < 60) return null;
  const closes = b5.slice(0, i + 1).map((b) => b.c);
  // EMA20 + slope
  let e = closes[0]!;
  const ema: number[] = [];
  for (const c of closes) { e = c * (2 / 21) + e * (1 - 2 / 21); ema.push(e); }
  const eNow = ema[ema.length - 1]!;
  const above = closes[closes.length - 1]! > eNow;
  const slope = eNow - ema[ema.length - 4]!;
  // RSI(14)
  let g = 0, l = 0;
  for (let k = closes.length - 14; k < closes.length; k++) {
    const ch = closes[k]! - closes[k - 1]!;
    if (ch > 0) g += ch; else l -= ch;
  }
  const rsi = g + l > 0 ? (100 * g) / (g + l) : 50;
  // volume vs 20-bar median
  const vols = b5.slice(i - 19, i + 1).map((b) => b.v).sort((a, b) => a - b);
  const med = vols[10] ?? 0;
  const volLog2 = med > 0 ? Math.log2(Math.max(b5[i]!.v / med, 1e-9)) : 0;
  // drift in 5m-ATR(14)
  let tr = 0;
  for (let k = i - 13; k <= i; k++) tr += Math.max(b5[k]!.h - b5[k]!.l, Math.abs(b5[k]!.c - b5[k - 1]!.c));
  const atr = tr / 14;
  const drift = atr > 0 ? (entryPrice - sigClose) / atr : 0;
  // bars since 20-bar close low
  const c20 = closes.slice(-20);
  let sinceLow = 0;
  for (let k = c20.length - 1; k >= 0; k--) {
    if (c20[k]! <= Math.min(...c20)) break;
    sinceLow++;
  }
  return { above, slopeFrac: eNow > 0 ? slope / eNow : 0, rsi, volLog2, drift, sinceLow } as F;
}

const toK = (bars: CachedKline[]) => bars.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true }) as Kline);
type Row = { r: number; day: number; f: F };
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
  console.log(`═══ LTF 5M CONFLUENCE · FULL 92-DAY WINDOW ═══\n`);
  const rows: Row[] = [];
  let pairs = 0;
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
        (t) => t.entryTime >= WINDOW_START && t.entryTime < WINDOW_END && t.entrySignal.type === "LONG",
      );
      if (!trades.length) continue;
      const b5 = await fetch5m(pair);
      if (b5.length < 5000) { console.error(`${pair}: only ${b5.length} 5m bars, skipped`); continue; }
      pairs++;
      for (const t of trades) {
        const sigTime = t.entrySignal?.time ?? Math.floor(t.entryTime / BAR_MS) * BAR_MS;
        const j = Math.floor(sigTime / BAR_MS) - Math.floor(k15[0]!.openTime / BAR_MS);
        const sigClose = k15[j]?.close ?? t.entryPrice;
        const f = featsAt(b5, t.entryTime, t.entryPrice, sigClose);
        if (!f) continue;
        rows.push({ r: (t.pnlPercent ?? 0) / R_POINTS, day: Math.floor(t.entryTime / 86_400_000), f });
      }
    } catch (e: any) { console.error(`${pair}: ${e.message}`); }
  }
  const base = st(rows);
  console.log(`pairs: ${pairs} · longs: n=${base.n} · R/t ${base.rT.toFixed(3)} · WR ${base.wr.toFixed(1)}% · ${((Date.now() - t0) / 1000).toFixed(0)}s\n`);

  const band = (name: string, fn: (f: F) => string | null) => {
    console.log(`── ${name}`);
    const g = new Map<string, Row[]>();
    for (const t of rows) { const k = fn(t.f); if (k === null) continue; const a = g.get(k) ?? []; a.push(t); g.set(k, a); }
    for (const k of [...g.keys()].sort()) console.log(show(k, st(g.get(k)!)));
  };
  band("F1 5m close vs EMA20", (f) => f.above ? "above (with)" : "below (against)");
  band("F2 EMA20 slope frac", (f) => f.slopeFrac < -0.001 ? "<-0.1% rolling" : f.slopeFrac < 0.001 ? "flat" : ">=0.1% rising");
  band("F3 5m RSI(14)", (f) => f.rsi < 30 ? "<30" : f.rsi < 70 ? "30-70" : f.rsi < 85 ? "70-85" : ">=85");
  band("F4 5m vol vs med", (f) => f.volLog2 < -0.6 ? "quiet" : f.volLog2 < 0.6 ? "normal" : f.volLog2 < 2 ? "1.5-4x" : ">=4x");
  band("F5 drift (5m ATR)", (f) => f.drift < 0 ? "<0 below sig" : f.drift < 1 ? "0-1" : f.drift < 2.5 ? "1-2.5" : ">=2.5 chased");
  band("F6 5m bars since low", (f) => f.sinceLow <= 3 ? "<=3 fresh" : f.sinceLow <= 8 ? "4-8" : ">=9 extended");

  console.log("\n── deletion arms (kept − deleted)");
  const r3 = (v: number) => (Number.isFinite(v) ? v.toFixed(3) : "—");
  const arms: Array<{ name: string; pred: (f: F) => boolean }> = [
    { name: "del 5m-against (EMA20)", pred: (f) => !f.above },
    { name: "del rolling (slope<-0.1%)", pred: (f) => f.slopeFrac < -0.001 },
    { name: "del against OR rolling", pred: (f) => !f.above || f.slopeFrac < -0.001 },
    { name: "del RSI<30", pred: (f) => f.rsi < 30 },
    { name: "del RSI>=85", pred: (f) => f.rsi >= 85 },
    { name: "del chased (>=2.5 ATR)", pred: (f) => f.drift >= 2.5 },
    { name: "del vol>=4x", pred: (f) => f.volLog2 >= 2 },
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
    console.log(`  ${a.name.padEnd(28)} del ${String(deleted.length).padStart(4)} (delR ${deleted.reduce((s, x) => s + x.r, 0).toFixed(1)}) · R/t ${r3(base.rT)}→${r3(k.rT)} · t=${r3(t)} · rand p95 +${r3(p95)}${promo ? "  ← PROMOTABLE" : ""}`);
  }

  console.log("\n── split-half: del 5m-against");
  const mid = Date.parse("2026-08-03T00:00:00Z");
  const arm = (f: F) => !f.above;
  for (const [label, sub] of [["H1 (Jun19-Aug03)", rows.filter((x) => x.day * 86_400_000 < mid)], ["H2 (Aug03-Sep19)", rows.filter((x) => x.day * 86_400_000 >= mid)]] as const) {
    const dl = sub.filter((x) => arm(x.f));
    const kp = sub.filter((x) => !arm(x.f));
    console.log(`   ${label}: n=${sub.length} · R/t ${st(sub).rT.toFixed(3)}→${st(kp).rT.toFixed(3)} · del ${dl.length} (delR ${dl.reduce((s, x) => s + x.r, 0).toFixed(1)}) · t=${pairedT(kp, dl).toFixed(2)}`);
  }
  console.log(`\n(${((Date.now() - t0) / 1000).toFixed(0)}s) · 5m cached for re-runs`);
}
main();
