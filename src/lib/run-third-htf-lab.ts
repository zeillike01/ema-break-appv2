/**
 * THIRD HTF LAYER LAB — can a 1D or 4H regime gate add timing edge to the
 * SHIPPED proxy stack? (2026-09-13)
 *
 * Context. The shipped proxy book (proxy-v2-tightatr) = MACD-hist flip ×
 * 4H EMA75 × 4H+1H advisors × tight-ATR. Prior ablation showed the 4H EMA75
 * gate is the only component with positive marginal value, and the two
 * advisors are a wash. This lab asks the question the stalled turn posed:
 * does a THIRD, slower layer — or a stronger 4H event definition — add
 * anything the EMA75 gate hasn't already spent? Two candidates, stated as
 * rules rather than curves:
 *
 *   G1  DAILY REGIME — long only if the last CLOSED 1d bar closes above its
 *       EMA20 (mirror for shorts). The "only trade with the daily trend" rule.
 *
 *   G2  4H QUALIFIED-CROSS STATE — a state machine, not a state: 4H MACD
 *       hist(12,26,10) crossing UP through zero turns the LONG state ON only
 *       if the crossing candle is strong (body ≥ 30% of range — "not a
 *       doji"); ANY hist cross DOWN turns it OFF (weakness kills the state
 *       regardless of candle shape — a state machine, so gate changes only
 *       on crossing candles). Shorts mirrored. Longs allowed only while ON.
 *       This is a stricter, event-based version of the 4H MACD-sign filter
 *       that measured collinear-and-useless earlier; if qualification adds
 *       nothing HERE either, the "better 4H trigger" idea is settled.
 *
 * Method — the project's standing bar:
 *   · every arm measured against the SAME-DAY SAME-SIDE placebo null
 *     (promotion: diff > 0 and t ≥ 2), not against the baseline backtest;
 *   · sequential books (1 pos/pair, 1h cooldown, PIT universe, costs.ts)
 *     measured under BOTH exit kinds: lab LOCK (ratchet) and the live
 *     FIXED bracket — the 2×2 lesson from the tight-ATR audit;
 *   · identity checks: kept+vetoed must recombine to the baseline;
 *   · parity anchors: the shipped baseline must reproduce the audited
 *     replica books (1,694t/+11.361R LOCK · 1,609t/−19.349R FIXED);
 *   · tie-break diagnostic (entry-bar range vs day average) per arm, because
 *     subset R shifts partly reflect the fixed 1.5% stop geometry;
 *   · sensitivity: G2's body threshold 0.3 vs 0.5 vs off.
 *
 * Usage: bun run src/lib/run-third-htf-lab.ts
 */

import type { Kline } from "./types";
import { getCachedKlines } from "./kline-cache";
import { evaluateAdvisor, advisorVetoForMode, type StoredAdvisorMetrics } from "./htf-advisor";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import { emaSeeded, macdHistogram, PROXY_WARMUP_BARS, proxySignalAt, PROXY_EMA_FAST, PROXY_EMA_SLOW } from "./proxy-signal";
import { COSTS, BARS_PER_8H } from "./costs";

