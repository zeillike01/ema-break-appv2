/**
 * VOLUME VETO LAB — the user's cited rule, on BOTH books.
 * (2026-09-13)
 *
 * ── THE CITED RULE ────────────────────────────────────────────────────────
 *   "If the 15m crossover candle's volume is < 1.5x the 15m Vol MA 14,
 *    VETO the trade."
 *
 * ROUND 2 (same session): the "Tight Rope" ATR veto, paired with volume —
 *   "If the current ATR is lower than the average ATR of the last 20
 *    candles, VETO."
 * Two readings exist and BOTH are printed, each against its own null:
 *   (a) ATR(14) vs the SMA20 of the ATR series   (cited reading)
 *   (b) raw true range vs the SMA20 of true range (alternate reading)
 * "Paired with volume" = trade only if volume OK AND ATR OK.
 *
 * It arrives aimed at "EMA crossovers", so it has to be wired onto BOTH books,
 * because they have different trigger mechanics:
 *
 *   PROXY book — the trigger IS a cross-like event (MACD histogram zero-cross
 *   + EMA7/30 gate). The veto applies to the flip bar directly. This is the
 *   mechanic the 3,029-trade research book runs.
 *
 *   ORIGINAL book — the spec'd rule (15m EMA50 break + pivot-based Higher
 *   Low / Lower High + 4H EMA75). Its trigger is a STRUCTURE event: the signal
 *   prints on the bar whose close CONFIRMS the pivot (pivot bar + lookback).
 *   That confirmation bar is the "signal candle" a live bot actually sees, so
 *   the veto applies to it. The user also asked for a POINT SYSTEM on this
 *   book since it has no cross to gate — see POINTS below.
 *
 * ── HOW IT IS SCORED (the project's promotion bar, unchanged) ─────────────
 * A veto can only REMOVE trades. So the honest question is never "does the
 * kept subset's backtest look better" (that arithmetic is guaranteed by the
 * removed subset's signs and has produced every false positive in this
 * project). The question has two halves, both printed:
 *
 *   1. NULL-ATTRIBUTION — do the kept entries beat a random same-pair,
 *      same-day, same-side entry (cluster-robust t)? diff > 0 and t >= 2.
 *   2. WHOLE-ERA SEQUENTIAL BOOK — veto ON vs OFF as full books with the real
 *      costs.ts model, per half. A veto that only reduces turnover on a
 *      negative-expectancy book shows up here as "loses less", not as edge.
 *
 * ── THE POINT SYSTEM (original book's "signal candle score") ──────────────
 * Three causal, side-relative features, each 1 point, all known at the
 * confirmation bar's close:
 *   V — volume:        signal-candle volume >= 1.5 x VolMA14  (the cited rule)
 *   T — trend side:    close on the EMA50 side AND EMA50 sloping the trade's way
 *   M — momentum:      15m RSI(14) on the right side of 50
 * Scores are reported per-threshold (>=1, >=2, >=3) with per-point histograms,
 * so the response is measured as a SHAPE, not cherry-picked.
 *
 * Parity notes: same kline cache, same point-in-time universe, same gates
 * (4H EMA75 + advisors for the proxy; 4H EMA75 for the original), same exit
 * geometry (PURE LOCK: 1R stop, ratchet +0.8R on 1R touch, +2R target,
 * 150-bar time stop), same costs.ts pricing, 1h cooldown, one position/pair.
 * The original book's entries follow scanForSignals' causality contract:
 * the confirmation bar is the pivot bar + lookback(4); entry at the NEXT
 * bar's open (taker), exactly like every other book here.
 *
 * Usage: bun run src/lib/run-volume-veto-lab.ts
 */

import type { Kline, Pivot } from "./types";
import { getCachedKlines } from "./kline-cache";
import { evaluateAdvisor, advisorVetoForMode, type StoredAdvisorMetrics } from "./htf-advisor";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import {
  emaSeeded, proxySignalAt, macdHistogram,
  PROXY_EMA_FAST, PROXY_EMA_SLOW, PROXY_WARMUP_BARS,
} from "./proxy-signal";
import { hasBrokenAboveEma, hasBrokenBelowEma } from "./strategy";
import { COSTS, BARS_PER_8H } from "./costs";

// ── Harness constants (identical to run-stable-p-lab.ts) ──────────────────
const SL_PCT = 0.015;
const MAX_HOLD = 150;
const WARMUP = PROXY_WARMUP_BARS;
const ADV_WINDOW = 400;
const COOLDOWN_MS = 60 * 60_000;
const PIVOT_LB = 4;              // scanForSignals' default pivotLookback
const VOL_MA = 14;               // the cited rule's VolMA period
const VOL_MULT = 1.5;            // the cited rule's multiplier
const TF_MS: Record<string, number> = { "15m": 900_000, "1h": 3_600_000, "4h": 14_400_000 };

// ── The real cost model, in R — from costs.ts, never hand-typed ───────────
const ENTRY_COST_R = (COSTS.takerFeePct + COSTS.entrySlipPct) / 100 / SL_PCT;
const TARGET_COST_R = COSTS.makerFeePct / 100 / SL_PCT;
const STOP_COST_R = (COSTS.takerFeePct + COSTS.exitSlipPct) / 100 / SL_PCT;
const FUNDING_PER_BAR_R = (COSTS.fundingPctPer8h / 100 / SL_PCT) / BARS_PER_8H;

const OOS = { start: Date.parse("2026-03-01T00:00:00Z"), end: Date.parse("2026-06-01T00:00:00Z") };
const IS = { start: Date.parse("2026-06-01T00:00:00Z"), end: Date.parse("2026-09-12T12:00:00Z") };
const PERIODS = [
  { label: "OOS Mar01→Jun01", ...OOS },
  { label: "IS  Jun01→Sep12", ...IS },
];
const ERA_START = OOS.start, ERA_END = IS.end;
const IS_DAY = Math.floor(IS.start / 86_400_000);

