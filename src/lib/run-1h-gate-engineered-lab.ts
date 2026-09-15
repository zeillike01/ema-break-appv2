/**
 * ENGINEERED 1H GATE LAB — the user's 3-rule gate, tested as the HTF filter
 * (SWAP: 4H EMA75 removed). (2026-09-13)
 *
 * The previous lab tested only rule 1 (closed-candle side). This lab
 * implements all three rules exactly as specified:
 *
 *   RULE 1 — CLOSED CANDLE: the gate is evaluated only on closed 1h candles
 *            (no live wicks, no mid-candle mode switches).
 *   RULE 2 — BUFFER ZONE: with EMA50 = X, mode = LONGS_ONLY if C > X·(1+b),
 *            SHORTS_ONLY if C < X·(1−b), else NO_TRADE. Buffers 0.5% and 1%.
 *   RULE 3 — DISPLACEMENT: a candle that would CHANGE the mode must be
 *            strong — body ≥ 30% of range AND volume ≥ 1h VolMA14 — else the
 *            gate change is VETOED and the bot stays in the previous mode.
 *            Applied symmetrically (a weak cross-down cannot flip a long
 *            gate either). This makes the gate a STATE MACHINE: it changes
 *            only on qualified crossing candles.
 *
 * Arms (all swap out the 4H EMA75; rest of the shipped stack unchanged):
 *   A0 PLAIN (rule 1 only)      — PARITY ANCHOR: must reproduce the previous
 *                                 lab's P2 exactly (2,271t/−116.761R LOCK ·
 *                                 2,156t/−148.566R FIXED).
 *   A1 + BUFFER 0.5%            (rule 2)
 *   A2 + DISPLACEMENT           (rule 3, body ≥ 0.3, vol ≥ VolMA14)
 *   A3 FULL 0.5%                (rules 2+3)
 *   A4 FULL 1.0%                (rules 2+3, wider buffer)
 *   A5 FULL 0.5%, body ≥ 0.5    (displacement sensitivity)
 *
 * Every arm gets the same-day same-side placebo null; books run under BOTH
 * exit kinds; diagnostics report state occupancy, mode-switch counts and
 * vetoed crosses (is rule 3 actually doing anything?).
 *
 * Usage: bun run src/lib/run-1h-gate-engineered-lab.ts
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

// ── exits / ladders / stats — identical to the previous labs ──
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

// ── placebo null ──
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

// ── THE ENGINEERED GATE (rules 1+2+3 as a state machine over closed 1h bars) ──
type GateMode = "LONG" | "SHORT" | "NONE";
interface GateOpts { buf: number; bodyMin: number; useDisp: boolean }
interface GateSeries {
  states: GateMode[];
  switches: number;      // accepted mode changes
  vetoed: number;        // changes blocked by the displacement rule
  weakBody: number;      // vetoed specifically by body
  lowVol: number;        // vetoed specifically by volume
}
function buildEngineeredGate(kl1h: Kline[], opts: GateOpts): GateSeries {
  const closes = kl1h.map((k) => k.close);
  const ema = emaSeeded(closes, 50);
  const volMA = new Array<number>(kl1h.length).fill(NaN);
  let acc = 0;
  for (let i = 0; i < kl1h.length; i++) {
    acc += kl1h[i].volume;
    if (i >= 14) acc -= kl1h[i - 14].volume;
    if (i >= 13) volMA[i] = acc / 14;
  }
  const states = new Array<GateMode>(kl1h.length).fill("NONE");
  let cur: GateMode = "NONE";
  let switches = 0, vetoed = 0, weakBody = 0, lowVol = 0;
  for (let i = 0; i < kl1h.length; i++) {
    const X = ema[i], C = closes[i];
    if (Number.isFinite(X)) {
      // RULE 2: raw mode from the buffered bands (buf=0 → pure side, rule 1)
      const raw: GateMode = C > X * (1 + opts.buf) ? "LONG" : C < X * (1 - opts.buf) ? "SHORT" : "NONE";
      if (raw !== cur) {
        // RULE 3: a mode change must be a strong candle, else stay put
        let ok = true;
        if (opts.useDisp) {
          const b = kl1h[i];
          const rng = b.high - b.low;
          const body = rng > 0 ? Math.abs(b.close - b.open) / rng : 0;
          const volOk = Number.isFinite(volMA[i]) && volMA[i] > 0 ? b.volume >= volMA[i] : false;
          const bodyOk = body >= opts.bodyMin;
          ok = bodyOk && volOk;
          if (!ok) {
            vetoed++;
            if (!bodyOk) weakBody++;
            if (!volOk) lowVol++;
          }
        }
        if (ok) { cur = raw; switches++; }
      }
    }
    states[i] = cur;
  }
  return { states, switches, vetoed, weakBody, lowVol };
}
function gateLookup(series: GateSeries, kl1h: Kline[]) {
  const t = kl1h.map((k) => k.closeTime);
  return (tt: number, side: Side): boolean => {
    let lo = 0, hi = t.length - 1, best = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (t[mid] <= tt) { best = mid; lo = mid + 1; } else hi = mid - 1; }
    if (best < 0) return false; // no closed 1h bar yet → fail-closed
    const st = series.states[best];
    return side === "LONG" ? st === "LONG" : st === "SHORT";
  };
}

async function main(): Promise<void> {
  const t0 = Date.now();
  console.log("════════ ENGINEERED 1H GATE LAB — closed candle + buffer + displacement (SWAP: no 4H EMA75) ════════");
  console.log("A0 plain (parity) · A1 buffer0.5 · A2 displacement · A3 full0.5 · A4 full1.0 · A5 body0.5. Same null, both exits.\n");

  // ── data ──
  const k15 = new Map<string, Kline[]>(), k1h = new Map<string, Kline[]>(), k4h = new Map<string, Kline[]>();
  const since15 = ERA_START - (WARMUP + 60) * TF_MS["15m"];
  const since1h = ERA_START - 600 * TF_MS["1h"];
  const since4h = ERA_START - 300 * TF_MS["4h"];
  for (const p of [...DATA_PAIRS, "BTC"]) {
    try { const b = toK(await getCachedKlines(p, "15m", { startMs: since15, endMs: ERA_END })); if (b.length >= WARMUP + 10) k15.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "1h", { startMs: since1h, endMs: ERA_END })); if (b.length >= 200) k1h.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "4h", { startMs: since4h, endMs: ERA_END })); if (b.length >= 100) k4h.set(p, b); } catch { /* */ }
  }
  console.log(`loaded 15m ${k15.size} · 1h ${k1h.size} · 4h ${k4h.size} in ${((Date.now() - t0) / 1000).toFixed(0)}s`);

  // ── advisors (shipped stack, unchanged) ──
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
  const advisorOk = (pair: string, side: Side, t: number): boolean => {
    const th4 = side === "LONG" ? 2 : 1;
    if (advisorVetoForMode(lookups.get(`4h:${pair}`)?.(t), lookups.get(`4h:BTC`)?.(t), side, th4, "both").status === "veto") return false;
    const th1 = side === "LONG" ? 3.5 : 2.5;
    if (advisorVetoForMode(lookups.get(`1h:${pair}`)?.(t), lookups.get(`1h:BTC`)?.(t), side, th1, "btc").status === "veto") return false;
    return true;
  };

  // ── engineered gates per pair ──
  const G = {
    a0: new Map<string, ReturnType<typeof gateLookup>>(),
    a1: new Map<string, ReturnType<typeof gateLookup>>(),
    a2: new Map<string, ReturnType<typeof gateLookup>>(),
    a3: new Map<string, ReturnType<typeof gateLookup>>(),
    a4: new Map<string, ReturnType<typeof gateLookup>>(),
    a5: new Map<string, ReturnType<typeof gateLookup>>(),
  };
  const diag = { switches: 0, vetoed: 0, weakBody: 0, lowVol: 0, pairs: 0 };
  for (const [p, kl] of k1h) {
    if (p === "BTC") continue;
    const s0 = buildEngineeredGate(kl, { buf: 0, bodyMin: 0, useDisp: false });
    const s1 = buildEngineeredGate(kl, { buf: 0.005, bodyMin: 0, useDisp: false });
    const s2 = buildEngineeredGate(kl, { buf: 0, bodyMin: 0.3, useDisp: true });
    const s3 = buildEngineeredGate(kl, { buf: 0.005, bodyMin: 0.3, useDisp: true });
    const s4 = buildEngineeredGate(kl, { buf: 0.01, bodyMin: 0.3, useDisp: true });
    const s5 = buildEngineeredGate(kl, { buf: 0.005, bodyMin: 0.5, useDisp: true });
    G.a0.set(p, gateLookup(s0, kl)); G.a1.set(p, gateLookup(s1, kl));
    G.a2.set(p, gateLookup(s2, kl)); G.a3.set(p, gateLookup(s3, kl));
    G.a4.set(p, gateLookup(s4, kl)); G.a5.set(p, gateLookup(s5, kl));
    diag.switches += s3.switches; diag.vetoed += s3.vetoed; diag.weakBody += s3.weakBody; diag.lowVol += s3.lowVol; diag.pairs++;
  }
  console.log(`gates built · A3 per-pair avg: ${((diag.switches / diag.pairs) | 0)} accepted switches, ${(diag.vetoed / diag.pairs).toFixed(1)} vetoed crosses (body ${(diag.weakBody / diag.pairs).toFixed(1)} / vol ${(diag.lowVol / diag.pairs).toFixed(1)}) over 196d\n`);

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

  // ── pool: flip × advisors × tight-ATR, NO HTF gate, NO sequencing (identical to prior lab → parity) ──
  interface Raw { pair: string; idx: number; side: Side; t: number; lad: { hit1: number }; incR: number; placebo: number[]; day: number }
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
      pool.push({ pair: p, idx, side: s.side, t, lad: ladderFor(kl, idx, entry, s.side), incR: exitFor(kl, idx, entry, s.side, "lock").r, placebo: place, day });
    }
  }
  console.log(`pool (no HTF gate): ${pool.length} signals (parity: 4529)\n`);

  const booksFor = (gate: Map<string, ReturnType<typeof gateLookup>>, kind: "lock" | "fixed"): BookTrade[] => {
    const byPair = new Map<string, Raw[]>();
    for (const g of pool) {
      const gg = gate.get(g.pair);
      if (!gg || !gg(g.t, g.side)) continue;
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

  // ── section 1: arms × exits ──
  console.log("── SECTION 1 · arms × exit kinds ──");
  const arms: { label: string; m: Map<string, ReturnType<typeof gateLookup>> }[] = [
    { label: "A0 PLAIN (rule 1)", m: G.a0 },
    { label: "A1 + buffer 0.5%", m: G.a1 },
    { label: "A2 + displacement", m: G.a2 },
    { label: "A3 FULL 0.5%", m: G.a3 },
    { label: "A4 FULL 1.0%", m: G.a4 },
    { label: "A5 body 0.5", m: G.a5 },
  ];
  for (const kind of ["lock", "fixed"] as const) {
    console.log(`  exit = ${kind.toUpperCase()}`);
    for (const arm of arms) {
      const ts = booksFor(arm.m, kind);
      const s = stats(ts);
      const mp = (a: BookTrade[]) => (a.length ? a.reduce((x, t) => x + t.r, 0) / a.length : NaN);
      console.log(`    ${arm.label.padEnd(18)}${String(s.n).padStart(5)}  ${Number.isFinite(s.wr) ? s.wr.toFixed(0).padStart(3) : "  —"}%  ${r3(s.net).padStart(8)}R  net/t ${r3(s.netPerT).padStart(8)}  maxDD ${s.maxDD.toFixed(0).padStart(4)}R  PF ${Number.isFinite(s.pf) ? s.pf.toFixed(3) : " —"}  OOS ${r3(mp(ts.filter((t) => t.t < IS_START)))}  IS ${r3(mp(ts.filter((t) => t.t >= IS_START)))}`);
    }
  }
  const a0lock = stats(booksFor(G.a0, "lock")), a0fixed = stats(booksFor(G.a0, "fixed"));
  console.log(`  PARITY A0: LOCK ${a0lock.n}t/${r3(a0lock.net)}R (anchor 2271/−116.761) · FIXED ${a0fixed.n}t/${r3(a0fixed.net)}R (anchor 2156/−148.566)`);

  // ── section 2: null rows ──
  console.log("\n── SECTION 2 · null rows (promotion: diff>0, t≥2) ──");
  const nrow = (label: string, m: Map<string, ReturnType<typeof gateLookup>>) => {
    const sub = pool.filter((g) => { const gg = m.get(g.pair); return gg ? gg(g.t, g.side) : false; });
    const d = placeboDiff(sub);
    const mean = sub.length ? sub.reduce((a, o) => a + o.incR, 0) / sub.length : NaN;
    const verdict = d.diff > 0 && d.t >= 2 ? "BEATS RANDOM" : "not better than random";
    console.log(`${label.padEnd(20)}${String(sub.length).padStart(5)}  ${Number.isFinite(d.gatedP) ? d.gatedP.toFixed(0).padStart(5) : "  —"}   ${sgn(d.diff)} ±${(d.se * 100).toFixed(1)}`.padEnd(20 + 6 + 18) + `${d.t.toFixed(2).padStart(7)}   incR ${r3(mean).padStart(7)}   ${verdict}`);
  };
  for (const arm of arms) nrow(arm.label, arm.m);

  // ── section 3: battery on the best-looking arm (filled in from results) ──
  // Pre-wired on A3 (the full rule as specified): error bar, sides, months.
  console.log("\n── SECTION 3 · battery on A3 (FULL 0.5%) FIXED ──");
  const a3fixed = booksFor(G.a3, "fixed");
  const s3c = clusterSe(a3fixed.map((t) => ({ day: Math.floor(t.t / 86_400_000), v: t.r })));
  console.log(`  error bar: net/t ${r3(s3c.mean)} ±${s3c.se.toFixed(3)} (day-cluster) · t vs 0 = ${(s3c.se > 0 ? s3c.mean / s3c.se : 0).toFixed(2)}`);
  for (const side of ["LONG", "SHORT"] as const) {
    const ss = stats(a3fixed.filter((t) => t.side === side));
    console.log(`  ${side.padEnd(6)} ${String(ss.n).padStart(5)}  net/t ${r3(ss.netPerT).padStart(8)}`);
  }
  const byMonth = new Map<string, BookTrade[]>();
  for (const t of a3fixed) { const k = new Date(t.t).toISOString().slice(0, 7); const a = byMonth.get(k); if (a) a.push(t); else byMonth.set(k, [t]); }
  let posM = 0;
  for (const m of [...byMonth.keys()].sort()) {
    const net = byMonth.get(m)!.reduce((a, t) => a + t.r, 0);
    if (net > 0) posM++;
    console.log(`    ${m}  ${String(byMonth.get(m)!.length).padStart(4)}t  ${r3(net).padStart(8)}R`);
  }
  console.log(`  months positive: ${posM}/${byMonth.size}`);

  console.log(`\nelapsed ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

main().catch((e) => { console.error(e); process.exit(1); });
