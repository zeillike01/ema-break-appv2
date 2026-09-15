/**
 * CATCH-THE-RUNNERS LAB — the deep limit misses 69% of signals (the ones that
 * run away immediately; they averaged +0.345R/t at market). Three mechanisms
 * to catch them, each stated before measurement: (2026-09-13)
 *
 *   A  CHASE: rest the −0.7R limit for `chaseBars`; if unfilled, enter at
 *      market at that bar's open (taker). Fresh bracket from actual fill.
 *   B  EITHER/OR: arm a limit at −0.7R AND a stop-market at +0.5R above the
 *      signal close. First touch fills; the other cancels. Whichever fills,
 *      fresh bracket from the fill. Conservative same-bar rule: if a bar
 *      touches BOTH levels, assume the LIMIT filled (pessimistic — it's the
 *      adverse-selection arm, and for a long the lower price fills first on
 *      a down-open bar; ambiguity noted in the header).
 *   C  SPLIT: 50% of the risk at market on close, 50% on the −0.7R limit;
 *      book R = 0.5·market + 0.5·limit (or market-only if unfilled).
 *
 * Baselines for the same signal set: market book (parity 1,694t/+11.361R
 * LOCK anchor) and pure limit exp8 (529t/+0.030/t). Costs: maker vs taker
 * entries from costs.ts, exactly as before. Day-cluster error bars on every
 * arm; promotion bar = beat BOTH baselines per trade with OOS and IS ≥ 0.
 *
 * Usage: bun run src/lib/run-catch-runners-lab.ts
 */

import type { Kline } from "./types";
import { getCachedKlines } from "./kline-cache";
import { evaluateAdvisor, advisorVetoForMode, type StoredAdvisorMetrics } from "./htf-advisor";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import { emaSeeded, macdHistogram, PROXY_WARMUP_BARS, proxySignalAt, PROXY_EMA_FAST, PROXY_EMA_SLOW } from "./proxy-signal";
import { COSTS, BARS_PER_8H } from "./costs";

const SL_PCT = 0.015, MAX_HOLD = 150, WARMUP = PROXY_WARMUP_BARS, ADV_WINDOW = 400;
const COOLDOWN_MS = 60 * 60_000;
const TAKER_ENTRY_R = (COSTS.takerFeePct + COSTS.entrySlipPct) / 100 / SL_PCT;
const MAKER_ENTRY_R = COSTS.makerFeePct / 100 / SL_PCT;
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

/** Fresh 2R bracket from an arbitrary fill, walked to completion. Stop wins ties. */
function bracketFrom(kl: Kline[], fillIdx: number, fill: number, side: Side, iSig: number) {
  const isLong = side === "LONG";
  const f = fill * SL_PCT;
  const stop = isLong ? fill - f : fill + f;
  const tp = isLong ? fill + 2 * f : fill - 2 * f;
  for (let j = fillIdx; j <= Math.min(kl.length - 1, iSig + MAX_HOLD); j++) {
    const b = kl[j];
    const fund = (j - iSig + 1) * FUNDING_PER_BAR_R;
    if (isLong ? b.low <= stop : b.high >= stop) return { r: -1 - (STOP_COST_R + fund), exitIdx: j, why: "SL" };
    if (isLong ? b.high >= tp : b.low <= tp) return { r: 2 - (TARGET_COST_R + fund), exitIdx: j, why: "TP" };
  }
  const j = Math.min(kl.length - 1, iSig + MAX_HOLD);
  const runR = ((isLong ? kl[j].close - fill : fill - kl[j].close) / fill) / SL_PCT;
  return { r: runR - (STOP_COST_R + (j - iSig + 1) * FUNDING_PER_BAR_R), exitIdx: j, why: "TIME" };
}

/** A: chase — limit for chaseBars, then market at that bar's open. */
function chaseTrade(kl: Kline[], iSig: number, side: Side, depthR: number, chaseBars: number) {
  const isLong = side === "LONG";
  const sigClose = kl[iSig].close;
  const sl15 = sigClose * SL_PCT;
  const limit = isLong ? sigClose - depthR * sl15 : sigClose + depthR * sl15;
  const cap = Math.min(kl.length - 1, iSig + chaseBars);
  for (let i = iSig + 1; i <= cap; i++) {
    const b = kl[i];
    if (isLong ? b.low <= limit : b.high >= limit) {
      const sameBarKill = isLong ? b.low <= limit * (1 - SL_PCT) : b.high >= limit * (1 + SL_PCT);
      if (sameBarKill) return { r: -1 - MAKER_ENTRY_R - STOP_COST_R - (i - iSig + 1) * FUNDING_PER_BAR_R, exitIdx: i, why: "SL", mode: "limit" };
      return bracketFrom(kl, i, limit, side, iSig);
    }
  }
  // chase: market at the bar after expiry
  const mIdx = cap + 1;
  if (mIdx >= kl.length - 1) return null;
  const fill = kl[mIdx].open;
  const ex = bracketFrom(kl, mIdx, fill, side, iSig);
  return { ...ex, mode: "chase" };
}

