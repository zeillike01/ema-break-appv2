/**
 * 15m EMA SWEET SPOT — fast×slow grid on the flip's EMA pair. (2026-09-13)
 *
 * Question: the flip gate uses EMA7>EMA30 (shipped). Which (fast, slow) pair
 * produces the most robust book, all else identical?
 *
 * Fixed for every cell (the shipped stack):
 *   trigger  MACD(15,26,11) sign-cross
 *   15m      candidate EMA fast/slow pair (the sweep axis)
 *   4H       EMA75 price-side gate
 *   4H+1H    advisor stack (L2/S1 both-mode, L3.5/S2.5 btc-mode) — ON
 *   15m      tight-ATR gate (ATR14 < SMA20 of ATR14)
 *   exits    measured under BOTH kinds (LOCK lab + FIXED live), SL 1.5%, TP 2R, ratchet arm +1R/lock +0.8R
 *   costs    costs.ts (taker entry+slip, maker TP, taker stop, funding)
 *   null     same-day same-side placebo per cell
 *
 * Robustness = cell FIX net/t minus worst neighbor in the (fast,slow) grid.
 * Parity: cell (7,30) must reproduce the advisor-ablation ON rows for 15/26/11 —
 *   LOCK 1,603t / +0.008, FIXED 1,535t / +0.020.
 *
 * Usage: bun run src/lib/run-ema-sweep.ts
 */

import type { Kline } from "./types";
import { getCachedKlines } from "./kline-cache";
import { evaluateAdvisor, advisorVetoForMode, type StoredAdvisorMetrics } from "./htf-advisor";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import { emaSeeded, PROXY_WARMUP_BARS, macdHistogram, proxySignalAt } from "./proxy-signal";
import { COSTS, BARS_PER_8H } from "./costs";

const SL_PCT = 0.015, MAX_HOLD = 150, WARMUP = PROXY_WARMUP_BARS, ADV_WINDOW = 400;
const COOLDOWN_MS = 60 * 60_000;
const PLACEBO_DRAWS = 6;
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

function mulberry32(seed: number) { return () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let z = Math.imul(seed ^ (seed >>> 15), 1 | seed); z = (z + Math.imul(z ^ (z >>> 7), 61 | z)) ^ z; return ((z ^ (z >>> 14)) >>> 0) / 4294967296; }; }
function dayIndex(kl: Kline[]): Map<number, number[]> {
  const m = new Map<number, number[]>();
  for (let i = 0; i < kl.length; i++) { const d = Math.floor(kl[i].closeTime / 86_400_000); const a = m.get(d); if (a) a.push(i); else m.set(d, [i]); }
  return m;
}

