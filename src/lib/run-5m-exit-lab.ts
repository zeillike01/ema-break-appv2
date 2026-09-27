#!/usr/bin/env bun
/**
 * 5M-EMA20 EXIT RULE LAB (2026-09-27).
 * Question: can the 5m EMA20 also serve as the EXIT confluence (pre-exit a
 * LONG when the 5m close crosses below 5m EMA20), instead of / alongside the
 * R-lock trailing exit? Same discipline as run-ltf5m-92d-lab.ts: audited 92d
 * window (Jun 19 → Sep 19 2026), era-frozen SEP11_25_SNAPSHOT pairs, cached
 * 5m klines, paired-day t bar 2.20, 200-seed random control, split-half.
 *
 * PAIRED DESIGN: identical entries (runBacktest longs on 15m), then each
 * trade is exited under competing policies on the same price path:
 *   ENGINE   — the audited sim: R-lock 1.5R/0.25/6R on 15m bars (the books).
 *   PARITY   — R-lock walked on native 5m bars via the shared rLockBarStep
 *              (engine-parity unit). The correct like-for-like baseline for
 *              a 5m rule, since the production probe samples 5-minute ticks.
 *   ARMS     — PARITY + the EMA20 pre-exit rule, evaluated at each 5m bar
 *              close: close beyond EMA (long: close < EMA) AND peakR >= arm
 *              (0 / 0.5 / 1.0 R) → exit at that close. Touch trigger (bar
 *              low < EMA) tested at arm 0 for reference; the close trigger is
 *              the faithful one for wiring (probe sees closed bars).
 *
 * CONTROLS: (a) parity gate — the 5m R-lock walk alone should match the
 * 15m engine sim within ~0.03 R/t; (b) 200-seed random control — force the
 * SAME number of trades to exit early at a RANDOM bar (stop-honouring) and
 * require the rule's Δ to beat the random p95; (c) split-half at Aug 3.
 *
 * LONG-only, matching the entry gate's scope. Stop books -1R (engine
 * convention; a rule bar is never a stop bar — the lock is checked first).
 * Usage: bun run src/lib/run-5m-exit-lab.ts
 */

import type { Kline } from "./types";
import { getCachedKlines, type CachedKline } from "./kline-cache";
import { runBacktest, type BacktestConfig } from "./backtest";
import { rLockBarStep } from "./r-lock";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import { fetchKlines } from "./mexc/mexcFetchers";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const WINDOW_START = Date.parse("2026-06-19T00:00:00Z");
const WINDOW_END = Date.parse("2026-09-19T00:00:00Z");
const BAR_MS = 900_000;
const R_POINTS = 1.5 * 50;
const LOCK = { startR: 1.5, stepR: 0.25, maxR: 6 };
const SPLIT = Date.parse("2026-08-03T00:00:00Z");

const BASE: Partial<BacktestConfig> = {
  pivotLookback: 5, stopLossPercent: 1.5, takeProfitPercent: 3,
  filterType: "ema", ema15m: 50, leverage: 50, startingCapital: 300,
  riskPct: 0.01, tpMode: "rlock", lockStartR: LOCK.startR, lockStepR: LOCK.stepR, maxTargetR: LOCK.maxR,
};

type B5 = { t: number; c: number; h: number; l: number; v: number };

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

const toK = (bars: CachedKline[]) => bars.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true }) as Kline);

type Rule = { arm: number; trigger: "close" | "touch" } | null;

function walkExit(
  side: "LONG", entryPrice: number, slPrice: number,
  bars: B5[], startIdx: number, entryTime: number, rule: Rule,
): { r: number; exitTime: number; reason: string; ruleFired: boolean; endIdx: number } {
  const riskPx = Math.abs(entryPrice - slPrice) || 1e-12;
  const k = 2 / 21;
  let ema = bars[startIdx]!.c;
  for (let w = Math.max(0, startIdx - 60); w <= startIdx; w++) ema = bars[w]!.c * k + ema * (1 - k);
  let state = { peakR: 0, lockPrice: 0 };
  for (let i = startIdx; i < bars.length; i++) {
    const b = bars[i]!;
    if (b.t + 300_000 <= entryTime) continue; // first decision bar closes after entry
    // 1) R-lock first, adverse-first — the shared engine-parity unit
    const ls = rLockBarStep({
      side, entryPrice, slPrice, riskPx,
      params: { startR: LOCK.startR, stepR: LOCK.stepR, maxR: LOCK.maxR },
      bar: { high: b.h, low: b.l }, state,
    });
    state = { peakR: ls.peakR, lockPrice: ls.lockPrice };
    if (ls.exit) {
      const r = (ls.exit.rungPrice - entryPrice) / riskPx;
      return { r, exitTime: b.t + 300_000, reason: ls.exit.reason, ruleFired: false, endIdx: i };
    }
    if (ls.stopBreached) return { r: -1, exitTime: b.t + 300_000, reason: "Stop Loss", ruleFired: false, endIdx: i };
    // 2) EMA20 pre-exit at this bar's close (probe sees closed bars)
    ema = b.c * k + ema * (1 - k);
    if (rule && state.peakR >= rule.arm) {
      const fired = rule.trigger === "close" ? b.c < ema : b.l < ema;
      if (fired) {
        const r = (b.c - entryPrice) / riskPx;
        return { r, exitTime: b.t + 300_000, reason: `5m EMA cross(arm${rule.arm},${rule.trigger})`, ruleFired: true, endIdx: i };
      }
    }
  }
  const last = bars[bars.length - 1]!;
  return { r: (last.c - entryPrice) / riskPx, exitTime: last.t + 300_000, reason: "end-of-data", ruleFired: false, endIdx: bars.length - 1 };
}