const SL_PCT = 0.015, MAX_HOLD = 150, WARMUP = PROXY_WARMUP_BARS, ADV_WINDOW = 400;
const COOLDOWN_MS = 60 * 60_000;
const ENTRY_COST_R = (COSTS.takerFeePct + COSTS.entrySlipPct) / 100 / SL_PCT;
const TARGET_COST_R = COSTS.makerFeePct / 100 / SL_PCT;
const STOP_COST_R = (COSTS.takerFeePct + COSTS.exitSlipPct) / 100 / SL_PCT;
const FUNDING_PER_BAR_R = (COSTS.fundingPctPer8h / 100 / SL_PCT) / BARS_PER_8H;
const ERA_START = Date.parse("2026-03-01T00:00:00Z"), ERA_END = Date.parse("2026-09-12T12:00:00Z");
const IS_START = Date.parse("2026-06-01T00:00:00Z");
const IS_DAY = Math.floor(IS_START / 86_400_000);
const TF_MS: Record<string, number> = { "15m": 900_000, "1h": 3_600_000, "4h": 14_400_000, "1d": 86_400_000 };
const CFG_4H = { advisorVetoThreshold: 2, advisorDivergenceAgeBars: 4, advisorVwapExtremePct: 3, advisorRsiExtreme: 70, advisorStrongWeight: 2, advisorWeakWeight: 0.5, advisorMacdEnabled: true, advisorMacdWeight: 1, advisorMacdFast: 6, advisorMacdSlow: 14, advisorMacdSignal: 10, advisorStochRsiEnabled: true, advisorStochRsiRsiPeriod: 14, advisorStochRsiStochPeriod: 14, advisorStochRsiKSmooth: 3, advisorStochRsiDSmooth: 3, advisorStochRsiUseD: true, advisorTfLabel: "4H" };
const CFG_1H = { ...CFG_4H, advisorDivergenceAgeBars: 12, advisorMacdWeight: 0.5, advisorStochRsiRsiPeriod: 8, advisorStochRsiStochPeriod: 8, advisorTfLabel: "1H" };
const CORE_18 = ["SOL", "ADA", "INJ", "JASMY", "PYTH", "WIF", "PENDLE", "AVAX", "DOT", "DOGE", "LINK", "HYPE", "XRP", "RENDER", "TIA", "APT", "SEI", "WLD"];
const REMOVED_0903 = ["ARB", "ENA", "PEPE", "NEAR", "FET", "FLOKI", "OP", "GRASS", "FARTCOIN"];
const PRE_0903 = [...CORE_18, "SUI", "JTO", ...REMOVED_0903];
const SEP03_20 = [...CORE_18, "SUI", "JTO"];
const SEP07_20 = [...CORE_18, "ONDO", "ZEC"];
const SEP11_25 = SEP11_25_SNAPSHOT;
const DATA_PAIRS = [...new Set([...PRE_0903, ...SEP07_20, ...SEP11_25])];
const T_SEP03 = Date.parse("2026-09-03T00:00:00Z"), T_SEP07 = Date.parse("2026-09-07T00:00:00Z"), T_SEP11 = Date.parse("2026-09-11T00:00:00Z");
const universeAt = (p: string, t: number) => t < T_SEP03 ? PRE_0903.includes(p) : t < T_SEP07 ? SEP03_20.includes(p) : t < T_SEP11 ? SEP07_20.includes(p) : SEP11_25.includes(p);
const toK = (b: any[]): Kline[] => b.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true } as Kline));
type Side = "LONG" | "SHORT";
const r3 = (v: number) => (Number.isFinite(v) ? `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(3)}` : "   —  ");
const sgn = (d: number) => `${d >= 0 ? "+" : "−"}${Math.abs(d * 100).toFixed(1)}pt`;

// ── exits: the audited dual-kind bracket (LOCK ratchet / live FIXED) ───────
function exitFor(kl: Kline[], start: number, entry: number, side: Side, kind: "lock" | "fixed") {
  const isLong = side === "LONG";
  const slDist = entry * SL_PCT;
  const stop = isLong ? entry - slDist : entry + slDist;
  const touch = isLong ? entry + 1.0 * slDist : entry - 1.0 * slDist;
  const tp = isLong ? entry + 2.0 * slDist : entry - 2.0 * slDist;
  const lock = isLong ? entry + 0.8 * slDist : entry - 0.8 * slDist;
  let armed = false;
  for (let i = start; i < Math.min(kl.length, start + MAX_HOLD); i++) {
    const b = kl[i];
    const fund = (i - start + 1) * FUNDING_PER_BAR_R;
    const level = kind === "lock" && armed ? lock : stop;
    if (isLong ? b.low <= level : b.high >= level) {
      const cost = ENTRY_COST_R + STOP_COST_R + fund;
      return { r: (kind === "lock" && armed ? 0.8 : -1) - cost, exitIdx: i, why: kind === "lock" && armed ? "LOCK" : "SL", cost };
    }
    if (kind === "lock" && !armed && (isLong ? b.high >= touch : b.low <= touch)) armed = true;
    if (isLong ? b.high >= tp : b.low <= tp) {
      const cost = ENTRY_COST_R + TARGET_COST_R + fund;
      return { r: 2 - cost, exitIdx: i, why: "TP", cost };
    }
  }
  const j = Math.min(kl.length, start + MAX_HOLD) - 1;
  const runR = ((isLong ? kl[j].close - entry : entry - kl[j].close) / entry) / SL_PCT;
  let armed2 = false;
  if (kind === "lock") for (let i = start; i <= j; i++) { const b = kl[i]; if (isLong ? b.high >= touch : b.low <= touch) { armed2 = true; break; } }
  const gr = kind === "lock" && armed2 ? Math.max(0.8, runR) : runR;
  const cost = ENTRY_COST_R + STOP_COST_R + (j - start + 1) * FUNDING_PER_BAR_R;
  return { r: gr - cost, exitIdx: j, why: "TIME", cost };
}

// ── 1R-touch ladder for the null ──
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