const CFG_4H = {
  advisorVetoThreshold: 2, advisorDivergenceAgeBars: 4, advisorVwapExtremePct: 3,
  advisorRsiExtreme: 70, advisorStrongWeight: 2, advisorWeakWeight: 0.5,
  advisorMacdEnabled: true, advisorMacdWeight: 1, advisorMacdFast: 6,
  advisorMacdSlow: 14, advisorMacdSignal: 10, advisorStochRsiEnabled: true,
  advisorStochRsiRsiPeriod: 14, advisorStochRsiStochPeriod: 14,
  advisorStochRsiKSmooth: 3, advisorStochRsiDSmooth: 3, advisorStochRsiUseD: true,
  advisorTfLabel: "4H",
};
const CFG_1H = { ...CFG_4H, advisorDivergenceAgeBars: 12, advisorMacdWeight: 0.5, advisorStochRsiRsiPeriod: 8, advisorStochRsiStochPeriod: 8, advisorTfLabel: "1H" };

// ── Point-in-time universe (tracked-pairs.ts changelog, same as the lab) ──
const CORE_18 = ["SOL", "ADA", "INJ", "JASMY", "PYTH", "WIF", "PENDLE", "AVAX", "DOT", "DOGE", "LINK", "HYPE", "XRP", "RENDER", "TIA", "APT", "SEI", "WLD"];
const REMOVED_0903 = ["ARB", "ENA", "PEPE", "NEAR", "FET", "FLOKI", "OP", "GRASS", "FARTCOIN"];
const PRE_0903 = [...CORE_18, "SUI", "JTO", ...REMOVED_0903];
const SEP03_20 = [...CORE_18, "SUI", "JTO"];
const SEP07_20 = [...CORE_18, "ONDO", "ZEC"];
const SEP11_25 = SEP11_25_SNAPSHOT;
const DATA_PAIRS = [...new Set([...PRE_0903, ...SEP07_20, ...SEP11_25])];
const T_SEP03 = Date.parse("2026-09-03T00:00:00Z");
const T_SEP07 = Date.parse("2026-09-07T00:00:00Z");
const T_SEP11 = Date.parse("2026-09-11T00:00:00Z");
function universeAt(pair: string, t: number): boolean {
  if (t < T_SEP03) return PRE_0903.includes(pair);
  if (t < T_SEP07) return SEP03_20.includes(pair);
  if (t < T_SEP11) return SEP07_20.includes(pair);
  return SEP11_25.includes(pair);
}

function toK(b: { openTime: number; open: number; high: number; low: number; close: number; volume: number; closeTime: number }[]): Kline[] {
  return b.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true } as Kline));
}

type Side = "LONG" | "SHORT";

// ── The incumbent exit, one implementation (same as run-stable-p-lab) ─────
type ExitWhy = "TP" | "LOCK" | "SL" | "TIME";
interface Exit { r: number; exitIdx: number; why: ExitWhy; cost: number }
function ratchetExit(kl: Kline[], start: number, entry: number, side: Side): Exit {
  const isLong = side === "LONG";
  const slDist = entry * SL_PCT;
  const stop = isLong ? entry - slDist : entry + slDist;
  const lock = isLong ? entry + 0.8 * slDist : entry - 0.8 * slDist;
  const touch = isLong ? entry + 1.0 * slDist : entry - 1.0 * slDist;
  const tp = isLong ? entry + 2.0 * slDist : entry - 2.0 * slDist;
  let armed = false;
  for (let i = start; i < Math.min(kl.length, start + MAX_HOLD); i++) {
    const b = kl[i];
    const fund = (i - start + 1) * FUNDING_PER_BAR_R;
    const level = armed ? lock : stop;
    if (isLong ? b.low <= level : b.high >= level) {
      const cost = ENTRY_COST_R + STOP_COST_R + fund;
      return { r: (armed ? 0.8 : -1) - cost, exitIdx: i, why: armed ? "LOCK" : "SL", cost };
    }
    if (!armed && (isLong ? b.high >= touch : b.low <= touch)) armed = true;
    if (isLong ? b.high >= tp : b.low <= tp) {
      const cost = ENTRY_COST_R + TARGET_COST_R + fund;
      return { r: 2 - cost, exitIdx: i, why: "TP", cost };
    }
  }
  const j = Math.min(kl.length, start + MAX_HOLD) - 1;
  const last = kl[j].close;
  const runR = ((isLong ? last - entry : entry - last) / entry) / SL_PCT;
  const armed2 = (() => { // replay arming for TIME exits (rare)
    for (let i = start; i <= j; i++) {
      const b = kl[i];
      if (isLong ? b.high >= touch : b.low <= touch) return true;
    }
    return false;
  })();
  const gr = armed2 ? Math.max(0.8, runR) : runR;
  return { r: gr - (ENTRY_COST_R + STOP_COST_R + (j - start + 1) * FUNDING_PER_BAR_R), exitIdx: j, why: "TIME", cost: ENTRY_COST_R + STOP_COST_R + (j - start + 1) * FUNDING_PER_BAR_R };
}

interface BookTrade { pair: string; side: Side; t: number; exitTime: number; r: number; why: ExitWhy; cost: number }
interface BookStats { n: number; wr: number; net: number; netPerT: number; grossPerT: number; costPerT: number; maxDD: number; pf: number; avgWin: number; avgLoss: number }
function bookStats(ts: BookTrade[]): BookStats {
  const n = ts.length;
  if (!n) return { n: 0, wr: NaN, net: 0, netPerT: NaN, grossPerT: NaN, costPerT: NaN, maxDD: 0, pf: NaN, avgWin: NaN, avgLoss: NaN };
  const chrono = [...ts].sort((a, b) => a.exitTime - b.exitTime);
  let cum = 0, peak = 0, maxDD = 0, costSum = 0;
  for (const t of chrono) {
    cum += t.r; costSum += t.cost;
    if (cum > peak) peak = cum;
    if (peak - cum > maxDD) maxDD = peak - cum;
  }
  const wins = ts.filter((t) => t.r > 0);
  const losses = ts.filter((t) => t.r <= 0);
  const gp = wins.reduce((a, t) => a + t.r, 0);
  const gl = Math.abs(losses.reduce((a, t) => a + t.r, 0));
  return {
    n, wr: (wins.length / n) * 100, net: cum, netPerT: cum / n, grossPerT: (cum + costSum) / n,
    costPerT: costSum / n, maxDD, pf: gp / (gl || 1),
    avgWin: gp / (wins.length || 1), avgLoss: -gl / (losses.length || 1),
  };
}

