/**
 * EMA GATE SWEEP — sweet spot for the 15m trend-agreement EMA pair. (2026-09-13)
 *
 * The flip trigger requires EMA7 > EMA30 (long) / EMA7 < EMA30 (short) on the
 * 15m — the noise filter the user asked to tune. MACD is FIXED at the adopted
 * sweet spot (15,26,11); advisors (4H L2/S1 + 1H L3.5/S2.5), 4H EMA75 and
 * tight-ATR stay ON for every cell — this sweep isolates ONLY the 15m gate pair.
 *
 * Promotion bar (stated before running):
 *   1. FIX net/t ABOVE the parity cell (7,30) = +0.020
 *   2. Positive neighbor robustness (beats its worst grid neighbor)
 *   3. Placebo null: gated − random(same-day, same-side, same-count) diff > 0 with t ≥ 2
 *   4. Both halves (OOS pre-Jun / IS Jun+) ≥ −0.005
 *
 * Parity: cell (7,30) must reproduce run-advisor-ablation NEW rows exactly:
 *   LOCK 1603t +0.008 · FIXED 1535t +0.020.
 *
 * Usage: bun run src/lib/run-ema-gate-sweep.ts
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
const FASTS = [3, 5, 7, 9, 12, 15];
const SLOWS = [15, 20, 30, 40, 50, 60, 80];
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
  console.log(`════════ 15m EMA GATE SWEEP — MACD(${MACD_F}/${MACD_S}/${MACD_G}) fixed, advisors+EMA75+tightATR ON ════════`);
  console.log(`bar: gate = EMA_fast vs EMA_slow on 15m closes; grid ${FASTS.length}×${SLOWS.length} (f<s); promotion = beat (7,30) parity +0.020 FIX`);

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

  interface PC { kl: Kline[]; hist: number[]; emas: Map<number, number[]>; tr: number[]; atr: number[]; atrSma: number[] }
  const S = new Map<string, PC>();
  const ALL_PERIODS = [...new Set([...FASTS, ...SLOWS])];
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
    const emas = new Map<number, number[]>();
    for (const per of ALL_PERIODS) emas.set(per, emaSeeded(closes, per));
    S.set(p, { kl, hist, emas, tr, atr, atrSma });
  }

  const book = (f: number, s: number, kind: "lock" | "fixed", useGate: boolean) => {
    const out: BT[] = [];
    for (const [p, pc] of S) {
      const { kl, hist, emas, atr, atrSma } = pc;
      const efArr = useGate ? emas.get(f)! : null;
      const esArr = useGate ? emas.get(s)! : null;
      let busy = -1, flatFrom = -Infinity;
      for (let i = WARMUP; i < kl.length - 1; i++) {
        const t = kl[i].closeTime;
        if (t < ERA_START || t > ERA_END || !universeAt(p, t)) continue;
        const hp = hist[i - 1], hc = hist[i];
        if (!Number.isFinite(hp) || !Number.isFinite(hc)) continue;
        let side: Side | null = null;
        if (hp < 0 && hc >= 0) side = "LONG";
        else if (hp > 0 && hc <= 0) side = "SHORT";
        if (!side) continue;
        if (useGate && efArr && esArr) {
          const ef = efArr[i], es = esArr[i];
          if (!Number.isFinite(ef) || !Number.isFinite(es)) continue;
          if (side === "LONG" && !(ef > es)) continue;
          if (side === "SHORT" && !(ef < es)) continue;
        }
        if (!allowed75(p, side, t)) continue;
        if (!(Number.isFinite(atr[i]) && Number.isFinite(atrSma[i]) && atr[i] < atrSma[i])) continue;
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

  // Pool for finalist placebo nulls: all flips passing EMA75+tightATR+advisors (NO EMA gate),
  // with independent (non-sequential) FIXED r. Book trades ⊆ pool candidates.
  interface Cand { pair: string; side: Side; t: number; day: number; stratum: string; r: number }
  const pool: Cand[] = [];
  for (const [p, pc] of S) {
    const { kl, hist, atr, atrSma } = pc;
    for (let i = WARMUP; i < kl.length - 1; i++) {
      const t = kl[i].closeTime;
      if (t < ERA_START || t > ERA_END || !universeAt(p, t)) continue;
      const hp = hist[i - 1], hc = hist[i];
      if (!Number.isFinite(hp) || !Number.isFinite(hc)) continue;
      let side: Side | null = null;
      if (hp < 0 && hc >= 0) side = "LONG";
      else if (hp > 0 && hc <= 0) side = "SHORT";
      if (!side) continue;
      if (!allowed75(p, side, t)) continue;
      if (!(Number.isFinite(atr[i]) && Number.isFinite(atrSma[i]) && atr[i] < atrSma[i])) continue;
      if (!advisorOk(p, side, t)) continue;
      const idx = i + 1;
      if (idx >= kl.length - 1) continue;
      const ex = exitFor(kl, idx, kl[idx].open, side, "fixed");
      const day = Math.floor(t / DAY_MS);
      pool.push({ pair: p, side, t, day, stratum: `${day}|${side}`, r: ex.r });
    }
  }
  const poolByStratum = new Map<string, Cand[]>();
  for (const c of pool) { const a = poolByStratum.get(c.stratum) ?? []; a.push(c); poolByStratum.set(c.stratum, a); }
  console.log(`pool (post EMA75+tightATR+advisors, pre-EMA-gate): ${pool.length} candidates`);

  const baselineLock = book(0, 0, "lock", false), baselineFix = book(0, 0, "fixed", false);
  const sbL = stats(baselineLock), sbF = stats(baselineFix);
  console.log(`\nBASELINE no EMA gate:  LOCK ${sbL.n}t ${r3(sbL.netPerT)} DD ${sbL.maxDD.toFixed(0)}R · FIXED ${sbF.n}t ${r3(sbF.netPerT)} DD ${sbF.maxDD.toFixed(0)}R PF ${sbF.pf.toFixed(3)}`);

  interface Cell { f: number; s: number; lock: ReturnType<typeof stats>; fix: ReturnType<typeof stats>; trades: BT[] }
  const cells: Cell[] = [];
  for (const f of FASTS) for (const s of SLOWS) {
    if (f >= s) continue;
    const lockTr = book(f, s, "lock", true);
    const fixTr = book(f, s, "fixed", true);
    cells.push({ f, s, lock: stats(lockTr), fix: stats(fixTr), trades: fixTr });
  }
  const parity = cells.find((c) => c.f === 7 && c.s === 30)!;
  const parityOk = parity.lock.n === 1603 && r3(parity.lock.netPerT) === "+0.008" && parity.fix.n === 1535 && r3(parity.fix.netPerT) === "+0.020";
  console.log(`PARITY (7,30): LOCK ${parity.lock.n}t ${r3(parity.lock.netPerT)} · FIXED ${parity.fix.n}t ${r3(parity.fix.netPerT)} → ${parityOk ? "EXACT MATCH ✓" : "MISMATCH ✗ (results untrusted)"}`);

  const key = (f: number, s: number) => `${f}/${s}`;
  const cellMap = new Map(cells.map((c) => [key(c.f, c.s), c]));
  const fixOf = (f: number, s: number) => cellMap.get(key(f, s))?.fix.netPerT ?? NaN;
  for (const c of cells) {
    const nb: number[] = [];
    const fi = FASTS.indexOf(c.f), si = SLOWS.indexOf(c.s);
    for (const [f2, s2] of [[FASTS[fi - 1], c.s], [FASTS[fi + 1], c.s], [c.f, SLOWS[si - 1]], [c.f, SLOWS[si + 1]]] as [number | undefined, number][]) {
      if (f2 === undefined || f2 >= s2 || f2 <= 0) continue;
      const v = fixOf(f2, s2);
      if (Number.isFinite(v)) nb.push(v);
    }
    (c as Cell & { rob: number }).rob = nb.length ? c.fix.netPerT - Math.min(...nb) : NaN;
  }

  const sorted = [...cells].sort((a, b) => ((b as Cell & { rob: number }).rob) - ((a as Cell & { rob: number }).rob));
  console.log(`\n── GRID by neighbor-robustness (FIX net/t − worst neighbor) ──`);
  console.log(`  fast/slow |    n   |  LOCK net/t |  FIX net/t |  maxDD |  PF    | rob`);
  for (const c of sorted.slice(0, 15)) {
    const rob = (c as Cell & { rob: number }).rob;
    console.log(`  ${String(c.f).padStart(3)}/${String(c.s).padStart(3)} | ${String(c.fix.n).padStart(5)}t |   ${r3(c.lock.netPerT)}   |   ${r3(c.fix.netPerT)}  | ${c.fix.maxDD.toFixed(0).padStart(4)}R | ${c.fix.pf.toFixed(3)}  | ${Number.isFinite(rob) ? (rob >= 0 ? "+" : "−") + Math.abs(rob).toFixed(3) : "  —  "}`);
  }
  console.log(`  ... (7,30) shipped: FIX ${r3(parity.fix.netPerT)} · rank ${sorted.findIndex((c) => c.f === 7 && c.s === 30) + 1}/${cells.length}`);

  // Finalist battery: top 6 by robustness + top 4 by absolute FIX net/t + parity cell → placebo nulls
  const finalists = sorted.slice(0, 6);
  const byAbs = [...cells].sort((a, b) => b.fix.netPerT - a.fix.netPerT).slice(0, 4);
  for (const c of byAbs) if (!finalists.some((x) => x.f === c.f && x.s === c.s)) finalists.push(c);
  if (!finalists.some((c) => c.f === 7 && c.s === 30)) finalists.push(parity);
  console.log(`\n── FINALIST PLACEBO NULL (gated − random same-day/side same-count, FIXED, 400 reps) ──`);
  console.log(`  cell      |  gated −random      |  t     |  OOS   |  IS`);
  const REPS = 400;
  for (const c of finalists) {
    const strata = new Map<string, number[]>();
    for (const t of c.trades) { const k = `${Math.floor(t.t / DAY_MS)}|${t.side}`; const a = strata.get(k) ?? []; a.push(t.r); strata.set(k, a); }
    const n = c.trades.length || 1;
    const gatedNet = c.fix.net;
    const diffs: number[] = [];
    const rng = mulberry32(0x9e3779b9 ^ (c.f * 7919 + c.s));
    for (let rep = 0; rep < REPS; rep++) {
      let pnet = 0;
      for (const [str, rs] of strata) {
        const cand = poolByStratum.get(str);
        if (!cand || cand.length < rs.length) { pnet += rs.reduce((a, v) => a + v, 0); continue; }
        for (let m = 0; m < rs.length; m++) { const j = m + Math.floor(rng() * (cand.length - m)); const tmp = cand[m]; cand[m] = cand[j]; cand[j] = tmp; pnet += cand[m].r; }
      }
      diffs.push(gatedNet / n - pnet / n);
    }
    const mean = diffs.reduce((a, v) => a + v, 0) / REPS;
    const sd = Math.sqrt(diffs.reduce((a, v) => a + (v - mean) ** 2, 0) / (REPS - 1)) || 1e-9;
    const oos = c.trades.filter((t) => t.t < IS_START), is = c.trades.filter((t) => t.t >= IS_START);
    const moos = oos.length ? oos.reduce((a, t) => a + t.r, 0) / oos.length : NaN;
    const mis = is.length ? is.reduce((a, t) => a + t.r, 0) / is.length : NaN;
    console.log(`  ${String(c.f).padStart(3)}/${String(c.s).padStart(3)}   | ${r3(mean)} ± ${sd.toFixed(3)}  | ${(mean / sd >= 0 ? "" : "−") + Math.abs(mean / sd).toFixed(2)} | ${r3(moos)} | ${r3(mis)}`);
  }

  // Monthly shape of the best robustness cell
  const champ = sorted[0];
  const months = new Map<string, { net: number; n: number }>();
  for (const t of champ.trades) {
    const k = new Date(t.t).toISOString().slice(0, 7);
    const m = months.get(k) ?? { net: 0, n: 0 };
    m.net += t.r; m.n++; months.set(k, m);
  }
  console.log(`\n── monthly shape of champion ${champ.f}/${champ.s} (FIXED) ──`);
  for (const [k, m] of [...months.entries()].sort()) console.log(`  ${k}  ${r3(m.n ? m.net / m.n : NaN)} /t  (${m.n}t)`);
  const negMonths = [...months.values()].filter((m) => m.net < 0).length;
  console.log(`  negative months: ${negMonths}/${months.size}`);

  console.log(`\nelapsed ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

main().catch((e) => { console.error(e); process.exit(1); });
