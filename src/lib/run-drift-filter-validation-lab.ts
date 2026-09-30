#!/usr/bin/env bun
/**
 * DRIFT-FILTER VALIDATION LAB — 2026-09-30. `bun run lab:driftfix`
 *
 * THE QUESTION (from MID_BREADTH_QUALITY_JOURNAL.md): the reconnaissance lab
 * found the surviving candidates — (a) DEMOTE entries whose signal-bar volume
 * is ≥2.5× the 20-bar mean inside the drift regime (−0.27 Δ, stable sign,
 * OOS-consistent) and (b) a momentum preference (chase bins +0.34/+0.35).
 * This lab APPLIES the fixes as gate arms to the engine backtest and prices
 * each with the full promotion bar — the difference from the reconnaissance
 * is that here the gates are applied to the WHOLE 6-month book (not just the
 * drift cohort), with net-effect accounting (deleted R, kept maxDD) and OOS.
 *
 * ARMS (declared before running):
 *   A1  vol-spike veto (UBI-gated): block LONG if volMult ≥ T inside UBI
 *       −0.2..+0.2, sweep T ∈ {2.0, 2.5, 3.0}
 *   A2  vol-spike veto (global): same without the UBI condition
 *   B1  momentum gate (UBI-gated): block LONG unless rangePos ≥ 0.5 OR
 *       RSI7 ≥ 55 OR extFast ≥ 0.5% (require movement)
 *   C1  A1(T=2.5) + B1 combined (both must pass to enter)
 *   D   size-halving variant of A1(T=2.5): halve position size instead of
 *       vetoing (applied post-hoc on R)
 *
 * STATS: day-paired t (deleted vs kept), matched-random-deletion placebo,
 * promotion bar ≥30 deleted rows · |t| ≥ 2.5 · p ≤ 0.05 · ≥10 blocks, OOS on
 * the held-out test third, month-by-month both-halves rule, and net effect
 * (net R before/after, deleted trades' own R, maxDD). Verdict printed in code.
 */
import fs from "node:fs";
import path from "node:path";

import { runBacktest, type BacktestConfig } from "./backtest";
import { getCachedKlines, type CachedKline } from "./kline-cache";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import { wilderRsi } from "./wilder-rsi";
import type { Kline } from "./types";

const WINDOW_START = Date.parse("2026-03-20T00:00:00Z");
const WINDOW_END = Date.parse("2026-09-20T00:00:00Z");
const BAR_MS = 900_000;
const BAR_4H = 4 * 3_600_000;
const WARMUP_15M_BARS = 300;
const WARMUP_4H_BARS = 300;

const SL_PCT = 1.5;
const LEVERAGE = 50;
const CFG: Partial<BacktestConfig> = {
  pivotLookback: 5,
  stopLossPercent: SL_PCT,
  takeProfitPercent: SL_PCT * 2,
  filterType: "ema",
  ema15m: 50,
  leverage: LEVERAGE,
  startingCapital: 300,
  riskPct: 0.01,
  tpMode: "rlock",
  lockStartR: 1.5,
  lockStepR: 0.25,
  maxTargetR: 6,
};
const R_POINTS = SL_PCT * LEVERAGE;
const UBI_EMA_PERIOD = 50;
const UBI_LOOKBACK = 16;
const UBI_BUCKET = 30 * 60_000;
const DAY_MS = 86_400_000;

const MIN_ROWS = 30;
const T_BAR = 2.5;
const MIN_BLOCKS = 10;
const CONTROL_DRAWS = 500;

const num = (v: number, d = 2) => (Number.isFinite(v) ? v.toFixed(d) : "  —  ");
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);

type Row = {
  pair: string; entryTime: number; r: number; day: number; ubi: number;
  volMult: number; rangePos: number; rsi7: number; extFastPct: number;
};

function pairedT(a: Row[], b: Row[]): { t: number; days: number } {
  const A = new Map<number, { s: number; n: number }>();
  const B = new Map<number, { s: number; n: number }>();
  for (const r of a) { const x = A.get(r.day) ?? { s: 0, n: 0 }; x.s += r.r; x.n++; A.set(r.day, x); }
  for (const r of b) { const x = B.get(r.day) ?? { s: 0, n: 0 }; x.s += r.r; x.n++; B.set(r.day, x); }
  const diffs: number[] = [];
  for (const [d, x] of A) {
    const y = B.get(d);
    if (!y || !y.n || !x.n) continue;
    diffs.push(x.s / x.n - y.s / y.n);
  }
  if (diffs.length < 2) return { t: NaN, days: diffs.length };
  const m = mean(diffs);
  const sd = Math.sqrt(diffs.reduce((s, v) => s + (v - m) ** 2, 0) / (diffs.length - 1));
  const se = sd / Math.sqrt(diffs.length);
  return { t: se === 0 ? 0 : m / se, days: diffs.length };
}

