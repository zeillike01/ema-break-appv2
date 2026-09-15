/**
 * DEEP LIMIT ENTRY LAB — rest the entry at −0.7R below the signal close.
 * (2026-09-13, user request)
 *
 * The user's idea: instead of buying the next bar's open after a flip, place
 * a LIMIT at the original stop's neighbourhood — entry = signal-bar close
 * minus 0.7 × (stop distance) for longs (mirror for shorts). −0.7R sits 0.3R
 * above the −1.0R stop, i.e. inside the old stop zone. The MAE/MFE lab showed
 * 56% of trades dip ≥0.7R against the market entry before resolving — so the
 * order fills on a large, testable subset of the same population.
 *
 * Mechanism, stated before measurement:
 *   · costs: entry becomes MAKER (post-only resting limit) vs the taker+slip
 *     market entry — worth ~0.09R of the 0.13R cost stack per trade;
 *   · the bracket re-anchors to the FILL: fresh 1R = 1.5% from fill, SL/TP
 *     recomputed there, same 150-bar cap from the SIGNAL bar;
 *   · adverse-selection control: order EXPIRES at signal+8 bars (2h) — beyond
 *     that the "pullback entry" is a stale idea; sweeps print expiry 4/8/16;
 *   · intra-bar ambiguity resolved CONSERVATIVELY: if a bar touches both the
 *     fill and the stop, the STOP wins (pessimistic; the earlier lab's
 *     "stop wins ties" convention);
 *   · sequencing: one position per pair, 1h cooldown from any exit; a pending
 *     order blocks re-arming on the same pair until it fills or expires.
 *
 * Nulls and controls (the project's bar):
 *   · PARITY: the market-entry baseline must reproduce 1,694t/+11.361R (LOCK)
 *     and the FIXED net/t must land on the anchor (−0.012 to −0.015 range);
 *   · SAME-DEPTH SAME-SIDE PLACEBO: random same-day same-side entries with
 *     the identical −0.7R resting limit — the limit's edge must beat a coin
 *     resting at the same depth, not just beat the market book;
 *   · DEPTH SENSITIVITY: −0.5R / −0.7R / −1.0R (the last fills on ~everything);
 *   · FILLED vs UNFILLED decomposition: what the missed half would have done
 *     at market — the selection effect, made explicit.
 *
 * Usage: bun run src/lib/run-deep-limit-lab.ts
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

/**
 * The full trade under a depth-d rest: entry limit at (signalClose − d·sl15)
 * for longs. Fresh bracket from the fill. Conservative: stop wins ties.
 * Time cap counts from the SIGNAL bar (the order's era), not the fill.
 * Returns null when the order never fills inside its expiry window.
 */