/** B: either/or — limit at −depthR, stop-market at +upR; first touch wins. */
function eitherOrTrade(kl: Kline[], iSig: number, side: Side, depthR: number, upR: number, expiryBars: number) {
  const isLong = side === "LONG";
  const sigClose = kl[iSig].close;
  const sl15 = sigClose * SL_PCT;
  const limit = isLong ? sigClose - depthR * sl15 : sigClose + depthR * sl15;
  const stopEntry = isLong ? sigClose + upR * sl15 : sigClose - upR * sl15;
  const cap = Math.min(kl.length - 1, iSig + expiryBars);
  for (let i = iSig + 1; i <= cap; i++) {
    const b = kl[i];
    const canLimit = isLong ? b.low <= limit : b.high >= limit;
    const canStop = isLong ? b.high >= stopEntry : b.low <= stopEntry;
    if (canLimit) {
      // ambiguity: if both touched in the same bar, pessimistically take the limit
      const sameBarKill = isLong ? b.low <= limit * (1 - SL_PCT) : b.high >= limit * (1 + SL_PCT);
      if (sameBarKill) return { r: -1 - MAKER_ENTRY_R - STOP_COST_R - (i - iSig + 1) * FUNDING_PER_BAR_R, exitIdx: i, why: "SL", mode: "limit" };
      const ex = bracketFrom(kl, i, limit, side, iSig);
      return { ...ex, mode: "limit" };
    }
    if (canStop) {
      const ex = bracketFrom(kl, i, stopEntry, side, iSig);
      return { ...ex, mode: "stop" };
    }
  }
  return null; // neither touched: missed (same as pure limit)
}

/** C: split — 0.5 market + 0.5 limit; limit leg ignored if unfilled. */
function splitTrade(kl: Kline[], iSig: number, side: Side, depthR: number, expiryBars: number) {
  const isLong = side === "LONG";
  const start = iSig + 1;
  const entry = kl[start].open;
  const slDist = entry * SL_PCT;
  const stop = isLong ? entry - slDist : entry + slDist;
  const tp = isLong ? entry + 2.0 * slDist : entry - 2.0 * slDist;
  let mkt = 0;
  for (let i = start; i < Math.min(kl.length, start + MAX_HOLD); i++) {
    const b = kl[i];
    const fund = (i - start + 1) * FUNDING_PER_BAR_R;
    if (isLong ? b.low <= stop : b.high >= stop) { mkt = -1 - (TAKER_ENTRY_R + STOP_COST_R + fund); break; }
    if (isLong ? b.high >= tp : b.low <= tp) { mkt = 2 - (TAKER_ENTRY_R + TARGET_COST_R + fund); break; }
    if (i === Math.min(kl.length, start + MAX_HOLD) - 1) {
      const runR = ((isLong ? b.close - entry : entry - b.close) / entry) / SL_PCT;
      mkt = runR - (TAKER_ENTRY_R + STOP_COST_R + fund);
    }
  }
  const sigClose = kl[iSig].close;
  const sl15 = sigClose * SL_PCT;
  const limit = isLong ? sigClose - depthR * sl15 : sigClose + depthR * sl15;
  const cap = Math.min(kl.length - 1, iSig + expiryBars);
  let lim: number | null = null;
  for (let i = iSig + 1; i <= cap && lim === null; i++) {
    const b = kl[i];
    if (isLong ? b.low <= limit : b.high >= limit) {
      const sameBarKill = isLong ? b.low <= limit * (1 - SL_PCT) : b.high >= limit * (1 + SL_PCT);
      lim = sameBarKill
        ? -1 - MAKER_ENTRY_R - STOP_COST_R - (i - iSig + 1) * FUNDING_PER_BAR_R
        : bracketFrom(kl, i, limit, side, iSig).r;
    }
  }
  const a = lim === null ? mkt : lim;
  return { r: 0.5 * mkt + 0.5 * a, why: lim === null ? "MKT+miss" : "MKT+LMT" };
}