interface ExitRes { r: number; exitIdx: number; why: "stop" | "tp" | "lock" | "time" }
function exitFor(kl: Kline[], start: number, entry: number, side: Side, kind: "lock" | "fixed"): ExitRes {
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
      return { r: (kind === "lock" && armed ? 0.8 : -1) - cost, exitIdx: i, why: kind === "lock" && armed ? "lock" : "stop" };
    }
    if (kind === "lock" && !armed && (isLong ? b.high >= touch : b.low <= touch)) armed = true;
    if (isLong ? b.high >= tp : b.low <= tp) {
      const cost = TAKER_ENTRY_R + TARGET_COST_R + fund;
      return { r: 2 - cost, exitIdx: i, why: "tp" };
    }
  }
  const j = Math.min(kl.length, start + MAX_HOLD) - 1;
  const runR = ((isLong ? kl[j].close - entry : entry - kl[j].close) / entry) / SL_PCT;
  let armed2 = false;
  if (kind === "lock") for (let i = start; i <= j; i++) { const b = kl[i]; if (isLong ? b.high >= touch : b.low <= touch) { armed2 = true; break; } }
  const gr = kind === "lock" && armed2 ? Math.max(0.8, runR) : runR;
  const cost = TAKER_ENTRY_R + STOP_COST_R + (j - start + 1) * FUNDING_PER_BAR_R;
  return { r: gr - cost, exitIdx: j, why: "time" };
}
interface BT { pair: string; side: Side; t: number; exitTime: number; r: number; why: ExitRes["why"] }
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
  console.log("════════ 15m EMA SWEET SPOT — fast×slow grid, MACD 15/26/11, 4H EMA75 + advisors ON ════════");

  // ---- data load (identical rails to the sweep/ablation labs) ----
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

  // ---- per-pair static series (MACD + ATR fixed; EMA arrays per fast/slow computed inside the loop) ----
  interface PairCtx { kl: Kline[]; days: Map<number, number[]>; closes: number[]; tr: number[]; atr: number[]; atrSma: number[]; hist: number[] }
  const S = new Map<string, PairCtx>();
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
    S.set(p, { kl, days: dayIndex(kl), closes, tr, atr, atrSma, hist: macdHistogram(closes, 15, 26, 11) });
  }

  // ---- the sweep ----
  const rand = mulberry32(0xacd5ee7);
  const FASTS = [5, 6, 7, 8, 9, 10, 12, 15] as const;
  const SLOWS = [15, 21, 30, 40, 50, 60] as const;
  interface Raw { pair: string; idx: number; side: Side; t: number; lad: { hit1: number }; incR: number; placebo: number[]; day: number }
  interface Cell { f: number; s: number; n: number; lock: ReturnType<typeof stats>; fix: ReturnType<typeof stats>; nullT: number; robust: number }
  const cells: Cell[] = [];
  for (const f of FASTS) {
    for (const s of SLOWS) {
      if (s <= f) continue;
      const pool: Raw[] = [];
      for (const [p, c] of S) {
        const { kl, days, closes, atr, atrSma, hist } = c;
        const emaF = emaSeeded(closes, f), emaS = emaSeeded(closes, s);
        let busy = -1, flatFrom = -Infinity;
        for (let i = WARMUP; i < kl.length - 1; i++) {
          const t = kl[i].closeTime;
          if (t < ERA_START || t > ERA_END || !universeAt(p, t)) continue;
          const sig = proxySignalAt(closes, i, { hist, emaFastArr: emaF, emaSlowArr: emaS });
          if (!sig || !allowed75(p, sig.side, t) || !advisorOk(p, sig.side, t)) continue;
          if (!(Number.isFinite(atr[i]) && Number.isFinite(atrSma[i]) && atr[i] < atrSma[i])) continue;
          const idx = i + 1;
          if (idx >= kl.length - 1 || idx <= busy || t < flatFrom) continue;
          const entry = kl[idx].open;
          const day = Math.floor(t / 86_400_000);
          const place: number[] = [];
          const dpool = days.get(day) ?? [];
          for (let d = 0; d < PLACEBO_DRAWS; d++) {
            if (!dpool.length) break;
            const j = dpool[Math.floor(rand() * dpool.length)];
            place.push(exitFor(kl, j + 1, kl[j + 1].open, sig.side, "lock").r >= 1 ? 1 : 0);
          }
          const ex = exitFor(kl, idx, entry, sig.side, "lock");
          pool.push({ pair: p, idx, side: sig.side, t, lad: { hit1: ex.r >= 1 ? 1 : 0 }, incR: ex.r, placebo: place, day });
          busy = ex.exitIdx;
          flatFrom = kl[ex.exitIdx].closeTime + COOLDOWN_MS;
        }
      }
      // sequential books from the pool (per-pair occupancy)
      const bookOf = (kind: "lock" | "fixed"): BT[] => {
        const byPair = new Map<string, Raw[]>();
        for (const g of pool) { const a = byPair.get(g.pair); if (a) a.push(g); else byPair.set(g.pair, [g]); }
        const out: BT[] = [];
        for (const [p, list] of byPair) {
          list.sort((a, b) => a.idx - b.idx);
          const kl = S.get(p)!.kl;
          let busy = -1, flatFrom = -Infinity;
          for (const sg of list) {
            if (sg.idx <= busy || sg.t < flatFrom) continue;
            const ex = exitFor(kl, sg.idx, kl[sg.idx].open, sg.side, kind);
            out.push({ pair: p, side: sg.side, t: sg.t, exitTime: kl[ex.exitIdx].closeTime, r: ex.r, why: ex.why });
            busy = ex.exitIdx;
            flatFrom = kl[ex.exitIdx].closeTime + COOLDOWN_MS;
          }
        }
        return out;
      };
      const lock = stats(bookOf("lock"));
      const fix = stats(bookOf("fixed"));
      // placebo null: per day, gated mean hit-rate minus random same-day same-side mean
      let num = 0, den = 0;
      const byDay = new Map<number, Raw[]>();
      for (const g of pool) { const a = byDay.get(g.day); if (a) a.push(g); else byDay.set(g.day, [g]); }
      for (const [, list] of byDay) {
        const pj = list[0].placebo;
        if (!pj.length) continue;
        const gm = list.reduce((a, v) => a + v.lad.hit1, 0) / list.length;
        const pm = pj.reduce((a, v) => a + v, 0) / pj.length;
        const w = list.length + pj.length;
        num += (gm - pm) * w; den += w;
      }
      const diffPct = den > 0 ? (num / den) * 100 : NaN;
      const varSum = (byDay.size * (100 * 100)) / Math.max(den, 1);
      const nullT = Number.isFinite(diffPct) ? diffPct / Math.sqrt(varSum) : NaN;
      cells.push({ f, s, n: lock.n, lock, fix, nullT, robust: NaN });
    }
  }

  // neighbor robustness: FIX net/t minus worst neighbor (grid adjacency incl. diagonal)
  for (const c of cells) {
    let worst = Infinity;
    for (const d of cells) {
      if (d === c) continue;
      if (Math.abs(d.f - c.f) <= 2 && Math.abs(d.s - c.s) <= 9) worst = Math.min(worst, d.fix.netPerT);
    }
    c.robust = Number.isFinite(worst) ? c.fix.netPerT - worst : NaN;
  }

  const rank = [...cells].sort((a, b) => (Number.isNaN(b.robust) ? -9 : b.robust) - (Number.isNaN(a.robust) ? -9 : a.robust));
  const parity = cells.find((c) => c.f === 7 && c.s === 30);
  console.log(`\nPARITY CHECK (7/30 vs ablation anchor): LOCK ${parity ? `${parity.lock.n}t ${r3(parity.lock.netPerT)}` : "missing"} (want 1603t +0.008) · FIXED ${parity ? `${parity.fix.n}t ${r3(parity.fix.netPerT)}` : "missing"} (want 1535t +0.020)`);

  console.log("\n── TOP 12 by robustness ──");
  console.log("fast/slow   n     LOCK net/t  FIX net/t   maxDD   PF     null t   robust");
  for (const c of rank.slice(0, 12)) {
    console.log(
      `${String(c.f).padStart(2)}/${String(c.s).padStart(2)}      ${String(c.n).padStart(5)}   ${r3(c.lock.netPerT).padStart(8)}   ${r3(c.fix.netPerT).padStart(8)}  ${c.fix.maxDD.toFixed(0).padStart(5)}R  ${Number.isFinite(c.fix.pf) ? c.fix.pf.toFixed(3) : " —"}   ${c.nullT.toFixed(2).padStart(6)}   ${r3(c.robust)}`,
    );
  }
  console.log("\n── shipped reference + full grid tails ──");
  for (const c of [...cells].sort((a, b) => b.fix.netPerT - a.fix.netPerT).slice(-6)) {
    console.log(
      `${String(c.f).padStart(2)}/${String(c.s).padStart(2)}      ${String(c.n).padStart(5)}   ${r3(c.lock.netPerT).padStart(8)}   ${r3(c.fix.netPerT).padStart(8)}  ${c.fix.maxDD.toFixed(0).padStart(5)}R  ${Number.isFinite(c.fix.pf) ? c.fix.pf.toFixed(3) : " —"}   ${c.nullT.toFixed(2).padStart(6)}   ${r3(c.robust)}`,
    );
  }

  // winner deep-dive: halves, sides, month stability, drop-one robustness
  const win = rank[0];
  if (win && Number.isFinite(win.robust)) {
    console.log(`\n── winner deep-dive: EMA ${win.f}/${win.s} ──`);
    // rebuild winner pool to reuse per-trade records
    const pool2: BT[] = [];
    for (const [p, c] of S) {
      const { kl, closes, atr, atrSma, hist } = c;
      const emaF = emaSeeded(closes, win.f), emaS = emaSeeded(closes, win.s);
      let busy = -1, flatFrom = -Infinity;
      for (let i = WARMUP; i < kl.length - 1; i++) {
        const t = kl[i].closeTime;
        if (t < ERA_START || t > ERA_END || !universeAt(p, t)) continue;
        const sig = proxySignalAt(closes, i, { hist, emaFastArr: emaF, emaSlowArr: emaS });
        if (!sig || !allowed75(p, sig.side, t) || !advisorOk(p, sig.side, t)) continue;
        if (!(Number.isFinite(atr[i]) && Number.isFinite(atrSma[i]) && atr[i] < atrSma[i])) continue;
        const idx = i + 1;
        if (idx >= kl.length - 1 || idx <= busy || t < flatFrom) continue;
        const ex = exitFor(kl, idx, kl[idx].open, sig.side, "fixed");
        pool2.push({ pair: p, side: sig.side, t, exitTime: kl[ex.exitIdx].closeTime, r: ex.r, why: ex.why });
        busy = ex.exitIdx;
        flatFrom = kl[ex.exitIdx].closeTime + COOLDOWN_MS;
      }
    }
    const oos = pool2.filter((t) => t.t < IS_START), is = pool2.filter((t) => t.t >= IS_START);
    const mp = (a: BT[]) => (a.length ? a.reduce((x, t) => x + t.r, 0) / a.length : NaN);
    console.log(`FIXED book: ${pool2.length}t · net/t ${r3(mp(pool2))} · OOS ${r3(mp(oos))} (${oos.length}t) · IS ${r3(mp(is))} (${is.length}t)`);
    const longs = pool2.filter((t) => t.side === "LONG"), shorts = pool2.filter((t) => t.side === "SHORT");
    console.log(`longs ${r3(mp(longs))} (${longs.length}t) · shorts ${r3(mp(shorts))} (${shorts.length}t)`);
    const months = new Map<string, number[]>();
    for (const t of pool2) { const m = new Date(t.t).toISOString().slice(0, 7); const a = months.get(m); if (a) a.push(t.r); else months.set(m, [t.r]); }
    const mline = [...months.entries()].sort().map(([m, rs]) => `${m.slice(5)}:${r3(rs.reduce((a, v) => a + v, 0) / rs.length)}`).join("  ");
    console.log(`month net/t: ${mline}`);
    const why = new Map<string, number>();
    for (const t of pool2) why.set(t.why, (why.get(t.why) ?? 0) + 1);
    console.log(`exits: ${[...why.entries()].map(([k, v]) => `${k} ${v}`).join(" · ")}`);
  }

  console.log(`\nelapsed ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

main().catch((e) => { console.error(e); process.exit(1); });