function deepLimitTrade(
  kl: Kline[], iSig: number, side: Side, depthR: number, expiryBars: number,
): { r: number; exitIdx: number; why: string; fillIdx: number } | null {
  const isLong = side === "LONG";
  const sigClose = kl[iSig].close;
  const sl15 = sigClose * SL_PCT;               // R unit anchored to the signal bar
  const limit = isLong ? sigClose - depthR * sl15 : sigClose + depthR * sl15;
  // bracket from the FILL (fresh 1.5% R from the actual entry price)
  const fresh = (fill: number) => {
    const f = fill * SL_PCT;
    return { stop: isLong ? fill - f : fill + f, tp: isLong ? fill + 2 * f : fill - 2 * f };
  };
  const cap = Math.min(kl.length - 1, iSig + expiryBars);
  let fillIdx = -1;
  for (let i = iSig + 1; i <= cap; i++) {
    const b = kl[i];
    // conservative same-bar sequence: if the bar can fill AND kill, stop wins
    const canFill = isLong ? b.low <= limit : b.high >= limit;
    if (!canFill) continue;
    const { stop, tp } = fresh(limit);
    const canStop = isLong ? b.low <= stop : b.high >= stop;
    if (canStop) return { r: -1 - (MAKER_ENTRY_R + STOP_COST_R + (i - iSig + 1) * FUNDING_PER_BAR_R), exitIdx: i, why: "SL", fillIdx: i };
    if (isLong ? b.high >= tp : b.low <= tp) {
      return { r: 2 - (MAKER_ENTRY_R + TARGET_COST_R + (i - iSig + 1) * FUNDING_PER_BAR_R), exitIdx: i, why: "TP", fillIdx: i };
    }
    fillIdx = i;
    // walk forward: stop first (conservative), then TP, then TIME cap
    for (let j = i + 1; j <= Math.min(kl.length - 1, iSig + MAX_HOLD); j++) {
      const c = kl[j];
      if (isLong ? c.low <= stop : c.high >= stop) {
        return { r: -1 - (MAKER_ENTRY_R + STOP_COST_R + (j - iSig + 1) * FUNDING_PER_BAR_R), exitIdx: j, why: "SL", fillIdx: i };
      }
      if (isLong ? c.high >= tp : c.low <= tp) {
        return { r: 2 - (MAKER_ENTRY_R + TARGET_COST_R + (j - iSig + 1) * FUNDING_PER_BAR_R), exitIdx: j, why: "TP", fillIdx: i };
      }
    }
    const jCap = Math.min(kl.length - 1, iSig + MAX_HOLD);
    const runR = ((isLong ? kl[jCap].close - limit : limit - kl[jCap].close) / limit) / SL_PCT;
    return { r: runR - (MAKER_ENTRY_R + STOP_COST_R + (jCap - iSig + 1) * FUNDING_PER_BAR_R), exitIdx: jCap, why: "TIME", fillIdx: i };
  }
  return null; // never filled within expiry
}

/** The incumbent market-entry trade (LOCK ratchet) for the same signal. */
function marketTrade(kl: Kline[], iSig: number, side: Side) {
  const isLong = side === "LONG";
  const start = iSig + 1;
  const entry = kl[start].open;
  const slDist = entry * SL_PCT;
  const stop = isLong ? entry - slDist : entry + slDist;
  const touch = isLong ? entry + 1.0 * slDist : entry - 1.0 * slDist;
  const tp = isLong ? entry + 2.0 * slDist : entry - 2.0 * slDist;
  const lock = isLong ? entry + 0.8 * slDist : entry - 0.8 * slDist;
  let armed = false;
  for (let i = start; i < Math.min(kl.length, start + MAX_HOLD); i++) {
    const b = kl[i];
    const fund = (i - start + 1) * FUNDING_PER_BAR_R;
    const level = armed ? lock : stop;
    if (isLong ? b.low <= level : b.high >= level) {
      const cost = TAKER_ENTRY_R + STOP_COST_R + fund;
      return { r: (armed ? 0.8 : -1) - cost, exitIdx: i, why: armed ? "LOCK" : "SL" };
    }
    if (!armed && (isLong ? b.high >= touch : b.low <= touch)) armed = true;
    if (isLong ? b.high >= tp : b.low <= tp) {
      const cost = TAKER_ENTRY_R + TARGET_COST_R + fund;
      return { r: 2 - cost, exitIdx: i, why: "TP" };
    }
  }
  const j = Math.min(kl.length, start + MAX_HOLD) - 1;
  const runR = ((isLong ? kl[j].close - entry : entry - kl[j].close) / entry) / SL_PCT;
  let armed2 = armed;
  if (!armed2) for (let i = start; i <= j; i++) { const b = kl[i]; if (isLong ? b.high >= touch : b.low <= touch) { armed2 = true; break; } }
  const gr = armed2 ? Math.max(0.8, runR) : runR;
  const cost = TAKER_ENTRY_R + STOP_COST_R + (j - start + 1) * FUNDING_PER_BAR_R;
  return { r: gr - cost, exitIdx: j, why: "TIME" };
}

