#!/usr/bin/env bun
/**
 * REGIME-STATE GATE LAB — 2026-09-30. `bun run lab:regimegate`
 *
 * Implements REGIME_STATE_GATE_PLAN.md. The hypothesis: per-entry signals
 * cannot separate "pullback in an up regime" from "first hours of a regime
 * break" (the 4H exhaustion veto proved the same band that killed the
 * drawdown book was profitable across 6 months). A STATE variable — slow,
 * market-wide, identical for every pair — is the remaining candidate:
 *
 *   1. UBI LATCH — UBI(t) (share of pairs with 15m EMA50 rising over 4h,
 *      30-min buckets; buildUbiTimeline pattern from run-dd-reduction-lab)
 *      plus a hysteresis state machine: armed when UBI crosses below the
 *      arm floor, released only after UBI holds ≥ the release level for
 *      `holdBuckets` consecutive buckets. Longs blocked while armed.
 *   2. BTC TREND AGE — the shipped btcRegimeFromKlines (EMA75/18/±0.5%)
 *      classified per 4H bar via the labs' slice(0, i+2) no-lookahead read;
 *      age = bars since the last class change. Block windows over fresh
 *      transitions (age 0–N bars).
 *   3. COMBINED — best-of-family OR.
 *
 * Engine pass, sweep grid, and stats are IDENTICAL to the 4H-exhaustion /
 * daily-advisor labs: runBacktest over the same 6-month window, day-paired
 * t, matched-random-deletion placebo, promotion bar ≥30 rows AND |t| ≥ 2.5
 * AND p ≤ 0.05 AND ≥10 day-blocks, OOS confirmation on the held-out test
 * third, plus the UBI-sweep lab's both-halves rule and net-effect accounting
 * (a gate that deletes profitable trades is a loser even when significant).
 *
 * Verdict is computed in code and printed — never hand-picked.
 */
import fs from "node:fs";
import path from "node:path";

import { runBacktest, type BacktestConfig } from "./backtest";
import { getCachedKlines, type CachedKline } from "./kline-cache";
import { btcRegimeFromKlines } from "./btc-regime";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import type { Kline } from "./types";

// ── Engine window (identical to the 4H-exhaustion / structure / daily labs) ─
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
const R_POINTS = SL_PCT * LEVERAGE; // pnlPercent → R

// ── Sweep grid (the plan's §2) ───────────────────────────────────────────────
const LATCH_ARMS = [-0.2, -0.35, -0.5];
const LATCH_RELEASES = [-0.2, 0, 0.2];
const LATCH_HOLDS = [1, 4, 8]; // buckets (30 min each) UBI must hold ≥ release
const AGE_WINDOWS = [3, 6, 12]; // 4H bars since the last regime class change
type AgeFlavor = "fresh-down" | "fresh-exit-up" | "fresh-any";
const AGE_FLAVORS: AgeFlavor[] = ["fresh-down", "fresh-exit-up", "fresh-any"];

const UBI_EMA_PERIOD = 50;
const UBI_LOOKBACK = 16; // 4h of 15m bars (shipped dd-reduction definition)
const UBI_BUCKET = 30 * 60_000;

// ── Stats (the repo standard machinery) ──────────────────────────────────────
const MIN_ROWS = 30;
const T_BAR = 2.5;
const MIN_BLOCKS = 10;
const CONTROL_DRAWS = 500;
const DAY_MS = 86_400_000;

const num = (v: number, d = 2) => (Number.isFinite(v) ? v.toFixed(d) : "  —  ");
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);

type Row = {
  pair: string;
  side: "LONG" | "SHORT";
  entryTime: number;
  r: number;
  day: number;
  ubi: number;         // NaN = no reading (fail-open)
  latchArmed: boolean; // per (arm, release, hold) — filled per sweep cell
  btcRegime: "up" | "down" | "chop" | null;
  btcAge: number;      // 4H bars since class change; -1 = no reading
};

const newRow = (pair: string, side: "LONG" | "SHORT", entryTime: number, r: number): Row => ({
  pair, side, entryTime, r, day: Math.floor(entryTime / DAY_MS),
  ubi: NaN, latchArmed: false, btcRegime: null, btcAge: -1,
});

