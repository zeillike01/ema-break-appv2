/**
 * BTC-REGIME SIDE GATE — four-arm + null gauntlet. (2026-09-13)
 *
 * Motivation (run-stack-monthly-lab.ts, ex-post buckets): on the shipped
 * stack, LONG-in-chop lost −41.9R (WR 24.8%) and SHORT-in-up lost −30.2R,
 * while all four other side×regime buckets were profitable. This lab tests a
 * real-time BTC 4H EMA75 slope gate (slope of CLOSED bars — no lookahead):
 *
 *   PRIMARY (pre-registered): block LONG when regime = chop,
 *                             block SHORT when regime = up.
 *   Regime: slope = (EMA75[t] − EMA75[t−lookback]) / EMA75[t−lookback],
 *           up: slope > +th, down: slope < −th, else chop.
 *   Sensitivity: ±0.25% / ±1.0% thresholds, 12/24-bar lookbacks, and V2
 *   (also blocks LONG in down — the looser prose version).
 *
 * Discipline: all arms run ON TOP of the shipped stack (RSI-Div w1 armed),
 * four books (OLD/NEW × LOCK/FIXED), day-clustered placebo null per arm,
 * OFF-family parity anchors + armed-base parity vs the recorded monthly-lab
 * numbers before anything is trusted.
 *
 * Usage: bun run src/lib/run-btc-regime-gate-lab.ts
 */

import type { Kline } from "./types";
import { getCachedKlines } from "./kline-cache";
import { advisorVetoForMode, evaluateAdvisor, type StoredAdvisorMetrics } from "./htf-advisor";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import { emaSeeded, PROXY_WARMUP_BARS } from "./proxy-signal";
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
const CFG_4H = { advisorVetoThreshold: 2, advisorDivergenceAgeBars: 4, advisorVwapExtremePct: 3, advisorRsiExtreme: 70, advisorStrongWeight: 2, advisorWeakWeight: 0.5, advisorMacdEnabled: true, advisorMacdWeight: 1, advisorMacdFast: 6, advisorMacdSlow: 14, advisorMacdSignal: 10, advisorStochRsiEnabled: true, advisorStochRsiRsiPeriod: 14, advisorStochRsiStochPeriod: 14, advisorStochRsiKSmooth: 3, advisorStochRsiDSmooth: 3, advisorStochRsiUseD: true, advisorTfLabel: "4H", advisorRsiDivEnabled: true, advisorRsiDivWeight: 1 } as const;
const CFG_1H = { ...CFG_4H, advisorDivergenceAgeBars: 12, advisorMacdWeight: 0.5, advisorStochRsiRsiPeriod: 8, advisorStochRsiStochPeriod: 8, advisorTfLabel: "1H", advisorRsiDivEnabled: false, advisorRsiDivWeight: 0 };
const CFG_4H_OFF = { ...CFG_4H, advisorRsiDivEnabled: false, advisorRsiDivWeight: 0 };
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

const PARITY_OFF: Record<string, { n: number; netPerT: number }> = {
  "12/26/10:lock": { n: 1694, netPerT: 0.007 },
  "12/26/10:fixed": { n: 1609, netPerT: -0.012 },
  "15/26/11:lock": { n: 1603, netPerT: 0.008 },
  "15/26/11:fixed": { n: 1535, netPerT: 0.020 },
};
// Armed-base anchors recorded from run-stack-monthly-lab.ts (same run env).
const PARITY_ARMED: Record<string, { n: number; netPerT: number }> = {
  "15/26/11:fixed": { n: 1269, netPerT: 0.057 },
  "15/26/11:lock": { n: 1323, netPerT: 0.055 },
};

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
interface BT { pair: string; side: Side; t: number; exitTime: number; r: number }
function stats(ts: BT[]) {
  const n = ts.length || 1;
  const net = ts.reduce((a, t) => a + t.r, 0);
  const chrono = [...ts].sort((a, b) => a.exitTime - b.exitTime);
  let c = 0, pk = 0, dd = 0;
  for (const t of chrono) { c += t.r; if (c > pk) pk = c; if (pk - c > dd) dd = pk - c; }
  return { n: ts.length, wr: (100 * ts.filter((t) => t.r > 0).length) / n, net, netPerT: net / n, maxDD: dd };
}

