#!/usr/bin/env bun
/**
 * D1 ROUND-2 SWEEP (2026-09-26): the five families the full 853-concept
 * triage left untested, on the audited 92-day full-stack baseline:
 *   R1 Kaufman Efficiency Ratio(10) on daily closes — trend quality
 *   R2 Choppiness Index(14) — chop regime of the pair
 *   R3 TTM Squeeze state — BB(20,2) inside KC(20,1.5), days-in-squeeze
 *   R4 categoricals — NR7, inside-bar, wide-range(>=1.5x 20-bar avg range)
 *   R5 day-of-week of the entry
 * Buckets -> deletion arms (paired-day t, 200-seed random control) ->
 * split-half on survivors. No look-ahead. Usage: bun run src/lib/run-d1-round2-lab.ts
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
type Feats = {
  er10: number;
  chop14: number;
  inSqueeze: boolean;
  squeezeDays: number;
  nr7: boolean;
  insideBar: boolean;
  wideRange: boolean;
  dow: number;
};

function feats(bars: D1Bar[], now: number, entryTime: number): Feats | null {
  const closed = bars.filter((b) => b.closeTime <= now);
  if (closed.length < 55) return null;
  const n = closed.length;
  const closes = closed.map((b) => b.close);
  // R1: Kaufman ER(10) = |net change| / sum(|changes|) over 10 bars
  {
    const win = closes.slice(-11);
    let sumAbs = 0;
    for (let i = 1; i < win.length; i++) sumAbs += Math.abs(win[i]! - win[i - 1]!);
    var er10 = sumAbs > 0 ? Math.abs(win[win.length - 1]! - win[0]!) / sumAbs : 0;
  }
  // R2: Choppiness Index(14) = 100 * log10(sum TR / maxTR-minTR) / log10(14)
  {
    const trs: number[] = [];
    for (let i = n - 14; i < n; i++) {
      const b = closed[i]!, p = closed[i - 1]?.close ?? (b.high + b.low) / 2;
      trs.push(Math.max(b.high - b.low, Math.abs(b.high - p), Math.abs(b.low - p)));
    }
    const sum = trs.reduce((a, b) => a + b, 0);
    const hi = Math.max(...closed.slice(-14).map((b) => b.high));
    const lo = Math.min(...closed.slice(-14).map((b) => b.low));
    var chop14 = hi > lo && sum > 0 ? (100 * Math.log10(sum / (hi - lo))) / Math.log10(14) : 50;
  }
  // R3: TTM squeeze — BB(20,2) inside KC(20,1.5); days in current squeeze
  {
    const c20 = closes.slice(-20);
    const mean = c20.reduce((a, b) => a + b, 0) / 20;
    const sd = Math.sqrt(c20.reduce((a, b) => a + (b - mean) ** 2, 0) / 20);
    const bbHi = mean + 2 * sd, bbLo = mean - 2 * sd;
    const trs20: number[] = [];
    for (let i = n - 20; i < n; i++) {
      const b = closed[i]!, p = closed[i - 1]?.close ?? (b.high + b.low) / 2;
      trs20.push(Math.max(b.high - b.low, Math.abs(b.high - p), Math.abs(b.low - p)));
    }
    const atr20 = trs20.reduce((a, b) => a + b, 0) / 20;
    const kcHi = mean + 1.5 * atr20, kcLo = mean - 1.5 * atr20;
    var inSqueeze = bbHi < kcHi && bbLo > kcLo;
    let days = 0;
    for (let k = n - 1; k >= 21; k--) {
      const w = closes.slice(k - 19, k + 1);
      const m = w.reduce((a, b) => a + b, 0) / 20;
      const s = Math.sqrt(w.reduce((a, b) => a + (b - m) ** 2, 0) / 20);
      const trs: number[] = [];
      for (let i = k - 19; i <= k; i++) {
        const b = closed[i]!, p = closed[i - 1]?.close ?? (b.high + b.low) / 2;
        trs.push(Math.max(b.high - b.low, Math.abs(b.high - p), Math.abs(b.low - p)));
      }
      const a20 = trs.reduce((x, y) => x + y, 0) / 20;
      if (m + 2 * s < m + 1.5 * a20 && m - 2 * s > m - 1.5 * a20) days++;
      else break;
    }
    var squeezeDays = days;
  }
  // R4 categoricals
  const last = closed[n - 1]!;
  const ranges = closed.slice(-7).map((b) => b.high - b.low);
  var nr7 = ranges[ranges.length - 1]! <= Math.min(...ranges);
  const p = closed[n - 2]!;
  var insideBar = last.high < p.high && last.low > p.low;
  const avgRange = closed.slice(-21, -1).reduce((a, b) => a + (b.high - b.low), 0) / 20;
  var wideRange = avgRange > 0 ? last.high - last.low >= 1.5 * avgRange : false;
  var dow = new Date(entryTime).getUTCDay();
  return { er10: er10!, chop14: chop14!, inSqueeze: inSqueeze!, squeezeDays: squeezeDays!, nr7: nr7!, insideBar: insideBar!, wideRange: wideRange!, dow };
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
  `  ${label.padEnd(30)} n=${String(s.n).padStart(4)}  R/t ${Number.isFinite(s.rT) ? s.rT.toFixed(3).padStart(7) : "    — "}  WR ${Number.isFinite(s.wr) ? s.wr.toFixed(0).padStart(3) : "—"}%`;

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
  console.log(`═══ D1 ROUND-2 SWEEP · 2026-06-19 → 2026-09-19 ═══\n`);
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
      if (t.entrySignal.type !== "LONG") continue;
      const sigTime = t.entrySignal?.time ?? Math.floor(t.entryTime / BAR_MS) * BAR_MS;
      const j = Math.floor(sigTime / BAR_MS) - Math.floor(d.k15[0]!.openTime / BAR_MS);
      if (j < 30) continue;
      const f = feats(d.d1, d.k15[j]!.openTime, t.entryTime);
      if (!f) continue;
      rows.push({ r: (t.pnlPercent ?? 0) / R_POINTS, day: Math.floor(t.entryTime / 86_400_000), f });
    }
  }
  const base = st(rows);
  console.log(`long baseline: n=${base.n} · R/t ${base.rT.toFixed(3)} · WR ${base.wr.toFixed(1)}%\n`);

  const band = (name: string, fn: (f: Feats) => string | null) => {
    console.log(`── ${name}`);
    const g = new Map<string, Row[]>();
    for (const t of rows) { const k = fn(t.f); if (k === null) continue; const a = g.get(k) ?? []; a.push(t); g.set(k, a); }
    for (const k of [...g.keys()].sort()) console.log(show(k, st(g.get(k)!)));
  };
  band("R1 Kaufman ER(10)", (f) => f.er10 < 0.15 ? "<0.15 churn" : f.er10 < 0.3 ? "0.15-0.3" : f.er10 < 0.45 ? "0.3-0.45" : ">=0.45 clean trend");
  band("R2 Choppiness(14)", (f) => f.chop14 < 38.2 ? "<38.2 trend" : f.chop14 < 50 ? "38-50" : f.chop14 < 61.8 ? "50-62" : ">=61.8 chop");
  band("R3 TTM squeeze", (f) => f.inSqueeze ? `in squeeze (${f.squeezeDays}d)` : "released");
  band("R4 categoricals", (f) => f.nr7 ? "NR7" : f.insideBar ? "inside bar" : f.wideRange ? "wide-range" : "none");
  const dowNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  band("R5 day-of-week", (f) => dowNames[f.dow] ?? "?");

  console.log("\n── deletion arms (kept − deleted)");
  const r3 = (v: number) => (Number.isFinite(v) ? v.toFixed(3) : "—");
  const arms: Array<{ name: string; pred: (f: Feats) => boolean }> = [
    { name: "del ER<0.15 (churn)", pred: (f) => f.er10 < 0.15 },
    { name: "del chop>=61.8", pred: (f) => f.chop14 >= 61.8 },
    { name: "del squeeze>=3d", pred: (f) => f.inSqueeze && f.squeezeDays >= 3 },
    { name: "del NR7", pred: (f) => f.nr7 },
    { name: "del inside-bar", pred: (f) => f.insideBar },
    { name: "del wide-range", pred: (f) => f.wideRange },
    { name: "del weekend (Sat+Sun)", pred: (f) => f.dow === 0 || f.dow === 6 },
    { name: "del Monday", pred: (f) => f.dow === 1 },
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
    const verdict = t >= 2.2 && k.rT - base.rT > p95 ? "  ← PROMOTABLE" : "";
    console.log(`  ${a.name.padEnd(26)} del ${String(deleted.length).padStart(4)} (delR ${deleted.reduce((s, x) => s + x.r, 0).toFixed(1)}) · R/t ${r3(base.rT)}→${r3(k.rT)} · t=${r3(t)} · rand p95 +${r3(p95)}${verdict}`);
  }

  // split-half on any arm with t >= 2
  console.log("\n── split-half of arms with t >= 2");
  const mid = Date.parse("2026-08-03T00:00:00Z");
  for (const a of arms) {
    const deleted = rows.filter((t) => a.pred(t.f));
    if (!deleted.length) continue;
    const kept = rows.filter((t) => !a.pred(t.f));
    if (pairedT(kept, deleted) < 2) continue;
    for (const [label, sub] of [["H1", rows.filter((x) => x.day * 86_400_000 < mid)], ["H2", rows.filter((x) => x.day * 86_400_000 >= mid)]] as const) {
      const dl = sub.filter((t) => a.pred(t.f));
      const kp = sub.filter((t) => !a.pred(t.f));
      console.log(`  ${a.name} ${label}: R/t ${st(sub).rT.toFixed(3)}→${st(kp).rT.toFixed(3)} · del ${dl.length} (delR ${dl.reduce((s, x) => s + x.r, 0).toFixed(1)}) · t=${pairedT(kp, dl).toFixed(2)}`);
    }
  }
  console.log(`\n(${((Date.now() - t0) / 1000).toFixed(1)}s)`);
}
main();
