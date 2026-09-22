#!/usr/bin/env bun
/**
 * 1H MIGRATION LAB — move the whole strategy one timeframe up (2026-09-22).
 *
 * QUESTION IT ANSWERS
 *   The spec trades 15m entries with a 4H EMA75 filter and two advisor layers
 *   (1H BTC + 4H pair). What happens if the ENTRY moves to 1H and the higher
 *   layers move up with it — advisors on 4H and 12H? And, since the entry EMA
 *   (50) was inherited from the 15m chart, what is its sweet spot on 1H?
 *
 * WHY IT IS A LAB AND NOT A KNOB TURN
 *   "Move to 1H" changes four things at once (entry noise, structure
 *   sensitivity, the filter's relationship to the entry TF, and the stop's
 *   size relative to a bar), so a single run cannot say which part helped.
 *   This harness sweeps ONE variable at a time off a fixed 1H port baseline:
 *     A. entry EMA period on 1H            (the explicit ask)
 *     B. HTF EMA period on the 4H filter   (75 was never questioned)
 *     C. HTF EMA period on a 12H filter    (new layer, aggregated from 4H)
 *     D. the DUAL 4H + 12H gate (AND)
 *     E. the advisor (divergence veto) on 4H and on 12H
 *     F. pivotLookback on 1H (structure sensitivity; 5 bars = 5 HOURS now)
 *     G. stop size — because SL 1.5% is a 15M-calibrated stop, and on 1H bars
 *        it can sit inside one bar of noise, which would confound every
 *        entry-side conclusion above.
 *
 * SAME HARNESS as run-6m-rlock-backtest.ts / run-vol-gate-backtest.ts /
 * run-cooldown-backtest.ts: identical window, universe, cost model, confirmLag
 * and R conversion, so R/trade is directly comparable to the documented
 * 6-month numbers. The engine's new config surface (strategy.ts
 * HtfFilterOptions, backtest.ts htfEmaPeriod / klinesHtf2 / htf2EmaPeriod /
 * entryVeto) is config-gated and default-off, so the shipped 15M strategy is
 * untouched and the parity anchor still has to reproduce exactly.
 *
 * TWO ANCHORS before any 1H number is interesting:
 *   1. PARITY  — a 15M run of THIS harness must reproduce the documented 6-month
 *      books (lock 3,212t/+0.026 R/t; fixed 3,071t/−0.065 R/t). If not, the 1H
 *      arms below are measuring a different engine.
 *   2. BASELINE — the straight 1H port (EMA50 entry, 4H EMA75 filter, shipped
 *      R-lock) every sweep is measured against.
 *
 * WHAT THIS DOES NOT MEASURE: the flow-score entry the books actually trade
 * (order-flow inputs have no history). This is the SPEC entry — EMA break +
 * HL/LH confirmation. A sweet spot that passes here is a candidate for the
 * books, re-validated on forward paper data; one that fails here is dead.
 *
 * Promotion bar (repo standard): Δ net/t > 0 AND paired-day |t| ≥ 2 vs baseline.
 *
 * Usage: bun run backtest:1hmigration
 *        bun run backtest:1hmigration -- --entry=30,50,80
 */

import type { Kline } from "./types";
import { getCachedKlines, type CachedKline } from "./kline-cache";
import { runBacktest, type BacktestConfig } from "./backtest";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import { evaluateAdvisor, advisorVetoForMode, type StoredAdvisorMetrics } from "./htf-advisor";

// ── Window / universe — byte-identical to the 6m harness ─────────────────────
const WINDOW_START = Date.parse("2026-03-20T00:00:00Z");
const WINDOW_END = Date.parse("2026-09-20T00:00:00Z");
const H = 3_600_000;
const WARMUP_15M_BARS = 300;
const WARMUP_1H_BARS = 300; // 12.5 days of 1h — far past the EMA130 seed
const WARMUP_4H_BARS = 700; // 117 days of 4h — feeds the EMA140 seed AND 12h
const ADV_WINDOW = 400; // advisor slice depth (same as run-4h-ema75-sweep)

// ── Shipped layer-2 brackets (identical to the 6m harness) ───────────────────
const SL_PCT = 1.5;
const LEVERAGE = 50;
const RISK_FRACTION = 0.01;
const R_POINTS = SL_PCT * LEVERAGE;
const SHIPPED_LOCK = { startR: 1.5, stepR: 0.25, maxR: 6 } as const;

const BASE: Partial<BacktestConfig> = {
  pivotLookback: 5,
  stopLossPercent: SL_PCT,
  takeProfitPercent: SL_PCT * 2,
  filterType: "ema",
  ema15m: 50, // the ENTRY EMA period — renamed in meaning, not in the engine
  leverage: LEVERAGE,
  startingCapital: 300,
  riskPct: RISK_FRACTION,
  // confirmLag + costs come from the engine's DEFAULT_CONFIG (COSTS-backed).
};

const lockBook = (extra: Partial<BacktestConfig> = {}): Partial<BacktestConfig> => ({
  ...BASE,
  tpMode: "rlock",
  lockStartR: SHIPPED_LOCK.startR,
  lockStepR: SHIPPED_LOCK.stepR,
  maxTargetR: SHIPPED_LOCK.maxR,
  ...extra,
});
const fixedBook = (extra: Partial<BacktestConfig> = {}): Partial<BacktestConfig> => ({
  ...BASE,
  tpMode: "fixed",
  ...extra,
});

