/**
 * 1H EMA50 LAB — the user's gate, tested as a SWAP and as a STACK against the
 * shipped 4H EMA75 filter. (2026-09-13)
 *
 * The rule the user actually specified: LONG only if the last CLOSED 1h close
 * is above the 1H EMA50; SHORT only if below. Never measured as such — earlier
 * 1H tests were the advisor STACK and a bare 1H MACD sign, not EMA50.
 *
 * Arms:
 *   P0  no HTF gate at all          (raw pool, for reference only)
 *   P1  shipped: 4H EMA75           (parity anchor — must reproduce the audit:
 *                                    1,694t/+11.361R LOCK · 1,609t/−19.349R FIXED)
 *   P2  SWAP:  1H EMA50 instead of 4H EMA75   (the user's ask)
 *   P3  STACK: 4H EMA75 AND 1H EMA50          (does the hourly gate add on top?)
 *
 * All arms keep the rest of the shipped stack identical: MACD-hist flip ×
 * 4H+1H advisors × tight-ATR gate, sequential (1 pos/pair, 1h cooldown),
 * costs.ts pricing, PIT universe, BOTH exit kinds (lab LOCK / live FIXED).
 * Every gated arm also gets its same-day same-side placebo null row
 * (promotion bar: diff > 0 and t ≥ 2). The null pool is scanned WITHOUT any
 * HTF gate (P0, no sequencing) so each arm's null is attributed honestly.
 *
 * Verification battery on whichever swap arm looks best: day-cluster error
 * bar, per-side, concentration, monthly shape, EMA-period sensitivity (40/50/60),
 * timeframe sensitivity (1h vs 2h vs 30m EMA50), identity recombination.
 *
 * Usage: bun run src/lib/run-1h-ema50-lab.ts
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
const TF_MS: Record<string, number> = { "15m": 900_000, "30m": 1_800_000, "1h": 3_600_000, "2h": 7_200_000, "4h": 14_400_000 };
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

// ── exits: audited dual-kind bracket ──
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
  `${label.padEnd(24)}${String(s.n).padStart(5)}  ${Number.isFinite(s.wr) ? s.wr.toFixed(0).padStart(3) : "  —"}%  ${r3(s.net).padStart(8)}R  net/t ${r3(s.netPerT).padStart(8)}  maxDD ${s.maxDD.toFixed(0).padStart(4)}R  PF ${Number.isFinite(s.pf) ? s.pf.toFixed(3) : " —"}`;

// ── same-day same-side placebo null ──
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
function clusterSe(vals: { day: number; v: number }[]): { mean: number; se: number } {
  const mean = vals.reduce((a, x) => a + x.v, 0) / (vals.length || 1);
  const byDay = new Map<number, number[]>();
  for (const x of vals) { const arr = byDay.get(x.day); if (arr) arr.push(x.v); else byDay.set(x.day, [x.v]); }
  let acc = 0;
  for (const arr of byDay.values()) { const m = arr.reduce((a, b) => a + b, 0) / arr.length; acc += (arr.length * (m - mean)) ** 2; }
  return { mean, se: Math.sqrt(acc) / (vals.length || 1) };
}
function placeboDiff(sub: { day: number; lad: { hit1: number }; placebo: number[] }[]): { diff: number; se: number; t: number; gatedP: number } {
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
  if (!used) return { diff: NaN, se: NaN, t: 0, gatedP: NaN };
  const diff = (gs - ps) / used;
  let acc = 0;
  for (const arr of byDay.values()) { const m = arr.reduce((a, b) => a + b, 0) / arr.length; acc += (arr.length * (m - diff)) ** 2; }
  const se = Math.sqrt(acc) / used;
  return { diff, se, t: se > 0 ? diff / se : 0, gatedP: (gs / used) * 100 };
}

// ── causal HTF price-vs-EMA lookup: closed HTF bars only, binary-searched ──
function emaSideLookup(klHtf: Kline[], period: number) {
  const closes = klHtf.map((k) => k.close);
  const ema = emaSeeded(closes, period);
  const t = klHtf.map((k) => k.closeTime);
  return (tt: number, side: Side): boolean | undefined => {
    let lo = 0, hi = t.length - 1, best = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (t[mid] <= tt) { best = mid; lo = mid + 1; } else hi = mid - 1; }
    if (best < 0 || !Number.isFinite(ema[best])) return undefined;
    return side === "LONG" ? closes[best] > ema[best] : closes[best] < ema[best];
  };
}

async function main(): Promise<void> {
  const t0 = Date.now();
  console.log("════════ 1H EMA50 LAB — swap vs stack vs shipped 4H EMA75 ════════");
  console.log("arms: P0 no HTF gate · P1 shipped 4H EMA75 · P2 SWAP 1H EMA50 · P3 STACK both. Same null, both exits.\n");

  // ── data ──
  const k15 = new Map<string, Kline[]>(), k1h = new Map<string, Kline[]>(), k4h = new Map<string, Kline[]>();
  const k30 = new Map<string, Kline[]>(), k2h = new Map<string, Kline[]>();
  const since15 = ERA_START - (WARMUP + 60) * TF_MS["15m"];
  const since1h = ERA_START - 600 * TF_MS["1h"];
  const since4h = ERA_START - 300 * TF_MS["4h"];
  const since30 = ERA_START - 1400 * TF_MS["30m"];
  const since2h = ERA_START - 700 * TF_MS["2h"];
  for (const p of [...DATA_PAIRS, "BTC"]) {
    try { const b = toK(await getCachedKlines(p, "15m", { startMs: since15, endMs: ERA_END })); if (b.length >= WARMUP + 10) k15.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "1h", { startMs: since1h, endMs: ERA_END })); if (b.length >= 200) k1h.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "4h", { startMs: since4h, endMs: ERA_END })); if (b.length >= 100) k4h.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "30m", { startMs: since30, endMs: ERA_END })); if (b.length >= 120) k30.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "2h", { startMs: since2h, endMs: ERA_END })); if (b.length >= 120) k2h.set(p, b); } catch { /* */ }
  }
  console.log(`loaded 15m ${k15.size} · 1h ${k1h.size} · 4h ${k4h.size} · 30m ${k30.size} · 2h ${k2h.size} in ${((Date.now() - t0) / 1000).toFixed(0)}s`);

  // ── advisors (shipped stack, unchanged across arms) ──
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

  const ema75 = new Map<string, ReturnType<typeof emaSideLookup>>();
  for (const [p, kl] of k4h) ema75.set(p, emaSideLookup(kl, 75));
  const allowed75 = (pair: string, side: Side, t: number): boolean => {
    const e = ema75.get(pair);
    if (!e) return true;
    const v = e(t, side);
    return v === undefined ? true : v;
  };

  // The user's gate, plus sensitivity timeframes/periods
  const htfEma = new Map<string, ReturnType<typeof emaSideLookup>>();
  const ema40 = new Map<string, ReturnType<typeof emaSideLookup>>();
  const ema60 = new Map<string, ReturnType<typeof emaSideLookup>>();
  const ema30m = new Map<string, ReturnType<typeof emaSideLookup>>();
  const ema2h = new Map<string, ReturnType<typeof emaSideLookup>>();
  for (const [p, kl] of k1h) {
    htfEma.set(p, emaSideLookup(kl, 50));
    ema40.set(p, emaSideLookup(kl, 40));
    ema60.set(p, emaSideLookup(kl, 60));
  }
  for (const [p, kl] of k30) ema30m.set(p, emaSideLookup(kl, 50));
  for (const [p, kl] of k2h) ema2h.set(p, emaSideLookup(kl, 50));
  const side1h = (maps: Map<string, ReturnType<typeof emaSideLookup>>, failOpen: boolean) =>
    (pair: string, side: Side, t: number): boolean => {
      const e = maps.get(pair);
      if (!e) return failOpen;
      const v = e(t, side);
      return v === undefined ? failOpen : v;
    };
  const ema1h50 = side1h(htfEma, false);  // fail-closed like a live gate should be
  const ema1h40 = side1h(ema40, false);
  const ema1h60 = side1h(ema60, false);
  const ema30m50 = side1h(ema30m, false);
  const ema2h50 = side1h(ema2h, false);

  const advisorOk = (pair: string, side: Side, t: number): boolean => {
    const th4 = side === "LONG" ? 2 : 1;
    if (advisorVetoForMode(lookups.get(`4h:${pair}`)?.(t), lookups.get(`4h:BTC`)?.(t), side, th4, "both").status === "veto") return false;
    const th1 = side === "LONG" ? 3.5 : 2.5;
    if (advisorVetoForMode(lookups.get(`1h:${pair}`)?.(t), lookups.get(`1h:BTC`)?.(t), side, th1, "btc").status === "veto") return false;
    return true;
  };

  // ── per-pair 15m context ──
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

  // ── THE POOL: flip × advisors × tight-ATR, NO HTF gate, NO sequencing ──
  interface Raw { pair: string; idx: number; side: Side; t: number; lad: { hit1: number }; incR: number; placebo: number[]; day: number; g75: boolean; g1h: boolean }
  const pool: Raw[] = [];
  const rand = mulberry32(0x5eed1a1b);
  for (const [p, c] of ctx) {
    const { kl, hist, emaF, emaS, closes, atr, atrSma } = c;
    for (let i = WARMUP; i < kl.length - 1; i++) {
      const t = kl[i].closeTime;
      if (t < ERA_START || t > ERA_END || !universeAt(p, t)) continue;
      const s = proxySignalAt(closes, i, { hist, emaFastArr: emaF, emaSlowArr: emaS });
      if (!s || !advisorOk(p, s.side, t)) continue;
      if (!(Number.isFinite(atr[i]) && Number.isFinite(atrSma[i]) && atr[i] < atrSma[i])) continue;
      const idx = i + 1;
      if (idx >= kl.length - 1) continue;
      const entry = kl[idx].open;
      const day = Math.floor(t / 86_400_000);
      const place: number[] = [];
      const dpool = c.days.get(day) ?? [];
      for (let d = 0; d < PLACEBO_DRAWS; d++) {
        if (!dpool.length) break;
        const j = dpool[Math.floor(rand() * dpool.length)];
        place.push(ladderFor(kl, j + 1, kl[j + 1].open, s.side).hit1 >= 0 ? 1 : 0);
      }
      pool.push({
        pair: p, idx, side: s.side, t,
        lad: ladderFor(kl, idx, entry, s.side),
        incR: exitFor(kl, idx, entry, s.side, "lock").r,
        placebo: place, day,
        g75: allowed75(p, s.side, t),
        g1h: ema1h50(p, s.side, t),
      });
    }
  }
  console.log(`pool (no HTF gate): ${pool.length} signals\n`);

  // ── sequential book from an arbitrary keep-set, either exit kind ──
  const booksFor = (keep: (g: Raw) => boolean, kind: "lock" | "fixed"): BookTrade[] => {
    const byPair = new Map<string, Raw[]>();
    for (const g of pool) {
      if (!keep(g)) continue;
      const a = byPair.get(g.pair);
      if (a) a.push(g); else byPair.set(g.pair, [g]);
    }
    const trades: BookTrade[] = [];
    for (const [p, list] of byPair) {
      list.sort((a, b) => a.idx - b.idx);
      const kl = ctx.get(p)!.kl;
      let busy = -1, flatFrom = -Infinity;
      for (const s of list) {
        if (s.idx <= busy || s.t < flatFrom) continue;
        const ex = exitFor(kl, s.idx, kl[s.idx].open, s.side, kind);
        trades.push({ pair: p, side: s.side, t: s.t, exitTime: kl[ex.exitIdx].closeTime, r: ex.r, why: ex.why, cost: ex.cost });
        busy = ex.exitIdx;
        flatFrom = kl[ex.exitIdx].closeTime + COOLDOWN_MS;
      }
    }
    return trades;
  };

  // ── section 1: the four arms, both exits ──
  console.log("── SECTION 1 · arms × exit kinds (LOCK = lab ratchet, FIXED = live engine) ──");
  const arms: { label: string; f: (g: Raw) => boolean }[] = [
    { label: "P0 no HTF gate", f: () => true },
    { label: "P1 4H EMA75 (shipped)", f: (g) => g.g75 },
    { label: "P2 SWAP 1H EMA50", f: (g) => g.g1h },
    { label: "P3 STACK 75+50", f: (g) => g.g75 && g.g1h },
  ];
  for (const kind of ["lock", "fixed"] as const) {
    console.log(`  exit = ${kind.toUpperCase()}`);
    for (const arm of arms) {
      const s = stats(booksFor(arm.f, kind));
      const ts = booksFor(arm.f, kind);
      const mp = (a: BookTrade[]) => (a.length ? a.reduce((x, t) => x + t.r, 0) / a.length : NaN);
      const oos = ts.filter((t) => t.t < IS_START), is = ts.filter((t) => t.t >= IS_START);
      console.log(`    ${line(arm.label, s)}  OOS ${r3(mp(oos))}  IS ${r3(mp(is))}`);
    }
  }
  // parity check
  const p1lock = stats(booksFor(arms[1].f, "lock"));
  const p1fixed = stats(booksFor(arms[1].f, "fixed"));
  console.log(`  PARITY P1: LOCK ${p1lock.n}t/${r3(p1lock.net)}R (anchor 1694/+11.361) · FIXED ${p1fixed.n}t/${r3(p1fixed.net)}R (anchor 1609/−19.349)`);

  // ── section 2: null rows ──
  console.log("\n── SECTION 2 · null rows (same-day same-side placebo; promotion: diff>0, t≥2) ──");
  const nrow = (label: string, sub: Raw[]) => {
    const d = placeboDiff(sub);
    const mean = sub.length ? sub.reduce((a, o) => a + o.incR, 0) / sub.length : NaN;
    const verdict = d.diff > 0 && d.t >= 2 ? "BEATS RANDOM" : "not better than random";
    const mp = (a: Raw[]) => (a.length ? a.reduce((s, o) => s + o.incR, 0) / a.length : NaN);
    console.log(
      `${label.padEnd(26)}${String(sub.length).padStart(5)}  ${Number.isFinite(d.gatedP) ? d.gatedP.toFixed(0).padStart(5) : "  —"}   ` +
      `${sgn(d.diff)} ±${(d.se * 100).toFixed(1)}`.padEnd(18) +
      `${d.t.toFixed(2).padStart(7)}   incR ${r3(mean).padStart(7)}  OOS ${r3(mp(sub.filter((o) => o.day < Math.floor(IS_START / 86_400_000)))).padStart(7)}  IS ${r3(mp(sub.filter((o) => o.day >= Math.floor(IS_START / 86_400_000)))).padStart(7)}   ${verdict}`,
    );
  };
  nrow("pool (P0 baseline)", pool);
  nrow("+ 4H EMA75 (shipped)", pool.filter((g) => g.g75));
  nrow("+ 1H EMA50 (swap)", pool.filter((g) => g.g1h));
  nrow("+ both (stack)", pool.filter((g) => g.g75 && g.g1h));
  nrow("vetoed by 1H EMA50", pool.filter((g) => !g.g1h));
  nrow("75-kept ∧ 50-vetoed", pool.filter((g) => g.g75 && !g.g1h));
  // identity
  const idn = (f: (g: Raw) => boolean) => {
    const k = pool.filter(f), r = pool.filter((g) => !f(g));
    return (k.length * placeboDiff(k).diff + r.length * placeboDiff(r).diff) / (k.length + r.length);
  };
  console.log(`  identity 1H-kept+vetoed → ${sgn(idn((g) => g.g1h))} (must equal P0)`);

  // ── section 3: verification battery on the SWAP arm (the user's config) ──
  console.log("\n── SECTION 3 · battery on P2 (swap 1H EMA50, FIXED exit) ──");
  const p2fixed = booksFor((g) => g.g1h, "fixed");
  const s2 = clusterSe(p2fixed.map((t) => ({ day: Math.floor(t.t / 86_400_000), v: t.r })));
  console.log(`  error bar: net/t ${r3(s2.mean)} ±${s2.se.toFixed(3)} (day-cluster) · t vs 0 = ${(s2.se > 0 ? s2.mean / s2.se : 0).toFixed(2)}`);
  for (const side of ["LONG", "SHORT"] as const) {
    const ss = stats(p2fixed.filter((t) => t.side === side));
    console.log(`  ${side.padEnd(6)} ${String(ss.n).padStart(5)}  net/t ${r3(ss.netPerT).padStart(8)}`);
  }
  const pairsIn = [...new Set(p2fixed.map((t) => t.pair))];
  let worst = 0, bestPair = "";
  for (const p of pairsIn) {
    const net = p2fixed.filter((t) => t.pair === p).reduce((a, t) => a + t.r, 0);
    if (net > worst) { worst = net; bestPair = p; }
  }
  const total = p2fixed.reduce((a, t) => a + t.r, 0);
  console.log(`  concentration: best ${bestPair} +${worst.toFixed(1)}R (${total !== 0 ? ((100 * worst) / total).toFixed(0) : "?"}% of net) · without ${r3(p2fixed.filter((t) => t.pair !== bestPair).reduce((a, t) => a + t.r, 0))}R`);
  const byMonth = new Map<string, BookTrade[]>();
  for (const t of p2fixed) { const k = new Date(t.t).toISOString().slice(0, 7); const a = byMonth.get(k); if (a) a.push(t); else byMonth.set(k, [t]); }
  let posM = 0;
  for (const m of [...byMonth.keys()].sort()) {
    const net = byMonth.get(m)!.reduce((a, t) => a + t.r, 0);
    if (net > 0) posM++;
    console.log(`    ${m}  ${String(byMonth.get(m)!.length).padStart(4)}t  ${r3(net).padStart(8)}R`);
  }
  console.log(`  months positive: ${posM}/${byMonth.size}`);
  // sensitivity: EMA period × timeframe, as sequential FIXED books
  console.log("  sensitivity (sequential FIXED books):");
  const seqBook = (gate: (pair: string, side: Side, t: number) => boolean, kind: "lock" | "fixed"): BookTrade[] =>
    booksFor((g) => gate(g.pair, g.side, g.t), kind);
  const gateOf = (m: Map<string, ReturnType<typeof emaSideLookup>>) =>
    (p: string, side: Side, t: number): boolean => {
      const e = m.get(p);
      if (!e) return false;
      const v = e(t, side);
      return v === undefined ? false : v;
    };
  for (const [lbl, m] of [
    ["1h EMA40", ema40], ["1h EMA50", htfEma], ["1h EMA60", ema60],
    ["30m EMA50", ema30m], ["2h EMA50", ema2h],
  ] as const) {
    const st = stats(seqBook(gateOf(m), "fixed"));
    console.log(`    ${lbl.padEnd(10)} ${String(st.n).padStart(5)}  ${r3(st.net).padStart(8)}R  net/t ${r3(st.netPerT).padStart(8)}  PF ${Number.isFinite(st.pf) ? st.pf.toFixed(3) : "—"}`);
  }

  console.log(`\nelapsed ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

main().catch((e) => { console.error(e); process.exit(1); });