function nullT(trades: BT[]): number {
  const strata = new Map<string, BT[]>();
  for (const t of trades) {
    const day = new Date(t.t).toISOString().slice(0, 10);
    const key = `${day}|${t.side}`;
    const arr = strata.get(key) ?? [];
    arr.push(t);
    strata.set(key, arr);
  }
  const daySum = new Map<string, number>();
  for (const [, arr] of strata) {
    if (arr.length < 2) continue;
    const mean = arr.reduce((a, x) => a + x.r, 0) / arr.length;
    for (const t of arr) {
      const day = new Date(t.t).toISOString().slice(0, 10);
      daySum.set(day, (daySum.get(day) ?? 0) + (t.r - mean));
    }
  }
  const ds = [...daySum.values()];
  if (ds.length < 2) return NaN;
  const m = ds.reduce((a, x) => a + x, 0) / ds.length;
  const sd = Math.sqrt(ds.reduce((a, x) => a + (x - m) ** 2, 0) / (ds.length - 1));
  return sd > 0 ? m / (sd / Math.sqrt(ds.length)) : NaN;
}

interface Variant { name: string; blockLongChop: boolean; blockLongDown: boolean; blockShortUp: boolean; upTh: number; lookback: number }
const VARIANTS: Variant[] = [
  { name: "P  L@chop S@up  ±0.5% 18b", blockLongChop: true, blockLongDown: false, blockShortUp: true, upTh: 0.005, lookback: 18 },
  { name: "V2 L@chop+down S@up ±0.5% 18b", blockLongChop: true, blockLongDown: true, blockShortUp: true, upTh: 0.005, lookback: 18 },
  { name: "P  ±0.25% 18b", blockLongChop: true, blockLongDown: false, blockShortUp: true, upTh: 0.0025, lookback: 18 },
  { name: "P  ±1.0% 18b", blockLongChop: true, blockLongDown: false, blockShortUp: true, upTh: 0.01, lookback: 18 },
  { name: "P  ±0.5% 12b", blockLongChop: true, blockLongDown: false, blockShortUp: true, upTh: 0.005, lookback: 12 },
  { name: "P  ±0.5% 24b", blockLongChop: true, blockLongDown: false, blockShortUp: true, upTh: 0.005, lookback: 24 },
];