// ── Sequential book runner (one position per pair, 1h cooldown) ───────────
function runBook(books: Map<string, { kl: Kline[]; sigs: Sig[] }>): BookTrade[] {
  const trades: BookTrade[] = [];
  for (const { kl, sigs } of books.values()) {
    let busyUntilIdx = -1, flatFrom = -Infinity;
    for (const s of sigs) {
      if (s.idx >= kl.length - 1) continue;
      if (s.idx <= busyUntilIdx) continue;
      if (s.t < flatFrom) continue;
      const ex = ratchetExit(kl, s.idx, kl[s.idx].open, s.side);
      trades.push({ pair: s.pair, side: s.side, t: s.t, exitTime: kl[ex.exitIdx].closeTime, r: ex.r, why: ex.why, cost: ex.cost });
      busyUntilIdx = ex.exitIdx;
      flatFrom = kl[ex.exitIdx].closeTime + COOLDOWN_MS;
    }
  }
  return trades;
}

// ── Same-day, same-side placebo null (same construction as the lab) ───────
const PLACEBO_DRAWS = 4;
function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function dayIndex(kl: Kline[]): Map<number, number[]> {
  const m = new Map<number, number[]>();
  for (let i = WARMUP; i < kl.length - 2; i++) {
    const d = Math.floor(kl[i].closeTime / 86_400_000);
    const a = m.get(d);
    if (a) a.push(i); else m.set(d, [i]);
  }
  return m;
}
function ladderFor(kl: Kline[], start: number, entry: number, side: Side): { hit1: number } {
  const isLong = side === "LONG";
  const slDist = entry * SL_PCT;
  const stop = isLong ? entry - slDist : entry + slDist;
  const touch = isLong ? entry + 1.0 * slDist : entry - 1.0 * slDist;
  for (let i = start; i < Math.min(kl.length, start + MAX_HOLD); i++) {
    const b = kl[i];
    if (isLong ? b.low <= stop : b.high >= stop) return { hit1: -1 };
    if (isLong ? b.high >= touch : b.low <= touch) return { hit1: i };
  }
  return { hit1: -1 };
}
interface Obs {
  pair: string; idx: number; side: Side; t: number; day: number;
  lad: { hit1: number };
  incR: number;
  placebo: number[]; // per-draw 1R touch indicators, same day/side
  /** Entry-bar range vs the same-day average — the stop-before-target tie-break
   *  bites harder on wide bars, so kept-subset range ratios must be reported. */
  range: number; dayRange: number;
  /** Signal-candle features, all causal. v = cited veto feature itself. */
  feats: { v: boolean; trend: boolean; momo: boolean; score: number; volRatio: number; atrOk: boolean; trOk: boolean; atrRatio: number };
}
function placeboDiff(sub: Obs[]): { gatedP: number; placeboP: number; diff: number; se: number; t: number; n: number } {
  const byDay = new Map<number, number[]>();
  let gs = 0, ps = 0, used = 0;
  for (const o of sub) {
    if (!o.placebo.length) continue;
    const g = o.lad.hit1 >= 0 ? 1 : 0;
    const pj = o.placebo.reduce((a, v) => a + v, 0) / o.placebo.length;
    gs += g; ps += pj; used++;
    const a = byDay.get(o.day);
    if (a) a.push(g - pj); else byDay.set(o.day, [g - pj]);
  }
  if (!used) return { gatedP: NaN, placeboP: NaN, diff: NaN, se: NaN, t: 0, n: 0 };
  const diff = (gs - ps) / used;
  let acc = 0;
  for (const arr of byDay.values()) {
    const mg = arr.reduce((a, b) => a + b, 0) / arr.length;
    acc += (arr.length * (mg - diff)) ** 2;
  }
  const se = Math.sqrt(acc) / used;
  return { gatedP: (gs / used) * 100, placeboP: (ps / used) * 100, diff, se, t: se > 0 ? diff / se : 0, n: used };
}

function advisorStates(kl: Kline[], cfg: typeof CFG_4H): Map<number, StoredAdvisorMetrics> {
  const m = new Map<number, StoredAdvisorMetrics>();
  for (let i = 0; i < kl.length; i++) {
    const st = evaluateAdvisor(kl.slice(Math.max(0, i - ADV_WINDOW + 1), i + 1), cfg);
    if (st) m.set(st.barTime, { longStatus: st.long.status, longVotes: st.long.votes, longReasons: st.long.reasons, shortStatus: st.short.status, shortVotes: st.short.votes, shortReasons: st.short.reasons });
  }
  return m;
}
function mkLookup(m: Map<number, StoredAdvisorMetrics>) {
  const keys = [...m.keys()].sort((a, b) => a - b);
  return (t: number) => {
    let lo = 0, hi = keys.length - 1, best = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (keys[mid] <= t) { best = mid; lo = mid + 1; } else hi = mid - 1; }
    return best >= 0 ? m.get(keys[best]) : undefined;
  };
}

interface Sig { pair: string; idx: number; side: Side; t: number }

