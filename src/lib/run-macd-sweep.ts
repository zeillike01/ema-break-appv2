/**
 * MACD SWEET-SPOT SWEEP — the trigger's own parameters, measured. (2026-09-13)
 *
 * The proxy flip runs MACD(12,26,10) + an EMA7/30 gate; 12/26/9 was inherited
 * from the classic and 10 was picked in an earlier 16-set sweep. Before adding
 * any confluence, the trigger itself gets the full grid on the project's rails:
 *
 *   grid   fast ∈ {6,8,10,12,15} × slow ∈ {18,21,26,30,34} × signal ∈ {8,9,10,11}
 *          (80 cells; slow > fast enforced — 4 invalid combos dropped)
 *   stack  shipped: 4H EMA75 gate + 4H+1H advisors ON (as the user requires)
 *          + tight-ATR gate + sequential 1-pos/pair + 1h cooldown + costs.ts
 *   exits  BOTH kinds per the audit lesson: lab LOCK and live FIXED
 *   null   same-day same-side placebo on the FLIP property itself per cell
 *          (is this cell's flip better than a random same-side entry?)
 *   parity shipped 12/26/10 must reproduce 1,694t/+11.361R (LOCK)
 *
 * Robustness = plateau, not spike: a cell's score is its FIXED net/t MINUS the
 * worst of its grid neighbours (±1 step on each axis). The sweet spot is the
 * highest-scoring region, and the pick must survive dropping any single month.
 *
 * Usage: bun run src/lib/run-macd-sweep.ts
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
      return { r: (kind === "lock" && armed ? 0.8 : -1) - cost, exitIdx: i, why: kind === "lock" && armed ? "LOCK" : "SL" };
    }
    if (kind === "lock" && !armed && (isLong ? b.high >= touch : b.low <= touch)) armed = true;
    if (isLong ? b.high >= tp : b.low <= tp) {
      const cost = TAKER_ENTRY_R + TARGET_COST_R + fund;
      return { r: 2 - cost, exitIdx: i, why: "TP" };
    }
  }
  const j = Math.min(kl.length, start + MAX_HOLD) - 1;
  const runR = ((isLong ? kl[j].close - entry : entry - kl[j].close) / entry) / SL_PCT;
  let armed2 = false;
  if (kind === "lock") for (let i = start; i <= j; i++) { const b = kl[i]; if (isLong ? b.high >= touch : b.low <= touch) { armed2 = true; break; } }
  const gr = kind === "lock" && armed2 ? Math.max(0.8, runR) : runR;
  const cost = TAKER_ENTRY_R + STOP_COST_R + (j - start + 1) * FUNDING_PER_BAR_R;
  return { r: gr - cost, exitIdx: j, why: "TIME" };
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

interface BT { pair: string; side: Side; t: number; exitTime: number; r: number; why: string }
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
  if (!used) return { diff: NaN, t: 0 };
  const diff = (gs - ps) / used;
  let acc = 0;
  for (const arr of byDay.values()) { const m = arr.reduce((a, b) => a + b, 0) / arr.length; acc += (arr.length * (m - diff)) ** 2; }
  const se = Math.sqrt(acc) / used;
  return { diff, t: se > 0 ? diff / se : 0 };
}

interface Raw { pair: string; idx: number; side: Side; t: number; lad: { hit1: number }; incR: number; placebo: number[]; day: number }

async function main(): Promise<void> {
  const t0 = Date.now();
  console.log("════════ MACD SWEET-SPOT SWEEP — 80 cells, advisors ON, both exits ════════");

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

  // Advisors: computed ONCE — they don't depend on the 15m MACD grid.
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
  console.log(`advisors (4H+1H, ON for every cell) in ${((Date.now() - t0) / 1000).toFixed(0)}s`);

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

  interface PairCtx { kl: Kline[]; days: Map<number, number[]>; tr: number[]; atr: number[]; atrSma: number[]; emaF: number[]; emaS: number[]; closes: number[] }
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
    ctx.set(p, { kl, days: dayIndex(kl), tr, atr, atrSma, emaF: emaSeeded(closes, PROXY_EMA_FAST), emaS: emaSeeded(closes, PROXY_EMA_SLOW), closes });
  }

  const rand = mulberry32(0xacd5ee7);
  const FASTS = [6, 8, 10, 12, 15] as const;
  const SLOWS = [18, 21, 26, 30, 34] as const;
  const SIGNALS = [8, 9, 10, 11] as const;
  interface Cell { f: number; s: number; g: number; n: number; lock: ReturnType<typeof stats>; fix: ReturnType<typeof stats>; nullT: number }
  const cells: Cell[] = [];
  for (const f of FASTS) {
    for (const s of SLOWS) {
      if (s <= f) continue;
      for (const g of SIGNALS) {
        const pool: Raw[] = [];
        for (const [p, c] of ctx) {
          const { kl, days, emaF, emaS, closes, atr, atrSma } = c;
          const hist = macdHistogram(closes, f, s, g);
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
              place.push(ladderFor(kl, j + 1, kl[j + 1].open, sig.side).hit1 >= 0 ? 1 : 0);
            }
            pool.push({ pair: p, idx, side: sig.side, t, lad: ladderFor(kl, idx, entry, sig.side), incR: exitFor(kl, idx, entry, sig.side, "lock").r, placebo: place, day });
            const ex = exitFor(kl, idx, entry, sig.side, "lock");
            busy = ex.exitIdx;
            flatFrom = kl[ex.exitIdx].closeTime + COOLDOWN_MS;
          }
        }
        // sequential books from the pool
        const bookOf = (kind: "lock" | "fixed"): BT[] => {
          const byPair = new Map<string, Raw[]>();
          for (const g2 of pool) { const a = byPair.get(g2.pair); if (a) a.push(g2); else byPair.set(g2.pair, [g2]); }
          const out: BT[] = [];
          for (const [p, list] of byPair) {
            list.sort((a, b) => a.idx - b.idx);
            const kl = ctx.get(p)!.kl;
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
        const nl = placeboDiff(pool);
        cells.push({ f, s, g, n: lock.n, lock, fix, nullT: nl.t });
      }
    }
  }

  // parity anchor
  const shipped = cells.find((c) => c.f === 12 && c.s === 26 && c.g === 10);
  if (shipped) console.log(`\nPARITY 12/26/10: LOCK ${shipped.n}t/${r3(shipped.lock.net)}R (anchor 1694/+11.361) · FIXED net/t ${r3(shipped.fix.netPerT)}`);

  // robustness: FIXED net/t minus worst neighbour (±1 step per axis)
  const idxOf = (f: number, s: number, g: number) => cells.findIndex((c) => c.f === f && c.s === s && c.g === g);
  const scored = cells.map((c) => {
    const neigh: number[] = [];
    for (const df of [-1, 0, 1]) for (const ds of [-1, 0, 1]) for (const dg of [-1, 0, 1]) {
      if (!df && !ds && !dg) continue;
      const fi = FASTS.indexOf(c.f as typeof FASTS[number]) + df;
      const si = SLOWS.indexOf(c.s as typeof SLOWS[number]) + ds;
      const gi = SIGNALS.indexOf(c.g as typeof SIGNALS[number]) + dg;
      if (fi < 0 || si < 0 || gi < 0 || fi >= FASTS.length || si >= SLOWS.length || gi >= SIGNALS.length) continue;
      const ff = FASTS[fi], ss = SLOWS[si], gg = SIGNALS[gi];
      if (ss <= ff) continue;
      const j = idxOf(ff, ss, gg);
      if (j >= 0) neigh.push(cells[j].fix.netPerT);
    }
    const worst = neigh.length ? Math.min(...neigh) : NaN;
    return { ...c, robust: Number.isFinite(worst) ? c.fix.netPerT - worst : NaN };
  });
  const top = [...scored].sort((a, b) => (b.robust || -9) - (a.robust || -9)).slice(0, 12);
  console.log("\n── TOP by ROBUSTNESS (FIX net/t − worst neighbour) ──");
  console.log("fast/slow/sig   n     LOCK net/t  FIX net/t   maxDD   PF     null t   robust");
  for (const c of top) {
    console.log(
      `${String(c.f).padStart(2)}/${String(c.s).padStart(2)}/${String(c.g).padStart(2)}      ${String(c.n).padStart(5)}   ${r3(c.lock.netPerT).padStart(8)}   ${r3(c.fix.netPerT).padStart(8)}  ${c.fix.maxDD.toFixed(0).padStart(5)}R  ${Number.isFinite(c.fix.pf) ? c.fix.pf.toFixed(3) : " —"}   ${c.nullT.toFixed(2).padStart(6)}   ${r3(c.robust)}`,
    );
  }
  console.log("\n── BOTTOM 5 (context) ──");
  for (const c of [...scored].sort((a, b) => (a.robust || 9) - (b.robust || 9)).slice(0, 5)) {
    console.log(
      `${String(c.f).padStart(2)}/${String(c.s).padStart(2)}/${String(c.g).padStart(2)}      ${String(c.n).padStart(5)}   ${r3(c.lock.netPerT).padStart(8)}   ${r3(c.fix.netPerT).padStart(8)}  ${c.fix.maxDD.toFixed(0).padStart(5)}R  ${Number.isFinite(c.fix.pf) ? c.fix.pf.toFixed(3) : " —"}   ${c.nullT.toFixed(2).padStart(6)}   ${r3(c.robust)}`,
    );
  }
  // month-drop stability for the top cell
  const bestCell = top[0];
  {
    const months = ["2026-03", "2026-04", "2026-05", "2026-06", "2026-07", "2026-08", "2026-09"];
    console.log(`\n── month-drop stability, best cell ${bestCell.f}/${bestCell.s}/${bestCell.g} ──`);
    // recompute trades for the best cell and drop each month
    const pool: Raw[] = [];
    for (const [p, c] of ctx) {
      const { kl, days, emaF, emaS, closes, atr, atrSma } = c;
      const hist = macdHistogram(closes, bestCell.f, bestCell.s, bestCell.g);
      let busy = -1, flatFrom = -Infinity;
      for (let i = WARMUP; i < kl.length - 1; i++) {
        const t = kl[i].closeTime;
        if (t < ERA_START || t > ERA_END || !universeAt(p, t)) continue;
        const sig = proxySignalAt(closes, i, { hist, emaFastArr: emaF, emaSlowArr: emaS });
        if (!sig || !allowed75(p, sig.side, t) || !advisorOk(p, sig.side, t)) continue;
        if (!(Number.isFinite(atr[i]) && Number.isFinite(atrSma[i]) && atr[i] < atrSma[i])) continue;
        const idx = i + 1;
        if (idx >= kl.length - 1 || idx <= busy || t < flatFrom) continue;
        pool.push({ pair: p, idx, side: sig.side, t, lad: ladderFor(kl, idx, kl[idx].open, sig.side), incR: 0, placebo: [], day: Math.floor(t / 86_400_000) });
        const ex = exitFor(kl, idx, kl[idx].open, sig.side, "fixed");
        busy = ex.exitIdx;
        flatFrom = kl[ex.exitIdx].closeTime + COOLDOWN_MS;
      }
    }
    const byPair = new Map<string, Raw[]>();
    for (const g2 of pool) { const a = byPair.get(g2.pair); if (a) a.push(g2); else byPair.set(g2.pair, [g2]); }
    const all: (BT & { m: string })[] = [];
    for (const [p, list] of byPair) {
      list.sort((a, b) => a.idx - b.idx);
      const kl = ctx.get(p)!.kl;
      let busy = -1, flatFrom = -Infinity;
      for (const sg of list) {
        if (sg.idx <= busy || sg.t < flatFrom) continue;
        const ex = exitFor(kl, sg.idx, kl[sg.idx].open, sg.side, "fixed");
        all.push({ pair: p, side: sg.side, t: sg.t, exitTime: kl[ex.exitIdx].closeTime, r: ex.r, why: ex.why, m: new Date(sg.t).toISOString().slice(0, 7) });
        busy = ex.exitIdx;
        flatFrom = kl[ex.exitIdx].closeTime + COOLDOWN_MS;
      }
    }
    for (const m of months) {
      const kept = all.filter((x) => x.m !== m);
      const s = stats(kept);
      console.log(`  drop ${m}: ${String(s.n).padStart(5)}t  net/t ${r3(s.netPerT)}`);
    }
  }

  console.log(`\nelapsed ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

main().catch((e) => { console.error(e); process.exit(1); });
