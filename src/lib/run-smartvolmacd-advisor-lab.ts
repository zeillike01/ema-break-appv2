/**
 * SMART VOLUME MACD 4H ADVISOR LAB — user's Pine Script as an advisor layer.
 * (2026-09-13, user: "incorporate it as a trading advisor in 4hrs time frame?
 * Find the sweetest spot to it")
 *
 * The indicator (ported 1:1 from the Pine v6 source):
 *   pos      = (close − low) / (high − low), 0.5 when range 0
 *   netFlow  = vol·pos − vol·(1−pos) = vol·(2·pos − 1)
 *   macd     = EMAfast(netFlow) − EMAslow(netFlow)
 *   signal   = EMAsignal(macd);  hist = macd − signal
 * Alerts fire on macd/signal cross — i.e. hist sign flips. As an ADVISOR the
 * natural verdicts at signal time (last CLOSED 4h bar, fail-open on warmup):
 *   veto    — block LONG while hist < 0, block SHORT while hist > 0 (neutral ok)
 *   require — LONG only when hist > 0, SHORT only when hist < 0
 *
 * Stack under it (shipped proxy): MACD(15/26/11) flip × 15m EMA 7/30 gate ×
 * 4H EMA75 × tight-ATR × advisors (4H pair L2/S1 both-mode + 1H btc L3.5/S2.5).
 *
 * PROMOTION BAR (pre-registered): null diff>0 with day-clustered t ≥ 2,
 * FIX net/t above the shipped anchor (+0.020), both halves ≥ −0.005, and a
 * plateau (beats its worst grid neighbor).
 *
 * PARITY: the "off" arm must reproduce 1603t/+0.008 LOCK · 1535t/+0.020 FIXED
 * (run-ema-gate-sweep / run-advisor-ablation anchors).
 *
 * Usage: bun run src/lib/run-smartvolmacd-advisor-lab.ts
 */

import type { Kline } from "./types";
import { getCachedKlines } from "./kline-cache";
import { evaluateAdvisor, advisorVetoForMode, type StoredAdvisorMetrics } from "./htf-advisor";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import { emaSeeded, PROXY_WARMUP_BARS } from "./proxy-signal";
import { COSTS, BARS_PER_8H } from "./costs";

const SL_PCT = 0.015, MAX_HOLD = 150, WARMUP = PROXY_WARMUP_BARS, ADV_WINDOW = 400;
const COOLDOWN_MS = 60 * 60_000;
const MACD_F = 15, MACD_S = 26, MACD_G = 11;
const FASTS = [6, 9, 12, 15], SLOWS = [20, 26, 34, 44], SIGS = [5, 9, 14];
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
const DAY_MS = 86_400_000;
function mulberry32(seed: number) { let a = seed >>> 0; return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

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
  const gp = ts.filter((t) => t.r > 0).reduce((a, t) => a + t.r, 0);
  const gl = Math.abs(ts.filter((t) => t.r <= 0).reduce((a, t) => a + t.r, 0));
  return { n: ts.length, wr: (100 * ts.filter((t) => t.r > 0).length) / n, net, netPerT: net / n, maxDD: dd, pf: gp / (gl || 1) };
}