async function main(): Promise<void> {
  const t0 = Date.now();
  console.log("════════ BTC-REGIME SIDE GATE — gauntlet on shipped stack ════════");

  const k15 = new Map<string, Kline[]>(), k1h = new Map<string, Kline[]>(), k4h = new Map<string, Kline[]>();
  const since15 = ERA_START - (WARMUP + 60) * TF_MS["15m"];
  const since1h = ERA_START - 600 * TF_MS["1h"];
  const since4h = ERA_START - 300 * TF_MS["4h"];
  for (const p of [...DATA_PAIRS, "BTC"]) {
    try { const b = toK(await getCachedKlines(p, "15m", { startMs: since15, endMs: ERA_END })); if (b.length >= WARMUP + 10) k15.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "1h", { startMs: since1h, endMs: ERA_END })); if (b.length >= 200) k1h.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "4h", { startMs: since4h, endMs: ERA_END })); if (b.length >= 100) k4h.set(p, b); } catch { /* */ }
  }

  const advisorStates = (kl: Kline[], cfg: Parameters<typeof evaluateAdvisor>[1]): Map<number, StoredAdvisorMetrics> => {
    const m = new Map<number, StoredAdvisorMetrics>();
    for (let i = 0; i < kl.length; i++) {
      const st = evaluateAdvisor(kl.slice(Math.max(0, i - ADV_WINDOW + 1), i + 1), cfg);
      if (st) m.set(st.barTime, { longStatus: st.long.status, longVotes: st.long.votes, longReasons: st.long.reasons, shortStatus: st.short.status, shortVotes: st.short.votes, shortReasons: st.short.reasons });
    }
    return m;
  };
  const base4h = new Map<string, Map<number, StoredAdvisorMetrics>>();
  const base4hOff = new Map<string, Map<number, StoredAdvisorMetrics>>();
  for (const [p, kl] of k4h) {
    base4h.set(p, advisorStates(kl, CFG_4H));
    base4hOff.set(p, advisorStates(kl, CFG_4H_OFF));
  }
  console.log(`4H states (armed + off) in ${((Date.now() - t0) / 1000).toFixed(0)}s`);
  const btc1hKl = k1h.get("BTC");
  if (!btc1hKl) { console.log("BTC 1H klines missing — aborting."); return; }
  const base1hBtc = advisorStates(btc1hKl, CFG_1H);

  // BTC 4H EMA75 + regime machinery (closed bars only).
  const btcKl = k4h.get("BTC");
  if (!btcKl) { console.log("BTC 4H klines missing — aborting."); return; }
  const btcCloses = btcKl.map((k) => k.close);
  const btcEma75 = emaSeeded(btcCloses, 75);
  const btcT = btcKl.map((k) => k.closeTime);
  const regimeFor = (t: number, lookback: number, upTh: number): "up" | "down" | "chop" => {
    let lo = 0, hi = btcT.length - 1, best = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (btcT[mid] <= t) { best = mid; lo = mid + 1; } else hi = mid - 1; }
    if (best < lookback || !Number.isFinite(btcEma75[best]) || !Number.isFinite(btcEma75[best - lookback])) return "chop";
    const slope = (btcEma75[best] - btcEma75[best - lookback]) / btcEma75[best - lookback];
    return slope > upTh ? "up" : slope < -upTh ? "down" : "chop";
  };
  const regimeAllow = (v: Variant) => (side: Side, t: number): boolean => {
    const r = regimeFor(t, v.lookback, v.upTh);
    if (side === "LONG") return !(r === "chop" && v.blockLongChop) && !(r === "down" && v.blockLongDown);
    return !(r === "up" && v.blockShortUp);
  };
  const allowAll = () => true;

  // Regime distribution over the era (primary params) for context.
  const dist = { up: 0, down: 0, chop: 0 };
  for (const t of btcT) if (t >= ERA_START && t <= ERA_END) dist[regimeFor(t, 18, 0.005)]++;
  const distTot = dist.up + dist.down + dist.chop || 1;
  console.log(`  BTC 4H regime share (±0.5%, 18b): up ${(100 * dist.up / distTot).toFixed(0)}% · down ${(100 * dist.down / distTot).toFixed(0)}% · chop ${(100 * dist.chop / distTot).toFixed(0)}%\n`);

  const mkLookup = <T,>(m: Map<number, T>) => {
    const keys = [...m.keys()].sort((a, b) => a - b);
    return (t: number): T | undefined => {
      let lo = 0, hi = keys.length - 1, best = -1;
      while (lo <= hi) { const mid = (lo + hi) >> 1; if (keys[mid] <= t) { best = mid; lo = mid + 1; } else hi = mid - 1; }
      return best >= 0 ? m.get(keys[best]) : undefined;
    };
  };
  const armed4hAt = new Map<string, (t: number) => StoredAdvisorMetrics | undefined>();
  const off4hAt = new Map<string, (t: number) => StoredAdvisorMetrics | undefined>();
  for (const [p, m] of base4h) armed4hAt.set(p, mkLookup(m));
  for (const [p, m] of base4hOff) off4hAt.set(p, mkLookup(m));
  const base1hBtcAt = mkLookup(base1hBtc);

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

  const makeAdvisorOk = (armed: boolean) => (pair: string, side: Side, t: number): boolean => {
    const pairAt = armed ? armed4hAt : off4hAt;
    const th4 = side === "LONG" ? 2 : 1;
    if (advisorVetoForMode(pairAt.get(pair)?.(t), pairAt.get("BTC")?.(t), side, th4, "both").status === "veto") return false;
    const th1 = side === "LONG" ? 3.5 : 2.5;
    if (advisorVetoForMode(undefined, base1hBtcAt(t), side, th1, "btc").status === "veto") return false;
    return true;
  };

  interface PC { kl: Kline[]; hist: Map<string, number[]>; emaF: number[]; emaS: number[]; atr: number[]; atrSma: number[] }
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
    const hist = new Map<string, number[]>();
    for (const [f, slw, g] of [[12, 26, 10], [15, 26, 11]] as const) {
      const fastArr = emaSeeded(closes, f), slowArr = emaSeeded(closes, slw);
      const line = fastArr.map((v, i) => v - slowArr[i]);
      const sig = emaSeeded(line.map((v) => (Number.isFinite(v) ? v : 0)), g);
      hist.set(`${f}/${slw}/${g}`, line.map((v, i) => v - sig[i]));
    }
    S.set(p, { kl, hist, emaF: emaSeeded(closes, 7), emaS: emaSeeded(closes, 30), atr, atrSma });
  }

  const book = (f: number, slw: number, g: number, advisorOk: (pair: string, side: Side, t: number) => boolean, kind: "lock" | "fixed", regimeOk: (side: Side, t: number) => boolean) => {
    const out: BT[] = [];
    for (const [p, pc] of S) {
      const { kl, hist, emaF, emaS, atr, atrSma } = pc;
      const h = hist.get(`${f}/${slw}/${g}`)!;
      let busy = -1, flatFrom = -Infinity;
      for (let i = WARMUP; i < kl.length - 1; i++) {
        const t = kl[i].closeTime;
        if (t < ERA_START || t > ERA_END || !universeAt(p, t)) continue;
        const hp = h[i - 1], hc = h[i];
        if (!Number.isFinite(hp) || !Number.isFinite(hc)) continue;
        const ef = emaF[i], es = emaS[i];
        if (!Number.isFinite(ef) || !Number.isFinite(es)) continue;
        let side: Side | null = null;
        if (hp < 0 && hc >= 0 && ef > es) side = "LONG";
        else if (hp > 0 && hc <= 0 && ef < es) side = "SHORT";
        if (!side) continue;
        if (!allowed75(p, side, t)) continue;
        if (!(Number.isFinite(atr[i]) && Number.isFinite(atrSma[i]) && atr[i] < atrSma[i])) continue;
        if (!regimeOk(side, t)) continue;
        if (!advisorOk(p, side, t)) continue;
        const idx = i + 1;
        if (idx >= kl.length - 1 || idx <= busy || t < flatFrom) continue;
        const ex = exitFor(kl, idx, kl[idx].open, side, kind);
        out.push({ pair: p, side, t, exitTime: kl[ex.exitIdx].closeTime, r: ex.r });
        busy = ex.exitIdx;
        flatFrom = kl[ex.exitIdx].closeTime + COOLDOWN_MS;
      }
    }
    return out;
  };

  // ── Parity 1: family-OFF gate = audited anchors ──
  let parityOk = true;
  for (const [f, slw, g] of [[12, 26, 10], [15, 26, 11]] as const) {
    for (const kind of ["lock", "fixed"] as const) {
      const s = stats(book(f, slw, g, makeAdvisorOk(false), kind, allowAll));
      const exp = PARITY_OFF[`${f}/${slw}/${g}:${kind}`];
      const pass = s.n === exp.n && Math.abs(s.netPerT - exp.netPerT) <= 0.0005 + 1e-9;
      parityOk = parityOk && pass;
      console.log(`  PARITY(OFF)   ${f}/${slw}/${g} ${kind.padEnd(5)}  got ${s.n}t/${s.netPerT.toFixed(3)}  exp ${exp.n}t/${exp.netPerT.toFixed(3)}  ${pass ? "✓" : "✗"}`);
    }
  }
  // ── Parity 2: armed base = recorded monthly-lab numbers ──
  for (const kind of ["lock", "fixed"] as const) {
    const s = stats(book(15, 26, 11, makeAdvisorOk(true), kind, allowAll));
    const exp = PARITY_ARMED[`15/26/11:${kind}`];
    const pass = s.n === exp.n && Math.abs(s.netPerT - exp.netPerT) <= 0.0006 + 1e-9;
    parityOk = parityOk && pass;
    console.log(`  PARITY(armed) 15/26/11 ${kind.padEnd(5)}  got ${s.n}t/${s.netPerT.toFixed(3)}  exp ${exp.n}t/${exp.netPerT.toFixed(3)}  ${pass ? "✓" : "✗"}`);
  }
  if (!parityOk) { console.log("\nPARITY FAILED — aborting."); return; }
  console.log("  parity ✓ — rails + armed base confirmed\n");

  const baseBooks = new Map<string, BT[]>();
  for (const [f, slw, g] of [[12, 26, 10], [15, 26, 11]] as const) {
    for (const kind of ["lock", "fixed"] as const) {
      baseBooks.set(`${f}/${slw}/${g}:${kind}`, book(f, slw, g, makeAdvisorOk(true), kind, allowAll));
    }
  }
  const mp = (a: BT[]) => (a.length ? a.reduce((x, t) => x + t.r, 0) / a.length : NaN);

  // ── Blocked cohort (primary, FIXED book): base trades the gate would remove ──
  const P = VARIANTS[0];
  const baseF = baseBooks.get("15/26/11:fixed")!;
  const blocked = baseF.filter((t) => !regimeAllow(P)(t.side, t.t));
  const bs = stats(blocked);
  console.log(`PRIMARY blocked cohort (from armed base, FIXED): ${bs.n}t  net ${bs.net >= 0 ? "+" : ""}${bs.net.toFixed(1)}R  WR ${bs.wr.toFixed(1)}%\n`);

  // ── Gauntlet: variants × four books ──
  console.log("── GAUNTLET (all arms on the armed stack) ──");
  for (const v of VARIANTS) {
    const tag = v.name.slice(0, 2);
    for (const key of ["15/26/11:fixed", "15/26/11:lock", "12/26/10:fixed", "12/26/10:lock"] as const) {
      const [fg, kind] = [key.split(":")[0], key.split(":")[1] as "lock" | "fixed"];
      const [f, slw, g] = fg.split("/").map(Number);
      const base = baseBooks.get(key)!;
      const bs0 = stats(base);
      const tr = book(f, slw, g, makeAdvisorOk(true), kind, regimeAllow(v));
      const s = stats(tr);
      const nt = nullT(tr);
      const primary = tag === "P " && v.upTh === 0.005 && v.lookback === 18;
      if (primary || kind === "fixed") {
        console.log(`  ${v.name.padEnd(36)} ${key.padEnd(15)} ${String(s.n).padStart(5)}t (${s.n - bs0.n >= 0 ? "+" : ""}${s.n - bs0.n})  net/t ${r3(s.netPerT).padStart(8)} (Δ ${s.netPerT - bs0.netPerT >= 0 ? "+" : ""}${(s.netPerT - bs0.netPerT).toFixed(3)})  DD ${s.maxDD.toFixed(0).padStart(4)}R  null t ${(Number.isFinite(nt) ? (nt >= 0 ? "+" : "") + nt.toFixed(2) : " —").padStart(6)}  OOS ${r3(mp(tr.filter((t) => t.t < IS_START)))}  IS ${r3(mp(tr.filter((t) => t.t >= IS_START)))}`);
      }
    }
  }

  // ── Primary: month and side×regime re-bucketing (FIXED) ──
  const trP = book(15, 26, 11, makeAdvisorOk(true), "fixed", regimeAllow(P));
  const sP = stats(trP);
  console.log(`\nPRIMARY result (FIXED): ${sP.n}t  ${r3(sP.netPerT)}/t  net ${sP.net >= 0 ? "+" : ""}${sP.net.toFixed(1)}R  WR ${sP.wr.toFixed(1)}%  DD ${sP.maxDD.toFixed(0)}R`);
  const months = new Map<string, BT[]>();
  for (const t of trP) {
    const m = new Date(t.t).toISOString().slice(0, 7);
    (months.get(m) ?? months.set(m, []).get(m)!).push(t);
  }
  console.log("  by month:");
  for (const m of [...months.keys()].sort()) {
    const s = stats(months.get(m)!);
    console.log(`    ${m}  ${String(s.n).padStart(4)}t  ${r3(s.netPerT).padStart(8)}/t  net ${(s.net >= 0 ? "+" : "") + s.net.toFixed(1).padStart(6)}R`);
  }
  const row = (label: string, ts: BT[]) => {
    const s = stats(ts);
    console.log(`    ${label.padEnd(16)} ${String(s.n).padStart(5)}t  ${r3(s.netPerT).padStart(8)}/t  net ${(s.net >= 0 ? "+" : "") + s.net.toFixed(1).padStart(6)}R  WR ${s.wr.toFixed(1)}%`);
  };
  const regimes: Record<string, BT[]> = { up: [], down: [], chop: [] };
  for (const t of trP) regimes[regimeFor(t.t, 18, 0.005)].push(t);
  console.log("  by side × regime ( survivors ):");
  for (const rg of ["up", "down", "chop"] as const) {
    row(`LONG ${rg}`, regimes[rg].filter((t) => t.side === "LONG"));
    row(`SHORT ${rg}`, regimes[rg].filter((t) => t.side === "SHORT"));
  }

  console.log(`\n(${((Date.now() - t0) / 1000).toFixed(0)}s total)`);
}

main().catch((e) => { console.error(e); process.exit(1); });