// ── Row / stats — copied from the 6m harness ─────────────────────────────────
type Row = {
  pair: string;
  side: "LONG" | "SHORT";
  entryTime: number;
  exitTime: number;
  reason: string;
  r: number;
  day: number;
};

type Stats = {
  n: number; wr: number; net: number; netPerT: number; maxDDr: number; pf: number;
  avgWinR: number; avgLossR: number; eqEnd: number; maxDDpct: number; sharpe: number;
};

const EMPTY: Stats = {
  n: 0, wr: NaN, net: 0, netPerT: NaN, maxDDr: 0, pf: NaN,
  avgWinR: NaN, avgLossR: NaN, eqEnd: 1, maxDDpct: 0, sharpe: 0,
};

function stats(rows: Row[]): Stats {
  const n = rows.length;
  if (!n) return EMPTY;
  const chrono = [...rows].sort((a, b) => a.exitTime - b.exitTime);
  let cum = 0, peak = 0, maxDDr = 0;
  for (const t of chrono) {
    cum += t.r;
    if (cum > peak) peak = cum;
    if (peak - cum > maxDDr) maxDDr = peak - cum;
  }
  const wins = rows.filter((t) => t.r > 0);
  const losses = rows.filter((t) => t.r <= 0);
  const gp = wins.reduce((a, t) => a + t.r, 0);
  const gl = Math.abs(losses.reduce((a, t) => a + t.r, 0));
  let eq = 1, eqPeak = 1, maxDDpct = 0;
  for (const t of chrono) {
    eq *= 1 + RISK_FRACTION * t.r;
    if (eq > eqPeak) eqPeak = eq;
    maxDDpct = Math.max(maxDDpct, (eqPeak - eq) / eqPeak);
    if (eq <= 0) { eq = 0; break; }
  }
  const mean = rows.reduce((a, t) => a + t.r, 0) / n;
  const sd = Math.sqrt(rows.reduce((a, t) => a + (t.r - mean) ** 2, 0) / (n > 1 ? n - 1 : 1));
  const years = (WINDOW_END - WINDOW_START) / (365.25 * 86_400_000);
  return {
    n, wr: (wins.length / n) * 100, net: cum, netPerT: mean, maxDDr,
    pf: gl > 0 ? gp / gl : gp > 0 ? Infinity : NaN,
    avgWinR: wins.length ? gp / wins.length : NaN,
    avgLossR: losses.length ? -gl / losses.length : NaN,
    eqEnd: eq, maxDDpct: maxDDpct * 100,
    sharpe: sd > 0 ? (mean / sd) * Math.sqrt(n / years) : 0,
  };
}

/**
 * Paired-day comparison — the mean R/trade of A minus B on each day where BOTH
 * books traded. Day pairing cancels market-regime noise; it is the primary test
 * the 6m lab used and the repo's promotion bar is read off it.
 */
function pairedDayDiff(a: Row[], b: Row[]) {
  const da = new Map<number, { sum: number; n: number }>();
  const db = new Map<number, { sum: number; n: number }>();
  for (const t of a) { const x = da.get(t.day) ?? { sum: 0, n: 0 }; x.sum += t.r; x.n++; da.set(t.day, x); }
  for (const t of b) { const x = db.get(t.day) ?? { sum: 0, n: 0 }; x.sum += t.r; x.n++; db.set(t.day, x); }
  const diffs: number[] = [];
  for (const [day, xa] of da) {
    const xb = db.get(day);
    if (!xb) continue;
    diffs.push(xa.sum / xa.n - xb.sum / xb.n);
  }
  const n = diffs.length;
  if (!n) return { days: 0, diff: NaN, se: NaN, t: NaN, better: 0 };
  const mean = diffs.reduce((x, y) => x + y, 0) / n;
  const sd = Math.sqrt(diffs.reduce((x, y) => x + (y - mean) ** 2, 0) / (n - 1));
  const se = sd / Math.sqrt(n);
  return { days: n, diff: mean, se, t: se > 0 ? mean / se : 0, better: diffs.filter((d) => d > 0).length };
}

const r3s = (x: number) => (Number.isFinite(x) ? `${x >= 0 ? "+" : "−"}${Math.abs(x).toFixed(3)}` : "—");
const num = (x: number, d = 2) => (Number.isFinite(x) ? x.toFixed(d) : "—");
const pct = (x: number) => (Number.isFinite(x) ? `${x.toFixed(1)}%` : "—");
const monthOf = (ms: number) => new Date(ms).toISOString().slice(0, 7);

function toK(bars: CachedKline[]): Kline[] {
  return bars.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true }) as Kline);
}

/**
 * Aggregate 4H bars into 12H bars (UTC-aligned to 00:00 / 12:00). The cache has
 * no 12h interval, so this is the only way to read a 12h EMA.
 * INCOMPLETE buckets are DROPPED — a bucket with fewer than three source bars is
 * a partial candle, and the gate lookup (`closeTime < barOpenTime`) would
 * otherwise treat its provisional close as a final one.
 */
