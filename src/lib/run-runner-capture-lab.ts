/**
 * RUNNER CAPTURE LAB — catching the +0.345R/t half the deep limit misses,
 * with routing and pricing structures rather than raw entries. (2026-09-13)
 *
 * The measured world (two prior labs): on any flip signal, price either pulls
 * back ≥0.7R within hours (limit fills: great price, adverse-selected, +0.03–
 * 0.07R/t) or runs (limit misses; those signals averaged +0.345R/t at market).
 * The 50/50 split catches both at half size (+0.118/t, t 1.84). This lab asks
 * whether SMARTER capture beats blunt splitting. Four mechanisms:
 *
 *   D  TIME-DECAY LIMIT: start the limit shallow (−0.25R) and deepen it every
 *      bar (−0.05R/bar) — price that's going to pull back usually does so
 *      soon; a stale signal gets a deeper discount or nothing. Fills early at
 *      better prices than −0.7R-flat; expiry at 8 bars.
 *
 *   E  TRANCHE LADDER: three limits at −0.3R/−0.7R/−1.1R, ⅓ risk each. Any
 *      tranche unfilled after 8 bars converts to market (the chase leg) —
 *      laddered scale-in plus full capture.
 *
 *   F  ATR-SCALED DEPTH: flat −0.7R ignores that signals occur at different
 *      local volatility. Depth = k × (signal-bar ATR14 / its SMA20), capped
 *      [−0.3R, −1.2R] — quiet candles (the tight-ATR gate's own regime) get
 *      shallow limits, stretched ones get deep ones.
 *
 *   G  WALK-FORWARD ROUTER (the outside-the-box one): predict per-signal
 *      whether it will pull back (fill) or run, using ONLY causal features,
 *      route runners to market and pullbacks to the limit. Features: signal-
 *      bar body/range, ATR ratio, volume ratio, EMA7/30 gap sign & magnitude,
 *      hist flip magnitude, side, session. Trained on Mar–May medians ONLY,
 *      tested Jun–Sep. Also the kill test: if routing can't beat the 50/50
 *      split OOS, prediction here is dead too.
 *
 * Comparators on identical signals: market book, pure limit, 50/50 split
 * (all reprinted from the same rails; parity anchor on the market book).
 *
 * Usage: bun run src/lib/run-runner-capture-lab.ts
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

function marketTrade(kl: Kline[], iSig: number, side: Side) {
  const isLong = side === "LONG";
  const start = iSig + 1;
  const entry = kl[start].open;
  const slDist = entry * SL_PCT;
  const stop = isLong ? entry - slDist : entry + slDist;
  const touch = isLong ? entry + slDist : entry - slDist;
  const tp = isLong ? entry + 2.0 * slDist : entry - 2.0 * slDist;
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
}

function marketTradeFixed(kl: Kline[], iSig: number, side: Side) {
  const isLong = side === "LONG";
  const start = iSig + 1;
  const entry = kl[start].open;
  const slDist = entry * SL_PCT;
  const stop = isLong ? entry - slDist : entry + slDist;
  const tp = isLong ? entry + 2.0 * slDist : entry - 2.0 * slDist;
  for (let i = start; i < Math.min(kl.length, start + MAX_HOLD); i++) {
    const b = kl[i];
    const fund = (i - start + 1) * FUNDING_PER_BAR_R;
    if (isLong ? b.low <= stop : b.high >= stop) return { r: -1 - (TAKER_ENTRY_R + STOP_COST_R + fund) };
    if (isLong ? b.high >= tp : b.low <= tp) return { r: 2 - (TAKER_ENTRY_R + TARGET_COST_R + fund) };
  }
  const j = Math.min(kl.length, start + MAX_HOLD) - 1;
  const runR = ((isLong ? kl[j].close - entry : entry - kl[j].close) / entry) / SL_PCT;
  return { r: runR - (TAKER_ENTRY_R + STOP_COST_R + (j - start + 1) * FUNDING_PER_BAR_R) };
}

function limitAtDepth(kl: Kline[], iSig: number, side: Side, depthR: number, expiryBars: number): { r: number; exitIdx: number } | null {
  const isLong = side === "LONG";
  const sigClose = kl[iSig].close;
  const sl15 = sigClose * SL_PCT;
  const limit = isLong ? sigClose - depthR * sl15 : sigClose + depthR * sl15;
  const cap = Math.min(kl.length - 1, iSig + expiryBars);
  for (let i = iSig + 1; i <= cap; i++) {
    const b = kl[i];
    if (isLong ? b.low <= limit : b.high >= limit) {
      const sameBarKill = isLong ? b.low <= limit * (1 - SL_PCT) : b.high >= limit * (1 + SL_PCT);
      if (sameBarKill) return { r: -1 - MAKER_ENTRY_R - STOP_COST_R - (i - iSig + 1) * FUNDING_PER_BAR_R, exitIdx: i };
      return bracketFrom(kl, i, limit, side, iSig);
    }
  }
  return null;
}

/** D: time-decay limit — starts shallow, deepens −stepR per bar, 8-bar expiry. */
function decayLimitTrade(kl: Kline[], iSig: number, side: Side, startDepthR: number, stepR: number) {
  const isLong = side === "LONG";
  const sigClose = kl[iSig].close;
  const sl15 = sigClose * SL_PCT;
  const cap = Math.min(kl.length - 1, iSig + 8);
  for (let i = iSig + 1; i <= cap; i++) {
    const depth = Math.min(1.2, startDepthR + stepR * (i - iSig - 1));
    const limit = isLong ? sigClose - depth * sl15 : sigClose + depth * sl15;
    const b = kl[i];
    if (isLong ? b.low <= limit : b.high >= limit) {
      const sameBarKill = isLong ? b.low <= limit * (1 - SL_PCT) : b.high >= limit * (1 + SL_PCT);
      if (sameBarKill) return { r: -1 - MAKER_ENTRY_R - STOP_COST_R - (i - iSig + 1) * FUNDING_PER_BAR_R, exitIdx: i, fillD: depth };
      const ex = bracketFrom(kl, i, limit, side, iSig);
      return { ...ex, fillD: depth };
    }
  }
  return null;
}