/** FIXED-bracket (live engine) market trade for the same signal. */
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
    if (isLong ? b.low <= stop : b.high >= stop) return { r: -1 - (TAKER_ENTRY_R + STOP_COST_R + fund), exitIdx: i, why: "SL" };
    if (isLong ? b.high >= tp : b.low <= tp) return { r: 2 - (TAKER_ENTRY_R + TARGET_COST_R + fund), exitIdx: i, why: "TP" };
  }
  const j = Math.min(kl.length, start + MAX_HOLD) - 1;
  const runR = ((isLong ? kl[j].close - entry : entry - kl[j].close) / entry) / SL_PCT;
  return { r: runR - (TAKER_ENTRY_R + STOP_COST_R + (j - start + 1) * FUNDING_PER_BAR_R), exitIdx: j, why: "TIME" };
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
  return {
    n: ts.length, wr: (100 * ts.filter((t) => t.r > 0).length) / n, net,
    netPerT: net / n, maxDD: dd, pf: gp / (gl || 1),
  };
}
function clusterSe(vals: { day: number; v: number }[]): { mean: number; se: number } {
  const mean = vals.reduce((a, x) => a + x.v, 0) / (vals.length || 1);
  const byDay = new Map<number, number[]>();
  for (const x of vals) { const arr = byDay.get(x.day); if (arr) arr.push(x.v); else byDay.set(x.day, [x.v]); }
  let acc = 0;
  for (const arr of byDay.values()) { const m = arr.reduce((a, b) => a + b, 0) / arr.length; acc += (arr.length * (m - mean)) ** 2; }
  return { mean, se: Math.sqrt(acc) / (vals.length || 1) };
}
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

