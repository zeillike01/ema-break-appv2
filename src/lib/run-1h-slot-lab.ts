#!/usr/bin/env bun
/**
 * 1H ADVISOR-SLOT LAB (2026-09-26): orthogonal 1H candidates from the
 * LuxAlgo triage, tested at each long entry's signal time on the audited
 * 92-day full-stack baseline (no look-ahead: last CLOSED 1H bar):
 *   H1 sweep   — 1H bar exceeded prior-20x1H high and closed back below (mirror: spring)
 *   H2 volume-at-price — close vs POC/VAH/VAL of the 48x1H volume profile
 *   H3 ADX(14) — 1H trend strength (Wilder)
 *   H4 squeeze — BB(20,2) inside KC(20,1.5) on 1H closes
 *   H5 hour-of-day (UTC, 4h blocks)
 * Buckets -> deletion arms (paired-day t, 200-seed control) -> split-half.
 * Usage: bun run src/lib/run-1h-slot-lab.ts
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

type K1 = { openTime: number; closeTime: number; high: number; low: number; close: number; volume: number };
type F = {
  sweep1h: boolean;
  spring1h: boolean;
  vpPos: "above-VAH" | "VA-upper" | "POC-zone" | "VA-lower" | "below-VAL";
  adx14: number;
  squeeze: boolean;
  hour: number;
};

function feats1h(h1: K1[], sigBarOpen: number, entryTime: number): F | null {
  let i = h1.length - 1;
  while (i >= 0 && h1[i]!.closeTime > sigBarOpen) i--;
  if (i < 60) return null;
  const last = h1[i]!;
  const prior = h1.slice(i - 20, i);
  const priorHigh = Math.max(...prior.map((b) => b.high));
  const priorLow = Math.min(...prior.map((b) => b.low));
  const sweep1h = last.high > priorHigh && last.close < priorHigh;
  const spring1h = last.low < priorLow && last.close > priorLow;
  // 48-bar volume profile: typical price x volume into 24 bins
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
  // expand value area from POC until 70%
  let lo0 = pocBin, hi0 = pocBin, acc = bins[pocBin]!;
  while (acc < 0.7 * total && (lo0 > 0 || hi0 < 23)) {
    const down = lo0 > 0 ? bins[lo0 - 1]! : -1;
    const up = hi0 < 23 ? bins[hi0 + 1]! : -1;
    if (up >= down) { hi0++; acc += Math.max(up, 0); } else { lo0--; acc += Math.max(down, 0); }
  }
  const vah = lo + (hi0 + 1) * step;
  const val = lo + lo0 * step;
  const pocMid = lo + (pocBin + 0.5) * step;
  const c = last.close;
  const vpPos: F["vpPos"] =
    c > vah ? "above-VAH" : c < val ? "below-VAL" :
    Math.abs(c - pocMid) <= step ? "POC-zone" :
    c > pocMid ? "VA-upper" : "VA-lower";
  // ADX(14) Wilder on 1H closes ending at i
  let plusDM = 0, minusDM = 0, trS = 0;
  const dxs: number[] = [];
  for (let k = i - 27; k <= i; k++) {
    const b = h1[k]!, p = h1[k - 1]!;
    const up = b.high - p.high, dn = p.low - b.low;
    const pdm = up > dn && up > 0 ? up : 0;
    const mdm = dn > up && dn > 0 ? dn : 0;
    const tr = Math.max(b.high - b.low, Math.abs(b.high - p.close), Math.abs(b.low - p.close));
    if (k < i - 13) { plusDM += pdm; minusDM += mdm; trS += tr; continue; }
    plusDM = plusDM - plusDM / 14 + pdm;
    minusDM = minusDM - minusDM / 14 + mdm;
    trS = trS - trS / 14 + tr;
    const pdi = trS > 0 ? (100 * plusDM) / trS : 0;
    const mdi = trS > 0 ? (100 * minusDM) / trS : 0;
    const dx = pdi + mdi > 0 ? (100 * Math.abs(pdi - mdi)) / (pdi + mdi) : 0;
    dxs.push(dx);
  }
  let adx = 0;
  if (dxs.length >= 14) {
    adx = dxs.slice(0, 14).reduce((a, b) => a + b, 0) / 14;
    for (let k = 14; k < dxs.length; k++) adx = (adx * 13 + dxs[k]!) / 14;
  }
  // squeeze on the 20 1H closes ending at i
  const c20 = h1.slice(i - 19, i + 1).map((b) => b.close);
  const mean = c20.reduce((a, b) => a + b, 0) / 20;
  const sd = Math.sqrt(c20.reduce((a, b) => a + (b - mean) ** 2, 0) / 20);
  let atr20 = 0;
  for (let k = i - 19; k <= i; k++) {
    const b = h1[k]!, p = h1[k - 1]!.close;
    atr20 += Math.max(b.high - b.low, Math.abs(b.high - p), Math.abs(b.low - p));
  }
  atr20 /= 20;
  const squeeze = mean + 2 * sd < mean + 1.5 * atr20 && mean - 2 * sd > mean - 1.5 * atr20;
  const hour = new Date(entryTime).getUTCHours();
  return { sweep1h, spring1h, vpPos, adx14: adx, squeeze, hour };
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
  `  ${label.padEnd(24)} n=${String(s.n).padStart(4)}  R/t ${Number.isFinite(s.rT) ? s.rT.toFixed(3).padStart(7) : "    — "}  WR ${Number.isFinite(s.wr) ? s.wr.toFixed(0).padStart(3) : "—"}%`;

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
  console.log(`═══ 1H ADVISOR-SLOT LAB · 92-day full-stack baseline ═══\n`);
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
  console.log(`long baseline: n=${base.n} · R/t ${base.rT.toFixed(3)} · WR ${base.wr.toFixed(1)}%\n`);

  const band = (name: string, fn: (f: F) => string | null) => {
    console.log(`── ${name}`);
    const g = new Map<string, Row[]>();
    for (const t of rows) { const k = fn(t.f); if (k === null) continue; const a = g.get(k) ?? []; a.push(t); g.set(k, a); }
    for (const k of [...g.keys()].sort()) console.log(show(k, st(g.get(k)!)));
  };
  band("H1 1H swing sweep", (f) => f.sweep1h ? "sweep-high" : f.spring1h ? "spring-low" : "none");
  band("H2 volume-profile pos", (f) => f.vpPos);
  band("H3 ADX(14) 1H", (f) => f.adx14 < 15 ? "<15 dead" : f.adx14 < 25 ? "15-25 range" : f.adx14 < 40 ? "25-40 trend" : ">=40 strong");
  band("H4 squeeze(1H)", (f) => (f.squeeze ? "in squeeze" : "released"));
  band("H5 hour (UTC 4h)", (f) => `${String(Math.floor(f.hour / 4) * 4).padStart(2, "0")}-${String(Math.floor(f.hour / 4) * 4 + 3).padStart(2, "0")}`);

  console.log("\n── deletion arms (kept − deleted)");
  const r3 = (v: number) => (Number.isFinite(v) ? v.toFixed(3) : "—");
  const arms: Array<{ name: string; pred: (f: F) => boolean }> = [
    { name: "del sweep1h", pred: (f) => f.sweep1h },
    { name: "del above-VAH", pred: (f) => f.vpPos === "above-VAH" },
    { name: "del below-VAL", pred: (f) => f.vpPos === "below-VAL" },
    { name: "del ADX<15 (dead 1H)", pred: (f) => f.adx14 < 15 },
    { name: "del ADX>=40 (climax 1H)", pred: (f) => f.adx14 >= 40 },
    { name: "del squeeze(1H)", pred: (f) => f.squeeze },
    { name: "del hours 16-19 (US pm)", pred: (f) => f.hour >= 16 && f.hour < 20 },
    { name: "del hours 04-07", pred: (f) => f.hour >= 4 && f.hour < 8 },
  ];
  const survivors: string[] = [];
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
    if (promo) survivors.push(a.name);
    console.log(`  ${a.name.padEnd(26)} del ${String(deleted.length).padStart(4)} (delR ${deleted.reduce((s, x) => s + x.r, 0).toFixed(1)}) · R/t ${r3(base.rT)}→${r3(k.rT)} · t=${r3(t)} · rand p95 +${r3(p95)}${promo ? "  ← PROMOTABLE" : ""}`);
  }
  if (survivors.length) {
    console.log("\n── split-half of promotable arms");
    const mid = Date.parse("2026-08-03T00:00:00Z");
    for (const a of arms.filter((x) => survivors.includes(x.name))) {
      for (const [label, sub] of [["H1", rows.filter((x) => x.day * 86_400_000 < mid)], ["H2", rows.filter((x) => x.day * 86_400_000 >= mid)]] as const) {
        const dl = sub.filter((x) => a.pred(x.f));
        const kp = sub.filter((x) => !a.pred(x.f));
        console.log(`  ${a.name} ${label}: R/t ${st(sub).rT.toFixed(3)}→${st(kp).rT.toFixed(3)} · del ${dl.length} (delR ${dl.reduce((s, x) => s + x.r, 0).toFixed(1)}) · t=${pairedT(kp, dl).toFixed(2)}`);
      }
    }
  }
  console.log(`\n(${((Date.now() - t0) / 1000).toFixed(1)}s)`);
}
main();
