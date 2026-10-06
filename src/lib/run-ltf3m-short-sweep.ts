#!/usr/bin/env bun
/**
 * LTF 3M SHORT SWEEP — same question one octave down (2026-10-06).
 *
 * The 5m short side has nothing (headline mirror fails split-half 0.24/4.14;
 * 27-arm sweep 0/22). This replays the IDENTICAL 27-arm grid on 3-minute
 * bars, built by exact aggregation of the 1m-30d disk cache (no look-ahead:
 * only closed 3m bars are read). Feature semantics are unchanged (EMA20 of
 * 3m closes, slope, RSI, vol-vs-median, drift in 3m-ATR, bars-since-high),
 * so the pre-registered ARMS predicates are reused verbatim — the only thing
 * under test is the timeframe.
 *
 * Window is set by the data: 1m cache covers 2026-08-28 → 09-27, so the book
 * runs 2026-08-29 → 09-27 (29d) with the split-half at 09-12T12:00Z.
 * CAVEAT (stamped before the run): 29 days is a third of the 92d evidence
 * window — halves are ~14d each, so a fail here is weaker evidence than the
 * 5m fail, and a clear would still need the full-window re-test before
 * wiring. Same strict bar: full t≥2.2 AND both halves ≥2 AND beat random.
 *
 * Usage: bun run src/lib/run-ltf3m-short-sweep.ts
 */

import { getCachedKlines } from "./kline-cache";
import { runBacktest } from "./backtest";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import { existsSync, readFileSync } from "node:fs";
import {
  BAR_MS, BASE, R_POINTS, pairedT, toK, type F, type Row,
} from "./run-ltf5m-short-lab";
import { ARMS } from "./run-ltf5m-short-sweep";

const WINDOW_START = Date.parse("2026-08-29T00:00:00Z");
const WINDOW_END = Date.parse("2026-09-27T00:00:00Z");
const MID = Date.parse("2026-09-12T12:00:00Z");
const M3 = 180_000;

type M1 = { t: number; o: number; h: number; l: number; c: number; v: number };
type B3 = { t: number; c: number; h: number; l: number; v: number };

function load1m(pair: string): M1[] {
  const file = `data/klines/${pair}-1m-30d.json`;
  if (!existsSync(file)) return [];
  return JSON.parse(readFileSync(file, "utf8")) as M1[];
}

/** Aggregate 1m bars into closed 3m bars on aligned boundaries. Pure. */
export function to3m(m1: M1[]): B3[] {
  const out: B3[] = [];
  let cur: B3 | null = null;
  let key = -1;
  for (const b of m1) {
    const k = Math.floor(b.t / M3);
    if (k !== key) {
      if (cur) out.push(cur);
      key = k;
      cur = { t: k * M3, c: b.c, h: b.h, l: b.l, v: b.v };
    } else if (cur) {
      cur.c = b.c;
      if (b.h > cur.h) cur.h = b.h;
      if (b.l < cur.l) cur.l = b.l;
      cur.v += b.v;
    }
  }
  if (cur) out.push(cur);
  return out;
}