const TWELVE_H_MS = 12 * H;
const PER_12H_BUCKET = 3; // three 4h bars
function aggregate12h(bars: Kline[]): Kline[] {
  const buckets = new Map<number, Kline[]>();
  for (const b of bars) {
    const bkt = Math.floor(b.openTime / TWELVE_H_MS);
    const arr = buckets.get(bkt);
    if (arr) arr.push(b);
    else buckets.set(bkt, [b]);
  }
  const out: Kline[] = [];
  for (const bkt of [...buckets.keys()].sort((a, b) => a - b)) {
    const grp = buckets.get(bkt)!;
    if (grp.length !== PER_12H_BUCKET) continue; // partial candle — never a gate input
    const first = grp[0];
    const last = grp[grp.length - 1];
    const volume = grp.reduce((a, k) => a + k.volume, 0);
    out.push({
      openTime: first.openTime,
      open: first.open,
      high: Math.max(...grp.map((k) => k.high)),
      low: Math.min(...grp.map((k) => k.low)),
      close: last.close,
      volume,
      closeTime: last.closeTime,
      quoteVolume: volume,
      trades: 0,
      isClosed: true,
    });
  }
  return out;
}

// ── Data + universe runner ───────────────────────────────────────────────────
// A pair set carries BOTH candidate higher-timeframe series (f1 = 4h,
// f2 = 12h). Each sweep must say explicitly which layers are ACTIVE — leaking
// f2 into a "4H only" arm silently turns it into an AND-stack and makes the
// sweep unreadable. These three projections are the only legal shapes.
type PairSet = { pair: string; entry: Kline[]; f1: Kline[]; f2: Kline[] };
/** f1 as the sole higher layer (the shipped gate shape). */
const P4 = (sets: PairSet[]): PairSet[] => sets.map((s) => ({ ...s, f2: [] }));
/** f2 (12h) as the sole higher layer. */
const P12 = (sets: PairSet[]): PairSet[] => sets.map((s) => ({ ...s, f1: s.f2, f2: [] }));
/** Both layers, AND-ed. */
const PDUAL = (sets: PairSet[]): PairSet[] => sets;

function runUniverse(
  cfg: Partial<BacktestConfig>,
  sets: PairSet[],
  veto?: (pair: string, side: "LONG" | "SHORT", signalTime: number) => boolean,
): Row[] {
  const rows: Row[] = [];
  for (const s of sets) {
    const res = runBacktest(s.entry, s.f1, {
      ...cfg,
      klinesHtf2: s.f2.length ? s.f2 : undefined,
      entryVeto: veto ? (c) => veto(s.pair, c.side, c.signalTime) : undefined,
    });
    for (const t of res.trades) {
      if (t.entryTime < WINDOW_START || t.entryTime >= WINDOW_END) continue;
      rows.push({
        pair: s.pair,
        side: t.entrySignal.type,
        entryTime: t.entryTime,
        exitTime: t.exitTime ?? t.entryTime,
        reason: t.reason ?? "?",
        r: (t.pnlPercent ?? 0) / R_POINTS,
        day: Math.floor(t.entryTime / 86_400_000),
      });
    }
  }
  return rows;
}

// ── Advisor (divergence veto) state from klines ──────────────────────────────
// Config copied verbatim from run-4h-ema75-sweep.ts: the 4H block is the
// replay-validated pair-advisor config the live/paper ticks use.
const ADVISOR_CFG_4H = {
  advisorVetoThreshold: 2, advisorDivergenceAgeBars: 4, advisorVwapExtremePct: 3,
  advisorRsiExtreme: 70, advisorStrongWeight: 2, advisorWeakWeight: 0.5,
  advisorMacdEnabled: true, advisorMacdWeight: 1, advisorMacdFast: 6, advisorMacdSlow: 14,
  advisorMacdSignal: 10, advisorStochRsiEnabled: true, advisorStochRsiRsiPeriod: 14,
  advisorStochRsiStochPeriod: 14, advisorStochRsiKSmooth: 3, advisorStochRsiDSmooth: 3,
  advisorStochRsiUseD: true, advisorTfLabel: "4H",
};
// 12H is a slower layer → a longer divergence age (36h on 12h bars) and a soft
// MACD weight, the same way the old 1H BTC layer was softened relative to the
// 4H pair layer.
const ADVISOR_CFG_12H = {
  ...ADVISOR_CFG_4H, advisorDivergenceAgeBars: 12, advisorMacdWeight: 0.5, advisorTfLabel: "12H",
};

type AdvLookup = (t: number) => StoredAdvisorMetrics | undefined;

function advisorLookup(kl: Kline[], cfg: typeof ADVISOR_CFG_4H): AdvLookup {
  const m = new Map<number, StoredAdvisorMetrics>();
  for (let i = 0; i < kl.length; i++) {
    const st = evaluateAdvisor(kl.slice(Math.max(0, i - ADV_WINDOW + 1), i + 1), cfg);
    if (st) {
      m.set(st.barTime, {
        longStatus: st.long.status, longVotes: st.long.votes, longReasons: st.long.reasons,
        shortStatus: st.short.status, shortVotes: st.short.votes, shortReasons: st.short.reasons,
      });
    }
  }
  const keys = [...m.keys()].sort((a, b) => a - b);
  return (t: number) => {
    let lo = 0, hi = keys.length - 1, best = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (keys[mid] <= t) { best = mid; lo = mid + 1; } else hi = mid - 1; }
    return best >= 0 ? m.get(keys[best]) : undefined;
  };
}

