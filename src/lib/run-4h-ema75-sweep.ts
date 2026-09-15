/**
 * 4H EMA75 PERIOD SWEEP — is the spec'd 75 the right period? (2026-09-13)
 *
 * The 4H EMA75 regime gate is the original spec's filter and the only gate
 * every ablation credited (+0.042R/t marginal). But 75 was never measured
 * against its neighbours — it entered the project as a given. This lab sweeps
 * the period on the SAME pool (flip × advisors × tight-ATR, no HTF gate) with
 * the project's full discipline:
 *
 *   · parity anchor: the EMA75 arm MUST reproduce the audited books
 *     (1,694t/+11.361R LOCK · 1,609t/−19.349R FIXED) — proving the sweep's
 *     EMA construction is the audited one before any comparison means anything;
 *   · every period gets a same-day same-side placebo null row
 *     (promotion: diff > 0 and t ≥ 2) AND sequential books under BOTH exits;
 *   · identity recombination per partition.
 *
 * Reading rule (project-standard): gate value = turnover-removal ratio, not
 * raw net. Smaller pools on a negative-timing trigger "look better" by betting
 * less; net/t and the null row are the honest comparators.
 *
 * Usage: bun run src/lib/run-4h-ema75-sweep.ts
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

/** Causal price-vs-EMA(side) lookup on closed HTF bars — the audited construction. */
function emaSideLookup(klHtf: Kline[], period: number) {
  const closes = klHtf.map((k) => k.close);
  const ema = emaSeeded(closes, period);
  const t = klHtf.map((k) => k.closeTime);
  return (tt: number, side: Side): boolean | undefined => {
    let lo = 0, hi = t.length - 1, best = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (t[mid] <= tt) { best = mid; lo = mid + 1; } else hi = mid - 1; }
    if (best < 0 || !Number.isFinite(ema[best])) return undefined;
    return side === "LONG" ? closes[best] > ema[best] : closes[best] < ema[best];
  };
}

async function main(): Promise<void> {
  const t0 = Date.now();
  console.log("════════ 4H EMA PERIOD SWEEP — is 75 the right period? ════════");
  console.log("pool: flip × advisors × tight-ATR (no HTF gate). Null bar: diff>0, t≥2. Both exits.\n");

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

  // Period gates: the audited EMA75 plus its neighbours, all same construction.
  const PERIODS = [40, 50, 60, 75, 90, 100, 120] as const;
  const gates = new Map<number, Map<string, ReturnType<typeof emaSideLookup>>>();
  for (const P of PERIODS) {
    const m = new Map<string, ReturnType<typeof emaSideLookup>>();
    for (const [p, kl] of k4h) m.set(p, emaSideLookup(kl, P));
    gates.set(P, m);
  }
  const gateFn = (P: number) => (pair: string, side: Side, t: number): boolean => {
    const e = gates.get(P)!.get(pair);
    if (!e) return true; // fail-open, same as the labs' allowed75
    const v = e(t, side);
    return v === undefined ? true : v;
  };

  interface Raw { pair: string; idx: number; side: Side; t: number; lad: { hit1: number }; incR: number; placebo: number[]; day: number; pass: Map<number, boolean> }
  const pool: Raw[] = [];
  const rand = mulberry32(0x4e75aeed);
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
      const pass = new Map<number, boolean>();
      for (const P of PERIODS) pass.set(P, gateFn(P)(p, s.side, t));
      pool.push({
        pair: p, idx, side: s.side, t,
        lad: ladderFor(kl, idx, entry, s.side),
        incR: exitFor(kl, idx, entry, s.side, "lock").r,
        placebo: place, day, pass,
      });
    }
  }
  console.log(`pool (no HTF gate): ${pool.length} signals\n`);

  const booksFor = (keep: (g: Raw) => boolean, kind: "lock" | "fixed"): BookTrade[] => {
    const byPair = new Map<string, Raw[]>();
    for (const g of pool) {
      if (!keep(g)) continue;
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

  // parity anchor on the spec'd period
  const p75lock = stats(booksFor((g) => g.pass.get(75)!, "lock"));
  const p75fixed = stats(booksFor((g) => g.pass.get(75)!, "fixed"));
  console.log(`PARITY EMA75: LOCK ${p75lock.n}t/${r3(p75lock.net)}R (anchor 1694/+11.361) · FIXED ${p75fixed.n}t/${r3(p75fixed.net)}R (anchor 1609/−19.349)\n`);

  console.log("── SWEEP · books under both exits ──");
  console.log("period      n(LOCK)  LOCK net/t   maxDD    PF     |  n(FIX)  FIX net/t   maxDD    PF     |  null diff      t");
  for (const P of PERIODS) {
    const keep = (g: Raw) => g.pass.get(P)!;
    const sl = stats(booksFor(keep, "lock"));
    const sf = stats(booksFor(keep, "fixed"));
    const d = placeboDiff(pool.filter(keep));
    console.log(
      `EMA${String(P).padEnd(3)}     ${String(sl.n).padStart(5)}   ${r3(sl.netPerT).padStart(8)}  ${sl.maxDD.toFixed(0).padStart(5)}R  ${Number.isFinite(sl.pf) ? sl.pf.toFixed(3) : " —"}   |` +
      `  ${String(sf.n).padStart(5)}   ${r3(sf.netPerT).padStart(8)}  ${sf.maxDD.toFixed(0).padStart(5)}R  ${Number.isFinite(sf.pf) ? sf.pf.toFixed(3) : " —"}   |` +
      `  ${sgn(d.diff)} ±${(d.se * 100).toFixed(1)}  ${d.t.toFixed(2).padStart(6)}`,
    );
  }
  const d0 = placeboDiff(pool);
  console.log(`no gate     ${String(stats(booksFor(() => true, "lock")).n).padStart(5)}   ${r3(stats(booksFor(() => true, "lock")).netPerT).padStart(8)}   —       —    |  ${String(stats(booksFor(() => true, "fixed")).n).padStart(5)}   ${r3(stats(booksFor(() => true, "fixed")).netPerT).padStart(8)}    —       —    |  ${sgn(d0.diff)} ±${(d0.se * 100).toFixed(1)}  ${d0.t.toFixed(2).padStart(6)}`);

  // identity check on the spec'd period
  const idn = (P: number) => {
    const k = pool.filter((g) => g.pass.get(P)!), r = pool.filter((g) => !g.pass.get(P)!);
    return (k.length * placeboDiff(k).diff + r.length * placeboDiff(r).diff) / (k.length + r.length);
  };
  console.log(`\nidentity EMA75 kept+vetoed → ${sgn(idn(75))} (must equal no-gate ${sgn(d0.diff)})`);
  console.log("\nReading: gate value = the FIX net/t column vs EMA75's −0.012, and the null t. Raw net is turnover, not edge.");
  console.log(`elapsed ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

main().catch((e) => { console.error(e); process.exit(1); });