function pairedT(a: Row[], b: Row[]): { t: number; days: number; diff: number } {
  const A = new Map<number, { s: number; n: number }>();
  const B = new Map<number, { s: number; n: number }>();
  for (const r of a) {
    const x = A.get(r.day) ?? { s: 0, n: 0 };
    x.s += r.r; x.n++;
    A.set(r.day, x);
  }
  for (const r of b) {
    const x = B.get(r.day) ?? { s: 0, n: 0 };
    x.s += r.r; x.n++;
    B.set(r.day, x);
  }
  const diffs: number[] = [];
  for (const [d, x] of A) {
    const y = B.get(d);
    if (!y || !y.n || !x.n) continue;
    diffs.push(x.s / x.n - y.s / y.n);
  }
  if (diffs.length < 2) return { t: NaN, days: diffs.length, diff: NaN };
  const m = mean(diffs);
  const sd = Math.sqrt(diffs.reduce((s, v) => s + (v - m) ** 2, 0) / (diffs.length - 1));
  const se = sd / Math.sqrt(diffs.length);
  return { t: se === 0 ? 0 : m / se, days: diffs.length, diff: m };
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

function placebo(all: Row[], cohortSize: number, realT: number, seed = 0x5eed3): number {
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
    const c: Row[] = [];
    const rest: Row[] = [];
    for (let i = 0; i < n; i++) (inSet.has(i) ? c : rest).push(all[i]!);
    const tt = pairedT(c, rest).t;
    if (Number.isFinite(tt) && tt >= realT) ge++;
  }
  return ge / CONTROL_DRAWS;
}

function printCohort(label: string, cohort: Row[], all: Row[]): void {
  const rest = all.filter((r) => !cohort.includes(r));
  const avg = (xs: Row[]) => (xs.length ? xs.reduce((a, r) => a + r.r, 0) / xs.length : NaN);
  const cAvg = avg(cohort);
  const rAvg = avg(rest);
  const { t, days } = pairedT(cohort, rest);
  const p = placebo(all, cohort.length, t);
  const nOk = cohort.length >= MIN_ROWS;
  const tOk = Math.abs(t) >= T_BAR;
  const pOk = Number.isFinite(p) && p <= 0.05;
  const blocksOk = days >= MIN_BLOCKS;
  const stops = cohort.filter((r) => r.r < -0.5).length;
  console.log(
    `    ${label.padEnd(34)} n=${String(cohort.length).padStart(4)}  R/t ${num(cAvg).padStart(7)}  vs rest ${num(rAvg).padStart(7)}  Δ ${num(cAvg - rAvg).padStart(7)}  ` +
      `stop% ${num((100 * stops) / Math.max(1, cohort.length), 0).padStart(3)}  ` +
      `t ${num(t).padStart(6)} (${String(days).padStart(3)}d)  p ${num(p, 3).padStart(5)}` +
      (nOk && tOk && pOk && blocksOk ? "   <<< CLEARS PROMOTION BAR" : ""),
  );
}