/**
 * Per-pair veto verdicts for one advisor layer.
 * Fail-OPEN when a pair has no stored state at that time (late listing / short
 * history) — exactly how the live stack behaves and how run-4h-ema75-sweep read
 * the identical lookup.
 */
function buildVetoMap(
  pairs: Map<string, AdvLookup>,
  btc: AdvLookup,
  thrLong: number,
  thrShort: number,
): Record<string, (side: "LONG" | "SHORT", t: number) => boolean> {
  const out: Record<string, (side: "LONG" | "SHORT", t: number) => boolean> = {};
  for (const [pair, lookup] of pairs) {
    out[pair] = (side, t) =>
      advisorVetoForMode(lookup(t), btc(t), side, side === "LONG" ? thrLong : thrShort, "both").status === "veto";
  }
  return out;
}

/** OR two or more layer maps — the stack blocks when ANY layer vetoes. */
function orVeto(
  ...maps: Array<Record<string, (side: "LONG" | "SHORT", t: number) => boolean>>
): (pair: string, side: "LONG" | "SHORT", t: number) => boolean {
  return (pair, side, t) => maps.some((m) => m[pair]?.(side, t) === true);
}

// ── Main ─────────────────────────────────────────────────────────────────────
async function main(): Promise<void> {
  const t0 = Date.now();
  const arg = (name: string): string | undefined => {
    const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
    return hit?.slice(name.length + 3);
  };
  console.log("═══════ 1H MIGRATION LAB · 2026-03-20 → 2026-09-19 · R-LOCK ═══════");
  console.log(`universe: ${SEP11_25_SNAPSHOT.length} era-frozen pairs · entries: EMA break + HL/LH · confirmLag ON (+costs)\n`);

  // ── Load 15M (the documented harness) ──────────────────────────────────────
  const sets15 = new Map<string, { k15: Kline[]; k4h: Kline[] }>();
  const since15 = WINDOW_START - WARMUP_15M_BARS * 900_000;
  const since4h = WINDOW_START - WARMUP_4H_BARS * 4 * H;
  for (const pair of SEP11_25_SNAPSHOT) {
    try {
      const [b15, b4h] = await Promise.all([
        getCachedKlines(pair, "15m", { startMs: since15, endMs: WINDOW_END, localOnly: true }),
        getCachedKlines(pair, "4h", { startMs: since4h, endMs: WINDOW_END, localOnly: true }),
      ]);
      const k15 = toK(b15), k4h = toK(b4h);
      if (k15.length < 200 || k4h.length < 90) continue;
      sets15.set(pair, { k15, k4h });
    } catch { /* skipped */ }
  }

  // ── Load 1H entries + 4H/12H filters ───────────────────────────────────────
  const sets1h: PairSet[] = [];
  const since1h = WINDOW_START - WARMUP_1H_BARS * H;
  let n12h = 0;
  for (const pair of SEP11_25_SNAPSHOT) {
    try {
      const [b1h, b4h] = await Promise.all([
        getCachedKlines(pair, "1h", { startMs: since1h, endMs: WINDOW_END, localOnly: true }),
        getCachedKlines(pair, "4h", { startMs: since4h, endMs: WINDOW_END, localOnly: true }),
      ]);
      const k1h = toK(b1h), k4h = toK(b4h);
      if (k1h.length < 100 || k4h.length < 90) continue;
      const k12h = aggregate12h(k4h);
      n12h += k12h.length;
      sets1h.push({ pair, entry: k1h, f1: k4h, f2: k12h });
    } catch { /* skipped */ }
  }
  // BTC legs for the advisor's market layer.
  let btc4h: Kline[] = [], btc12h: Kline[] = [];
  try {
    btc4h = toK(await getCachedKlines("BTC", "4h", { startMs: since4h, endMs: WINDOW_END, localOnly: true }));
    btc12h = aggregate12h(btc4h);
  } catch { /* advisor degrades to fail-open */ }
  const barCount = sets1h.reduce((a, s) => a + s.entry.length, 0);
  console.log(`loaded 15m ${sets15.size}p · 1h ${sets1h.length}p (${barCount.toLocaleString()} bars) · 12h ${n12h.toLocaleString()} bars total · ${((Date.now() - t0) / 1000).toFixed(0)}s\n`);

  // ── ANCHOR 1: parity with the documented 6-month 15M books ─────────────────
  const eval15 = (cfg: Partial<BacktestConfig>) => {
    const rows: Row[] = [];
    for (const [pair, { k15, k4h }] of sets15) {
      const res = runBacktest(k15, k4h, cfg);
      for (const t of res.trades) {
        if (t.entryTime < WINDOW_START || t.entryTime >= WINDOW_END) continue;
        rows.push({
          pair, side: t.entrySignal.type, entryTime: t.entryTime, exitTime: t.exitTime ?? t.entryTime,
          reason: t.reason ?? "?", r: (t.pnlPercent ?? 0) / R_POINTS, day: Math.floor(t.entryTime / 86_400_000),
        });
      }
    }
    return rows;
  };
  const shipped15Lock = eval15(lockBook());
  const shipped15Fixed = eval15(fixedBook());
  const s15L = stats(shipped15Lock), s15F = stats(shipped15Fixed);
  console.log("── ANCHOR · documented 6-month 15M books ──");
  console.log(`  15M lock  ${String(s15L.n).padStart(5)}t  net/t ${r3s(s15L.netPerT).padStart(8)}   (documented 3,212t / +0.026)`);
  console.log(`  15M fixed ${String(s15F.n).padStart(5)}t  net/t ${r3s(s15F.netPerT).padStart(8)}   (documented 3,071t / −0.065)`);
  const parityOk = Math.abs(s15L.netPerT - 0.026) < 0.008 && Math.abs(s15L.n - 3212) < 120;
  console.log(`  ${parityOk ? "PARITY OK — this harness is the documented engine" : "PARITY FAILED — 1H arms below would not be interpretable"}\n`);
  if (!parityOk) return;

  const BASELINE = lockBook(); // the straight 1H port: entry EMA50, 4H EMA75
  const HEAD = "  arm                            n     WR      net R   net/t     PF  maxDD(R)  maxDD% Sharpe";
  const line = (label: string, s: Stats) =>
    `  ${label.padEnd(26)} ${String(s.n).padStart(5)} ${pct(s.wr).padStart(7)} ${r3s(s.net).padStart(9)} ${r3s(s.netPerT).padStart(8)} ` +
    `${num(s.pf, 2).padStart(6)} ${num(s.maxDDr, 0).padStart(7)}R ${pct(s.maxDDpct).padStart(7)} ${num(s.sharpe, 2).padStart(6)}`;

  const base1h = runUniverse(BASELINE, P4(sets1h));
  const sBase = stats(base1h);

  // ── ANCHOR 2: the straight 1H port vs the 15M books ───────────────────────
  const baseFixed = runUniverse(fixedBook(), P4(sets1h));
  console.log("── ANCHOR · 15M shipped vs the straight 1H port (entry EMA50 + 4H EMA75, no 12H) ──");
  console.log(HEAD);
  console.log(line("15M shipped (lock)", s15L));
  console.log(line("1H port (lock)  ← base", sBase));
  console.log(line("15M shipped (fixed)", s15F));
  console.log(line("1H port (fixed)", stats(baseFixed)));
  const dport = pairedDayDiff(base1h, shipped15Lock);
  console.log(`  1H port vs 15M shipped: paired-day diff ${r3s(dport.diff)} ± ${num(dport.se, 3)} → t = ${num(dport.t, 2)} over ${dport.days} shared days\n`);

  // ── Stop geometry: is SL 1.5% even viable on 1H bars? ─────────────────────
  {
    const ratios: number[] = [];
    for (const s of sets1h) {
      const res = runBacktest(s.entry, s.f1, BASELINE);
      for (const t of res.trades) {
        if (t.entryTime < WINDOW_START || t.entryTime >= WINDOW_END) continue;
        const b = s.entry[t.entrySignal.index];
        const range = b.high - b.low;
        if (range > 0) ratios.push((SL_PCT / 100) * t.entrySignal.price / range);
      }
    }
    ratios.sort((a, b) => a - b);
    const q = (p: number) => ratios[Math.floor((ratios.length - 1) * p)] ?? NaN;
    console.log("── STOP GEOMETRY · the shipped 1.5% stop measured in 1H signal-bar ranges ──");
    console.log(`  1.5% stop = ${num(q(0.5), 2)}× the signal bar's range (median) · p25 ${num(q(0.25), 2)} · p75 ${num(q(0.75), 2)}`);
    console.log(`  ${q(0.75) < 1.5 ? "⚠ for most entries the stop sits INSIDE a single 1H bar — the timeframe change alone makes it tighter" : "the stop clears a typical 1H bar"}\n`);
  }

  // ── SWEEP A: entry EMA period on 1H ───────────────────────────────────────
  const entryPeriods = arg("entry")?.split(",").map(Number) ?? [20, 30, 40, 50, 65, 80, 100, 130];
  console.log("── SWEEP A · entry EMA period on 1H (filter fixed 4H EMA75, R-lock) ──");
  console.log(HEAD);
  const aRows = new Map<number, { rows: Row[]; s: Stats }>();
  for (const p of entryPeriods) {
    const rows = runUniverse({ ...BASELINE, ema15m: p }, P4(sets1h));
    const s = stats(rows);
    aRows.set(p, { rows, s });
    console.log(line(`entry EMA${p}${p === 50 ? " (spec)" : ""}`, s));
  }
  const bestEntry = [...aRows.entries()].sort((a, b) => b[1].s.netPerT - a[1].s.netPerT)[0][0];
  console.log(`  → sweetest entry EMA on 1H: ${bestEntry} (by net/t)\n`);

  // ── SWEEP B: 4H filter EMA period ─────────────────────────────────────────
  console.log(`── SWEEP B · 4H filter EMA period (entry EMA${bestEntry}, R-lock) ──`);
  console.log(HEAD);
  const bRows = new Map<number, { rows: Row[]; s: Stats }>();
  for (const p of [30, 40, 50, 60, 75, 90, 110, 140]) {
    const rows = runUniverse({ ...BASELINE, ema15m: bestEntry, htfEmaPeriod: p }, P4(sets1h));
    const s = stats(rows);
    bRows.set(p, { rows, s });
    console.log(line(`4H EMA${p}${p === 75 ? " (shipped)" : ""}`, s));
  }
  const best4 = [...bRows.entries()].sort((a, b) => b[1].s.netPerT - a[1].s.netPerT)[0][0];
  console.log(`  → sweetest 4H filter EMA: ${best4}\n`);

  // ── SWEEP C: 12H filter EMA period (new layer) ────────────────────────────
  // 12H as the ONLY higher layer: the 12H series is handed in as the PRIMARY
  // filter series (f1), so `htfEmaPeriod` is its EMA period directly.
  console.log(`── SWEEP C · 12H filter EMA period (entry EMA${bestEntry}, 4H layer OFF) ──`);
  console.log(HEAD);
  const cRows = new Map<number, { rows: Row[]; s: Stats }>();
  for (const p of [15, 20, 25, 30, 40, 50, 75]) {
    const rows = runUniverse({ ...BASELINE, ema15m: bestEntry, htfEmaPeriod: p }, P12(sets1h));
    const s = stats(rows);
    cRows.set(p, { rows, s });
    console.log(line(`12H EMA${p}${p === 25 ? " (≈4H 75)" : ""}`, s));
  }
  const best12 = [...cRows.entries()].sort((a, b) => b[1].s.netPerT - a[1].s.netPerT)[0][0];
  console.log(`  → sweetest 12H filter EMA: ${best12}\n`);

  // ── SWEEP D: the dual 4H + 12H gate (AND) ─────────────────────────────────
  console.log("── SWEEP D · DUAL gate: both HTF layers must allow (R-lock) ──");
  console.log(HEAD);
  const dArms: Array<{
    label: string;
    cfg: Partial<BacktestConfig>;
    proj: (s: PairSet[]) => PairSet[];
  }> = [
    { label: `4H EMA${best4} alone`, cfg: { ...BASELINE, ema15m: bestEntry, htfEmaPeriod: best4 }, proj: P4 },
    { label: `12H EMA${best12} alone`, cfg: { ...BASELINE, ema15m: bestEntry, htfEmaPeriod: best12 }, proj: P12 },
    { label: `4H EMA${best4} + 12H EMA${best12}`, cfg: { ...BASELINE, ema15m: bestEntry, htfEmaPeriod: best4, htf2EmaPeriod: best12 }, proj: PDUAL },
    { label: "4H EMA75 (shipped) alone", cfg: { ...BASELINE, ema15m: bestEntry, htfEmaPeriod: 75 }, proj: P4 },
    { label: `4H EMA75 + 12H EMA${best12}`, cfg: { ...BASELINE, ema15m: bestEntry, htfEmaPeriod: 75, htf2EmaPeriod: best12 }, proj: PDUAL },
  ];
  const dRows = new Map<string, { rows: Row[]; s: Stats }>();
  for (const arm of dArms) {
    const rows = runUniverse(arm.cfg, arm.proj(sets1h));
    const s = stats(rows);
    dRows.set(arm.label, { rows, s });
    console.log(line(arm.label, s));
  }
  const dualLabel = `4H EMA${best4} + 12H EMA${best12}`;
  const sDual = dRows.get(dualLabel)!.s;
  console.log(`  → dual gate keeps ${sDual.n} of the baseline's ${sBase.n} trades · net/t ${r3s(sDual.netPerT)} (base ${r3s(sBase.netPerT)})\n`);

  // ── SWEEP F: pivotLookback on 1H (structure sensitivity) ──────────────────
  const COMBINED: Partial<BacktestConfig> = {
    ...BASELINE, ema15m: bestEntry, htfEmaPeriod: best4, htf2EmaPeriod: best12,
  };
  console.log(`── SWEEP F · pivotLookback on 1H (entry EMA${bestEntry}, dual gate, R-lock) ──`);
  console.log(HEAD);
  const fRows = new Map<number, { rows: Row[]; s: Stats }>();
  for (const lb of [3, 5, 8, 12]) {
    const rows = runUniverse({ ...COMBINED, pivotLookback: lb }, PDUAL(sets1h));
    const s = stats(rows);
    fRows.set(lb, { rows, s });
    console.log(line(`pivotLookback ${lb} (${lb}h)`, s));
  }
  const bestPivot = [...fRows.entries()].sort((a, b) => b[1].s.netPerT - a[1].s.netPerT)[0][0];
  console.log(`  → sweetest structure lookback on 1H: ${bestPivot} bars (${bestPivot}h)\n`);
  const SWEET_BASE: Partial<BacktestConfig> = { ...COMBINED, pivotLookback: bestPivot };

  // ── SWEEP G: stop size at the sweet spot ──────────────────────────────────
  console.log(`── SWEEP G · stop size (entry EMA${bestEntry}, 4H EMA${best4} + 12H EMA${best12}, LB${bestPivot}, R-lock) ──`);
  console.log(HEAD);
  const gRows = new Map<number, { rows: Row[]; s: Stats }>();
  for (const sl of [1.5, 2, 2.5, 3, 4]) {
    const rows = runUniverse({ ...SWEET_BASE, stopLossPercent: sl, takeProfitPercent: sl * 2 }, PDUAL(sets1h));
    const s = stats(rows);
    gRows.set(sl, { rows, s });
    console.log(line(`SL ${sl}%${sl === 1.5 ? " (shipped)" : ""}`, s));
  }
  const bestSL = [...gRows.entries()].sort((a, b) => b[1].s.netPerT - a[1].s.netPerT)[0][0];
  console.log(`  → sweetest stop on 1H: ${bestSL}%\n`);

  // ── SWEEP E: the advisor on 4H and 12H ───────────────────────────────────
  console.log("── SWEEP E · advisor divergence veto, on the combined config ──");
  const advStart = Date.now();
  const pair4 = new Map<string, AdvLookup>();
  const pair12 = new Map<string, AdvLookup>();
  for (const s of sets1h) {
    pair4.set(s.pair, advisorLookup(s.f1, ADVISOR_CFG_4H));
    pair12.set(s.pair, advisorLookup(s.f2, ADVISOR_CFG_12H));
  }
  const btc4 = advisorLookup(btc4h, ADVISOR_CFG_4H);
  const btc12 = advisorLookup(btc12h, ADVISOR_CFG_12H);
  console.log(`  advisor states built in ${((Date.now() - advStart) / 1000).toFixed(0)}s · fail-open where a pair lacks 120 bars of history`);
  const v4 = buildVetoMap(pair4, btc4, 2, 1);
  const v12 = buildVetoMap(pair12, btc12, 2, 1);
  const v12_15 = buildVetoMap(pair12, btc12, 1.5, 1);
  const v12_3 = buildVetoMap(pair12, btc12, 3, 2);
  const advArms = [
    { label: "advisor OFF", veto: undefined as undefined },
    { label: "advisor 4H only", veto: orVeto(v4) },
    { label: "advisor 12H only", veto: orVeto(v12) },
    { label: "advisor 4H + 12H", veto: orVeto(v4, v12) },
    { label: "advisor 12H thr 1.5", veto: orVeto(v12_15) },
    { label: "advisor 12H thr 3", veto: orVeto(v12_3) },
  ];
  console.log(HEAD);
  const eRows = new Map<string, { rows: Row[]; s: Stats }>();
  for (const arm of advArms) {
    const rows = runUniverse(SWEET_BASE, PDUAL(sets1h), arm.veto);
    const s = stats(rows);
    eRows.set(arm.label, { rows, s });
    console.log(line(arm.label, s));
  }
  const bestAdv = [...eRows.entries()].sort((a, b) => b[1].s.netPerT - a[1].s.netPerT)[0][0];
  console.log(`  → advisor arm by net/t: ${bestAdv}\n`);

  // ── SWEET SPOT · the fully-combined configuration ─────────────────────────
  const SWEET: Partial<BacktestConfig> = {
    ...SWEET_BASE, stopLossPercent: bestSL, takeProfitPercent: bestSL * 2,
  };
  const bestVeto = advArms.find((a) => a.label === bestAdv)?.veto;
  const sweetRows = runUniverse(SWEET, PDUAL(sets1h), bestVeto);
  const sSweet = stats(sweetRows);

  console.log("══ SWEET SPOT · 1H migration with every sweep at its best setting ══");
  console.log(`  entry EMA${bestEntry} · 4H EMA${best4} + 12H EMA${best12} · LB${bestPivot} · SL ${bestSL}% · ${bestAdv}`);
  console.log(HEAD);
  console.log(line("15M shipped (lock)", s15L));
  console.log(line("1H baseline port", sBase));
  console.log(line("1H sweet spot", sSweet));

  // ── Promotion table vs the 1H baseline ───────────────────────────────────
  const allArms: Array<{ label: string; rows: Row[]; s: Stats }> = [
    { label: "1H base port (EMA50/4H75)", rows: base1h, s: sBase },
    ...[...aRows.entries()].map(([p, v]) => ({ label: `A: entry EMA${p}`, rows: v.rows, s: v.s })),
    ...[...bRows.entries()].map(([p, v]) => ({ label: `B: 4H EMA${p}`, rows: v.rows, s: v.s })),
    ...[...cRows.entries()].map(([p, v]) => ({ label: `C: 12H EMA${p}`, rows: v.rows, s: v.s })),
    ...[...dRows.entries()].map(([k, v]) => ({ label: `D: ${k}`, rows: v.rows, s: v.s })),
    ...[...fRows.entries()].map(([p, v]) => ({ label: `F: LB${p}`, rows: v.rows, s: v.s })),
    ...[...gRows.entries()].map(([p, v]) => ({ label: `G: SL ${p}%`, rows: v.rows, s: v.s })),
    ...[...eRows.entries()].map(([k, v]) => ({ label: `E: ${k}`, rows: v.rows, s: v.s })),
    { label: "SWEET SPOT (all best)", rows: sweetRows, s: sSweet },
  ];
  console.log("\n── PROMOTION TABLE · every arm vs the 1H baseline port ──");
  console.log("  arm                          Δ net/t   Δ maxDD(R)  paired-days     t   better%");
  const ranked = allArms
    .filter((a) => a.label !== "1H base port (EMA50/4H75)")
    .map((a) => {
      const p = pairedDayDiff(a.rows, base1h);
      return { a, p, dT: a.s.netPerT - sBase.netPerT, dDD: a.s.maxDDr - sBase.maxDDr };
    })
    .sort((x, y) => y.dT - x.dT);
  for (const x of ranked.slice(0, 14)) {
    const clears = x.dT > 0 && Math.abs(x.p.t) >= 2;
    console.log(
      `  ${x.a.label.padEnd(28)} ${r3s(x.dT).padStart(8)} ${r3s(x.dDD).padStart(11)} ${String(x.p.days).padStart(12)} ${num(x.p.t, 2).padStart(6)} ${(100 * x.p.better / Math.max(1, x.p.days)).toFixed(0).padStart(7)}%${clears ? " ←CLEARS" : ""}`,
    );
  }
  console.log(`  arms tested: ${allArms.length - 1} · promotion bar = Δ net/t > 0 AND paired-day |t| ≥ 2 vs the 1H baseline`);
  console.log(`  arms clearing the bar: ${ranked.filter((x) => x.dT > 0 && Math.abs(x.p.t) >= 2).length}`);

  // ── Monthly stability of the sweet spot ──────────────────────────────────
  console.log("\n── SWEET SPOT vs 1H BASELINE by month ──");
  const months = [...new Set([...base1h, ...sweetRows].map((t) => monthOf(t.entryTime)))].sort();
  let sweetPos = 0;
  for (const m of months) {
    const sa = stats(base1h.filter((t) => monthOf(t.entryTime) === m));
    const sb = stats(sweetRows.filter((t) => monthOf(t.entryTime) === m));
    if (Number.isFinite(sb.netPerT) && sb.netPerT > 0) sweetPos++;
    console.log(`  ${m}  base ${String(sa.n).padStart(4)}t ${r3s(sa.netPerT).padStart(8)}   sweet ${String(sb.n).padStart(4)}t ${r3s(sb.netPerT).padStart(8)}   Δ ${r3s(sb.netPerT - sa.netPerT)}`);
  }
  console.log(`  months with positive sweet-spot net/t: ${sweetPos}/${months.length}`);

  // ── IS / OOS split: is the stacked sweet spot fitted, or real? ────────────
  // SIX knobs were each chosen by argmax on ONE 6-month sample, so the stacked
  // configuration is the most optimistically-biased number in this report. The
  // cheapest honest check is to re-partition the already-computed rows and read
  // each half separately. CAVEAT: the SELECTION still saw both halves, so this
  // understates the bias — a config whose OOS half collapses is refuted
  // regardless, one that holds is still only 'not yet refuted'.
  const MID = Date.parse("2026-06-20T00:00:00Z");
  const half = (rows: Row[], oos: boolean) => rows.filter((t) => (t.entryTime >= MID) === oos);
  const sBaseOOS = stats(half(base1h, true));
  const cells: Array<{ label: string; rows: Row[] }> = [
    { label: "1H baseline port (4H EMA75)", rows: base1h },
    { label: `4H EMA${best4} alone`, rows: bRows.get(best4)!.rows },
    { label: `12H EMA${best12} alone`, rows: cRows.get(best12)!.rows },
    { label: `+ dual gate (${dualLabel})`, rows: dRows.get(dualLabel)!.rows },
    { label: `+ LB${bestPivot}`, rows: fRows.get(bestPivot)!.rows },
    { label: `+ SL ${bestSL}%`, rows: gRows.get(bestSL)!.rows },
    { label: `+ ${bestAdv}  ← FULL SWEET SPOT`, rows: sweetRows },
  ];
  console.log("\n── IS / OOS SPLIT · 2026-03-20→06-20 vs 06-20→09-20 (rows re-partitioned, no re-fit) ──");
  console.log("  arm                                   IS   IS net/t     OOS   OOS net/t  OOS Δ vs base");
  for (const c of cells) {
    const si = stats(half(c.rows, false));
    const so = stats(half(c.rows, true));
    console.log(
      `  ${c.label.padEnd(34)} ${String(si.n).padStart(4)}  ${r3s(si.netPerT).padStart(8)}     ${String(so.n).padStart(4)}  ${r3s(so.netPerT).padStart(8)}  ${r3s(so.netPerT - sBaseOOS.netPerT).padStart(12)}`,
    );
  }

  // ── Multiple comparisons: how big is the largest t here, honestly? ────────
  const maxAbsT = Math.max(...ranked.map((x) => Math.abs(x.p.t)).filter((v) => Number.isFinite(v)));
  console.log("\n── MULTIPLE COMPARISONS ──");
  console.log(`  ${allArms.length - 1} arms tested · largest |paired-day t| in the whole grid = ${num(maxAbsT, 2)}`);
  console.log("  under a pure-noise null the expected max |t| across ~40 mostly-independent arms is ≈2.0–2.5");
  console.log(`  → ${maxAbsT < 2 ? "the grid's best arm is WEAKER than noise's own best arm — the grid is consistent with no signal" : "at/above the noise bar — worth an out-of-sample confirmation before anything ships"}`);

  console.log(`\n(${((Date.now() - t0) / 1000).toFixed(0)}s total)`);
}

main().catch((e) => { console.error(e); process.exit(1); });