interface BookTrade { pair: string; side: Side; t: number; exitTime: number; r: number; why: string }
function stats(ts: BookTrade[]) {
  const n = ts.length || 1;
  const net = ts.reduce((a, t) => a + t.r, 0);
  const chrono = [...ts].sort((a, b) => a.exitTime - b.exitTime);
  let c = 0, pk = 0, dd = 0;
  for (const t of chrono) { c += t.r; if (c > pk) pk = c; if (pk - c > dd) dd = pk - c; }
  const gp = ts.filter((t) => t.r > 0).reduce((a, t) => a + t.r, 0);
  const gl = Math.abs(ts.filter((t) => t.r <= 0).reduce((a, t) => a + t.r, 0));
  return { n: ts.length, wr: (100 * ts.filter((t) => t.r > 0).length) / n, net, netPerT: net / n, maxDD: dd, pf: gp / (gl || 1) };
}
function clusterT(ts: BookTrade[]) {
  const byDay = new Map<number, number[]>();
  for (const t of ts) { const d = Math.floor(t.t / 86_400_000); const a = byDay.get(d); if (a) a.push(t.r); else byDay.set(d, [t.r]); }
  const mean = ts.reduce((a, t) => a + t.r, 0) / (ts.length || 1);
  let acc = 0;
  for (const arr of byDay.values()) { const m = arr.reduce((x, y) => x + y, 0) / arr.length; acc += (arr.length * (m - mean)) ** 2; }
  const se = Math.sqrt(acc) / (ts.length || 1);
  return { mean, se, t: se > 0 ? mean / se : 0 };
}

