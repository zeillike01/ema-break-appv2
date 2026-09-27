#!/usr/bin/env bun
/**
 * D1 FAMILY SWEEP — PHASE 2 (2026-09-26): deletion tests.
 *
 * Takes the bands phase 1 nominated (doji body, upper-wick rejection, the
 * 5d drift-down dead zone, heavy up-volume share) and tests each as a static
 * deletion on the audited full-stack baseline: book R/t effect, deleted-R,
 * paired-day t (kept − deleted), and a matched-random control at the same
 * deletion count (200 seeds). Promotion bar: |t| ≥ 2.20 AND outside the
 * random p95.
 *
 * Usage: bun run src/lib/run-d1-family-deletion-lab.ts
 */

import type { Kline } from "./types";
import { getCachedKlines, type CachedKline } from "./kline-cache";
import { runBacktest, type BacktestConfig } from "./backtest";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";

const WINDOW_START = Date.parse("2026-06-19T00:00:00Z");
const WINDOW_END = Date.parse("2026-09-19T00:00:00Z");
const BAR_MS = 900_000;
const SL_PCT = 1.5;
const LEVERAGE = 50;
const R_POINTS = SL_PCT * LEVERAGE;
const BASE: Partial<BacktestConfig> = {
  pivotLookback: 5, stopLossPercent: SL_PCT, takeProfitPercent: SL_PCT * 2,
  filterType: "ema", ema15m: 50, leverage: LEVERAGE, startingCapital: 300,
  riskPct: 0.01, tpMode: "rlock", lockStartR: 1.5, lockStepR: 0.25, maxTargetR: 6,
};

type D1Bar = { openTime: number; closeTime: number; high: number; low: number; close: number; volume: number };
type Feats = { bodyPct: number; upWickPct: number; r5: number; upVolShare10: number };

function featsFrom(bars: D1Bar[], now: number): Feats | null {
  const closed = bars.filter((b) => b.closeTime <= now);
  if (closed.length < 55) return null;
  const n = closed.length;
  const last = closed[n - 1]!;
  const prevClose = closed[n - 2]!.close;
  const rng = last.high - last.low;
  const bodyPct = rng > 0 ? (Math.abs(last.close - prevClose) / rng) * 100 : 0;
  const upWickPct = rng > 0 ? ((last.high - Math.max(last.close, prevClose)) / rng) * 100 : 0;
  const c = (k: number) => closed[n - 1 - k]!.close;
  const r5 = c(5) > 0 ? ((c(0) - c(5)) / c(5)) * 100 : 0;
  let up = 0, tot = 0;
  for (let i = Math.max(1, n - 10); i < n; i++) {
    tot += closed[i]!.volume;
    if (closed[i]!.close > closed[i - 1]!.close) up += closed[i]!.volume;
  }
  return { bodyPct, upWickPct, r5, upVolShare10: tot > 0 ? up / tot : 0.5 };
}

function toK(bars: CachedKline[]): Kline[] {
  return bars.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true }) as Kline);
}

type Row = { side: "LONG" | "SHORT"; r: number; day: number; f: Feats };

function st(rows: Row[]) {
  const n = rows.length;
  const sum = rows.reduce((a, b) => a + b.r, 0);
  return { n, net: sum, rT: n ? sum / n : NaN, wr: n ? (100 * rows.filter((x) => x.r > 0).length) / n : NaN };
}

function pairedT(kept: Row[], deleted: Row[]): { t: number; days: number } {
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
  const D = diffs.length;
  if (!D) return { t: NaN, days: 0 };
  const mu = diffs.reduce((s, v) => s + v, 0) / D;
  const sd = Math.sqrt(diffs.reduce((s, v) => s + (v - mu) ** 2, 0) / (D > 1 ? D - 1 : 1));
  return { t: sd > 0 ? mu / (sd / Math.sqrt(D)) : 0, days: D };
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
  console.log("═══ D1 PHASE 2 · deletion tests on the full-stack baseline ═══\n");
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
    const d1bars: D1Bar[] = d.d1.map((x) => ({ openTime: x.openTime, closeTime: x.closeTime, high: x.high, low: x.low, close: x.close, volume: x.volume }));
    for (const t of res.trades) {
      if (t.entryTime < WINDOW_START || t.entryTime >= WINDOW_END) continue;
      const sigTime = t.entrySignal?.time ?? Math.floor(t.entryTime / BAR_MS) * BAR_MS;
      const j = Math.floor(sigTime / BAR_MS) - Math.floor(d.k15[0]!.openTime / BAR_MS);
      if (j < 30) continue;
      const f = featsFrom(d1bars, d.k15[j]!.openTime);
      if (!f) continue;
      rows.push({ side: t.entrySignal.type, r: (t.pnlPercent ?? 0) / R_POINTS, day: Math.floor(t.entryTime / 86_400_000), f });
    }
  }
  const longs = rows.filter((t) => t.side === "LONG");
  const base = st(longs);
  console.log(`long baseline: n=${base.n} · R/t ${base.rT.toFixed(3)} · net ${base.net.toFixed(1)}R · WR ${base.wr.toFixed(1)}%\n`);

  const arms: Array<{ name: string; pred: (f: Feats) => boolean }> = [
    { name: "del doji (body<15%)", pred: (f) => f.bodyPct < 15 },
    { name: "del rejection (upWick>=45%)", pred: (f) => f.upWickPct >= 45 },
    { name: "del 5d dead zone (-8..-3%)", pred: (f) => f.r5 >= -8 && f.r5 <= -3 },
    { name: "del up-vol>=0.75 (10d)", pred: (f) => f.upVolShare10 >= 0.75 },
    { name: "del candle combo (doji OR rejection)", pred: (f) => f.bodyPct < 15 || f.upWickPct >= 45 },
    { name: "del ALL FOUR", pred: (f) => f.bodyPct < 15 || f.upWickPct >= 45 || (f.r5 >= -8 && f.r5 <= -3) || f.upVolShare10 >= 0.75 },
  ];

  const r3 = (v: number) => (Number.isFinite(v) ? v.toFixed(3) : "—");
  for (const a of arms) {
    const deleted = longs.filter((t) => a.pred(t.f));
    const kept = longs.filter((t) => !a.pred(t.f));
    const k = st(kept);
    const delNet = deleted.reduce((s, t) => s + t.r, 0);
    const pt = pairedT(kept, deleted);
    // matched-random control at the same count
    const dRts: number[] = [];
    for (let seed = 1; seed <= 200; seed++) {
      const rng = mulberry32(seed);
      const idx = new Set<number>();
      while (idx.size < deleted.length) idx.add(Math.floor(rng() * longs.length));
      const keptR = longs.filter((_, i) => !idx.has(i));
      dRts.push(st(keptR).rT - base.rT);
    }
    dRts.sort((x, y) => x - y);
    const p95 = dRts[Math.floor(0.95 * (dRts.length - 1))]!;
    const verdict = pt.t >= 2.2 && k.rT - base.rT > p95 ? "  ← PROMOTABLE" : "";
    console.log(
      `${a.name.padEnd(40)} del ${String(deleted.length).padStart(4)} (delR ${r3(delNet)}) · R/t ${r3(base.rT)}→${r3(k.rT)} · t=${r3(pt.t)} (${pt.days}d) · random p95 +${r3(p95)}${verdict}`,
    );
  }
  console.log(`\n(${((Date.now() - t0) / 1000).toFixed(1)}s)`);
}

main();