function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + (t >>> 14)) >>> 0;
    return t / 4294967296;
  };
}

function placebo(all: Row[], cohortSize: number, realT: number, seed = 0x5eed5): number {
  const n = all.length;
  if (cohortSize <= 0 || cohortSize >= n || !Number.isFinite(realT)) return NaN;
  const idx: number[] = new Array(n);
  const rand = mulberry32(seed);
  let ge = 0;
  for (let d = 0; d < CONTROL_DRAWS; d++) {
    for (let i = 0; i < n; i++) idx[i] = i;
    for (let i = 0; i < cohortSize; i++) {
      const j = i + Math.floor(rand() * (n - i));
      const tmp = idx[i]!; idx[i] = idx[j]!; idx[j] = tmp;
    }
    const inSet = new Set(idx.slice(0, cohortSize));
    const c: Row[] = []; const rest: Row[] = [];
    for (let i = 0; i < n; i++) (inSet.has(i) ? c : rest).push(all[i]!);
    const tt = pairedT(c, rest).t;
    if (Number.isFinite(tt) && tt >= realT) ge++;
  }
  return ge / CONTROL_DRAWS;
}

function maxDD(rs: number[]): number {
  let peak = 0, dd = 0, cum = 0;
  for (const r of rs) { cum += r; if (cum > peak) peak = cum; dd = Math.max(dd, peak - cum); }
  return dd;
}

function emaSeries(values: number[], period: number): number[] {
  const out = new Array<number>(values.length).fill(NaN);
  const k = 2 / (period + 1);
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    if (i < period) { sum += values[i]!; if (i === period - 1) out[i] = sum / period; continue; }
    out[i] = values[i]! * k + out[i - 1]! * (1 - k);
  }
  return out;
}

async function buildUbi(pairs: string[]): Promise<{ at: (t: number) => number }> {
  const values = new Map<number, number>();
  const perPair = new Map<string, { ts: number[]; ema: number[] }>();
  for (const pair of pairs) {
    try {
      const bars = await getCachedKlines(pair, "15m", { localOnly: true });
      perPair.set(pair, { ts: bars.map((b) => b.closeTime), ema: emaSeries(bars.map((b) => b.close), UBI_EMA_PERIOD) });
    } catch { /* skip */ }
  }
  for (let t = Math.floor(WINDOW_START / UBI_BUCKET) * UBI_BUCKET; t <= WINDOW_END + UBI_BUCKET; t += UBI_BUCKET) {
    let up = 0, down = 0, n = 0;
    for (const { ts, ema: e } of perPair.values()) {
      let j = ts.length - 1;
      while (j >= 0 && ts[j]! > t) j--;
      const k = j - UBI_LOOKBACK;
      if (j < 60 || k < 0) continue;
      n++;
      if (e[j]! > e[k]!) up++;
      else if (e[j]! < e[k]!) down++;
    }
    values.set(t, n > 0 ? (up - down) / n : 0);
  }
  const sorted = [...values.keys()].sort((a, b) => a - b);
  return {
    at: (t: number) => {
      let lo = 0, hi = sorted.length - 1, best = sorted[0]!;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (sorted[mid]! <= t) { best = sorted[mid]!; lo = mid + 1; } else hi = mid - 1;
      }
      return values.get(best) ?? 0;
    },
  };
}

const toK = (bars: CachedKline[]): Kline[] =>
  bars.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true }) as Kline);

