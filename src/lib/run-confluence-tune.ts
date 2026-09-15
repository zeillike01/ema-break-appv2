/**
 * CONFLUENCE TUNE — every 15m indicator family, tuned, on the new trigger.
 * (2026-09-13; companion to run-macd-sweep.ts which picked MACD(15,26,11))
 *
 * Base stack: MACD(15,26,11) flip + EMA7/30 gate + 4H EMA75 + 4H+1H advisors
 * (ON, as required) + tight-ATR + sequential/cooldown/costs. Both exits.
 *
 * Method: signals and features are computed ONCE for the base trigger; each
 * candidate confluence is a predicate over those precomputed features — so
 * every family can be tuned across several thresholds cheaply. Every row
 * carries its same-day same-side placebo null (promotion: diff>0 AND t≥2,
 * FIX net/t above the +0.020 baseline, both halves ≥ −0.005).
 *
 * Families & tuned settings:
 *   RSI(14):        >55/<45 · >60/<40 · rising vs 3 bars ago
 *   Stoch(14,3,3):  K>D · K in [20,80] · K>D and K<80 (not overbought short-side)
 *   EMA200(15m):    price on the trade side (the classic regime filter)
 *   EMA50 distance: |close−EMA50| ≤ 0.5·ATR (pullback quality, not extended)
 *   ADX(14):        ≥20 · ≥25 (trend strength)
 *   Bollinger(20,2): price above/below mid-band · NOT beyond the outer band
 *   CCI(20):        >0/<0 · |CCI| ≤ 150 (not extended)
 *   MFI(14):        >50/<50 · 40–70 band
 *   Williams %R(14): right side of −50
 *   ROC(10):        sign agreeing with trade
 *   OBV:            OBV > OBV[5] (slope agreeing)
 *   Volume:         ≥1.5× VolMA14 (known-bad control — must reproduce)
 *
 * Usage: bun run src/lib/run-confluence-tune.ts
 */

import type { Kline } from "./types";
import { getCachedKlines } from "./kline-cache";
import { evaluateAdvisor, advisorVetoForMode, type StoredAdvisorMetrics } from "./htf-advisor";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import { emaSeeded, PROXY_WARMUP_BARS, PROXY_EMA_FAST, PROXY_EMA_SLOW } from "./proxy-signal";
import { COSTS, BARS_PER_8H } from "./costs";

const SL_PCT = 0.015, MAX_HOLD = 150, WARMUP = PROXY_WARMUP_BARS, ADV_WINDOW = 400;
const COOLDOWN_MS = 60 * 60_000;
const TAKER_ENTRY_R = (COSTS.takerFeePct + COSTS.entrySlipPct) / 100 / SL_PCT;
const TARGET_COST_R = COSTS.makerFeePct / 100 / SL_PCT;
const STOP_COST_R = (COSTS.takerFeePct + COSTS.exitSlipPct) / 100 / SL_PCT;
const FUNDING_PER_BAR_R = (COSTS.fundingPctPer8h / 100 / SL_PCT) / BARS_PER_8H;
const ERA_START = Date.parse("2026-03-01T00:00:00Z"), ERA_END = Date.parse("2026-09-12T12:00:00Z");
const IS_START = Date.parse("2026-06-01T00:00:00Z");
const TF_MS: Record<string, number> = { "15m": 900_000, "1h": 3_600_000, "4h": 14_400_000 };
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
      const cost = TAKER_ENTRY_R + STOP_COST_R + fund;
      return { r: (kind === "lock" && armed ? 0.8 : -1) - cost, exitIdx: i };
    }
    if (kind === "lock" && !armed && (isLong ? b.high >= touch : b.low <= touch)) armed = true;
    if (isLong ? b.high >= tp : b.low <= tp) {
      const cost = TAKER_ENTRY_R + TARGET_COST_R + fund;
      return { r: 2 - cost, exitIdx: i };
    }
  }
  const j = Math.min(kl.length, start + MAX_HOLD) - 1;
  const runR = ((isLong ? kl[j].close - entry : entry - kl[j].close) / entry) / SL_PCT;
  let armed2 = false;
  if (kind === "lock") for (let i = start; i <= j; i++) { const b = kl[i]; if (isLong ? b.high >= touch : b.low <= touch) { armed2 = true; break; } }
  const gr = kind === "lock" && armed2 ? Math.max(0.8, runR) : runR;
  const cost = TAKER_ENTRY_R + STOP_COST_R + (j - start + 1) * FUNDING_PER_BAR_R;
  return { r: gr - cost, exitIdx: j };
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
interface BT { pair: string; side: Side; t: number; exitTime: number; r: number }
function stats(ts: BT[]) {
  const n = ts.length || 1;
  const net = ts.reduce((a, t) => a + t.r, 0);
  const chrono = [...ts].sort((a, b) => a.exitTime - b.exitTime);
  let c = 0, pk = 0, dd = 0;
  for (const t of chrono) { c += t.r; if (c > pk) pk = c; if (pk - c > dd) dd = pk - c; }
  const gp = ts.filter((t) => t.r > 0).reduce((a, t) => a + t.r, 0);
  const gl = Math.abs(ts.filter((t) => t.r <= 0).reduce((a, t) => a + t.r, 0));
  return { n: ts.length, wr: (100 * ts.filter((t) => t.r > 0).length) / n, net, netPerT: net / n, maxDD: dd, pf: gp / (gl || 1) };
}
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
function placeboDiff(sub: { day: number; lad: { hit1: number }; placebo: number[] }[]) {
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
  if (!used) return { diff: NaN, se: NaN, t: 0 };
  const diff = (gs - ps) / used;
  let acc = 0;
  for (const arr of byDay.values()) { const m = arr.reduce((a, b) => a + b, 0) / arr.length; acc += (arr.length * (m - diff)) ** 2; }
  const se = Math.sqrt(acc) / used;
  return { diff, se, t: se > 0 ? diff / se : 0 };
}