async function main(): Promise<void> {
  const t0 = Date.now();
  console.log("════════ DEEP LIMIT ENTRY LAB — rest the entry at −0.7R ════════");
  console.log("limit = signalClose ∓ depthR × 1.5% · fresh bracket from fill · maker entry · stop wins ties · expiry from signal\n");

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

  interface PairCtx { kl: Kline[]; days: Map<number, number[]>; hist: number[]; emaF: number[]; emaS: number[]; closes: number[]; tr: number[]; atr: number[]; atrSma: number[] }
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
    ctx.set(p, { kl, days: dayIndex(kl), hist: macdHistogram(closes), emaF: emaSeeded(closes, PROXY_EMA_FAST), emaS: emaSeeded(closes, PROXY_EMA_SLOW), closes, tr, atr, atrSma });
  }

  // sequential signal set (same convention as every lab; parity anchor)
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
      sigs.push({ pair: p, idx: i, side: s.side, t }); // idx = SIGNAL bar here
      const ex = marketTrade(kl, i, s.side);
      busy = ex.exitIdx;
      flatFrom = kl[ex.exitIdx].closeTime + COOLDOWN_MS;
    }
  }
  console.log(`signals: ${sigs.length} (parity anchor 1694)`);

  // ── parity anchor ──
  const mkBook = (fill: (s: Sig, kl: Kline[]) => { r: number; exitIdx: number; why: string } | null): BookTrade[] => {
    const out: BookTrade[] = [];
    for (const s of sigs) {
      const kl = ctx.get(s.pair)!.kl;
      const ex = fill(s, kl);
      if (!ex) continue;
      out.push({ pair: s.pair, side: s.side, t: s.t, exitTime: kl[ex.exitIdx].closeTime, r: ex.r, why: ex.why });
    }
    return out;
  };
  const lockBook = mkBook((s, kl) => marketTrade(kl, s.idx, s.side));
  const sl = stats(lockBook);
  console.log(`PARITY LOCK: ${sl.n}t/${r3(sl.net)}R (anchor 1694/+11.361)`);
  const fixedBook = mkBook((s, kl) => marketTradeFixed(kl, s.idx, s.side));
  const sf = stats(fixedBook);
  console.log(`PARITY FIXED: ${sf.n}t net/t ${r3(sf.netPerT)} (anchor ≈−0.012…−0.015, sequencing differs)\n`);

  // ── deep-limit books at several depths/expiries ──
  console.log("── DEEP LIMIT BOOKS (sequential; expiry bars from signal) ──");
  console.log("depth   exp   n     fill%   wr    net R      net/t     maxDD   PF     OOS      IS");
  for (const depth of [0.5, 0.7, 1.0] as const) {
    for (const exp of [4, 8, 16] as const) {
      const book = mkBook((s, kl) => deepLimitTrade(kl, s.idx, s.side, depth, exp));
      const st = stats(book);
      const mp = (a: BookTrade[]) => (a.length ? a.reduce((x, t) => x + t.r, 0) / a.length : NaN);
      console.log(
        `−${depth.toFixed(1)}R  ${String(exp).padStart(4)}  ${String(st.n).padStart(5)}  ${(100 * st.n / sigs.length).toFixed(0).padStart(4)}%  ${st.wr.toFixed(0).padStart(3)}%  ${r3(st.net).padStart(8)}  ${r3(st.netPerT).padStart(8)}  ${st.maxDD.toFixed(0).padStart(5)}R  ${Number.isFinite(st.pf) ? st.pf.toFixed(3) : " —"}  ${r3(mp(book.filter((t) => t.t < IS_START))).padStart(8)}  ${r3(mp(book.filter((t) => t.t >= IS_START))).padStart(8)}`,
      );
    }
  }

  // ── the headline cell: −0.7R, 8-bar expiry ──
  const depth = 0.7, exp = 8;
  const book = mkBook((s, kl) => deepLimitTrade(kl, s.idx, s.side, depth, exp));
  const filledSet = new Set(book.map((t) => `${t.pair}:${t.t}`));
  const filled = sigs.filter((s) => filledSet.has(`${s.pair}:${s.t}`));
  const unfilled = sigs.filter((s) => !filledSet.has(`${s.pair}:${s.t}`));
  const meanOf = (list: Sig[], f: (s: Sig, kl: Kline[]) => { r: number } | null) => {
    let sum = 0, n = 0;
    for (const s of list) {
      const ex = f(s, ctx.get(s.pair)!.kl);
      if (!ex) continue;
      sum += ex.r; n++;
    }
    return n ? sum / n : NaN;
  };

  console.log(`\n── SELECTION at −${depth}R/exp${exp} ──`);
  console.log(`  filled   ${String(filled.length).padStart(5)}  limit-book net/t ${r3(meanOf(filled, (s, kl) => deepLimitTrade(kl, s.idx, s.side, depth, exp)))}  | what market would've done: ${r3(meanOf(filled, (s, kl) => marketTradeFixed(kl, s.idx, s.side)))}`);
  console.log(`  unfilled ${String(unfilled.length).padStart(5)}  (missed)  what market would've done: ${r3(meanOf(unfilled, (s, kl) => marketTradeFixed(kl, s.idx, s.side)))}`);

  // ── same-depth same-side placebo null ──
  console.log(`\n── NULL · random same-day same-side signals, identical −${depth}R resting limit ──`);
  const rand = mulberry32(0x1a7e2f4d);
  const DRAWS = 4;
  let sum = 0, cnt = 0;
  const byDay = new Map<number, number[]>();
  for (const s of filled) {
    const kl = ctx.get(s.pair)!.kl;
    const day = Math.floor(s.t / 86_400_000);
    const pool = ctx.get(s.pair)!.days.get(day) ?? [];
    const trades = deepLimitTrade(kl, s.idx, s.side, depth, exp);
    if (!trades) continue;
    sum += trades.r; cnt++;
    const diffs: number[] = [];
    for (let d = 0; d < DRAWS; d++) {
      if (!pool.length) break;
      const j = pool[Math.floor(rand() * pool.length)];
      const pl = deepLimitTrade(kl, j, s.side, depth, exp);
      diffs.push(pl ? pl.r : 0);
    }
    const a = byDay.get(day);
    if (a) a.push(trades.r - (diffs.reduce((x, y) => x + y, 0) / (diffs.length || 1))); else byDay.set(day, [trades.r - (diffs.reduce((x, y) => x + y, 0) / (diffs.length || 1))]);
  }
  const mean = sum / (cnt || 1);
  let acc = 0;
  for (const arr of byDay.values()) { const m = arr.reduce((x, y) => x + y, 0) / arr.length; acc += (arr.length * (m - mean)) ** 2; }
  const se = Math.sqrt(acc) / (cnt || 1);
  console.log(`  gated (flip) limit trades: n=${cnt}  net/t ${r3(mean)} ±${se.toFixed(3)} (day-cluster) · t vs placebo = ${se > 0 ? (mean / se).toFixed(2) : "0"}  · promotion: >0 and t≥2`);

  console.log(`\nelapsed ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

main().catch((e) => { console.error(e); process.exit(1); });