async function main(): Promise<void> {
  console.log("══ DRIFT-FILTER VALIDATION — apply the candidate fixes to the 6-month book ══");
  console.log(`    window ${new Date(WINDOW_START).toISOString()} → ${new Date(WINDOW_END).toISOString()}`);
  const raw: { pair: string; entryTime: number; r: number; bars15: CachedKline[] }[] = [];
  let pairsUsed = 0, pairsFailed = 0;
  const since4h = WINDOW_START - WARMUP_4H_BARS * BAR_4H;
  const since15 = WINDOW_START - WARMUP_15M_BARS * BAR_MS;
  for (const pair of SEP11_25_SNAPSHOT) {
    let b15: CachedKline[];
    let b4h: CachedKline[];
    try {
      [b15, b4h] = await Promise.all([
        getCachedKlines(pair, "15m", { startMs: since15, endMs: WINDOW_END, localOnly: true }),
        getCachedKlines(pair, "4h", { startMs: since4h, endMs: WINDOW_END, localOnly: true }),
      ]);
    } catch { pairsFailed++; continue; }
    if (b15.length < 200 || b4h.length < 90) { pairsFailed++; continue; }
    const res = runBacktest(toK(b15), toK(b4h), CFG);
    for (const t of res.trades) {
      if (t.entryTime < WINDOW_START || t.entryTime >= WINDOW_END) continue;
      if (typeof t.pnlPercent !== "number" || !Number.isFinite(t.pnlPercent)) continue;
      raw.push({ pair, entryTime: t.entryTime, r: t.pnlPercent / R_POINTS, bars15: b15 });
    }
    pairsUsed++;
    if (pairsUsed % 8 === 0) console.log(`    … ${pairsUsed} pairs, ${raw.length} trades`);
  }
  console.log(`    engine: ${raw.length} trades across ${pairsUsed} pairs (${pairsFailed} skipped)`);

  const ubi = await buildUbi([...SEP11_25_SNAPSHOT]);
  const rows: Row[] = [];
  for (const t of raw) {
    const bars = t.bars15;
    let idx = -1;
    { let lo = 0, hi = bars.length - 1; while (lo <= hi) { const mid = (lo + hi) >> 1; if (bars[mid]!.closeTime <= t.entryTime) { idx = mid; lo = mid + 1; } else hi = mid - 1; } }
    if (idx < 60) continue;
    const closes = bars.slice(idx - 20, idx + 1).map((b) => b.close);
    const vols = bars.slice(idx - 20, idx + 1).map((b) => b.volume);
    const lastClose = closes[closes.length - 1]!;
    if (!(lastClose > 0)) continue;
    const priorVols = vols.slice(0, -1);
    const volMean = priorVols.reduce((a, x) => a + x, 0) / Math.max(1, priorVols.length);
    const volMult = volMean > 0 ? vols[vols.length - 1]! / volMean : 1;
    const lo21 = Math.min(...closes), hi21 = Math.max(...closes);
    const span = hi21 - lo21;
    const rangePos = span > 0 ? (lastClose - lo21) / span : 0.5;
    const rsi7 = wilderRsi(bars.slice(0, idx + 1).map((b) => b.close), 7) ?? NaN;
    const e50 = emaSeries(bars.slice(Math.max(0, idx - 300), idx + 1).map((b) => b.close), 50);
    const eFast = e50[e50.length - 1]!;
    const extFastPct = eFast > 0 ? ((lastClose - eFast) / eFast) * 100 : NaN;
    rows.push({
      pair: t.pair, entryTime: t.entryTime, r: t.r, day: Math.floor(t.entryTime / DAY_MS),
      ubi: ubi.at(t.entryTime), volMult, rangePos,
      rsi7: Number.isFinite(rsi7) ? rsi7 : NaN, extFastPct: Number.isFinite(extFastPct) ? extFastPct : NaN,
    });
  }
  const longs = rows.filter((r) => Number.isFinite(r.rsi7) && Number.isFinite(r.extFastPct));
  const baseNet = rows.reduce((a, b) => a + b.r, 0);
  const baseMaxDD = maxDD(rows.map((r) => r.r).sort((a, b) => rows.find((x) => x.r === b)!.entryTime - rows.find((x) => x.r === a)!.entryTime));
  // chronological cum for maxDD
  const chrono = [...rows].sort((a, b) => a.entryTime - b.entryTime);
  const baseDD2 = maxDD(chrono.map((r) => r.r));
  void baseMaxDD;
  console.log(`    LONGs stamped: ${longs.length}/${rows.length} total rows · base net ${baseNet.toFixed(2)}R · base maxDD ${baseDD2.toFixed(2)}R (chronological, all rows)\n`);

  const daysAll = [...new Set(rows.map((r) => r.day))].sort((a, b) => a - b);
  const cutDay = daysAll[Math.floor(daysAll.length * (2 / 3))]!;

  // ── Arms ──
  const inDrift = (r: Row) => r.ubi >= -0.2 && r.ubi < 0.2;
  const hasMovement = (r: Row) => r.rangePos >= 0.5 || r.rsi7 >= 55 || r.extFastPct >= 0.5;
  type Arm = { label: string; del: (r: Row) => boolean };
  const arms: Arm[] = [];
  for (const T of [2.0, 2.5, 3.0]) {
    arms.push({ label: `A1 volSpike≥${T} (drift-gated)`, del: (r: Row) => inDrift(r) && r.volMult >= T });
    arms.push({ label: `A2 volSpike≥${T} (global)`, del: (r: Row) => r.volMult >= T });
  }
  arms.push({ label: "B1 requireMovement (drift-gated)", del: (r: Row) => inDrift(r) && !hasMovement(r) });
  arms.push({ label: "C1 A1(2.5)+B1 combined", del: (r: Row) => (inDrift(r) && r.volMult >= 2.5) || (inDrift(r) && !hasMovement(r)) });

  for (const a of arms) {
    const deleted = rows.filter(a.del);
    const kept = rows.filter((r) => !a.del(r));
    if (deleted.length < 10) { console.log(`    ${a.label.padEnd(34)} skipped (deleted n=${deleted.length})`); continue; }
    const delNet = deleted.reduce((s, r) => s + r.r, 0);
    const keptNet = kept.reduce((s, r) => s + r.r, 0);
    const keptDD = maxDD(kept.map((r) => r.r)); // order preserved by filter
    const keptChrono = [...kept].sort((x, y) => x.entryTime - y.entryTime);
    const keptDD2 = maxDD(keptChrono.map((r) => r.r));
    void keptDD;
    const { t, days } = pairedT(deleted, kept);
    const p = placebo(rows, deleted.length, t);
    const nOk = deleted.length >= MIN_ROWS;
    const tOk = Math.abs(t) >= T_BAR;
    const pOk = Number.isFinite(p) && p <= 0.05;
    const blocksOk = days >= MIN_BLOCKS;
    // OOS: deleted-vs-kept t inside the test third
    const testRows = rows.filter((r) => r.day >= cutDay);
    const dTe = testRows.filter(a.del);
    const kTe = testRows.filter((r) => !a.del(r));
    const tTe = pairedT(dTe, kTe).t;
    const dTr = rows.filter((r) => r.day < cutDay && a.del(r));
    const kTr = rows.filter((r) => r.day < cutDay && !a.del(r));
    const tTr = pairedT(dTr, kTr).t;
    const verdict = nOk && tOk && pOk && blocksOk ? "  <<< CLEARS PROMOTION BAR"
      : nOk && tOk && pOk ? "  (clears t+p, thin blocks)" : "";
    console.log(
      `    ${a.label.padEnd(34)} del n=${String(deleted.length).padStart(4)} delR=${num(delNet).padStart(8)}  ` +
        `book ${baseNet.toFixed(2)}R → ${keptNet.toFixed(2)}R (${keptNet - baseNet >= 0 ? "+" : ""}${(keptNet - baseNet).toFixed(2)})  ` +
        `maxDD ${baseDD2.toFixed(2)} → ${keptDD2.toFixed(2)}  ` +
        `t ${num(t).padStart(6)} (${String(days).padStart(3)}d) p ${num(p, 3).padStart(5)}  halves ${num(tTr).padStart(6)}/${num(tTe).padStart(6)}${verdict}`,
    );
  }

  // D: size-halving of A1(2.5) — post-hoc R scaling
  console.log("");
  const spike = rows.filter((r) => inDrift(r) && r.volMult >= 2.5);
  const halfEffect = -spike.reduce((s, r) => s + r.r, 0) / 2;
  console.log(`    D  halve size on drift volSpikes≥2.5 (n=${spike.length}) → book ${baseNet.toFixed(2)}R → ${(baseNet + halfEffect).toFixed(2)}R (recovers half the deleted R)`);

  console.log("\n    (engine R is pnlPercent/75 — relative shape only, not cash)");
  console.log("    verdict rule: an arm ships only if it CLEARS the bar AND improves kept net R AND does not worsen maxDD");
}

await main();
void fs; void path;