async function main(): Promise<void> {
  const t0 = Date.now();
  console.log("════════ CATCH-THE-RUNNERS LAB — capture the 69% the limit misses ════════");

  const k15 = new Map<string, Kline[]>(), k1h = new Map<string, Kline[]>(), k4h = new Map<string, Kline[]>();
  const since15 = ERA_START - (WARMUP + 60) * TF_MS["15m"];
  const since1h = ERA_START - 600 * TF_MS["1h"];
  const since4h = ERA_START - 300 * TF_MS["4h"];
  for (const p of [...DATA_PAIRS, "BTC"]) {
    try { const b = toK(await getCachedKlines(p, "15m", { startMs: since15, endMs: ERA_END })); if (b.length >= WARMUP + 10) k15.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "1h", { startMs: since1h, endMs: ERA_END })); if (b.length >= 200) k1h.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "4h", { startMs: since4h, endMs: ERA_END })); if (b.length >= 100) k4h.set(p, b); } catch { /* */ }
  }
  console.log(`loaded in ${((Date.now() - t0) / 1000).toFixed(0)}s`);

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

  interface PairCtx { kl: Kline[]; hist: number[]; emaF: number[]; emaS: number[]; closes: number[]; tr: number[]; atr: number[]; atrSma: number[] }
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
    ctx.set(p, { kl, hist: macdHistogram(closes), emaF: emaSeeded(closes, PROXY_EMA_FAST), emaS: emaSeeded(closes, PROXY_EMA_SLOW), closes, tr, atr, atrSma });
  }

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
      if (!(Number.isFinite(atr[i]) && Number.isFinite(atrSma[i]) && atr[i] < atrSma[i])) continue;
      const idx = i + 1;
      if (idx >= kl.length - 1 || idx <= busy || t < flatFrom) continue;
      sigs.push({ pair: p, idx: i, side: s.side, t });
      // sequencing anchor: LOCK market exit
      const isLong = s.side === "LONG";
      const entry = kl[idx].open;
      const slDist = entry * SL_PCT;
      const stop = isLong ? entry - slDist : entry + slDist;
      const touch = isLong ? entry + slDist : entry - slDist;
      const tp = isLong ? entry + 2 * slDist : entry - 2 * slDist;
      const lock = isLong ? entry + 0.8 * slDist : entry - 0.8 * slDist;
      let armed = false, exIdx = idx;
      for (let j = idx; j < Math.min(kl.length, idx + MAX_HOLD); j++) {
        const b = kl[j];
        const level = armed ? lock : stop;
        if (isLong ? b.low <= level : b.high >= level) { exIdx = j; break; }
        if (!armed && (isLong ? b.high >= touch : b.low <= touch)) armed = true;
        if (isLong ? b.high >= tp : b.low <= tp) { exIdx = j; break; }
        exIdx = j;
      }
      busy = exIdx;
      flatFrom = kl[exIdx].closeTime + COOLDOWN_MS;
    }
  }
  console.log(`signals: ${sigs.length} (parity 1694)\n`);

  const build = (f: (s: Sig, kl: Kline[]) => { r: number; exitIdx?: number } | null): BookTrade[] => {
    const out: BookTrade[] = [];
    for (const s of sigs) {
      const kl = ctx.get(s.pair)!.kl;
      const ex = f(s, kl);
      if (!ex) continue;
      out.push({ pair: s.pair, side: s.side, t: s.t, exitTime: kl[ex.exitIdx ?? s.idx].closeTime, r: ex.r, why: "" });
    }
    return out;
  };

  // baselines
  const marketBook = build((s, kl) => {
    const isLong = s.side === "LONG";
    const start = s.idx + 1;
    const entry = kl[start].open;
    const slDist = entry * SL_PCT;
    const stop = isLong ? entry - slDist : entry + slDist;
    const touch = isLong ? entry + slDist : entry - slDist;
    const tp = isLong ? entry + 2 * slDist : entry - 2 * slDist;
    const lock = isLong ? entry + 0.8 * slDist : entry - 0.8 * slDist;
    let armed = false;
    for (let i = start; i < Math.min(kl.length, start + MAX_HOLD); i++) {
      const b = kl[i];
      const fund = (i - start + 1) * FUNDING_PER_BAR_R;
      const level = armed ? lock : stop;
      if (isLong ? b.low <= level : b.high >= level) return { r: (armed ? 0.8 : -1) - (TAKER_ENTRY_R + STOP_COST_R + fund), exitIdx: i };
      if (!armed && (isLong ? b.high >= touch : b.low <= touch)) armed = true;
      if (isLong ? b.high >= tp : b.low <= tp) return { r: 2 - (TAKER_ENTRY_R + TARGET_COST_R + fund), exitIdx: i };
    }
    const j = Math.min(kl.length, start + MAX_HOLD) - 1;
    const runR = ((isLong ? kl[j].close - entry : entry - kl[j].close) / entry) / SL_PCT;
    let a2 = armed;
    if (!a2) for (let i = start; i <= j; i++) { const b = kl[i]; if (isLong ? b.high >= touch : b.low <= touch) { a2 = true; break; } }
    return { r: (a2 ? Math.max(0.8, runR) : runR) - (TAKER_ENTRY_R + STOP_COST_R + (j - start + 1) * FUNDING_PER_BAR_R), exitIdx: j };
  });
  const limitBook = build((s, kl) => {
    const isLong = s.side === "LONG";
    const sigClose = kl[s.idx].close;
    const sl15 = sigClose * SL_PCT;
    const limit = isLong ? sigClose - 0.7 * sl15 : sigClose + 0.7 * sl15;
    const cap = Math.min(kl.length - 1, s.idx + 8);
    for (let i = s.idx + 1; i <= cap; i++) {
      const b = kl[i];
      if (isLong ? b.low <= limit : b.high >= limit) {
        const sameBarKill = isLong ? b.low <= limit * (1 - SL_PCT) : b.high >= limit * (1 + SL_PCT);
        if (sameBarKill) return { r: -1 - MAKER_ENTRY_R - STOP_COST_R - (i - s.idx + 1) * FUNDING_PER_BAR_R, exitIdx: i };
        return bracketFrom(kl, i, limit, s.side, s.idx);
      }
    }
    return null;
  });

  const show = (label: string, ts: BookTrade[]) => {
    const s = stats(ts);
    const c = clusterT(ts);
    const mp = (a: BookTrade[]) => (a.length ? a.reduce((x, t) => x + t.r, 0) / a.length : NaN);
    console.log(
      `${label.padEnd(26)} ${String(s.n).padStart(5)}t  wr ${s.wr.toFixed(0).padStart(3)}%  ${r3(s.net).padStart(8)}R  net/t ${r3(s.netPerT).padStart(8)}  maxDD ${s.maxDD.toFixed(0).padStart(4)}R  PF ${Number.isFinite(s.pf) ? s.pf.toFixed(3) : " —"}  OOS ${r3(mp(ts.filter((t) => t.t < IS_START)))}  IS ${r3(mp(ts.filter((t) => t.t >= IS_START)))}  t ${c.t.toFixed(2)}`,
    );
  };

  show("market (baseline)", marketBook);
  show("pure limit −0.7R exp8", limitBook);
  console.log("");
  for (const chase of [4, 8] as const) {
    show(`A chase after ${chase * 15}m`, build((s, kl) => chaseTrade(kl, s.idx, s.side, 0.7, chase)));
  }
  for (const up of [0.5, 1.0] as const) {
    show(`B either/or +${up}R stop`, build((s, kl) => eitherOrTrade(kl, s.idx, s.side, 0.7, up, 8)));
  }
  show("C split 50/50", build((s, kl) => splitTrade(kl, s.idx, s.side, 0.7, 8)));

  console.log(`\nelapsed ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

main().catch((e) => { console.error(e); process.exit(1); });