async function main(): Promise<void> {
  const t0 = Date.now();
  console.log(`════════ SMART VOL MACD 4H ADVISOR — shipped stack + user's indicator ════════`);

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
  console.log(`advisors built in ${((Date.now() - t0) / 1000).toFixed(0)}s`);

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

  // Smart Vol MACD hist series per (f,s,g) per pair on 4h bars + closeTime index.
  interface SVM { t: number[]; hist: Map<string, number[]> }
  const svm = new Map<string, SVM>();
  for (const [p, kl] of k4h) {
    const n = kl.length;
    const pos = new Array<number>(n);
    for (let i = 0; i < n; i++) {
      const rng = kl[i].high - kl[i].low;
      pos[i] = rng > 0 ? (kl[i].close - kl[i].low) / rng : 0.5;
    }
    const netFlow = kl.map((k, i) => (k.volume || 0) * (2 * pos[i] - 1));
    const store = new Map<string, number[]>();
    for (const f of FASTS) for (const s of SLOWS) {
      if (f >= s) continue;
      const fa = emaSeeded(netFlow, f), sa = emaSeeded(netFlow, s);
      const macd = fa.map((v, i) => (Number.isFinite(v) && Number.isFinite(sa[i]) ? v - sa[i] : NaN));
      for (const g of SIGS) {
        const sig = emaSeeded(macd.map((v) => (Number.isFinite(v) ? v : 0)), g);
        store.set(`${f}/${s}/${g}`, macd.map((v, i) => (Number.isFinite(v) && Number.isFinite(sig[i]) ? v - sig[i] : NaN)));
      }
    }
    svm.set(p, { t: kl.map((k) => k.closeTime), hist: store });
  }
  const histAt = (p: string, combo: string, t: number): number | undefined => {
    const s = svm.get(p);
    if (!s) return undefined;
    const h = s.hist.get(combo);
    if (!h) return undefined;
    let lo = 0, hi = s.t.length - 1, best = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (s.t[mid] <= t) { best = mid; lo = mid + 1; } else hi = mid - 1; }
    if (best < 0) return undefined;
    const v = h[best];
    return Number.isFinite(v) ? v : undefined; // warmup → fail-open
  };

  interface PC { kl: Kline[]; hist: number[]; emaF: number[]; emaS: number[]; tr: number[]; atr: number[]; atrSma: number[] }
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
    const fastArr = emaSeeded(closes, MACD_F), slowArr = emaSeeded(closes, MACD_S);
    const line = fastArr.map((v, i) => v - slowArr[i]);
    const sig = emaSeeded(line.map((v) => (Number.isFinite(v) ? v : 0)), MACD_G);
    const hist = line.map((v, i) => v - sig[i]);
    S.set(p, { kl, hist, emaF: emaSeeded(closes, 7), emaS: emaSeeded(closes, 30), tr, atr, atrSma });
  }

  // mode: "off" | "veto" | "require"
  const book = (combo: string | null, mode: "off" | "veto" | "require", kind: "lock" | "fixed") => {
    const out: BT[] = [];
    for (const [p, pc] of S) {
      const { kl, hist, emaF, emaS, atr, atrSma } = pc;
      let busy = -1, flatFrom = -Infinity;
      for (let i = WARMUP; i < kl.length - 1; i++) {
        const t = kl[i].closeTime;
        if (t < ERA_START || t > ERA_END || !universeAt(p, t)) continue;
        const hp = hist[i - 1], hc = hist[i];
        if (!Number.isFinite(hp) || !Number.isFinite(hc)) continue;
        const ef = emaF[i], es = emaS[i];
        if (!Number.isFinite(ef) || !Number.isFinite(es)) continue;
        let side: Side | null = null;
        if (hp < 0 && hc >= 0 && ef > es) side = "LONG";
        else if (hp > 0 && hc <= 0 && ef < es) side = "SHORT";
        if (!side) continue;
        if (!allowed75(p, side, t)) continue;
        if (!(Number.isFinite(atr[i]) && Number.isFinite(atrSma[i]) && atr[i] < atrSma[i])) continue;
        if (!advisorOk(p, side, t)) continue;
        if (combo && mode !== "off") {
          const h = histAt(p, combo, t);
          if (mode === "require") {
            if (h === undefined) continue; // no data → require fails closed
            if (side === "LONG" && !(h > 0)) continue;
            if (side === "SHORT" && !(h < 0)) continue;
          } else { // veto: fail-open on missing
            if (side === "LONG" && h !== undefined && h < 0) continue;
            if (side === "SHORT" && h !== undefined && h > 0) continue;
          }
        }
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

  const offL = stats(book(null, "off", "lock")), offF = stats(book(null, "off", "fixed"));
  const eq = (v: number, ref: number) => Math.abs(v - ref) < 5e-4;
  const parityOk = offL.n === 1603 && eq(offL.netPerT, 0.008) && offF.n === 1535 && eq(offF.netPerT, 0.020);
  console.log(`PARITY (off): LOCK ${offL.n}t ${r3(offL.netPerT)} · FIXED ${offF.n}t ${r3(offF.netPerT)} → ${parityOk ? "EXACT ✓" : "MISMATCH ✗"}`);
  if (!parityOk) return;

  interface Cell { combo: string; f: number; s: number; g: number; mode: "veto" | "require"; lock: ReturnType<typeof stats>; fix: ReturnType<typeof stats>; trades: BT[] }
  const cells: Cell[] = [];
  for (const f of FASTS) for (const s of SLOWS) {
    if (f >= s) continue;
    for (const g of SIGS) for (const mode of ["veto", "require"] as const) {
      const combo = `${f}/${s}/${g}`;
      const lockTr = book(combo, mode, "lock");
      const fixTr = book(combo, mode, "fixed");
      cells.push({ combo, f, s, g, mode, lock: stats(lockTr), fix: stats(fixTr), trades: fixTr });
    }
  }
  // Defaults from the Pine script, both modes, as named anchors.
  for (const mode of ["veto", "require"] as const) {
    const c = cells.find((x) => x.combo === "12/26/9" && x.mode === mode);
    if (c) console.log(`Pine default 12/26/9 ${mode}: LOCK ${r3(c.lock.netPerT)} · FIXED ${r3(c.fix.netPerT)} (${c.fix.n}t)`);
  }

  const byFix = [...cells].sort((a, b) => b.fix.netPerT - a.fix.netPerT);
  console.log(`\n── TOP 16 by FIXED net/t (anchor +0.020, ${cells.length} cells) ──`);
  console.log(`  combo      mode     |    n   |  LOCK  |  FIX   |  maxDD |  PF    |  OOS   |   IS`);
  for (const c of byFix.slice(0, 16)) {
    const oos = c.trades.filter((t) => t.t < IS_START), is = c.trades.filter((t) => t.t >= IS_START);
    const moos = oos.length ? oos.reduce((x, t) => x + t.r, 0) / oos.length : NaN;
    const mis = is.length ? is.reduce((x, t) => x + t.r, 0) / is.length : NaN;
    console.log(`  ${c.combo.padEnd(9)} ${c.mode.padEnd(8)} | ${String(c.fix.n).padStart(5)}t | ${r3(c.lock.netPerT)} | ${r3(c.fix.netPerT)} | ${c.fix.maxDD.toFixed(0).padStart(4)}R | ${c.fix.pf.toFixed(3)}  | ${r3(moos)} | ${r3(mis)}`);
  }

  // Neighbor robustness within same mode grid (3D: vary one of f/s/g by one step)
  const cellMap = new Map(cells.map((c) => [`${c.combo}|${c.mode}`, c]));
  const neigh = (c: Cell): number[] => {
    const fi = FASTS.indexOf(c.f), si = SLOWS.indexOf(c.s), gi = SIGS.indexOf(c.g);
    const cand: [number, number, number][] = [
      [FASTS[fi - 1], c.s, c.g], [FASTS[fi + 1], c.s, c.g],
      [c.f, SLOWS[si - 1], c.g], [c.f, SLOWS[si + 1], c.g],
      [c.f, c.s, SIGS[gi - 1]], [c.f, c.s, SIGS[gi + 1]],
    ];
    const out: number[] = [];
    for (const [f, s, g] of cand) {
      if (f === undefined || s === undefined || g === undefined || f >= s) continue;
      const n = cellMap.get(`${f}/${s}/${g}|${c.mode}`);
      if (n) out.push(n.fix.netPerT);
    }
    return out;
  };
  for (const c of cells) {
    const nb = neigh(c);
    (c as Cell & { rob: number }).rob = nb.length ? c.fix.netPerT - Math.min(...nb) : NaN;
  }
  const byRob = [...cells].sort((a, b) => (b as Cell & { rob: number }).rob - (a as Cell & { rob: number }).rob);
  console.log(`\n── TOP 8 by neighbor robustness ──`);
  for (const c of byRob.slice(0, 8)) console.log(`  ${c.combo.padEnd(9)} ${c.mode.padEnd(8)} FIX ${r3(c.fix.netPerT)}  rob ${( (c as Cell & { rob: number }).rob >= 0 ? "+" : "−") + Math.abs((c as Cell & { rob: number }).rob).toFixed(3)}`);

  // Placebo null battery: top 6 by net/t + top 3 by robustness + Pine defaults
  const finalists = byFix.slice(0, 6);
  for (const c of byRob.slice(0, 3)) if (!finalists.includes(c)) finalists.push(c);
  for (const combo of ["12/26/9"]) for (const mode of ["veto", "require"] as const) {
    const c = cells.find((x) => x.combo === combo && x.mode === mode);
    if (c && !finalists.includes(c)) finalists.push(c);
  }
  const poolF = book(null, "off", "fixed");
  const poolByStratum = new Map<string, BT[]>();
  for (const t of poolF) { const k = `${Math.floor(t.t / DAY_MS)}|${t.side}`; const a = poolByStratum.get(k) ?? []; a.push(t); poolByStratum.set(k, a); }
  console.log(`\n── FINALIST PLACEBO NULL (arm − random same-day/side same-count from shipped pool, FIXED, 400 reps) ──`);
  const REPS = 400;
  for (const c of finalists) {
    const strata = new Map<string, number[]>();
    for (const t of c.trades) { const k = `${Math.floor(t.t / DAY_MS)}|${t.side}`; const a = strata.get(k) ?? []; a.push(t.r); strata.set(k, a); }
    const n = c.trades.length || 1;
    const gated = c.fix.net / n;
    const diffs: number[] = [];
    const rng = mulberry32(0x5aa0d3 ^ (c.f * 7919 + c.s * 31 + c.g));
    for (let rep = 0; rep < REPS; rep++) {
      let pnet = 0;
      for (const [str, rs] of strata) {
        const cand = poolByStratum.get(str);
        if (!cand || cand.length < rs.length) { pnet += rs.reduce((x, v) => x + v, 0); continue; }
        for (let m = 0; m < rs.length; m++) { const j = m + Math.floor(rng() * (cand.length - m)); const tmp = cand[m]; cand[m] = cand[j]; cand[j] = tmp; pnet += cand[m].r; }
      }
      diffs.push(gated - pnet / n);
    }
    const mean = diffs.reduce((x, v) => x + v, 0) / REPS;
    const sd = Math.sqrt(diffs.reduce((x, v) => x + (v - mean) ** 2, 0) / (REPS - 1)) || 1e-9;
    const oos = c.trades.filter((t) => t.t < IS_START), is = c.trades.filter((t) => t.t >= IS_START);
    const moos = oos.length ? oos.reduce((x, t) => x + t.r, 0) / oos.length : NaN;
    const mis = is.length ? is.reduce((x, t) => x + t.r, 0) / is.length : NaN;
    console.log(`  ${c.combo.padEnd(9)} ${c.mode.padEnd(8)} ${r3(mean)} ± ${sd.toFixed(3)}  t ${(mean / sd >= 0 ? "+" : "−")}${Math.abs(mean / sd).toFixed(2)}  OOS ${r3(moos)} IS ${r3(mis)}`);
  }

  // Monthly shape of the best null-passing (or best) cell
  const champ = byFix[0];
  const months = new Map<string, { net: number; n: number }>();
  for (const t of champ.trades) {
    const k = new Date(t.t).toISOString().slice(0, 7);
    const m = months.get(k) ?? { net: 0, n: 0 };
    m.net += t.r; m.n++; months.set(k, m);
  }
  console.log(`\n── monthly shape of top cell ${champ.combo} ${champ.mode} (FIXED) ──`);
  for (const [k, m] of [...months.entries()].sort()) console.log(`  ${k}  ${r3(m.n ? m.net / m.n : NaN)}/t (${m.n}t)`);
  console.log(`  negative months: ${[...months.values()].filter((m) => m.net < 0).length}/${months.size}`);

  console.log(`\nelapsed ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

main().catch((e) => { console.error(e); process.exit(1); });