// ── UBI timeline (dd-reduction-lab pattern) + latch state machine ────────────
async function buildUbiTimeline(pairs: string[], t0: number, t1: number): Promise<{ at: (t: number) => number }> {
  const values = new Map<number, number>();
  const perPair = new Map<string, { ts: number[]; ema: number[] }>();
  for (const pair of pairs) {
    try {
      const bars = await getCachedKlines(pair, "15m", { localOnly: true });
      const closes = bars.map((b) => b.close);
      perPair.set(pair, { ts: bars.map((b) => b.closeTime), ema: emaSeries(closes, UBI_EMA_PERIOD) });
    } catch { /* pair without cache — excluded from breadth */ }
  }
  for (let t = Math.floor(t0 / UBI_BUCKET) * UBI_BUCKET; t <= t1 + UBI_BUCKET; t += UBI_BUCKET) {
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

/** Hysteresis latch over the UBI timeline: armed on crossing below `armFloor`;
 *  released only after UBI holds ≥ `release` for `holdBuckets` consecutive
 *  buckets. Pure function of the bucketed timeline — no lookahead (a bucket's
 *  value only feeds state at that bucket's time). */
function buildLatchTimeline(
  ubi: { at: (t: number) => number },
  t0: number, t1: number,
  armFloor: number, release: number, holdBuckets: number,
): Map<number, boolean> {
  const state = new Map<number, boolean>();
  let armed = false;
  let holdRun = 0;
  for (let t = Math.floor(t0 / UBI_BUCKET) * UBI_BUCKET; t <= t1 + UBI_BUCKET; t += UBI_BUCKET) {
    const v = ubi.at(t);
    if (!armed) {
      if (v < armFloor) armed = true;
      state.set(t, armed);
      continue;
    }
    holdRun = v >= release ? holdRun + 1 : 0;
    if (holdRun >= holdBuckets) { armed = false; holdRun = 0; }
    state.set(t, armed);
  }
  return state;
}

function latchAt(tl: Map<number, boolean>, t: number): boolean {
  // nearest bucket at or before t
  let best = -Infinity;
  for (const k of tl.keys()) if (k <= t && k > best) best = k;
  return best === -Infinity ? false : tl.get(best)!;
}

// ── BTC regime age timeline (no-lookahead: class for bar i uses bars ≤ i) ────
function buildBtcAgeTimeline(btc4h: CachedKline[]): { at: (t: number) => { regime: "up" | "down" | "chop"; age: number } | null } {
  const toK = (b: CachedKline): Kline =>
    ({ ...b, quoteVolume: b.volume, trades: 0, isClosed: true }) as Kline;
  const perBar: { regime: "up" | "down" | "chop" }[] = [];
  for (let i = 0; i < btc4h.length; i++) {
    // btcRegimeFromKlines reads the last CLOSED bar at length−2, so feed
    // bars[0..i+1]: the verdict for bar i uses bars ≤ i. No lookahead.
    const st = btcRegimeFromKlines(btc4h.slice(0, Math.min(i + 2, btc4h.length)).map(toK));
    perBar.push({ regime: st?.regime ?? "chop" });
  }
  // age: bars since the last class change
  const ageAt = new Array<number>(btc4h.length).fill(-1);
  let lastChange = -1;
  let prev: string | null = null;
  for (let i = 0; i < perBar.length; i++) {
    if (perBar[i]!.regime !== prev) { lastChange = i; prev = perBar[i]!.regime; }
    ageAt[i] = lastChange < 0 ? -1 : i - lastChange;
  }
  return {
    at: (t: number) => {
      let lo = 0, hi = btc4h.length - 1, best = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (btc4h[mid]!.closeTime <= t) { best = mid; lo = mid + 1; } else hi = mid - 1;
      }
      if (best < 0 || ageAt[best]! < 0) return null;
      return { regime: perBar[best]!.regime, age: ageAt[best]! };
    },
  };
}

// ── Engine pass ──────────────────────────────────────────────────────────────
const toK = (bars: CachedKline[]): Kline[] =>
  bars.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true }) as Kline);