function featsAt(b3: B3[], at: number, entryPrice: number, sigClose: number): F | null {
  let i = b3.length - 1;
  while (i >= 0 && b3[i]!.t + M3 > at) i--; // last CLOSED 3m bar
  if (i < 60) return null;
  const closes = b3.slice(0, i + 1).map((b) => b.c);
  let e = closes[0]!;
  const ema: number[] = [];
  for (const c of closes) { e = c * (2 / 21) + e * (1 - 2 / 21); ema.push(e); }
  const eNow = ema[ema.length - 1]!;
  const above = closes[closes.length - 1]! > eNow;
  const slope = eNow - ema[ema.length - 4]!;
  let g = 0, l = 0;
  for (let k = closes.length - 14; k < closes.length; k++) {
    const ch = closes[k]! - closes[k - 1]!;
    if (ch > 0) g += ch; else l -= ch;
  }
  const rsi = g + l > 0 ? (100 * g) / (g + l) : 50;
  const vols = b3.slice(i - 19, i + 1).map((b) => b.v).sort((a, b) => a - b);
  const med = vols[10] ?? 0;
  const volLog2 = med > 0 ? Math.log2(Math.max(b3[i]!.v / med, 1e-9)) : 0;
  let tr = 0;
  for (let k = i - 13; k <= i; k++) tr += Math.max(b3[k]!.h - b3[k]!.l, Math.abs(b3[k]!.c - b3[k - 1]!.c));
  const atr = tr / 14;
  const drift = atr > 0 ? (entryPrice - sigClose) / atr : 0;
  const c20 = closes.slice(-20);
  let sinceHigh = 0;
  for (let k = c20.length - 1; k >= 0; k--) {
    if (c20[k]! >= Math.max(...c20)) break;
    sinceHigh++;
  }
  return { above, slopeFrac: eNow > 0 ? slope / eNow : 0, rsi, volLog2, drift, sinceHigh } as F;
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

const st = (rows: Row[]) => {
  const n = rows.length;
  if (!n) return { n: 0, rT: NaN, net: 0 };
  const sum = rows.reduce((s, x) => s + x.r, 0);
  return { n, rT: sum / n, net: sum };
};

async function main() {
  const t0 = Date.now();
  console.log(`═══ LTF 3M SHORT SWEEP · ${ARMS.length} pre-registered arms (reused grid) · 29d window ═══\n`);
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
        (t) => t.entryTime >= WINDOW_START && t.entryTime < WINDOW_END && t.entrySignal.type === "SHORT",
      );
      if (!trades.length) continue;
      const b3 = to3m(load1m(pair));
      if (b3.length < 5000) { console.error(`${pair}: only ${b3.length} 3m bars, skipped`); continue; }
      pairs++;
      for (const t of trades) {
        const sigTime = t.entrySignal?.time ?? Math.floor(t.entryTime / BAR_MS) * BAR_MS;
        const j = Math.floor(sigTime / BAR_MS) - Math.floor(k15[0]!.openTime / BAR_MS);
        const sigClose = k15[j]?.close ?? t.entryPrice;
        const f = featsAt(b3, t.entryTime, t.entryPrice, sigClose);
        if (!f) continue;
        rows.push({ r: (t.pnlPercent ?? 0) / R_POINTS, day: Math.floor(t.entryTime / 86_400_000), f });
      }
    } catch (e: any) { console.error(`${pair}: ${e.message}`); }
  }
  const base = st(rows);
  console.log(`pairs: ${pairs} · shorts: n=${base.n} · R/t ${base.rT.toFixed(3)} · ${((Date.now() - t0) / 1000).toFixed(0)}s\n`);

  const r3 = (v: number) => (Number.isFinite(v) ? v.toFixed(2) : "—");
  const H1 = rows.filter((x) => x.day * 86_400_000 < MID);
  const H2 = rows.filter((x) => x.day * 86_400_000 >= MID);
  console.log(`halves: H1 n=${H1.length} R/t ${st(H1).rT.toFixed(3)} · H2 n=${H2.length} R/t ${st(H2).rT.toFixed(3)}\n`);

  const out: any[] = [];
  for (const a of ARMS) {
    const deleted = rows.filter((t) => a.pred(t.f));
    const kept = rows.filter((t) => !a.pred(t.f));
    if (deleted.length < 30 || !kept.length) { console.log(`  ${a.name.padEnd(24)} n too thin (del ${deleted.length}), skipped`); continue; }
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
    const t1 = pairedT(H1.filter((x) => !a.pred(x.f)), H1.filter((x) => a.pred(x.f)));
    const t2 = pairedT(H2.filter((x) => !a.pred(x.f)), H2.filter((x) => a.pred(x.f)));
    const lift = k.rT - base.rT;
    const clears = t >= 2.2 && t1 >= 2 && t2 >= 2 && lift > p95;
    console.log(
      `  ${a.name.padEnd(24)} del ${String(deleted.length).padStart(4)} (delR ${deleted.reduce((s, x) => s + x.r, 0).toFixed(1)}) · R/t ${r3(base.rT)}→${r3(k.rT)} · t=${r3(t)} (H1 ${r3(t1)} / H2 ${r3(t2)}) · rand p95 +${r3(p95)}${clears ? "  ← PROMOTABLE" : ""}`,
    );
    out.push({ name: a.name, delN: deleted.length, delR: deleted.reduce((s, x) => s + x.r, 0), keptRPerTrade: k.rT, pairedT: t, h1T: t1, h2T: t2, randP95: p95, clears });
  }
  const winners = out.filter((o) => o.clears);
  console.log(`\n${winners.length}/${out.length} arms clear the full bar${winners.length ? ": " + winners.map((o) => o.name).join(", ") : " — nothing at 3m either"}`);
  const fs = await import("node:fs");
  fs.writeFileSync(
    "data/lab/ltf3m-short-sweep.json",
    JSON.stringify({ generatedAt: new Date().toISOString(), window: ["2026-08-29", "2026-09-27"], tf: "3m", pairs, base, arms: out }, null, 1),
  );
  console.log(`wrote data/lab/ltf3m-short-sweep.json · ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

if (import.meta.main) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