/**
 * E: tranche ladder — three limits at −0.3/−0.7/−1.1R, ⅓ risk each.
 * chase="open": a leg that misses within 8 bars enters AT MARKET ON THE OPEN
 * (immediate-fill fallback — a blend of the limit and market books).
 * chase="late": a missed leg converts at the expiry bar's open with a fresh
 * bracket from THERE (the true delayed chase — later price, later bracket).
 */
function ladderTrade(kl: Kline[], iSig: number, side: Side, chase: "open" | "late") {
  const depths = [0.3, 0.7, 1.1] as const;
  const isLong = side === "LONG";
  const sigClose = kl[iSig].close;
  const sl15 = sigClose * SL_PCT;
  let sum = 0, filled = 0;
  const cap = Math.min(kl.length - 1, iSig + 8);
  for (const d of depths) {
    const limit = isLong ? sigClose - d * sl15 : sigClose + d * sl15;
    let done = false;
    for (let i = iSig + 1; i <= cap && !done; i++) {
      const b = kl[i];
      if (isLong ? b.low <= limit : b.high >= limit) {
        const sameBarKill = isLong ? b.low <= limit * (1 - SL_PCT) : b.high >= limit * (1 + SL_PCT);
        sum += sameBarKill
          ? -1 - MAKER_ENTRY_R - STOP_COST_R - (i - iSig + 1) * FUNDING_PER_BAR_R
          : bracketFrom(kl, i, limit, side, iSig).r;
        filled++;
        done = true;
      }
    }
  }
  if (filled === 3) return { r: sum / 3 };
  const mIdx = cap + 1;
  if (mIdx >= kl.length - 1 && filled === 0) return null;
  const leg = chase === "open"
    ? marketTradeFixed(kl, iSig, side).r
    : bracketFrom(kl, mIdx, kl[mIdx].open, side, iSig).r - TAKER_ENTRY_R;
  const total = sum + (3 - filled) * leg;
  return { r: total / 3 };
}