type Row = {
  day: number; entryTime: number;
  rEngine: number; rParity: number;
  rC0: number; rC5: number; rC10: number; rT0: number;
  ruleC0: boolean;
  closes: number[]; lows: number[]; // decision-bar slices for the random control
  entryPrice: number; slPrice: number;
};

function dayMeanT(pickA: (x: Row) => number, pickB: (x: Row) => number, rows: Row[]): number {
  const A = new Map<number, { s: number; n: number }>();
  const B = new Map<number, { s: number; n: number }>();
  for (const x of rows) {
    const a = A.get(x.day) ?? { s: 0, n: 0 }; a.s += pickA(x); a.n++; A.set(x.day, a);
    const b = B.get(x.day) ?? { s: 0, n: 0 }; b.s += pickB(x); b.n++; B.set(x.day, b);
  }
  const diffs: number[] = [];
  for (const d of new Set([...A.keys(), ...B.keys()])) {
    const a = A.get(d), b = B.get(d);
    if (!a || !b || !a.n || !b.n) continue;
    diffs.push(a.s / a.n - b.s / b.n);
  }
  const D = diffs.length || 1;
  const mu = diffs.reduce((s, v) => s + v, 0) / D;
  const sd = Math.sqrt(diffs.reduce((s, v) => s + (v - mu) ** 2, 0) / Math.max(D - 1, 1));
  return sd > 0 ? mu / (sd / Math.sqrt(D)) : 0;
}
function mulberry32(seed: number): () => number {
  let a = seed;
  return () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t ^ (t >>> 16)) >>> 0; return t / 4294967296; };
}
const mean = (xs: number[]) => (xs.length ? xs.reduce((s, v) => s + v, 0) / xs.length : NaN);