interface BookTrade { pair: string; side: Side; t: number; exitTime: number; r: number; why: string; cost: number }
function stats(ts: BookTrade[]) {
  const n = ts.length;
  if (!n) return { n: 0, wr: NaN, net: 0, netPerT: NaN, maxDD: 0, pf: NaN };
  const chrono = [...ts].sort((a, b) => a.exitTime - b.exitTime);
  let cum = 0, peak = 0, maxDD = 0;
  for (const t of chrono) { cum += t.r; if (cum > peak) peak = cum; if (peak - cum > maxDD) maxDD = peak - cum; }
  const gp = ts.filter((t) => t.r > 0).reduce((a, t) => a + t.r, 0);
  const gl = Math.abs(ts.filter((t) => t.r <= 0).reduce((a, t) => a + t.r, 0));
  return { n, wr: (ts.filter((t) => t.r > 0).length / n) * 100, net: cum, netPerT: cum / n, maxDD, pf: gp / (gl || 1) };
}
const line = (label: string, s: ReturnType<typeof stats>) =>
  `${label.padEnd(26)}${String(s.n).padStart(5)}  ${Number.isFinite(s.wr) ? s.wr.toFixed(0).padStart(3) : "  —"}%  ${r3(s.net).padStart(8)}R  ${r3(s.netPerT).padStart(8)}  ${s.maxDD.toFixed(0).padStart(5)}R  ${Number.isFinite(s.pf) ? s.pf.toFixed(3) : " —"}`;

// ── same-day, same-side placebo null ──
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

interface Obs {
  pair: string; side: Side; day: number;
  lad: { hit1: number };
  incR: number;
  placebo: number[];
  range: number; dayRange: number;
  g1: boolean; g2: boolean;
}

/** Cluster-robust (UTC day) mean/SE of a per-obs scalar. */
function clusterSe(vals: { day: number; v: number }[]): { mean: number; se: number } {
  const mean = vals.reduce((a, x) => a + x.v, 0) / (vals.length || 1);
  const byDay = new Map<number, number[]>();
  for (const x of vals) { const arr = byDay.get(x.day); if (arr) arr.push(x.v); else byDay.set(x.day, [x.v]); }
  let acc = 0;
  for (const arr of byDay.values()) { const m = arr.reduce((a, b) => a + b, 0) / arr.length; acc += (arr.length * (m - mean)) ** 2; }
  return { mean, se: Math.sqrt(acc) / (vals.length || 1) };
}

function placeboDiff(sub: Obs[]): { gatedP: number; diff: number; se: number; t: number; n: number } {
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
  if (!used) return { gatedP: NaN, diff: NaN, se: NaN, t: 0, n: 0 };
  const diff = (gs - ps) / used;
  let acc = 0;
  for (const arr of byDay.values()) {
    const mg = arr.reduce((a, b) => a + b, 0) / arr.length;
    acc += (arr.length * (mg - diff)) ** 2;
  }
  const se = Math.sqrt(acc) / used;
  return { gatedP: (gs / used) * 100, diff, se, t: se > 0 ? diff / se : 0, n: used };
}

// ── the two candidate gates ──
/** G1: daily EMA20 regime from CLOSED 1d bars only. */
function buildDailyRegime(kl1d: Kline[]) {
  const closes = kl1d.map((k) => k.close);
  const ema20 = emaSeeded(closes, 20);
  const t = kl1d.map((k) => k.closeTime);
  return { t, okL: ema20.map((e, i) => Number.isFinite(e) && closes[i] > e), okS: ema20.map((e, i) => Number.isFinite(e) && closes[i] < e) };
}
function makeDailyLookup(reg: ReturnType<typeof buildDailyRegime>) {
  return (tt: number, side: Side): boolean | undefined => {
    let lo = 0, hi = reg.t.length - 1, best = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (reg.t[mid] <= tt) { best = mid; lo = mid + 1; } else hi = mid - 1; }
    if (best < 0) return undefined;
    return side === "LONG" ? reg.okL[best] : reg.okS[best];
  };
}
/**
 * G2: 4H qualified-cross state machine. ON for LONG when hist crosses up
 * through zero with body ≥ bodyMin of range; OFF on ANY cross down (weakness
 * kills the state — the state-machine half of the idea). NaN hist = OFF.
 */