// ── indicator series (all causal, seeded like the engine) ──
function wilderRsi(closes: number[], P = 14): number[] {
  const out = new Array<number>(closes.length).fill(NaN);
  if (closes.length <= P) return out;
  let g = 0, l = 0;
  for (let i = 1; i <= P; i++) { const d = closes[i] - closes[i - 1]; g += Math.max(d, 0); l += Math.max(-d, 0); }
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
function stochK(kl: Kline[], P = 14, smooth = 3): number[] {
  const raw = new Array<number>(kl.length).fill(NaN);
  for (let i = P - 1; i < kl.length; i++) {
    let hh = -Infinity, ll = Infinity;
    for (let j = i - P + 1; j <= i; j++) { hh = Math.max(hh, kl[j].high); ll = Math.min(ll, kl[j].low); }
    raw[i] = hh > ll ? (100 * (kl[i].close - ll)) / (hh - ll) : 50;
  }
  return emaSeeded(raw.map((v) => (Number.isFinite(v) ? v : 50)), smooth).map((v, i) => (i >= P + smooth - 2 ? v : NaN));
}
function stochD(kArr: number[], smooth = 3): number[] {
  return emaSeeded(kArr.map((v) => (Number.isFinite(v) ? v : 50)), smooth);
}
function adx(kl: Kline[], P = 14) {
  const n = kl.length;
  const plusDM = new Array<number>(n).fill(0), minusDM = new Array<number>(n).fill(0), tr = new Array<number>(n).fill(0);
  for (let i = 1; i < n; i++) {
    const up = kl[i].high - kl[i - 1].high, dn = kl[i - 1].low - kl[i].low;
    plusDM[i] = up > dn && up > 0 ? up : 0;
    minusDM[i] = dn > up && dn > 0 ? dn : 0;
    const pc = kl[i - 1].close;
    tr[i] = Math.max(kl[i].high - kl[i].low, Math.abs(kl[i].high - pc), Math.abs(kl[i].low - pc));
  }
  const sma = (a: number[], i: number) => { let s = 0; for (let j = i - P + 1; j <= i; j++) s += a[j]; return s / P; };
  const dx = new Array<number>(n).fill(NaN);
  let trS = 0, pS = 0, mS = 0;
  for (let i = P; i < n; i++) {
    if (i === P) { trS = sma(tr, i); pS = sma(plusDM, i); mS = sma(minusDM, i); }
    else {
      trS = trS - trS / P + tr[i]; pS = pS - pS / P + plusDM[i]; mS = mS - mS / P + minusDM[i];
    }
    const pDI = trS > 0 ? (100 * pS) / trS : 0, mDI = trS > 0 ? (100 * mS) / trS : 0;
    dx[i] = pDI + mDI > 0 ? (100 * Math.abs(pDI - mDI)) / (pDI + mDI) : 0;
  }
  return emaSeeded(dx.map((v) => (Number.isFinite(v) ? v : 0)), P);
}
function cci(kl: Kline[], P = 20): number[] {
  const tp = kl.map((b) => (b.high + b.low + b.close) / 3);
  const out = new Array<number>(kl.length).fill(NaN);
  for (let i = P - 1; i < kl.length; i++) {
    let ma = 0;
    for (let j = i - P + 1; j <= i; j++) ma += tp[j];
    ma /= P;
    let md = 0;
    for (let j = i - P + 1; j <= i; j++) md += Math.abs(tp[j] - ma);
    md /= P;
    out[i] = md > 0 ? (tp[i] - ma) / (0.015 * md) : 0;
  }
  return out;
}
function mfi(kl: Kline[], P = 14): number[] {
  const out = new Array<number>(kl.length).fill(NaN);
  const tp = kl.map((b) => (b.high + b.low + b.close) / 3);
  for (let i = P; i < kl.length; i++) {
    let pos = 0, neg = 0;
    for (let j = i - P + 1; j <= i; j++) {
      const f = tp[j] * kl[j].volume, f0 = tp[j - 1] * kl[j - 1].volume;
      if (tp[j] > tp[j - 1]) pos += f; else if (tp[j] < tp[j - 1]) neg += f;
      void f0;
    }
    out[i] = neg > 0 ? 100 - 100 / (1 + pos / neg) : 100;
  }
  return out;
}
function williamsR(kl: Kline[], P = 14): number[] {
  const out = new Array<number>(kl.length).fill(NaN);
  for (let i = P - 1; i < kl.length; i++) {
    let hh = -Infinity, ll = Infinity;
    for (let j = i - P + 1; j <= i; j++) { hh = Math.max(hh, kl[j].high); ll = Math.min(ll, kl[j].low); }
    out[i] = hh > ll ? (-100 * (hh - kl[i].close)) / (hh - ll) : -50;
  }
  return out;
}
function roc(closes: number[], P = 10): number[] {
  const out = new Array<number>(closes.length).fill(NaN);
  for (let i = P; i < closes.length; i++) out[i] = ((closes[i] - closes[i - P]) / closes[i - P]) * 100;
  return out;
}
function obv(kl: Kline[]): number[] {
  const out = new Array<number>(kl.length).fill(0);
  for (let i = 1; i < kl.length; i++) {
    const d = kl[i].close - kl[i - 1].close;
    out[i] = out[i - 1] + (d > 0 ? kl[i].volume : d < 0 ? -kl[i].volume : 0);
  }
  return out;
}
function bbMid(kl: Kline[], P = 20): number[] {
  const out = new Array<number>(kl.length).fill(NaN);
  for (let i = P - 1; i < kl.length; i++) {
    let s = 0;
    for (let j = i - P + 1; j <= i; j++) s += kl[j].close;
    out[i] = s / P;
  }
  return out;
}
function bbWidth(kl: Kline[], P = 20): number[] {
  const mid = bbMid(kl, P), out = new Array<number>(kl.length).fill(NaN);
  for (let i = P - 1; i < kl.length; i++) {
    let s = 0;
    for (let j = i - P + 1; j <= i; j++) s += (kl[j].close - mid[i]) ** 2;
    out[i] = 4 * Math.sqrt(s / P);
  }
  return out;
}

interface Raw { pair: string; idx: number; side: Side; t: number; day: number; lad: { hit1: number }; incR: number; placebo: number[]; f: Record<string, number> }

async function main(): Promise<void> {
  const t0 = Date.now();
  console.log("════════ CONFLUENCE TUNE — every 15m family, tuned, on MACD(15,26,11), advisors ON ════════");

  const k15 = new Map<string, Kline[]>(), k1h = new Map<string, Kline[]>(), k4h = new Map<string, Kline[]>();
  const since15 = ERA_START - (WARMUP + 60) * TF_MS["15m"];
  const since1h = ERA_START - 600 * TF_MS["1h"];
  const since4h = ERA_START - 300 * TF_MS["4h"];
  for (const p of [...DATA_PAIRS, "BTC"]) {
    try { const b = toK(await getCachedKlines(p, "15m", { startMs: since15, endMs: ERA_END })); if (b.length >= WARMUP + 10) k15.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "1h", { startMs: since1h, endMs: ERA_END })); if (b.length >= 200) k1h.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "4h", { startMs: since4h, endMs: ERA_END })); if (b.length >= 100) k4h.set(p, b); } catch { /* */ }
  }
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
  console.log(`data + advisors in ${((Date.now() - t0) / 1000).toFixed(0)}s`);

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

  // per-pair series (once)
  interface PC {
    kl: Kline[]; days: Map<number, number[]>; rsi: number[]; k: number[]; d: number[];
    ema50: number[]; ema200: number[]; adx: number[]; bbM: number[]; bbW: number[];
    cci: number[]; mfi: number[]; wr: number[]; roc: number[]; obv: number[];
    tr: number[]; atr: number[]; atrSma: number[]; closes: number[];
  }
  const S = new Map<string, PC>();
  for (const p of DATA_PAIRS) {
    const raw = k15.get(p); if (!raw) continue;
    const from = ERA_START - (WARMUP + 60) * TF_MS["15m"];
    const kl = raw.filter((b) => b.openTime >= from && b.closeTime <= ERA_END);
    if (kl.length < WARMUP + 10) continue;
    const closes = kl.map((k) => k.close);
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
    const kArr = stochK(kl);
    S.set(p, {
      kl, days: dayIndex(kl), rsi: wilderRsi(closes), k: kArr, d: stochD(kArr),
      ema50: emaSeeded(closes, 50), ema200: emaSeeded(closes, 200), adx: adx(kl),
      bbM: bbMid(kl), bbW: bbWidth(kl), cci: cci(kl), mfi: mfi(kl), wr: williamsR(kl),
      roc: roc(closes), obv: obv(kl), tr, atr, atrSma, closes,
    });
  }

  // ── signals for MACD(15,26,11) + features per signal (computed once) ──
  const F = 15, SLW = 26, G = 11;
  const pool: Raw[] = [];
  const rand = mulberry32(0xcf1a2b3d);
  for (const [p, pc] of S) {
    const { kl, days, closes, atr, atrSma, rsi, k, d, ema50, ema200, adx, bbM, bbW, cci, mfi, wr, roc, obv } = pc;
    const hist = (function () {
      const fastArr = emaSeeded(closes, F), slowArr = emaSeeded(closes, SLW);
      const line = fastArr.map((v, i) => v - slowArr[i]);
      const sig = emaSeeded(line.map((v) => (Number.isFinite(v) ? v : 0)), G);
      return line.map((v, i) => v - sig[i]);
    })();
    const emaF = emaSeeded(closes, PROXY_EMA_FAST), emaS2 = emaSeeded(closes, PROXY_EMA_SLOW);
    let busy = -1, flatFrom = -Infinity;
    for (let i = WARMUP; i < kl.length - 1; i++) {
      const t = kl[i].closeTime;
      if (t < ERA_START || t > ERA_END || !universeAt(p, t)) continue;
      const hp = hist[i - 1], hc = hist[i];
      if (!Number.isFinite(hp) || !Number.isFinite(hc)) continue;
      const ef = emaF[i], es = emaS2[i];
      if (!Number.isFinite(ef) || !Number.isFinite(es)) continue;
      let side: Side | null = null;
      if (hp < 0 && hc >= 0 && ef > es) side = "LONG";
      else if (hp > 0 && hc <= 0 && ef < es) side = "SHORT";
      if (!side || !allowed75(p, side, t) || !advisorOk(p, side, t)) continue;
      if (!(Number.isFinite(atr[i]) && Number.isFinite(atrSma[i]) && atr[i] < atrSma[i])) continue;
      const idx = i + 1;
      if (idx >= kl.length - 1 || idx <= busy || t < flatFrom) continue;
      const entry = kl[idx].open;
      const day = Math.floor(t / 86_400_000);
      const place: number[] = [];
      const dpool = days.get(day) ?? [];
      for (let d2 = 0; d2 < PLACEBO_DRAWS; d2++) {
        if (!dpool.length) break;
        const j = dpool[Math.floor(rand() * dpool.length)];
        place.push(ladderFor(kl, j + 1, kl[j + 1].open, side).hit1 >= 0 ? 1 : 0);
      }
      const isL = side === "LONG";
      const dir = (x: number) => (isL ? x : -x);
      pool.push({
        pair: p, idx, side, t, day,
        lad: ladderFor(kl, idx, entry, side),
        incR: exitFor(kl, idx, entry, side, "lock").r,
        placebo: place,
        f: {
          rsi: rsi[i],
          rsiRise: rsi[i] - rsi[Math.max(0, i - 3)],
          k: k[i], kd: k[i] - d[i],
          ema200ok: Number.isFinite(ema200[i]) ? (isL ? closes[i] > ema200[i] : closes[i] < ema200[i]) ? 1 : 0 : 0,
          ema50dist: Number.isFinite(ema50[i]) && atr[i] > 0 ? Math.abs(closes[i] - ema50[i]) / atr[i] : NaN,
          adx: adx[i],
          bbAbove: Number.isFinite(bbM[i]) ? (isL ? closes[i] > bbM[i] : closes[i] < bbM[i]) ? 1 : 0 : 0,
          bbExt: Number.isFinite(bbW[i]) && bbW[i] > 0 ? (isL ? (closes[i] - (bbM[i] + bbW[i] / 2)) : ((bbM[i] - bbW[i] / 2) - closes[i])) : NaN,
          cci: cci[i], mfi: mfi[i], wr: wr[i], roc: roc[i],
          obvSlope: obv[i] - obv[Math.max(0, i - 5)],
          vol: (() => { let s = 0; for (let j = Math.max(1, i - 13); j <= i; j++) s += kl[j].volume; return kl[i].volume / (s / 14); })(),
          dir: dir(1),
        },
      });
      const ex = exitFor(kl, idx, entry, side, "lock");
      busy = ex.exitIdx;
      flatFrom = kl[ex.exitIdx].closeTime + COOLDOWN_MS;
    }
  }
  console.log(`base signal set (15/26/11): ${pool.length} signals\n`);

  const bookOf = (keep: (o: Raw) => boolean, kind: "lock" | "fixed"): BT[] => {
    const byPair = new Map<string, Raw[]>();
    for (const o of pool) { if (!keep(o)) continue; const a = byPair.get(o.pair); if (a) a.push(o); else byPair.set(o.pair, [o]); }
    const out: BT[] = [];
    for (const [p, list] of byPair) {
      list.sort((a, b) => a.idx - b.idx);
      const kl = S.get(p)!.kl;
      let busy = -1, flatFrom = -Infinity;
      for (const o of list) {
        if (o.idx <= busy || o.t < flatFrom) continue;
        const ex = exitFor(kl, o.idx, kl[o.idx].open, o.side, kind);
        out.push({ pair: p, side: o.side, t: o.t, exitTime: kl[ex.exitIdx].closeTime, r: ex.r });
        busy = ex.exitIdx;
        flatFrom = kl[ex.exitIdx].closeTime + COOLDOWN_MS;
      }
    }
    return out;
  };

  const rows: { label: string; f: (o: Raw) => boolean }[] = [
    { label: "BASELINE (no confluence)", f: () => true },
    // RSI
    { label: "RSI(14) >55 / <45", f: (o) => (o.side === "LONG" ? o.f.rsi > 55 : o.f.rsi < 45) },
    { label: "RSI(14) >60 / <40", f: (o) => (o.side === "LONG" ? o.f.rsi > 60 : o.f.rsi < 40) },
    { label: "RSI rising vs 3 bars", f: (o) => (o.side === "LONG" ? o.f.rsiRise > 0 : o.f.rsiRise < 0) },
    // Stoch
    { label: "StochK > D", f: (o) => (o.side === "LONG" ? o.f.kd > 0 : o.f.kd < 0) },
    { label: "StochK in [20,80]", f: (o) => o.f.k >= 20 && o.f.k <= 80 },
    { label: "StochK>D and K<80/>20", f: (o) => (o.side === "LONG" ? o.f.kd > 0 && o.f.k < 80 : o.f.kd < 0 && o.f.k > 20) },
    // EMA regime + distance
    { label: "EMA200 side (15m)", f: (o) => o.f.ema200ok === 1 },
    { label: "EMA50 dist ≤ 0.5 ATR", f: (o) => Number.isFinite(o.f.ema50dist) && o.f.ema50dist <= 0.5 },
    { label: "EMA50 dist ≤ 1.0 ATR", f: (o) => Number.isFinite(o.f.ema50dist) && o.f.ema50dist <= 1.0 },
    // Trend strength
    { label: "ADX ≥ 20", f: (o) => o.f.adx >= 20 },
    { label: "ADX ≥ 25", f: (o) => o.f.adx >= 25 },
    // Bollinger
    { label: "BB mid-band side", f: (o) => o.f.bbAbove === 1 },
    { label: "BB not extended", f: (o) => !Number.isFinite(o.f.bbExt) || o.f.bbExt < 0 },
    // CCI / MFI / WR / ROC / OBV
    { label: "CCI right of 0", f: (o) => (o.side === "LONG" ? o.f.cci > 0 : o.f.cci < 0) },
    { label: "|CCI| ≤ 150", f: (o) => Math.abs(o.f.cci) <= 150 },
    { label: "MFI >50 / <50", f: (o) => (o.side === "LONG" ? o.f.mfi > 50 : o.f.mfi < 50) },
    { label: "MFI in [40,70]", f: (o) => o.f.mfi >= 40 && o.f.mfi <= 70 },
    { label: "%R right of −50", f: (o) => (o.side === "LONG" ? o.f.wr > -50 : o.f.wr < -50) },
    { label: "ROC(10) agrees", f: (o) => (o.side === "LONG" ? o.f.roc > 0 : o.f.roc < 0) },
    { label: "OBV slope agrees (5b)", f: (o) => (o.side === "LONG" ? o.f.obvSlope > 0 : o.f.obvSlope < 0) },
    // volume control (known bad — must reproduce)
    { label: "Vol ≥1.5× MA14 (control)", f: (o) => o.f.vol >= 1.5 },
  ];

  console.log("family/setting               n     FIX net/t   LOCK net/t  maxDD   PF     null diff      t      OOS      IS    verdict");
  const baseFix = stats(bookOf(() => true, "fixed")).netPerT;
  for (const row of rows) {
    const sub = pool.filter(row.f);
    const d = placeboDiff(sub);
    const fx = stats(bookOf(row.f, "fixed"));
    const lk = stats(bookOf(row.f, "lock"));
    const fxTr = bookOf(row.f, "fixed");
    const oosM = fxTr.length ? fxTr.filter((t) => t.t < IS_START).reduce((a, t) => a + t.r, 0) / Math.max(1, fxTr.filter((t) => t.t < IS_START).length) : NaN;
    const isM = fxTr.length ? fxTr.filter((t) => t.t >= IS_START).reduce((a, t) => a + t.r, 0) / Math.max(1, fxTr.filter((t) => t.t >= IS_START).length) : NaN;
    const promo = d.diff > 0 && d.t >= 2 && fx.netPerT > baseFix && Math.min(oosM, isM) >= -0.005;
    console.log(
      `${row.label.padEnd(28)}${String(fx.n).padStart(5)}   ${r3(fx.netPerT).padStart(8)}   ${r3(lk.netPerT).padStart(8)}  ${fx.maxDD.toFixed(0).padStart(4)}R  ${Number.isFinite(fx.pf) ? fx.pf.toFixed(3) : " —"}  ` +
      `${sgn(d.diff)} ±${(d.se * 100).toFixed(1)}`.padEnd(15) +
      `${d.t.toFixed(2).padStart(7)}  ${r3(oosM).padStart(7)} ${r3(isM).padStart(7)}  ${promo ? "PROMOTES" : "no"}`,
    );
  }
  // identity check on a partition
  const part = (f: (o: Raw) => boolean) => {
    const k = pool.filter(f), r = pool.filter((o) => !f(o));
    return (k.length * placeboDiff(k).diff + r.length * placeboDiff(r).diff) / (k.length + r.length);
  };
  console.log(`\nidentity ADX20 kept+vetoed → ${sgn(part((o) => o.f.adx >= 20))} (must equal baseline)`);
  console.log(`\nelapsed ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

main().catch((e) => { console.error(e); process.exit(1); });