async function main() {
  const t0 = Date.now();
  console.log(`═══ 5M-EMA20 EXIT RULE · 92-DAY PAIRED LAB ═══\n`);
  const rows: Row[] = [];
  let pairs = 0, skipped = 0;

  for (const pair of SEP11_25_SNAPSHOT) {
    try {
      const [b15, b4h] = await Promise.all([
        getCachedKlines(pair, "15m", { startMs: WINDOW_START - 300 * BAR_MS, endMs: WINDOW_END, localOnly: true }),
        getCachedKlines(pair, "4h", { startMs: WINDOW_START - 300 * 4 * 3_600_000, endMs: WINDOW_END, localOnly: true }),
      ]);
      if (b15.length < 300) continue;
      const res = runBacktest(toK(b15), toK(b4h), BASE);
      const trades = res.trades.filter((t) => t.entryTime >= WINDOW_START && t.entryTime < WINDOW_END && t.entrySignal.type === "LONG");
      if (!trades.length) continue;
      const b5 = await fetch5m(pair);
      if (b5.length < 5000) { console.error(`${pair}: only ${b5.length} 5m bars, skipped`); continue; }
      pairs++;
      const t0ms = b5[0]!.t;
      const idxOf = (ms: number) => Math.min(b5.length - 1, Math.max(0, Math.floor((ms - t0ms) / 300_000)));

      for (const t of trades) {
        const si = idxOf(t.entryTime);
        const side = t.entrySignal.type as "LONG";
        const slPx = t.entryPrice * (1 - 0.015); // engine stop: 1.5% below entry
        const parity = walkExit(side, t.entryPrice, slPx, b5, si, t.entryTime, null);
        if (parity.reason === "end-of-data") { skipped++; continue; }
        const c0 = walkExit(side, t.entryPrice, slPx, b5, si, t.entryTime, { arm: 0, trigger: "close" });
        const c5 = walkExit(side, t.entryPrice, slPx, b5, si, t.entryTime, { arm: 0.5, trigger: "close" });
        const c10 = walkExit(side, t.entryPrice, slPx, b5, si, t.entryTime, { arm: 1.0, trigger: "close" });
        const tk0 = walkExit(side, t.entryPrice, slPx, b5, si, t.entryTime, { arm: 0, trigger: "touch" });
        // decision-bar slice (entry bar exclusive → parity end inclusive) for controls
        const closes: number[] = [], lows: number[] = [];
        for (let i = si; i <= parity.endIdx; i++) {
          const b = b5[i]!;
          if (b.t + 300_000 <= t.entryTime) continue;
          closes.push(b.c); lows.push(b.l);
        }
        rows.push({
          day: Math.floor(t.entryTime / 86_400_000), entryTime: t.entryTime,
          rEngine: (t.pnlPercent ?? 0) / R_POINTS, rParity: parity.r,
          rC0: c0.r, rC5: c5.r, rC10: c10.r, rT0: tk0.r,
          ruleC0: c0.ruleFired,
          closes, lows, entryPrice: t.entryPrice, slPrice: slPx,
        });
      }
    } catch (e: any) { console.error(`${pair}: ${e.message}`); }
  }

  const mE = mean(rows.map((x) => x.rEngine));
  const mP = mean(rows.map((x) => x.rParity));
  console.log(`pairs: ${pairs} · trades: ${rows.length} (skipped end-of-data: ${skipped}) · ${((Date.now() - t0) / 1000).toFixed(0)}s`);
  console.log(`PARITY GATE — engine(15m) R/t ${mE.toFixed(3)} vs 5m R-lock walk ${mP.toFixed(3)} · |Δ| ${Math.abs(mE - mP).toFixed(3)}${Math.abs(mE - mP) > 0.03 ? "  ⚠ above 0.03 — read arms against the 5m walk" : ""}\n`);

  const armLine = (name: string, pick: (x: Row) => number) => {
    const m = mean(rows.map(pick));
    const d = m - mP;
    const t = dayMeanT(pick, (x) => x.rParity, rows);
    const net = rows.reduce((s, x) => s + pick(x) - x.rParity, 0);
    return `  ${name.padEnd(30)} R/t ${mP.toFixed(3)}→${m.toFixed(3)} · Δ ${d >= 0 ? "+" : ""}${d.toFixed(3)} (net ${net >= 0 ? "+" : ""}${net.toFixed(1)}R) · t=${t.toFixed(2)}${t >= 2.2 ? "  ← clears bar" : ""}`;
  };
  console.log(`── ARMS vs 5m R-lock walk (n=${rows.length})`);
  console.log(armLine("close-cross arm 0R", (x) => x.rC0));
  console.log(armLine("close-cross arm 0.5R", (x) => x.rC5));
  console.log(armLine("close-cross arm 1.0R", (x) => x.rC10));
  console.log(armLine("touch arm 0R (ref)", (x) => x.rT0));
  const firedC0 = rows.filter((x) => x.ruleC0).length;
  console.log(`\n  close-cross arm0 fired on ${firedC0}/${rows.length} trades (${((100 * firedC0) / Math.max(rows.length, 1)).toFixed(0)}%)`);

  // 200-seed random control: force the SAME fired count to exit at a random
  // decision bar (stop-honouring), score vs full parity.
  if (firedC0 > 0) {
    const deltas: number[] = [];
    for (let seed = 1; seed <= 200; seed++) {
      const rng = mulberry32(seed);
      const chosen = new Set<number>();
      while (chosen.size < firedC0) chosen.add(Math.floor(rng() * rows.length));
      let s = 0;
      for (const i of chosen) {
        const x = rows[i]!;
        const j = Math.floor(rng() * x.closes.length);
        let r = (x.closes[j]! - x.entryPrice) / (Math.abs(x.entryPrice - x.slPrice) || 1e-12);
        for (let q = 0; q <= j; q++) if (x.lows[q]! <= x.slPrice) { r = -1; break; }
        s += r - x.rParity;
      }
      deltas.push(s / rows.length);
    }
    deltas.sort((a, b) => a - b);
    const p95 = deltas[Math.floor(0.95 * (deltas.length - 1))]!;
    const dC0 = mean(rows.map((x) => x.rC0)) - mP;
    console.log(`\n── RANDOM CONTROL (200 seeds, ${firedC0} forced early exits)`);
    console.log(`  rule Δ ${dC0 >= 0 ? "+" : ""}${dC0.toFixed(3)} vs random p95 ${p95 >= 0 ? "+" : ""}${p95.toFixed(3)} → ${dC0 > p95 ? "rule BEATS random early exits" : "random early exits match/beat the rule ✗"}`);
  }

  // split-half on arm 0
  console.log(`\n── SPLIT-HALF (close-cross arm 0)`);
  for (const [label, sub] of [["H1 (Jun19-Aug03)", rows.filter((x) => x.day * 86_400_000 < SPLIT)], ["H2 (Aug03-Sep19)", rows.filter((x) => x.day * 86_400_000 >= SPLIT)]] as const) {
    const mA = mean(sub.map((x) => x.rC0));
    const mB = mean(sub.map((x) => x.rParity));
    console.log(`  ${label}: n=${sub.length} · parity ${mB.toFixed(3)} → arm ${mA.toFixed(3)} · Δ ${(mA - mB >= 0 ? "+" : "") + (mA - mB).toFixed(3)} · t=${dayMeanT((x) => x.rC0, (x) => x.rParity, sub).toFixed(2)}`);
  }

  console.log(`\n(${((Date.now() - t0) / 1000).toFixed(0)}s) · LONG-only · stop=-1R · costs as engine`);
}
main();
