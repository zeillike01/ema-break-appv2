#!/usr/bin/env bun
/**
 * LTF 5M SHORT SWEEP — hunt for a sweet short-side confluence arm (2026-10-06).
 *
 * The headline mirror (del 5m-against) clears the full window (t=2.34) but
 * halves sign-flip (H1 0.24 / H2 4.14): NO WIRE. Before closing the question,
 * sweep the measured 5m feature space for a deletion arm that holds in BOTH
 * halves — including conjunctions and the contrarian direction (maybe SHORTs
 * want a different read than "not-rolled-up").
 *
 * PRE-REGISTERED GRID (declared before any number prints — the full list is
 * the ARMS array below): F1 alignment × F2 slope × F3 RSI × F4 vol × F5 drift
 * × F6 since-high singles, plus conjunctions pairing F1-against with each
 * other feature and a triple (against + rising + hot RSI).
 * BAR (strict — a sweep needs it more than a single arm): full-window
 * paired-day t ≥ 2.2 AND H1 t ≥ 2 AND H2 t ≥ 2, plus beating the 200-seed
 * random-deletion p95. Anything less is mining noise, reported as such.
 *
 * Usage: bun run src/lib/run-ltf5m-short-sweep.ts
 */

import { getCachedKlines } from "./kline-cache";
import { runBacktest } from "./backtest";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import {
  BAR_MS, BASE, R_POINTS, WINDOW_END, WINDOW_START,
  featsAt, fetch5m, pairedT, toK, type F, type Row,
} from "./run-ltf5m-short-lab";

export type Arm = { name: string; pred: (f: F) => boolean };

/** The pre-registered candidate grid. Exported for unit tests. */
export const ARMS: Arm[] = [
  // ── singles ──
  { name: "F1 against (above)", pred: (f) => f.above },
  { name: "F1 with (below)", pred: (f) => !f.above },
  { name: "F2 rising", pred: (f) => f.slopeFrac > 0.001 },
  { name: "F2 falling", pred: (f) => f.slopeFrac < -0.001 },
  { name: "F3 RSI>70", pred: (f) => f.rsi > 70 },
  { name: "F3 RSI>65", pred: (f) => f.rsi > 65 },
  { name: "F3 RSI<=15", pred: (f) => f.rsi <= 15 },
  { name: "F3 RSI 15-30", pred: (f) => f.rsi > 15 && f.rsi <= 30 },
  { name: "F4 vol>=4x", pred: (f) => f.volLog2 >= 2 },
  { name: "F4 vol 1.5-4x", pred: (f) => f.volLog2 >= 0.6 && f.volLog2 < 2 },
  { name: "F4 quiet", pred: (f) => f.volLog2 < -0.6 },
  { name: "F5 chased (<=-2.5)", pred: (f) => f.drift <= -2.5 },
  { name: "F5 above sig (>0)", pred: (f) => f.drift > 0 },
  { name: "F6 fresh (<=3)", pred: (f) => f.sinceHigh <= 3 },
  { name: "F6 mid (4-8)", pred: (f) => f.sinceHigh > 3 && f.sinceHigh <= 8 },
  { name: "F6 extended (>=9)", pred: (f) => f.sinceHigh >= 9 },
  // ── conjunctions: against + one more tell ──
  { name: "against+rising", pred: (f) => f.above && f.slopeFrac > 0.001 },
  { name: "against+RSI>65", pred: (f) => f.above && f.rsi > 65 },
  { name: "against+RSI>70", pred: (f) => f.above && f.rsi > 70 },
  { name: "against+chased", pred: (f) => f.above && f.drift <= -2.5 },
  { name: "against+fresh", pred: (f) => f.above && f.sinceHigh <= 3 },
  { name: "against+vol>=4x", pred: (f) => f.above && f.volLog2 >= 2 },
  { name: "against+quiet", pred: (f) => f.above && f.volLog2 < -0.6 },
  { name: "against+rising+RSI>65", pred: (f) => f.above && f.slopeFrac > 0.001 && f.rsi > 65 },
  // ── contrarian: with-structure + weakness tells ──
  { name: "with+falling", pred: (f) => !f.above && f.slopeFrac < -0.001 },
  { name: "with+RSI<=15", pred: (f) => !f.above && f.rsi <= 15 },
  { name: "rising+RSI>65", pred: (f) => f.slopeFrac > 0.001 && f.rsi > 65 },
];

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
  console.log(`═══ LTF 5M SHORT SWEEP · ${ARMS.length} pre-registered arms · bar: t≥2.2 + both halves ≥2 + beat random ═══\n`);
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
      const b5 = await fetch5m(pair);
      if (b5.length < 5000) continue;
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
  console.log(`pairs: ${pairs} · shorts: n=${base.n} · R/t ${base.rT.toFixed(3)} · ${((Date.now() - t0) / 1000).toFixed(0)}s\n`);

  const mid = Date.parse("2026-08-03T00:00:00Z");
  const r3 = (v: number) => (Number.isFinite(v) ? v.toFixed(2) : "—");
  const H1 = rows.filter((x) => x.day * 86_400_000 < mid);
  const H2 = rows.filter((x) => x.day * 86_400_000 >= mid);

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
  console.log(`\n${winners.length}/${out.length} arms clear the full bar${winners.length ? ": " + winners.map((o) => o.name).join(", ") : " — mining noise only"}`);
  const fs = await import("node:fs");
  fs.writeFileSync(
    "data/lab/ltf5m-short-sweep.json",
    JSON.stringify({ generatedAt: new Date().toISOString(), window: ["2026-06-19", "2026-09-19"], pairs, base, arms: out }, null, 1),
  );
  console.log(`wrote data/lab/ltf5m-short-sweep.json · ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

if (import.meta.main) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