function buildQualState(kl4h: Kline[], bodyMin: number) {
  const closes = kl4h.map((k) => k.close);
  const hist = macdHistogram(closes);
  const st = new Array<boolean>(kl4h.length).fill(false);
  let on = false;
  for (let i = 1; i < kl4h.length; i++) {
    const h0 = hist[i - 1], h1 = hist[i];
    if (Number.isFinite(h0) && Number.isFinite(h1)) {
      if (h0 <= 0 && h1 > 0) {
        const b = kl4h[i];
        const rng = b.high - b.low;
        const body = rng > 0 ? Math.abs(b.close - b.open) / rng : 0;
        if (body >= bodyMin) on = true;
      } else if (h0 >= 0 && h1 < 0) on = false;
    }
    st[i] = on;
  }
  return { t: kl4h.map((k) => k.closeTime), st };
}
function makeQualLookup(q: ReturnType<typeof buildQualState>) {
  return (tt: number, side: Side): boolean => {
    let lo = 0, hi = q.t.length - 1, best = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (q.t[mid] <= tt) { best = mid; lo = mid + 1; } else hi = mid - 1; }
    if (best < 0) return false;
    return side === "LONG" ? q.st[best] : !q.st[best]; // shorts need the SHORT state ON
  };
}

async function main(): Promise<void> {
  const t0 = Date.now();
  console.log("════════ THIRD HTF LAYER LAB — 1D regime & 4H qualified-cross on the shipped proxy stack ════════");
  console.log("shipped stack: flip × EMA75 × 4H+1H advisors × tight-ATR. Promotion bar: diff>0 and t≥2 vs same-day same-side placebo.\n");

  // ── data ──
  const k15 = new Map<string, Kline[]>(), k1h = new Map<string, Kline[]>(), k4h = new Map<string, Kline[]>(), k1d = new Map<string, Kline[]>();
  const since15 = ERA_START - (WARMUP + 60) * TF_MS["15m"];
  const since1h = ERA_START - 600 * TF_MS["1h"];
  const since4h = ERA_START - 300 * TF_MS["4h"];
  const since1d = ERA_START - 80 * TF_MS["1d"];
  for (const p of [...DATA_PAIRS, "BTC"]) {
    try { const b = toK(await getCachedKlines(p, "15m", { startMs: since15, endMs: ERA_END })); if (b.length >= WARMUP + 10) k15.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "1h", { startMs: since1h, endMs: ERA_END })); if (b.length >= 200) k1h.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "4h", { startMs: since4h, endMs: ERA_END })); if (b.length >= 100) k4h.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "1d", { startMs: since1d, endMs: ERA_END })); if (b.length >= 30) k1d.set(p, b); } catch { /* */ }
  }
  console.log(`loaded 15m ${k15.size} · 1h ${k1h.size} · 4h ${k4h.size} · 1d ${k1d.size} in ${((Date.now() - t0) / 1000).toFixed(0)}s`);

  // ── advisors (shipped stack) ──
  const lookups = new Map<string, (t: number) => StoredAdvisorMetrics | undefined>();
  const advisorStates = (kl: Kline[], cfg: typeof CFG_4H): Map<number, StoredAdvisorMetrics> => {
    const m = new Map<number, StoredAdvisorMetrics>();
    for (let i = 0; i < kl.length; i++) {
      const st = evaluateAdvisor(kl.slice(Math.max(0, i - ADV_WINDOW + 1), i + 1), cfg);
      if (st) m.set(st.barTime, { longStatus: st.long.status, longVotes: st.long.votes, longReasons: st.long.reasons, shortStatus: st.short.status, shortVotes: st.short.votes, shortReasons: st.short.reasons });
    }
    return m;
  };
  const mkLookup = (m: Map<number, StoredAdvisorMetrics>) => {
    const keys = [...m.keys()].sort((a, b) => a - b);
    return (t: number) => {
      let lo = 0, hi = keys.length - 1, best = -1;
      while (lo <= hi) { const mid = (lo + hi) >> 1; if (keys[mid] <= t) { best = mid; lo = mid + 1; } else hi = mid - 1; }
      return best >= 0 ? m.get(keys[best]) : undefined;
    };
  };
  for (const [p, kl] of k4h) lookups.set(`4h:${p}`, mkLookup(advisorStates(kl, CFG_4H)));
  for (const [p, kl] of k1h) lookups.set(`1h:${p}`, mkLookup(advisorStates(kl, CFG_1H)));
  console.log(`advisor states in ${((Date.now() - t0) / 1000).toFixed(0)}s`);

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

  // ── per-pair 15m context + shipped tight-ATR gate series ──
  interface PairCtx { kl: Kline[]; days: Map<number, number[]>; tr: number[]; atr: number[]; atrSma: number[]; hist: number[]; emaF: number[]; emaS: number[]; closes: number[] }
  const ctx = new Map<string, PairCtx>();
  for (const p of DATA_PAIRS) {
    const raw = k15.get(p); if (!raw) continue;
    const from = ERA_START - (WARMUP + 60) * TF_MS["15m"];
    const kl = raw.filter((b) => b.openTime >= from && b.closeTime <= ERA_END);
    if (kl.length < WARMUP + 10) continue;
    const tr = new Array<number>(kl.length).fill(NaN);
    for (let i = 1; i < kl.length; i++) {
      const pc = kl[i - 1].close;
      tr[i] = Math.max(kl[i].high - kl[i].low, Math.abs(kl[i].high - pc), Math.abs(kl[i].low - pc));
    }
    const atr = new Array<number>(kl.length).fill(NaN);
    if (kl.length > 14) {
      let s = 0;
      for (let i = 1; i <= 14; i++) s += tr[i];
      atr[14] = s / 14;
      for (let i = 15; i < kl.length; i++) atr[i] = (atr[i - 1] * 13 + tr[i]) / 14;
    }
    const atrSma = new Array<number>(kl.length).fill(NaN);
    for (let i = 19; i < kl.length; i++) {
      let s = 0, ok = true;
      for (let j = i - 19; j <= i; j++) { const v = atr[j]; if (!Number.isFinite(v)) { ok = false; break; } s += v; }
      if (ok) atrSma[i] = s / 20;
    }
    const closes = kl.map((k) => k.close);
    ctx.set(p, { kl, days: dayIndex(kl), tr, atr, atrSma, hist: macdHistogram(closes), emaF: emaSeeded(closes, PROXY_EMA_FAST), emaS: emaSeeded(closes, PROXY_EMA_SLOW), closes });
  }

  // ── candidate gate lookups (built OFF the shipped signal set's own TFs) ──
  const daily = new Map<string, ReturnType<typeof makeDailyLookup>>();
  for (const [p, kl] of k1d) if (p !== "BTC") daily.set(p, makeDailyLookup(buildDailyRegime(kl)));
  const qual03 = new Map<string, ReturnType<typeof makeQualLookup>>();
  const qual05 = new Map<string, ReturnType<typeof makeQualLookup>>();
  for (const [p, kl] of k4h) {
    qual03.set(p, makeQualLookup(buildQualState(kl, 0.3)));
    qual05.set(p, makeQualLookup(buildQualState(kl, 0.5)));
  }
  const g1ok = (p: string, side: Side, t: number) => daily.get(p)?.(t, side) ?? false;   // missing 1d = fail-closed
  const g2ok = (p: string, side: Side, t: number) => qual03.get(p)?.(t, side) ?? false;  // missing 4h = fail-closed
  const g2ok05 = (p: string, side: Side, t: number) => qual05.get(p)?.(t, side) ?? false;

  // ── shipped signal set (parity anchor with the audit's replica) ──
  interface Sig { pair: string; idx: number; side: Side; t: number }
  const sigs: Sig[] = [];
  for (const [p, c] of ctx) {
    const { kl, hist, emaF, emaS, closes, atr, atrSma } = c;
    let busy = -1, flatFrom = -Infinity;
    for (let i = WARMUP; i < kl.length - 1; i++) {
      const t = kl[i].closeTime;
      if (t < ERA_START || t > ERA_END || !universeAt(p, t)) continue;
      const s = proxySignalAt(closes, i, { hist, emaFastArr: emaF, emaSlowArr: emaS });
      if (!s || !allowed75(p, s.side, t) || !advisorOk(p, s.side, t)) continue;
      if (!(Number.isFinite(atr[i]) && Number.isFinite(atrSma[i]) && atr[i] < atrSma[i])) continue; // shipped tight-ATR
      const idx = i + 1;
      if (idx >= kl.length - 1 || idx <= busy || t < flatFrom) continue;
      sigs.push({ pair: p, idx, side: s.side, t });
      const ex = exitFor(kl, idx, kl[idx].open, s.side, "lock");
      busy = ex.exitIdx;
      flatFrom = kl[ex.exitIdx].closeTime + COOLDOWN_MS;
    }
  }
  console.log(`shipped signal set (sequential): ${sigs.length} signals — audit anchor: 1694\n`);

  // ── observations with placebo draws ──
  const rand = mulberry32(0x1d3e9a17);
  const obs: Obs[] = [];
  for (const s of sigs) {
    const c = ctx.get(s.pair)!;
    const kl = c.kl;
    const entry = kl[s.idx].open;
    const day = Math.floor(kl[s.idx - 1].closeTime / 86_400_000);
    const pool = c.days.get(day) ?? [];
    const placebo: number[] = [];
    for (let d = 0; d < PLACEBO_DRAWS; d++) {
      if (!pool.length) break;
      const j = pool[Math.floor(rand() * pool.length)];
      const pl = ladderFor(kl, j + 1, kl[j + 1].open, s.side);
      placebo.push(pl.hit1 >= 0 ? 1 : 0);
    }
    const entryBar = kl[s.idx];
    const range = (entryBar.high - entryBar.low) / entryBar.open;
    const dayBars = c.days.get(day) ?? [];
    const dayRange = dayBars.length
      ? dayBars.reduce((a, j) => a + (kl[j].high - kl[j].low) / kl[j].open, 0) / dayBars.length
      : NaN;
    obs.push({
      pair: s.pair, side: s.side, day,
      lad: ladderFor(kl, s.idx, entry, s.side),
      incR: exitFor(kl, s.idx, entry, s.side, "lock").r,
      placebo, range, dayRange,
      g1: g1ok(s.pair, s.side, s.t),
      g2: g2ok(s.pair, s.side, s.t),
    });
  }
  const booksFor = (keep: (o: Obs) => boolean, kind: "lock" | "fixed"): BookTrade[] => {
    const byPair = new Map<string, Sig[]>();
    for (const [s, o] of sigs.map((s, i) => [s, obs[i]] as const)) {
      if (!keep(o)) continue;
      const a = byPair.get(s.pair);
      if (a) a.push(s); else byPair.set(s.pair, [s]);
    }
    const trades: BookTrade[] = [];
    for (const [p, list] of byPair) {
      list.sort((a, b) => a.idx - b.idx);
      const kl = ctx.get(p)!.kl;
      let busy = -1, flatFrom = -Infinity;
      for (const s of list) {
        if (s.idx >= kl.length - 1 || s.idx <= busy || s.t < flatFrom) continue;
        const ex = exitFor(kl, s.idx, kl[s.idx].open, s.side, kind);
        trades.push({ pair: p, side: s.side, t: s.t, exitTime: kl[ex.exitIdx].closeTime, r: ex.r, why: ex.why, cost: ex.cost });
        busy = ex.exitIdx;
        flatFrom = kl[ex.exitIdx].closeTime + COOLDOWN_MS;
      }
    }
    return trades;
  };

  // ── section 1: null rows ──
  console.log("── SECTION 1 · null rows (same-day same-side placebo; incR = LOCK exit, net of costs) ──");
  console.log("subset                          n   gatedP   gated − random      t     incR      OOS       IS   verdict");
  const rows: { label: string; f: (o: Obs) => boolean }[] = [
    { label: "shipped baseline (all)", f: () => true },
    { label: "+ G1 daily EMA20 regime", f: (o) => o.g1 },
    { label: "  vetoed by G1", f: (o) => !o.g1 },
    { label: "+ G2 4H qual-cross", f: (o) => o.g2 },
    { label: "  vetoed by G2", f: (o) => !o.g2 },
    { label: "+ G1 AND G2", f: (o) => o.g1 && o.g2 },
  ];
  // The strict-body row needs each obs's own signal t, so it filters on the
  // index alignment obs[i] ↔ sigs[i] (obs was built 1:1 from sigs).
  rows.push({ label: "G2 strict (body ≥ 0.5)", f: () => true });
  for (let ri = 0; ri < rows.length; ri++) {
    const row = rows[ri];
    const sub = row.label.startsWith("G2 strict")
      ? obs.filter((o, i) => g2ok05(sigs[i].pair, o.side, sigs[i].t))
      : obs.filter(row.f);
    const d = placeboDiff(sub);
    const mean = (a: Obs[]) => (a.length ? a.reduce((s, o) => s + o.incR, 0) / a.length : NaN);
    const verdict = d.diff > 0 && d.t >= 2 ? "BEATS RANDOM" : "not better than random";
    console.log(
      `${row.label.padEnd(30)}${String(sub.length).padStart(5)}  ${d.gatedP.toFixed(0).padStart(5)}   ` +
      `${sgn(d.diff)} ±${(d.se * 100).toFixed(1)}`.padEnd(18) +
      `${d.t.toFixed(2).padStart(7)}   ${r3(mean(sub)).padStart(7)}  ` +
      `${r3(mean(sub.filter((o) => o.day < IS_DAY))).padStart(7)}  ${r3(mean(sub.filter((o) => o.day >= IS_DAY))).padStart(7)}   ${verdict}`,
    );
  }
  // identities
  const part = (f: (o: Obs) => boolean) => {
    const k = obs.filter(f), r = obs.filter((o) => !f(o));
    const dk = placeboDiff(k), dr = placeboDiff(r);
    return (k.length * dk.diff + r.length * dr.diff) / (k.length + r.length);
  };
  console.log(`  identity G1 kept+vetoed → ${sgn(part((o) => o.g1))} (must equal baseline)`);
  console.log(`  identity G2 kept+vetoed → ${sgn(part((o) => o.g2))} (must equal baseline)`);
  // error bars on the two candidate arms
  for (const [lbl, sub] of [["G1 arm", obs.filter((o) => o.g1)], ["G2 arm", obs.filter((o) => o.g2)]] as const) {
    const s = clusterSe(sub.map((o) => ({ day: o.day, v: o.incR })));
    console.log(`  ${lbl.padEnd(8)} incR ${r3(s.mean)} ±${s.se.toFixed(3)} (cluster) · t vs 0 = ${(s.se > 0 ? s.mean / s.se : 0).toFixed(2)}`);
  }
  // tie-break diagnostic
  for (const [lbl, sub] of [["baseline", obs], ["G1 arm", obs.filter((o) => o.g1)], ["G2 arm", obs.filter((o) => o.g2)]] as const) {
    const ratio = sub.length ? sub.reduce((a, o) => a + (Number.isFinite(o.dayRange) ? o.range / o.dayRange : NaN), 0) / sub.length : NaN;
    console.log(`  ${lbl.padEnd(9)} entry-range/day-avg ratio ${Number.isFinite(ratio) ? ratio.toFixed(2) : "—"}`);
  }

  // ── section 2: books under BOTH exit kinds ──
  console.log("\n── SECTION 2 · whole-era sequential books · LOCK (lab) then FIXED (live engine) ──");
  for (const kind of ["lock", "fixed"] as const) {
    console.log(`  exit = ${kind.toUpperCase()}`);
    for (const [lbl, f] of [
      ["shipped baseline", (o: Obs) => true],
      ["+ G1 daily regime", (o: Obs) => o.g1],
      ["+ G2 4H qual-cross", (o: Obs) => o.g2],
      ["+ G1 AND G2", (o: Obs) => o.g1 && o.g2],
    ] as const) {
      const ts = booksFor(f, kind);
      const whole = stats(ts);
      const oos = ts.filter((t) => t.t < IS_START);
      const is = ts.filter((t) => t.t >= IS_START);
      const mp = (a: BookTrade[]) => (a.length ? a.reduce((s, t) => s + t.r, 0) / a.length : NaN);
      console.log(
        `    ${lbl.padEnd(20)}${String(whole.n).padStart(5)} ${r3(whole.net).padStart(8)}R  net/t ${r3(whole.netPerT).padStart(8)}  ` +
        `OOS ${r3(mp(oos)).padStart(8)}  IS ${r3(mp(is)).padStart(8)}  maxDD ${whole.maxDD.toFixed(0)}R  PF ${Number.isFinite(whole.pf) ? whole.pf.toFixed(3) : "—"}`,
      );
    }
  }

  // ── section 3: verification battery on the one cell that jumped (G2/FIXED) ──
  // The null says G2 timing is WORSE (−8.7pt) yet the FIXED book prints
  // +0.046/t. Both can be true only if G2 changes the EXIT MIX (fewer
  // time-stop bleeds), not the touch probability. Verify: (a) from-scratch
  // sequential scan with G2 applied inline under FIXED (the booksFor pool was
  // sequenced under LOCK occupancy — a from-scratch scan is the clean cell);
  // (b) day-cluster error bar; (c) exit mix + hold; (d) per-side + LOO.
  console.log("\n── SECTION 3 · verification battery on the G2 / FIXED cell ──");
  const scanSeq = (gate: (p: string, side: Side, t: number) => boolean, kind: "lock" | "fixed"): BookTrade[] => {
    const trades: BookTrade[] = [];
    for (const [p, c] of ctx) {
      const { kl, hist, emaF, emaS, closes, atr, atrSma } = c;
      let busy = -1, flatFrom = -Infinity;
      for (let i = WARMUP; i < kl.length - 1; i++) {
        const t = kl[i].closeTime;
        if (t < ERA_START || t > ERA_END || !universeAt(p, t)) continue;
        const s = proxySignalAt(closes, i, { hist, emaFastArr: emaF, emaSlowArr: emaS });
        if (!s || !allowed75(p, s.side, t) || !advisorOk(p, s.side, t)) continue;
        if (!(Number.isFinite(atr[i]) && Number.isFinite(atrSma[i]) && atr[i] < atrSma[i])) continue;
        if (!gate(p, s.side, t)) continue;
        const idx = i + 1;
        if (idx >= kl.length - 1 || idx <= busy || t < flatFrom) continue;
        const ex = exitFor(kl, idx, kl[idx].open, s.side, kind);
        trades.push({ pair: p, side: s.side, t, exitTime: kl[ex.exitIdx].closeTime, r: ex.r, why: ex.why, cost: ex.cost });
        busy = ex.exitIdx;
        flatFrom = kl[ex.exitIdx].closeTime + COOLDOWN_MS;
      }
    }
    return trades;
  };
  const g2Only = (p: string, side: Side, t: number) => g2ok(p, side, t);
  const fromScratch = scanSeq(g2Only, "fixed");
  const fs = stats(fromScratch);
  console.log(`  from-scratch G2/FIXED  ${String(fs.n).padStart(5)}  ${r3(fs.net).padStart(8)}R  net/t ${r3(fs.netPerT).padStart(8)}  maxDD ${fs.maxDD.toFixed(0)}R  PF ${fs.pf.toFixed(3)}`);
  const fsCluster = clusterSe(fromScratch.map((t) => ({ day: Math.floor(t.t / 86_400_000), v: t.r })));
  console.log(`  error bar: net/t ${r3(fsCluster.mean)} ±${fsCluster.se.toFixed(3)} (day-cluster) · t vs 0 = ${(fsCluster.se > 0 ? fsCluster.mean / fsCluster.se : 0).toFixed(2)}`);
  const mix = (ts: BookTrade[]) => {
    const c = { TP: 0, SL: 0, LOCK: 0, TIME: 0 } as Record<string, number>;
    let hold = 0;
    for (const t of ts) { c[t.why] = (c[t.why] ?? 0) + 1; hold += t.exitTime - t.t; }
    const n = ts.length || 1;
    return `TP ${(100 * c.TP / n).toFixed(0)}% · SL ${(100 * c.SL / n).toFixed(0)}% · TIME ${(100 * c.TIME / n).toFixed(0)}% · avg hold ${(hold / n / 3_600_000).toFixed(1)}h`;
  };
  const baseFixed = scanSeq(() => true, "fixed");
  console.log(`  exit mix baseline/FIXED  ${mix(baseFixed)}`);
  console.log(`  exit mix G2/FIXED        ${mix(fromScratch)}`);
  for (const side of ["LONG", "SHORT"] as const) {
    const s = stats(fromScratch.filter((t) => t.side === side));
    console.log(`  ${side.padEnd(6)} ${String(s.n).padStart(5)}  net/t ${r3(s.netPerT).padStart(8)}`);
  }
  const pairsIn = [...new Set(fromScratch.map((t) => t.pair))];
  let worst = 0, bestPair = "";
  for (const p of pairsIn) {
    const net = fromScratch.filter((t) => t.pair === p).reduce((a, t) => a + t.r, 0);
    if (net > worst) { worst = net; bestPair = p; }
  }
  const total = fromScratch.reduce((a, t) => a + t.r, 0);
  const withoutBest = fromScratch.filter((t) => t.pair !== bestPair).reduce((a, t) => a + t.r, 0);
  console.log(`  concentration: best pair ${bestPair} +${worst.toFixed(1)}R (${((100 * worst) / total).toFixed(0)}% of net) · without it ${r3(withoutBest)}R`);
  const oosF = fromScratch.filter((t) => t.t < IS_START), isF = fromScratch.filter((t) => t.t >= IS_START);
  console.log(`  halves: OOS ${r3(oosF.reduce((a, t) => a + t.r, 0))}R (n=${oosF.length}) · IS ${r3(isF.reduce((a, t) => a + t.r, 0))}R (n=${isF.length})`);
  // sensitivity: the rule's one free parameter (body fraction) under FIXED
  const fs05 = stats(scanSeq((p, side, t) => g2ok05(p, side, t), "fixed"));
  console.log(`  body≥0.5 variant       ${String(fs05.n).padStart(5)}  ${r3(fs05.net).padStart(8)}R  net/t ${r3(fs05.netPerT).padStart(8)}  maxDD ${fs05.maxDD.toFixed(0)}R  PF ${fs05.pf.toFixed(3)}`);
  // monthly shape (no window cherry-picking)
  const byMonth = new Map<string, BookTrade[]>();
  for (const t of fromScratch) {
    const key = new Date(t.t).toISOString().slice(0, 7);
    const a = byMonth.get(key); if (a) a.push(t); else byMonth.set(key, [t]);
  }
  const months = [...byMonth.keys()].sort();
  let posM = 0;
  for (const m of months) {
    const ts = byMonth.get(m)!;
    const net = ts.reduce((a, t) => a + t.r, 0);
    if (net > 0) posM++;
    console.log(`    ${m}  ${String(ts.length).padStart(4)}t  ${r3(net).padStart(8)}R`);
  }
  console.log(`  months positive: ${posM}/${months.length}`);

  console.log(`\nelapsed ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

main().catch((e) => { console.error(e); process.exit(1); });