// ── ORIGINAL book signal scan — replicates scanForSignals causality ───────
//
// scanForSignals tracks break state, then fires when a pivot-confirmed
// Higher Low / Lower High lands while the break is still active. detectPivots
// needs PIVOT_LB bars on the right, so the signal bar IS the confirmation
// bar (pivot + PIVOT_LB) — the first bar a live bot could know. This scan
// re-implements that loop locally so the veto/points can read the SIGNAL
// CANDLE (the confirmation bar), which is what the user's rule names.
interface OrigSig extends Sig { confIdx: number; pivotIdx: number }
function originalSignals(kl: Kline[], ema75ok: (t: number, side: Side) => boolean): OrigSig[] {
  const closes = kl.map((k) => k.close);
  const ema50 = emaSeeded(closes, 50);

  // detectPivots (strategy.ts) with lookback = rightLookback = PIVOT_LB
  const pivots: Pivot[] = [];
  for (let i = PIVOT_LB; i < kl.length - PIVOT_LB; i++) {
    const bar = kl[i];
    let ph = true, pl = true;
    for (let j = 1; j <= PIVOT_LB; j++) {
      if (kl[i - j].high >= bar.high || kl[i + j].high >= bar.high) ph = false;
      if (kl[i - j].low <= bar.low || kl[i + j].low <= bar.low) pl = false;
    }
    if (ph) pivots.push({ index: i, price: bar.high, time: bar.closeTime, type: "high" });
    if (pl) pivots.push({ index: i, price: bar.low, time: bar.closeTime, type: "low" });
  }
  pivots.sort((a, b) => a.index - b.index);
  // detectSwings (strategy.ts)
  const higherLows: Pivot[] = [], lowerHighs: Pivot[] = [];
  {
    let prevLow: Pivot | null = null, prevHigh: Pivot | null = null;
    for (const p of pivots) {
      if (p.type === "low") {
        if (prevLow && p.price > prevLow.price) higherLows.push(p);
        prevLow = p;
      } else {
        if (prevHigh && p.price < prevHigh.price) lowerHighs.push(p);
        prevHigh = p;
      }
    }
  }
  // Pivot bar → confirmation bar (pivot + PIVOT_LB), the bar the close confirms it
  const hlAtConf = new Map<number, Pivot>();
  const lhAtConf = new Map<number, Pivot>();
  for (const p of higherLows) hlAtConf.set(p.index + PIVOT_LB, p);
  for (const p of lowerHighs) lhAtConf.set(p.index + PIVOT_LB, p);

  const out: OrigSig[] = [];
  let longBreakActive = false, longBreakIndex = -1;
  let shortBreakActive = false, shortBreakIndex = -1;
  let hlFired = -1, lhFired = -1; // last fired HL/LH pivot index (fire-once semantics)
  for (let i = 1; i < kl.length - 1; i++) {
    if (!longBreakActive && hasBrokenAboveEma(closes, ema50, i)) { longBreakActive = true; longBreakIndex = i; }
    if (!shortBreakActive && hasBrokenBelowEma(closes, ema50, i)) { shortBreakActive = true; shortBreakIndex = i; }
    if (longBreakActive && closes[i] < ema50[i]) longBreakActive = false;
    if (shortBreakActive && closes[i] > ema50[i]) shortBreakActive = false;
    const t = kl[i].closeTime;
    const hl = hlAtConf.get(i);
    if (hl && hl.index > longBreakIndex && longBreakActive && hl.index > hlFired && ema75ok(t, "LONG")) {
      out.push({ pair: "", idx: i, side: "LONG", t, confIdx: i, pivotIdx: hl.index });
      longBreakActive = false;
      hlFired = hl.index;
      continue;
    }
    const lh = lhAtConf.get(i);
    if (lh && lh.index > shortBreakIndex && shortBreakActive && lh.index > lhFired && ema75ok(t, "SHORT")) {
      out.push({ pair: "", idx: i, side: "SHORT", t, confIdx: i, pivotIdx: lh.index });
      shortBreakActive = false;
      lhFired = lh.index;
    }
  }
  return out;
}