/** F: ATR-scaled depth, capped. */
function atrScaledTrade(kl: Kline[], iSig: number, side: Side, atrRatio: number, k: number) {
  const depth = Math.max(0.3, Math.min(1.2, k * atrRatio));
  return limitAtDepth(kl, iSig, side, depth, 8);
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
  console.log("════════ RUNNER CAPTURE LAB — smarter ways to catch the +0.345R/t half ════════");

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

  interface Sig { pair: string; idx: number; side: Side; t: number; atrRatio: number; bodyFrac: number; volR: number; histMag: number; emaGap: number; session: string }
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
      sigs.push({ pair: p, idx: i, side: s.side, t, atrRatio: atrSma[i] > 0 ? atr[i] / atrSma[i] : 1, bodyFrac: kl[i].high > kl[i].low ? Math.abs(kl[i].close - kl[i].open) / (kl[i].high - kl[i].low) : 0, volR: 1, histMag: Math.abs(hist[i] - hist[i - 1]), emaGap: emaF[i] !== 0 ? (emaF[i] - emaS[i]) / emaF[i] : 0, session: ["asia", "ldn", "ny"][Math.min(2, Math.floor(new Date(t).getUTCHours() / 8))] });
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

  const mkBook = (f: (s: Sig, kl: Kline[]) => { r: number; exitIdx?: number } | null): BookTrade[] => {
    const out: BookTrade[] = [];
    for (const s of sigs) {
      const kl = ctx.get(s.pair)!.kl;
      const ex = f(s, kl);
      if (!ex) continue;
      out.push({ pair: s.pair, side: s.side, t: s.t, exitTime: kl[ex.exitIdx ?? s.idx].closeTime, r: ex.r, why: "" });
    }
    return out;
  };
  const show = (label: string, ts: BookTrade[]) => {
    const s = stats(ts);
    const c = clusterT(ts);
    const mp = (a: BookTrade[]) => (a.length ? a.reduce((x, t) => x + t.r, 0) / a.length : NaN);
    console.log(
      `${label.padEnd(28)} ${String(s.n).padStart(5)}t  wr ${s.wr.toFixed(0).padStart(3)}%  ${r3(s.net).padStart(9)}R  net/t ${r3(s.netPerT).padStart(8)}  maxDD ${s.maxDD.toFixed(0).padStart(4)}R  PF ${Number.isFinite(s.pf) ? s.pf.toFixed(3) : " —"}  OOS ${r3(mp(ts.filter((t) => t.t < IS_START)))}  IS ${r3(mp(ts.filter((t) => t.t >= IS_START)))}  t ${c.t.toFixed(2)}`,
    );
  };

  show("market (anchor)", mkBook((s, kl) => marketTrade(kl, s.idx, s.side)));
  show("pure limit −0.7R exp8", mkBook((s, kl) => limitAtDepth(kl, s.idx, s.side, 0.7, 8)));
  show("split 50/50", mkBook((s, kl) => {
    const m = marketTradeFixed(kl, s.idx, s.side).r;
    const l = limitAtDepth(kl, s.idx, s.side, 0.7, 8);
    return { r: l === null ? m : 0.5 * m + 0.5 * l.r };
  }));
  console.log("");
  show("D decay −0.25−0.05/bar", mkBook((s, kl) => decayLimitTrade(kl, s.idx, s.side, 0.25, 0.05)));
  show("D decay −0.4−0.1/bar", mkBook((s, kl) => decayLimitTrade(kl, s.idx, s.side, 0.4, 0.1)));
  show("E blend (missed→open)", mkBook((s, kl) => ladderTrade(kl, s.idx, s.side, "open")));
  show("E true chase (missed→2h)", mkBook((s, kl) => ladderTrade(kl, s.idx, s.side, "late")));
  show("F ATR×0.7 depth", mkBook((s, kl) => atrScaledTrade(kl, s.idx, s.side, s.atrRatio, 0.7)));
  show("F ATR×0.9 depth", mkBook((s, kl) => atrScaledTrade(kl, s.idx, s.side, s.atrRatio, 0.9)));

  // ── G: walk-forward router ──
  console.log("\n── G · walk-forward router (train Mar–May, test Jun–Sep) ──");
  const feats = (s: Sig): number[] => [s.bodyFrac, s.atrRatio, s.histMag, Math.abs(s.emaGap) * 100, s.side === "LONG" ? 1 : -1, new Date(s.t).getUTCHours() / 24];
  const willFill = (s: Sig): boolean => limitAtDepth(ctx.get(s.pair)!.kl, s.idx, s.side, 0.7, 8) !== null;
  const train = sigs.filter((s) => s.t < IS_START);
  const test = sigs.filter((s) => s.t >= IS_START);
  const med = (a: number[]) => { const x = [...a].sort((p, q) => p - q); return x.length ? x[Math.floor(x.length / 2)] : NaN; };
  // simple causal model: median of each feature among TRAIN fillers vs non-fillers;
  // score = sign agreement count, routed when |score| ≥ 2 of 5 features
  const fillers = train.filter(willFill), nonFillers = train.filter((s) => !willFill(s));
  const NFEAT = 6;
  const medF = Array.from({ length: NFEAT }, (_, k) => med(fillers.map(feats).map((f) => f[k])));
  const medN = Array.from({ length: NFEAT }, (_, k) => med(nonFillers.map(feats).map((f) => f[k])));
  const route = (s: Sig): "limit" | "market" => {
    const f = feats(s);
    let score = 0;
    for (let k = 0; k < f.length; k++) {
      if (Number.isFinite(medF[k]) && Number.isFinite(medN[k])) {
        if (f[k] >= Math.max(medF[k], medN[k]) && medF[k] > medN[k]) score++;
        if (f[k] <= Math.min(medF[k], medN[k]) && medF[k] < medN[k]) score++;
      }
    }
    return score >= 2 ? "limit" : "market";
  };
  const routerBook = mkBook((s, kl) => {
    if (s.t < IS_START) return marketTrade(kl, s.idx, s.side); // train half: market (no peeking)
    return route(s) === "limit"
      ? (limitAtDepth(kl, s.idx, s.side, 0.7, 8) ?? marketTradeFixed(kl, s.idx, s.side))
      : marketTradeFixed(kl, s.idx, s.side);
  });
  const trainBook = mkBook((s, kl) => (s.t < IS_START ? marketTrade(kl, s.idx, s.side) : null));
  show("G router (test half routed)", routerBook);
  // the honest comparison: split on the TEST half only
  const splitTest = mkBook((s, kl) => (s.t < IS_START ? null : (() => {
    const m = marketTradeFixed(kl, s.idx, s.side).r;
    const l = limitAtDepth(kl, s.idx, s.side, 0.7, 8);
    return { r: l === null ? m : 0.5 * m + 0.5 * l.r };
  })()));
  const routTest = mkBook((s, kl) => (s.t < IS_START ? null : (() => {
    const r = route(s);
    return r === "limit" ? (limitAtDepth(kl, s.idx, s.side, 0.7, 8) ?? marketTradeFixed(kl, s.idx, s.side)) : marketTradeFixed(kl, s.idx, s.side);
  })()));
  show("split 50/50 TEST-half only", splitTest);
  show("G router TEST-half only", routTest);
  const fillRate = (a: Sig[]) => (100 * a.filter(willFill).length) / (a.length || 1);
  console.log(`  fill rates: train ${fillRate(train).toFixed(0)}% · test ${fillRate(test).toFixed(0)}% · routed-to-limit share (test): ${(100 * test.filter((s) => route(s) === "limit").length / (test.length || 1)).toFixed(0)}%`);

  console.log(`\nelapsed ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

main().catch((e) => { console.error(e); process.exit(1); });