async function main(): Promise<void> {
  console.log("══ REGIME-STATE GATE — ENGINE PASS (UBI latch × BTC trend age, 6 months) ══");
  console.log(`    window ${new Date(WINDOW_START).toISOString()} → ${new Date(WINDOW_END).toISOString()}`);
  const rows: Row[] = [];
  let pairsUsed = 0, pairsFailed = 0, unpriceable = 0;
  const since4h = WINDOW_START - WARMUP_4H_BARS * BAR_4H;
  const since15 = WINDOW_START - WARMUP_15M_BARS * BAR_MS;
  const btc4h = await getCachedKlines("BTC", "4h", { startMs: since4h, endMs: WINDOW_END, localOnly: true });
  if (btc4h.length < 120) throw new Error(`insufficient BTC 4H history: ${btc4h.length}`);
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
      const pnlPct = t.pnlPercent;
      if (typeof pnlPct !== "number" || !Number.isFinite(pnlPct)) { unpriceable++; continue; }
      rows.push(newRow(pair, t.entrySignal.type === "SHORT" ? "SHORT" : "LONG", t.entryTime, pnlPct / R_POINTS));
    }
    pairsUsed++;
    if (pairsUsed % 8 === 0) console.log(`    … ${pairsUsed} pairs priced, ${rows.length} trades`);
  }
  console.log(`    engine: ${rows.length} trades across ${pairsUsed} pairs (${pairsFailed} skipped, ${unpriceable} unpriceable)`);
  if (rows.length === 0) return;

  // ── Stamp state ──
  const pairsTouched = [...new Set(rows.map((r) => r.pair))];
  const ubi = await buildUbiTimeline(pairsTouched, WINDOW_START, WINDOW_END);
  const btcAge = buildBtcAgeTimeline(btc4h);
  let ubiMissing = 0, btcMissing = 0;
  for (const r of rows) {
    r.ubi = ubi.at(r.entryTime);
    const b = btcAge.at(r.entryTime);
    if (b) { r.btcRegime = b.regime; r.btcAge = b.age; } else btcMissing++;
  }
  console.log(`    state stamped: UBI ${rows.length - ubiMissing}/${rows.length}, BTC age ${rows.length - btcMissing}/${rows.length}`);

  const longs = rows.filter((r) => r.side === "LONG");
  console.log(`    LONGs: ${longs.length} (SHORTs ${rows.length - longs.length} untouched — no veto evidence)`);

  // latch timelines per (arm, release, hold)
  const latches = new Map<string, Map<number, boolean>>();
  for (const arm of LATCH_ARMS)
    for (const rel of LATCH_RELEASES)
      for (const hold of LATCH_HOLDS)
        latches.set(`${arm}/${rel}/${hold}`, buildLatchTimeline(ubi, WINDOW_START, WINDOW_END, arm, rel, hold));

  // ── Sweep: latch arms ──
  console.log(`\n  ── UBI LATCH cohorts (LONGs, entries while armed) ──`);
  const clearers: { label: string; f: (r: Row) => boolean }[] = [];
  for (const arm of LATCH_ARMS)
    for (const rel of LATCH_RELEASES)
      for (const hold of LATCH_HOLDS) {
        const key = `${arm}/${rel}/${hold}`;
        const tl = latches.get(key)!;
        const cohort = longs.filter((r) => Number.isFinite(r.ubi) && latchAt(tl, r.entryTime));
        if (cohort.length < 10) continue;
        printCohort(`latch arm<${arm} rel≥${rel} hold${hold}`, cohort, longs);
        const { t } = pairedT(cohort, longs.filter((r) => !cohort.includes(r)));
        const p = placebo(longs, cohort.length, t);
        if (cohort.length >= MIN_ROWS && Math.abs(t) >= T_BAR && Number.isFinite(p) && p <= 0.05)
          clearers.push({ label: `latch ${key}`, f: (r) => Number.isFinite(r.ubi) && latchAt(tl, r.entryTime) });
      }

  // ── Sweep: BTC age windows ──
  console.log(`\n  ── BTC TREND AGE cohorts (LONGs, fresh-transition block windows) ──`);
  const ageBlock = (win: number, flavor: AgeFlavor) => (r: Row): boolean => {
    if (r.btcRegime === null || r.btcAge < 0) return false;
    if (r.btcAge > win) return false;
    if (flavor === "fresh-down") return r.btcRegime === "down";
    if (flavor === "fresh-exit-up") return r.btcRegime !== "up";
    return true;
  };
  for (const win of AGE_WINDOWS)
    for (const flavor of AGE_FLAVORS) {
      const f = ageBlock(win, flavor);
      const cohort = longs.filter(f);
      if (cohort.length < 10) continue;
      printCohort(`age ≤ ${win} ${flavor}`, cohort, longs);
      const { t } = pairedT(cohort, longs.filter((r) => !f(r)));
      const p = placebo(longs, cohort.length, t);
      if (cohort.length >= MIN_ROWS && Math.abs(t) >= T_BAR && Number.isFinite(p) && p <= 0.05)
        clearers.push({ label: `age≤${win} ${flavor}`, f });
    }

  // ── Sweep: UBI band cohorts (shape, latch-free) ──
  console.log(`\n  ── UBI bands (LONGs, raw breadth at entry) ──`);
  const bands: [string, (v: number) => boolean][] = [
    ["UBI ≤ −0.5", (v) => v <= -0.5],
    ["UBI −0.5..−0.2", (v) => v > -0.5 && v <= -0.2],
    ["UBI −0.2..+0.2", (v) => v > -0.2 && v < 0.2],
    ["UBI ≥ +0.2", (v) => v >= 0.2],
  ];
  for (const [label, f] of bands) {
    const cohort = longs.filter((r) => Number.isFinite(r.ubi) && f(r.ubi));
    if (cohort.length >= 10) printCohort(label, cohort, longs);
  }

  // ── Combined: best clearer families ORed ──
  console.log(`\n  ── COMBINED (family OR) ──`);
  const bestLatch = clearers.filter((c) => c.label.startsWith("latch"))[0];
  const bestAge = clearers.filter((c) => c.label.startsWith("age"))[0];
  if (bestLatch && bestAge) {
    const cohort = longs.filter((r) => bestLatch.f(r) || bestAge.f(r));
    printCohort(`(${bestLatch.label}) OR (${bestAge.label})`, cohort, longs);
  } else if (bestLatch || bestAge) {
    console.log("    only one family cleared — combined OR not meaningful");
  } else {
    console.log("    no arm cleared the bar — combined OR not built");
  }

  // ── OOS confirmation + both-halves + net effect for the clearers ──
  const daysAll = [...new Set(rows.map((r) => r.day))].sort((a, b) => a - b);
  const cutDay = daysAll[Math.floor(daysAll.length * (2 / 3))]!;
  const train = rows.filter((r) => r.day < cutDay);
  const test = rows.filter((r) => r.day >= cutDay);
  console.log(`\n  ── OOS confirmation (TRAIN < ${new Date(cutDay * DAY_MS).toISOString().slice(0, 10)}, TEST ≥; day-paired) ──`);
  if (clearers.length === 0) console.log("    no cohort cleared the promotion bar in-sample — nothing to confirm");
  for (const { label, f } of clearers) {
    const cAll = longs.filter(f);
    const restAll = longs.filter((r) => !f(r));
    const cTr = train.filter((r) => r.side === "LONG" && f(r));
    const restTr = train.filter((r) => r.side === "LONG" && !f(r));
    const cTe = test.filter((r) => r.side === "LONG" && f(r));
    const restTe = test.filter((r) => r.side === "LONG" && !f(r));
    const tTr = pairedT(cTr, restTr).t;
    const tTe = pairedT(cTe, restTe).t;
    const pTe = placebo(test.filter((r) => r.side === "LONG"), cTe.length, tTe);
    const halves = [1, 2].map((half) => {
      const mid = daysAll[Math.floor(daysAll.length / 2)]!;
      const subset = half === 1 ? rows.filter((r) => r.day < mid) : rows.filter((r) => r.day >= mid);
      const cH = subset.filter((r) => r.side === "LONG" && f(r));
      const restH = subset.filter((r) => r.side === "LONG" && !f(r));
      const { t } = pairedT(cH, restH);
      return { half, t, n: cH.length };
    });
    console.log(
      `    ${label.padEnd(34)} IS t ${num(tTr).padStart(6)} (n=${cTr.length})  OOS t ${num(tTe).padStart(6)} (n=${String(cTe.length).padStart(3)}, p ${num(pTe, 3)})` +
        `  halves t ${num(halves[0]!.t).padStart(6)}/${num(halves[1]!.t).padStart(6)}` +
        (cTe.length >= 10 && tTe <= -T_BAR && pTe <= 0.15 ? "   ← CONFIRMS OOS" : "   ← does NOT confirm OOS"),
    );
    void cAll; void restAll;
  }

  // Net effect for every clearer: what the gate costs/saves in engine R
  console.log(`\n  ── NET EFFECT (gate = skip the cohort's LONGs) ──`);
  if (clearers.length === 0) console.log("    nothing cleared — no net effect to compute");
  for (const { label, f } of clearers) {
    const deleted = longs.filter(f);
    const delNet = deleted.reduce((a, b) => a + b.r, 0);
    const keptNet = rows.reduce((a, b) => a + b.r, 0) - delNet;
    console.log(
      `    ${label.padEnd(34)} deleted n=${String(deleted.length).padStart(4)} netR=${num(delNet).padStart(8)}  → book ${num(rows.reduce((a, b) => a + b.r, 0)).padStart(8)}R becomes ${num(keptNet).padStart(8)}R (${delNet >= 0 ? "GATE COSTS PROFIT" : "gate saves"})`,
    );
  }

  console.log("\n    (engine R is pnlPercent/75 — relative shape only, not cash)");
}

await main();
void fs; void path;