// ── Wilder RSI(14) (same as the standing lab) ─────────────────────────────
function wilderRsi(closes: number[], P = 14): number[] {
  const out = new Array<number>(closes.length).fill(NaN);
  if (closes.length <= P) return out;
  let g = 0, l = 0;
  for (let i = 1; i <= P; i++) { const d = closes[i] - closes[i - 1]; if (d > 0) g += d; else l -= d; }
  g /= P; l /= P;
  out[P] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  for (let i = P + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    g = (g * (P - 1) + Math.max(d, 0)) / P;
    l = (l * (P - 1) + Math.max(-d, 0)) / P;
    out[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  }
  return out;
}

const r3 = (v: number) => (Number.isFinite(v) ? `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(3)}` : "   —  ");
const pct1 = (v: number) => (Number.isNaN(v) ? " — " : `${v.toFixed(0)}%`);
const sgn = (d: number) => `${d >= 0 ? "+" : "−"}${Math.abs(d * 100).toFixed(1)}pt`;

async function main(): Promise<void> {
  const t0 = Date.now();
  console.log("════════ VOLUME VETO LAB — the cited 1.5×VolMA14 rule, both books ════════");
  console.log(`rule: VETO if signal-candle volume < ${VOL_MULT}× VolMA${VOL_MA} (15m, causal).`);
  console.log("costs from costs.ts; entry next-bar open (taker); incumbent LOCK exit; 1h cooldown; PIT universe.\n");

  // ── load data ──
  const k15 = new Map<string, Kline[]>();
  const k1h = new Map<string, Kline[]>();
  const k4h = new Map<string, Kline[]>();
  const since15 = ERA_START - (WARMUP + 60) * TF_MS["15m"];
  const since1h = ERA_START - 600 * TF_MS["1h"];
  const since4h = ERA_START - 300 * TF_MS["4h"];
  for (const p of [...DATA_PAIRS, "BTC"]) {
    try { const b = toK(await getCachedKlines(p, "15m", { startMs: since15, endMs: ERA_END })); if (b.length >= WARMUP + 10) k15.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "1h", { startMs: since1h, endMs: ERA_END })); if (b.length >= 200) k1h.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "4h", { startMs: since4h, endMs: ERA_END })); if (b.length >= 100) k4h.set(p, b); } catch { /* */ }
  }
  console.log(`loaded 15m ${k15.size} · 1h ${k1h.size} · 4h ${k4h.size} in ${((Date.now() - t0) / 1000).toFixed(0)}s`);

  const lookups = new Map<string, (t: number) => StoredAdvisorMetrics | undefined>();
  for (const [p, kl] of k4h) lookups.set(`4h:${p}`, mkLookup(advisorStates(kl, CFG_4H)));
  for (const [p, kl] of k1h) lookups.set(`1h:${p}`, mkLookup(advisorStates(kl, CFG_1H)));
  console.log(`advisor states in ${((Date.now() - t0) / 1000).toFixed(0)}s\n`);

  // 4H EMA75 gate (both books use it — it is the one component that earned keep)
  const ema75 = new Map<string, { t: number[]; close: number[]; ema: number[] }>();
  for (const [p, kl] of k4h) {
    const closes = kl.map((k) => k.close);
    ema75.set(p, { t: kl.map((k) => k.closeTime), close: closes, ema: emaSeeded(closes, 75) });
  }
  const allowed75 = (pair: string, side: Side, t: number): boolean => {
    const e = ema75.get(pair);
    if (!e) return true;
    let lo = 0, hi = e.t.length - 1, best = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (e.t[mid] <= t) { best = mid; lo = mid + 1; } else hi = mid - 1; }
    if (best < 0 || !Number.isFinite(e.ema[best])) return true;
    return side === "LONG" ? e.close[best] > e.ema[best] : e.close[best] < e.ema[best];
  };
  const advisorOk = (pair: string, side: Side, t: number): boolean => {
    const th4 = side === "LONG" ? 2 : 1;
    if (advisorVetoForMode(lookups.get(`4h:${pair}`)?.(t), lookups.get(`4h:BTC`)?.(t), side, th4, "both").status === "veto") return false;
    const th1 = side === "LONG" ? 3.5 : 2.5;
    if (advisorVetoForMode(lookups.get(`1h:${pair}`)?.(t), lookups.get(`1h:BTC`)?.(t), side, th1, "btc").status === "veto") return false;
    return true;
  };

  interface PairCtx {
    kl: Kline[]; days: Map<number, number[]>;
    volMA: number[];             // VolMA14 of volume, causal (includes current bar, like a live MA)
    ema50: number[]; rsi: number[];
    tr: number[]; atr: number[]; atrAvg: number[]; trAvg: number[];
  }
  const ctx = new Map<string, PairCtx>();
  const rand = mulberry32(0x9e3779b9);

  /** Shared observation builder: walk a signal list, price each, draw placebos. */
  function observe(sigs: OrigSig[]): Obs[] {
    const out: Obs[] = [];
    for (const s of sigs) {
      const c = ctx.get(s.pair)!;
      const kl = c.kl;
      if (s.idx >= kl.length - 1) continue;
      const entry = kl[s.idx].open;
      const lad = ladderFor(kl, s.idx, entry, s.side);
      const day = Math.floor(kl[s.idx - 1].closeTime / 86_400_000);
      const iSig = s.idx - 1; // the SIGNAL candle (just-closed bar)
      const vr = c.volMA[iSig] > 0 ? kl[iSig].volume / c.volMA[iSig] : NaN;
      const e50 = c.ema50[iSig];
      const slopeRef = iSig >= 5 ? c.ema50[iSig - 5] : NaN;
      const rsiNow = c.rsi[iSig];
      const v = Number.isFinite(vr) && vr >= VOL_MULT;
      const trend = Number.isFinite(e50) && (s.side === "LONG" ? kl[iSig].close > e50 : kl[iSig].close < e50)
        && Number.isFinite(slopeRef) && (s.side === "LONG" ? e50 > slopeRef : e50 < slopeRef);
      const momo = Number.isFinite(rsiNow) && (s.side === "LONG" ? rsiNow > 50 : rsiNow < 50);
      // The Tight Rope ATR veto, both readings. Veto = current BELOW the trailing average.
      const atrOk = Number.isFinite(c.atr[iSig]) && Number.isFinite(c.atrAvg[iSig]) && c.atr[iSig] >= c.atrAvg[iSig];
      const trOk = Number.isFinite(c.tr[iSig]) && Number.isFinite(c.trAvg[iSig]) && c.tr[iSig] >= c.trAvg[iSig];
      const atrRatio = Number.isFinite(c.atr[iSig]) && Number.isFinite(c.atrAvg[iSig]) && c.atrAvg[iSig] > 0 ? c.atr[iSig] / c.atrAvg[iSig] : NaN;
      const score = (v ? 1 : 0) + (trend ? 1 : 0) + (momo ? 1 : 0);
      const entryBar = kl[s.idx];
      const range = (entryBar.high - entryBar.low) / entryBar.open;
      const dayBars = c.days.get(day) ?? [];
      const dayRange = dayBars.length
        ? dayBars.reduce((a, j) => a + (kl[j].high - kl[j].low) / kl[j].open, 0) / dayBars.length
        : NaN;
      const pool = c.days.get(day) ?? [];
      const placebo: number[] = [];
      for (let d = 0; d < PLACEBO_DRAWS; d++) {
        if (!pool.length) break;
        const j = pool[Math.floor(rand() * pool.length)];
        const pl = ladderFor(kl, j + 1, kl[j + 1].open, s.side);
        placebo.push(pl.hit1 >= 0 ? 1 : 0);
      }
      out.push({
        pair: s.pair, idx: s.idx, side: s.side, t: s.t, day, lad,
        incR: ratchetExit(kl, s.idx, entry, s.side).r,
        placebo, range, dayRange,
        feats: { v, trend, momo, score, volRatio: vr, atrOk, trOk, atrRatio },
      });
    }
    return out;
  }

  // ── PROXY signals (flip + gates, same as the shipped book) ──
  const proxySigs: OrigSig[] = [];
  const origSigs: OrigSig[] = [];
  const from = ERA_START - (WARMUP + 60) * TF_MS["15m"];
  for (const p of DATA_PAIRS) {
    const raw = k15.get(p);
    if (!raw) continue;
    const kl = raw.filter((b) => b.openTime >= from && b.closeTime <= ERA_END);
    if (kl.length < WARMUP + 10) continue;
    const closes = kl.map((k) => k.close);
    // VolMA14 causal, includes the current bar (a live MA at close reads exactly this)
    const volMA = new Array<number>(kl.length).fill(NaN);
    for (let i = VOL_MA - 1; i < kl.length; i++) {
      let s = 0;
      for (let j = i - VOL_MA + 1; j <= i; j++) s += kl[j].volume;
      volMA[i] = s / VOL_MA;
    }
    // Wilder ATR(14) + the two "average of the last 20" references, all causal.
    const tr = new Array<number>(kl.length).fill(NaN);
    for (let i = 1; i < kl.length; i++) {
      const pc = kl[i - 1].close;
      tr[i] = Math.max(kl[i].high - kl[i].low, Math.abs(kl[i].high - pc), Math.abs(kl[i].low - pc));
    }
    const atr = new Array<number>(kl.length).fill(NaN);
    {
      let s = 0;
      for (let i = 1; i <= 14 && i < kl.length; i++) s += tr[i];
      atr[14] = kl.length > 14 ? s / 14 : NaN;
      for (let i = 15; i < kl.length; i++) atr[i] = (atr[i - 1] * 13 + tr[i]) / 14;
    }
    const winMean = (arr: number[], i: number, w: number) => {
      if (i - w + 1 < 0) return NaN;
      let s = 0;
      for (let j = i - w + 1; j <= i; j++) { const v = arr[j]; if (!Number.isFinite(v)) return NaN; s += v; }
      return s / w;
    };
    const atrAvg = new Array<number>(kl.length).fill(NaN);
    const trAvg = new Array<number>(kl.length).fill(NaN);
    for (let i = 0; i < kl.length; i++) { atrAvg[i] = winMean(atr, i, 20); trAvg[i] = winMean(tr, i, 20); }
    ctx.set(p, { kl, days: dayIndex(kl), volMA, ema50: emaSeeded(closes, 50), rsi: wilderRsi(closes), tr, atr, atrAvg, trAvg });
    const hist = macdHistogram(closes);
    const emaF = emaSeeded(closes, PROXY_EMA_FAST);
    const emaS = emaSeeded(closes, PROXY_EMA_SLOW);
    for (let i = WARMUP; i < kl.length - 1; i++) {
      const t = kl[i].closeTime;
      if (t < ERA_START || t > ERA_END) continue;
      if (!universeAt(p, t)) continue;
      const s = proxySignalAt(closes, i, { hist, emaFastArr: emaF, emaSlowArr: emaS });
      if (s && allowed75(p, s.side, t) && advisorOk(p, s.side, t)) {
        proxySigs.push({ pair: p, idx: i + 1, side: s.side, t, confIdx: i, pivotIdx: -1 });
      }
    }
    // originalSignals is a WHOLE-SERIES scan — called once per pair, never
    // inside the bar loop (calling it per bar would rescan the pair's entire
    // history and duplicate every signal).
    for (const g of originalSignals(kl, (tt, side) => allowed75(p, side, tt))) {
      if (g.t < ERA_START || g.t > ERA_END) continue;
      if (!universeAt(p, g.t)) continue;
      origSigs.push({ ...g, pair: p });
    }
  }
  console.log(`signals: proxy ${proxySigs.length} · original-book ${origSigs.length}`);

  // Sort signal lists chronologically per pair before observing/running books
  const byPair = (sigs: OrigSig[]) => {
    const m = new Map<string, OrigSig[]>();
    for (const s of sigs) { const a = m.get(s.pair); if (a) a.push(s); else m.set(s.pair, [s]); }
    for (const a of m.values()) a.sort((x, y) => x.idx - y.idx);
    return m;
  };
  const proxyBooks = new Map<string, { kl: Kline[]; sigs: Sig[] }>();
  for (const [p, list] of byPair(proxySigs)) proxyBooks.set(p, { kl: ctx.get(p)!.kl, sigs: list });
  const origBooks = new Map<string, { kl: Kline[]; sigs: Sig[] }>();
  for (const [p, list] of byPair(origSigs)) origBooks.set(p, { kl: ctx.get(p)!.kl, sigs: list });

  const proxyObs = observe(proxySigs);
  const origObs = observe(origSigs);

  // ── Section 1: null-attribution per book ──
  for (const [name, obs] of [["PROXY (MACD-flip)", proxyObs], ["ORIGINAL (EMA50 break + HL/LH)", origObs]] as const) {
    console.log(`\n════════ ${name} · veto rows against the same-day same-side null ════════`);
    console.log("Promotion bar: diff > 0 and t >= 2. incR = incumbent LOCK exit, net of real costs.\n");
    console.log("subset                                n   gatedP    gated − random     t     incR     OOS      IS   verdict");
    const rows: { label: string; f: (o: Obs) => boolean }[] = [
      { label: "all signals (baseline)", f: () => true },
      { label: `VOL OK (≥${VOL_MULT}× VolMA${VOL_MA}) — veto INVERSE`, f: (o) => o.feats.v },
      { label: `VETOED (<${VOL_MULT}× VolMA${VOL_MA}) — what the rule kills`, f: (o) => !o.feats.v },
      { label: "ATR OK (≥ SMA20 of ATR14) — veto INVERSE", f: (o) => o.feats.atrOk },
      { label: "ATR VETOED (< SMA20 of ATR14)", f: (o) => !o.feats.atrOk },
      { label: "TR variant OK (raw TR ≥ its SMA20)", f: (o) => o.feats.trOk },
      { label: "PAIRED: VOL OK and ATR OK", f: (o) => o.feats.v && o.feats.atrOk },
    ];
    for (const row of rows) {
      const sub = obs.filter(row.f);
      const d = placeboDiff(sub);
      const mean = (a: Obs[]) => (a.length ? a.reduce((s, o) => s + o.incR, 0) / a.length : NaN);
      const verdict = d.diff > 0 && d.t >= 2 ? "BEATS RANDOM" : "not better than random";
      console.log(
        `${row.label.padEnd(38)}${String(sub.length).padStart(5)}  ${pct1(d.gatedP).padStart(6)}   ` +
        `${sgn(d.diff)} ±${(d.se * 100).toFixed(1)}`.padEnd(17) +
        `${d.t.toFixed(2).padStart(7)}   ${r3(mean(sub)).padStart(7)}  ` +
        `${r3(mean(sub.filter((o) => o.day < IS_DAY))).padStart(7)}  ${r3(mean(sub.filter((o) => o.day >= IS_DAY))).padStart(7)}   ${verdict}`,
      );
    }
    // identity checks: each partition must recombine to the baseline
    const kept = obs.filter(rows[1].f), removed = obs.filter(rows[2].f);
    const rec = (kept.length * placeboDiff(kept).diff + removed.length * placeboDiff(removed).diff) / (kept.length + removed.length);
    console.log(`  identity: kept·n + vetoed·n recombines to ${sgn(rec)} (must equal baseline)`);
    const kA = obs.filter(rows[3].f), vA = obs.filter(rows[4].f);
    const recA = (kA.length * placeboDiff(kA).diff + vA.length * placeboDiff(vA).diff) / (kA.length + vA.length);
    console.log(`  identity: ATR kept+vetoed recombines to ${sgn(recA)} (must equal baseline)`);
    // Error bar on the expectancy itself, cluster-robust by UTC day (the same
    // correction that made the naive ±0.8pt a ±1.4pt on the touch diff). A
    // positive mean without this is not a claim.
    const incSe = (a: Obs[]) => {
      const byDay = new Map<number, number[]>();
      for (const o of a) { const arr = byDay.get(o.day); if (arr) arr.push(o.incR); else byDay.set(o.day, [o.incR]); }
      const mean = a.reduce((s, o) => s + o.incR, 0) / (a.length || 1);
      let acc = 0;
      for (const arr of byDay.values()) { const m = arr.reduce((x, y) => x + y, 0) / arr.length; acc += (arr.length * (m - mean)) ** 2; }
      return { mean, se: Math.sqrt(acc) / (a.length || 1) };
    };
    for (const [lbl, sub] of [["ATR OK (kept)", kA], ["ATR VETOED (tight)", vA]] as const) {
      const s = incSe(sub);
      const tt = s.se > 0 ? s.mean / s.se : 0;
      console.log(`  ${lbl.padEnd(20)} incR ${r3(s.mean)} ±${s.se.toFixed(3)} (cluster) · t vs 0 = ${tt.toFixed(2)}`);
    }
  }

  // ── Section 2: signal-candle point system (original book) ──
  console.log(`\n════════ ORIGINAL BOOK · signal-candle point system (0–3) ════════`);
  console.log("V = volume ≥1.5×VolMA14 · T = close on EMA50 side AND EMA50 sloping the trade's way");
  console.log("M = RSI(14) right of 50. All causal at the confirmation bar's close.\n");
  console.log("threshold   n    share    gatedP    gated − random     t     incR     OOS      IS");
  {
    const obs = origObs;
    const hist = [0, 0, 0, 0];
    for (const o of obs) hist[o.feats.score]++;
    console.log(`score histogram: 0=${hist[0]} · 1=${hist[1]} · 2=${hist[2]} · 3=${hist[3]} (of ${obs.length})`);
    const mean = (a: Obs[]) => (a.length ? a.reduce((s, o) => s + o.incR, 0) / a.length : NaN);
    for (const thr of [0, 1, 2, 3]) {
      const sub = obs.filter((o) => o.feats.score >= thr);
      const d = placeboDiff(sub);
      console.log(
        `score ≥${thr}     ${String(sub.length).padStart(5)}  ${pct1((sub.length / (obs.length || 1)) * 100).padStart(5)}  ${pct1(d.gatedP).padStart(6)}   ` +
        `${sgn(d.diff)} ±${(d.se * 100).toFixed(1)}`.padEnd(17) +
        `${d.t.toFixed(2).padStart(7)}   ${r3(mean(sub)).padStart(7)}  ` +
        `${r3(mean(sub.filter((o) => o.day < IS_DAY))).padStart(7)}  ${r3(mean(sub.filter((o) => o.day >= IS_DAY))).padStart(7)}`,
      );
    }
    console.log("(The weighted average of the four rows must equal the ≥0 row — length-limited axis.)");
  }

  // ── Section 3: whole-era sequential books, veto on/off, both books ──
  console.log("\n════════ WHOLE-ERA SEQUENTIAL BOOKS · veto ON vs OFF · real costs ════════");
  console.log("book & filter                         trades   win%    net R    net/t   gross/t  cost/t   maxDD    PF    OOS n/t   IS n/t");
  const arms: { label: string; books: Map<string, { kl: Kline[]; sigs: Sig[] }>; obs: Obs[]; keep?: (o: Obs) => boolean }[] = [
    { label: "PROXY no veto", books: proxyBooks, obs: proxyObs },
    { label: "PROXY + volume veto", books: proxyBooks, obs: proxyObs, keep: (o) => o.feats.v },
    { label: "PROXY + ATR veto", books: proxyBooks, obs: proxyObs, keep: (o) => o.feats.atrOk },
    { label: "PROXY + INVERSE ATR (keep tight)", books: proxyBooks, obs: proxyObs, keep: (o) => !o.feats.atrOk },
    { label: "PROXY + vol AND ATR veto", books: proxyBooks, obs: proxyObs, keep: (o) => o.feats.v && o.feats.atrOk },
    { label: "ORIG no veto", books: origBooks, obs: origObs },
    { label: "ORIG + volume veto", books: origBooks, obs: origObs, keep: (o) => o.feats.v },
    { label: "ORIG + ATR veto", books: origBooks, obs: origObs, keep: (o) => o.feats.atrOk },
    { label: "ORIG + INVERSE ATR (keep tight)", books: origBooks, obs: origObs, keep: (o) => !o.feats.atrOk },
    { label: "ORIG + vol AND ATR veto", books: origBooks, obs: origObs, keep: (o) => o.feats.v && o.feats.atrOk },
    { label: "ORIG + points ≥2", books: origBooks, obs: origObs, keep: (o) => o.feats.score >= 2 },
    { label: "ORIG + points ≥3", books: origBooks, obs: origObs, keep: (o) => o.feats.score >= 3 },
  ];
  for (const arm of arms) {
    let sigs: Map<string, { kl: Kline[]; sigs: Sig[] }> = arm.books;
    if (arm.keep) {
      const filtered = new Map<string, { kl: Kline[]; sigs: Sig[] }>();
      // Key by pair:idx — a bare idx is a PER-PAIR bar index, so a flat Set
      // would let pair B inherit pair A's kept bars (this printed a veto book
      // with MORE trades than kept signals on the first run).
      const keep = new Set(arm.obs.filter(arm.keep).map((o) => `${o.pair}:${o.idx}`));
      for (const [p, { kl, sigs: list }] of arm.books) {
        filtered.set(p, { kl, sigs: list.filter((s) => keep.has(`${s.pair}:${s.idx}`)) });
      }
      sigs = filtered;
    }
    const ts = runBook(sigs);
    const s = bookStats(ts);
    const oos = bookStats(ts.filter((t) => t.t < IS.start));
    const iss = bookStats(ts.filter((t) => t.t >= IS.start));
    console.log(
      `${arm.label.padEnd(38)}${String(s.n).padStart(5)}   ${pct1(s.wr).padStart(5)}   ${r3(s.net).padStart(8)}   ${r3(s.netPerT).padStart(7)}   ` +
      `${r3(s.grossPerT).padStart(7)}  ${r3(s.costPerT).padStart(6)}   ${s.maxDD.toFixed(0).padStart(5)}R  ${Number.isFinite(s.pf) ? s.pf.toFixed(3) : "  — "}  ` +
      `${r3(oos.netPerT).padStart(7)}  ${r3(iss.netPerT).padStart(7)}`,
    );
  }

  // ── Section 4: veto effect decomposition ──
  console.log("\n════════ VETO DECOMPOSITION · what the removed trades looked like ════════");
  for (const [name, obs] of [["PROXY", proxyObs], ["ORIG", origObs]] as const) {
    const vetoed = obs.filter((o) => !o.feats.v);
    const kept = obs.filter((o) => o.feats.v);
    const mean = (a: Obs[]) => (a.length ? a.reduce((s, o) => s + o.incR, 0) / a.length : NaN);
    console.log(
      `${name}: veto removes ${vetoed.length}/${obs.length} (${pct1((vetoed.length / (obs.length || 1)) * 100)}) · ` +
      `kept incR ${r3(mean(kept))} vs vetoed incR ${r3(mean(vetoed))} · ` +
      `vetoed 1R-touch ${pct1((vetoed.filter((o) => o.lad.hit1 >= 0).length / (vetoed.length || 1)) * 100)} vs kept ${pct1((kept.filter((o) => o.lad.hit1 >= 0).length / (kept.length || 1)) * 100)}`,
    );
    const vr = obs.map((o) => o.feats.volRatio).filter(Number.isFinite).sort((a, b) => a - b);
    if (vr.length) {
      const q = (p: number) => vr[Math.min(vr.length - 1, Math.floor(p * vr.length))];
      console.log(`  vol/MA14 at signal candles: p10 ${q(0.10).toFixed(2)}× · p25 ${q(0.25).toFixed(2)}× · median ${q(0.50).toFixed(2)}× · p75 ${q(0.75).toFixed(2)}× · p90 ${q(0.90).toFixed(2)}×`);
    }
    const ar = obs.map((o) => o.feats.atrRatio).filter(Number.isFinite).sort((a, b) => a - b);
    if (ar.length) {
      const q = (p: number) => ar[Math.min(ar.length - 1, Math.floor(p * ar.length))];
      console.log(`  ATR/SMA20(ATR) at signal candles: p10 ${q(0.10).toFixed(2)}× · p25 ${q(0.25).toFixed(2)}× · median ${q(0.50).toFixed(2)}× · p75 ${q(0.75).toFixed(2)}× · p90 ${q(0.90).toFixed(2)}×`);
    }
    // Tie-break caveat diagnostic: if the ATR-kept subset selects wider entry
    // bars, part of its deficit vs the null is the stop-before-target rule, not
    // the market. Ratio ≈1.0 means the subset is not loading the tie-break.
    const rangeRatio = (a: Obs[]) => {
      const w = a.filter((o) => Number.isFinite(o.dayRange) && o.dayRange > 0);
      const rs = w.reduce((s, o) => s + o.range, 0), ds = w.reduce((s, o) => s + o.dayRange, 0);
      return ds > 0 ? rs / ds : NaN;
    };
    console.log(`  entry-bar range vs same-day avg: ATR-kept ${rangeRatio(obs.filter((o) => o.feats.atrOk)).toFixed(2)}× · ATR-vetoed ${rangeRatio(obs.filter((o) => !o.feats.atrOk)).toFixed(2)}×`);
  }

  console.log(`\nelapsed ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

main().catch((e) => { console.error("volume veto lab failed:", e); process.exit(1); });
