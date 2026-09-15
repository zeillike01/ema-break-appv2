/**
 * RSI-DIV SOURCE SWEEP — 1H ADVISOR LAYER. (2026-09-13)
 *
 * The 4H sweep (run-rsi-div-lab.ts) picked "open". This is the mirror: all 13
 * Pine sources swept on the 1H advisor layer with the 4H family pinned OFF
 * (shipped), through the SHIPPED family semantics via rsiDivFlagsAt — on 1H
 * windows, hourly divergence age (CFG_1H.advisorDivergenceAgeBars = 12).
 *
 * Shipped 1H gate semantics (proven by the 4H lab's bit-exact parity): the 1H
 * leg reads BTC's 1H verdict ONLY (advisorVetoForMode mode "btc", thresholds
 * 3.5/2.5). So the 1H arm reconstructs BTC's stored 1H doc with the family's
 * votes added AND the status strings recomputed at the build-time thresholds
 * (CFG_1H inherits advisorVetoThreshold 2) — advisorVetoFor requires stored
 * === "veto", so votes alone can never flip an "ok" base row. The 4H leg is
 * passed through untouched (base pair+BTC, thresholds 2/1).
 *
 * Exactness: the family enters the vote sums ADDITIVELY with the same weights,
 * so base votes + weight × flags reproduces the armed advisor bit-for-bit.
 * Parity: family OFF must reproduce all four audited anchors.
 *
 * Usage: bun run src/lib/run-rsidiv-1h-lab.ts
 */

import type { Kline } from "./types";
import { getCachedKlines } from "./kline-cache";
import { advisorVetoForMode, rsiDivFlagsAt, ADVISOR_RSIDIV_SOURCES, evaluateAdvisor, type AdvisorRsiDivSource, type StoredAdvisorMetrics } from "./htf-advisor";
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
const CFG_4H_BASE = { advisorVetoThreshold: 2, advisorDivergenceAgeBars: 4, advisorVwapExtremePct: 3, advisorRsiExtreme: 70, advisorStrongWeight: 2, advisorWeakWeight: 0.5, advisorMacdEnabled: true, advisorMacdWeight: 1, advisorMacdFast: 6, advisorMacdSlow: 14, advisorMacdSignal: 10, advisorStochRsiEnabled: true, advisorStochRsiRsiPeriod: 14, advisorStochRsiStochPeriod: 14, advisorStochRsiKSmooth: 3, advisorStochRsiDSmooth: 3, advisorStochRsiUseD: true, advisorTfLabel: "4H" };
const CFG_1H = { ...CFG_4H_BASE, advisorDivergenceAgeBars: 12, advisorMacdWeight: 0.5, advisorStochRsiRsiPeriod: 8, advisorStochRsiStochPeriod: 8, advisorTfLabel: "1H" };
const SOURCES = ADVISOR_RSIDIV_SOURCES;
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

const PARITY: Record<string, { n: number; netPerT: number }> = {
  "12/26/10:lock": { n: 1694, netPerT: 0.007 },
  "12/26/10:fixed": { n: 1609, netPerT: -0.012 },
  "15/26/11:lock": { n: 1603, netPerT: 0.008 },
  "15/26/11:fixed": { n: 1535, netPerT: 0.020 },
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
  const gp = ts.filter((t) => t.r > 0).reduce((a, t) => a + t.r, 0);
  const gl = Math.abs(ts.filter((t) => t.r <= 0).reduce((a, t) => a + t.r, 0));
  return { n: ts.length, wr: (100 * ts.filter((t) => t.r > 0).length) / n, net, netPerT: net / n, maxDD: dd, pf: gp / (gl || 1) };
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

type Flags = { bearDiv: boolean; bullDiv: boolean; xDown: boolean; xUp: boolean };

async function main(): Promise<void> {
  const t0 = Date.now();
  console.log("════════ RSI-DIV SOURCE SWEEP — 1H advisor layer (4H pinned shipped) ════════");

  const k15 = new Map<string, Kline[]>(), k1h = new Map<string, Kline[]>(), k4h = new Map<string, Kline[]>();
  const since15 = ERA_START - (WARMUP + 60) * TF_MS["15m"];
  const since1h = ERA_START - 600 * TF_MS["1h"];
  const since4h = ERA_START - 300 * TF_MS["4h"];
  for (const p of [...DATA_PAIRS, "BTC"]) {
    try { const b = toK(await getCachedKlines(p, "15m", { startMs: since15, endMs: ERA_END })); if (b.length >= WARMUP + 10) k15.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "1h", { startMs: since1h, endMs: ERA_END })); if (b.length >= 200) k1h.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "4h", { startMs: since4h, endMs: ERA_END })); if (b.length >= 100) k4h.set(p, b); } catch { /* */ }
  }

  // ── Base advisor states: 4H for all pairs+BTC (leg untouched by the arm);
  // 1H for BTC only (the shipped 1H gate reads BTC's verdict ONLY — proven by
  // the 4H lab's bit-exact parity). Family OFF in both. ──
  const advisorStates = (kl: Kline[], cfg: Parameters<typeof evaluateAdvisor>[1]): Map<number, StoredAdvisorMetrics> => {
    const m = new Map<number, StoredAdvisorMetrics>();
    for (let i = 0; i < kl.length; i++) {
      const st = evaluateAdvisor(kl.slice(Math.max(0, i - ADV_WINDOW + 1), i + 1), cfg);
      if (st) m.set(st.barTime, { longStatus: st.long.status, longVotes: st.long.votes, longReasons: st.long.reasons, shortStatus: st.short.status, shortVotes: st.short.votes, shortReasons: st.short.reasons });
    }
    return m;
  };
  const base4h = new Map<string, Map<number, StoredAdvisorMetrics>>();
  for (const [p, kl] of k4h) base4h.set(p, advisorStates(kl, { ...CFG_4H_BASE, advisorRsiDivEnabled: false, advisorRsiDivWeight: 0 }));
  console.log(`4H base states in ${((Date.now() - t0) / 1000).toFixed(0)}s`);
  const btc1hKl = k1h.get("BTC");
  if (!btc1hKl) { console.log("BTC 1H klines missing — aborting."); return; }
  const base1hBtc = advisorStates(btc1hKl, { ...CFG_1H, advisorRsiDivEnabled: false, advisorRsiDivWeight: 0 });
  console.log(`1H BTC base states (${base1hBtc.size}) in ${((Date.now() - t0) / 1000).toFixed(0)}s`);

  // 1H flags for BTC: once per 1H bar × source. Hourly divergence age = 12.
  const flags1h = new Map<number, Record<string, Flags>>();
  const fireTally = new Map<string, { n: number; bear: number; bull: number; xd: number; xu: number }>();
  for (let i = ADV_WINDOW - 1; i < btc1hKl.length; i++) {
    const t = btc1hKl[i].closeTime;
    if (t < ERA_START || t > ERA_END) continue;
    const win = btc1hKl.slice(i - ADV_WINDOW + 1, i + 1);
    const per: Record<string, Flags> = {};
    for (const src of SOURCES) {
      const f = rsiDivFlagsAt(win, src, 5, 14, 12);
      per[src] = f;
      const ft = fireTally.get(src) ?? { n: 0, bear: 0, bull: 0, xd: 0, xu: 0 };
      ft.n++;
      if (f.bearDiv) ft.bear++;
      if (f.bullDiv) ft.bull++;
      if (f.xDown) ft.xd++;
      if (f.xUp) ft.xu++;
      fireTally.set(src, ft);
    }
    flags1h.set(t, per);
  }
  console.log(`\n  1H flag fire rates (BTC, share of 1H bars) — all-zero would mean the sweep is void:`);
  for (const [src, ft] of fireTally) {
    const pct = (x: number) => (100 * x) / (ft.n || 1);
    console.log(`    ${src.padEnd(6)} bearDiv ${pct(ft.bear).toFixed(1)}%  bullDiv ${pct(ft.bull).toFixed(1)}%  xDown ${pct(ft.xd).toFixed(1)}%  xUp ${pct(ft.xu).toFixed(1)}%`);
  }
  console.log("");

  const mkLookup = <T,>(m: Map<number, T>) => {
    const keys = [...m.keys()].sort((a, b) => a - b);
    return (t: number): T | undefined => {
      let lo = 0, hi = keys.length - 1, best = -1;
      while (lo <= hi) { const mid = (lo + hi) >> 1; if (keys[mid] <= t) { best = mid; lo = mid + 1; } else hi = mid - 1; }
      return best >= 0 ? m.get(keys[best]) : undefined;
    };
  };
  const base4hAt = new Map<string, (t: number) => StoredAdvisorMetrics | undefined>();
  for (const [p, m] of base4h) base4hAt.set(p, mkLookup(m));
  const base1hBtcAt = mkLookup(base1hBtc);
  const flags1hAt = mkLookup(flags1h);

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

  // Advisor gate: 4H leg UNTOUCHED (base pair+BTC, shipped 2/1). 1H leg =
  // BTC's stored 1H doc armed with weight × 1H flags, status recomputed at
  // the CFG_1H build thresholds (2/2), gated through the SHIPPED
  // advisorVetoForMode mode "btc" at the per-book thresholds 3.5/2.5.
  const makeAdvisorOk = (src: AdvisorRsiDivSource | null, rsiDivW: number) => (pair: string, side: Side, t: number): boolean => {
    const th4 = side === "LONG" ? 2 : 1;
    if (advisorVetoForMode(base4hAt.get(pair)?.(t), base4hAt.get("BTC")?.(t), side, th4, "both").status === "veto") return false;
    const th1 = side === "LONG" ? 3.5 : 2.5;
    const f1 = src && rsiDivW > 0 ? flags1hAt(t)?.[src] : undefined;
    let st1 = base1hBtcAt(t);
    if (st1 && f1) {
      const lv = (st1.longVotes ?? 0) + (f1.bearDiv ? rsiDivW : 0) + (f1.xDown ? rsiDivW : 0);
      const sv = (st1.shortVotes ?? 0) + (f1.bullDiv ? rsiDivW : 0) + (f1.xUp ? rsiDivW : 0);
      st1 = { ...st1, longVotes: lv, shortVotes: sv, longStatus: lv >= 2 ? "veto" : "ok", shortStatus: sv >= 2 ? "veto" : "ok" };
    }
    if (advisorVetoForMode(undefined, st1, side, th1, "btc").status === "veto") return false;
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

  const book = (f: number, slw: number, g: number, advisorOk: (pair: string, side: Side, t: number) => boolean, kind: "lock" | "fixed") => {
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

  // ── Parity: family OFF = audited anchors ──
  const okOff = makeAdvisorOk(null, 0);
  let parityOk = true;
  for (const [f, slw, g] of [[12, 26, 10], [15, 26, 11]] as const) {
    for (const kind of ["lock", "fixed"] as const) {
      const s = stats(book(f, slw, g, okOff, kind));
      const exp = PARITY[`${f}/${slw}/${g}:${kind}`];
      if (!exp) continue;
      const pass = s.n === exp.n && Math.abs(s.netPerT - exp.netPerT) <= 0.0005 + 1e-9;
      parityOk = parityOk && pass;
      console.log(`  PARITY ${f}/${slw}/${g} ${kind.padEnd(5)}  got ${s.n}t/${s.netPerT >= 0 ? "+" : ""}${s.netPerT.toFixed(3)}  exp ${exp.n}t/${exp.netPerT >= 0 ? "+" : ""}${exp.netPerT.toFixed(3)}  ${pass ? "✓" : "✗"}`);
    }
  }
  if (!parityOk) { console.log("\nPARITY FAILED — aborting."); return; }
  console.log("  parity ✓ — audited rails confirmed\n");

  const mp = (a: BT[]) => (a.length ? a.reduce((x, t) => x + t.r, 0) / a.length : NaN);
  console.log("── PASS 1 · 13 sources × weight 1 · 1H layer · NEW 15/26/11 ──");
  const baseS = stats(book(15, 26, 11, okOff, "fixed"));
  console.log(`  OFF    ${baseS.n}t  ${r3(baseS.netPerT)}/t  DD ${baseS.maxDD.toFixed(0)}R`);
  const pass1: { src: AdvisorRsiDivSource; netPerT: number }[] = [];
  for (const src of SOURCES) {
    for (const kind of ["lock", "fixed"] as const) {
      const tr = book(15, 26, 11, makeAdvisorOk(src, 1), kind);
      const s = stats(tr);
      const nt = nullT(tr);
      if (kind === "fixed") {
        pass1.push({ src, netPerT: s.netPerT });
        console.log(`  ${src.padEnd(6)} ${String(s.n).padStart(5)}t (${s.n - baseS.n >= 0 ? "+" : ""}${s.n - baseS.n})  net/t ${r3(s.netPerT).padStart(8)} (Δ ${s.netPerT - baseS.netPerT >= 0 ? "+" : ""}${(s.netPerT - baseS.netPerT).toFixed(3)})  DD ${s.maxDD.toFixed(0).padStart(4)}R  null t ${(Number.isFinite(nt) ? (nt >= 0 ? "+" : "") + nt.toFixed(2) : " —").padStart(6)}  OOS ${r3(mp(tr.filter((t) => t.t < IS_START)))}  IS ${r3(mp(tr.filter((t) => t.t >= IS_START)))}`);
      }
    }
  }
  pass1.sort((a, b) => b.netPerT - a.netPerT);
  const finalists = pass1.slice(0, 3).map((x) => x.src);
  console.log(`\n  finalists (by NEW/FIXED net/t): ${finalists.join(", ")}\n`);

  console.log("── PASS 2 · finalists × weights · all four books ──");
  for (const src of finalists) {
    for (const w of [0.5, 1, 2]) {
      for (const [f, slw, g] of [[12, 26, 10], [15, 26, 11]] as const) {
        for (const kind of ["lock", "fixed"] as const) {
          const tr = book(f, slw, g, makeAdvisorOk(src, w), kind);
          const s = stats(tr);
          const nt = nullT(tr);
          const label = `${f === 15 ? "NEW" : "OLD"} ${kind.toUpperCase()}`;
          console.log(`  ${src.padEnd(6)} w${w.toFixed(1)}  ${label.padEnd(10)} ${String(s.n).padStart(5)}t (${s.n - PARITY[`${f}/${slw}/${g}:${kind}`].n >= 0 ? "+" : ""}${s.n - PARITY[`${f}/${slw}/${g}:${kind}`].n})  net/t ${r3(s.netPerT).padStart(8)} (Δ ${s.netPerT - PARITY[`${f}/${slw}/${g}:${kind}`].netPerT >= 0 ? "+" : ""}${(s.netPerT - PARITY[`${f}/${slw}/${g}:${kind}`].netPerT).toFixed(3)})  DD ${s.maxDD.toFixed(0).padStart(4)}R  null t ${(Number.isFinite(nt) ? (nt >= 0 ? "+" : "") + nt.toFixed(2) : " —").padStart(6)}  OOS ${r3(mp(tr.filter((t) => t.t < IS_START)))}  IS ${r3(mp(tr.filter((t) => t.t >= IS_START)))}`);
        }
      }
    }
  }
  console.log(`\n(${((Date.now() - t0) / 1000).toFixed(0)}s total)`);
}

main().catch((e) => { console.error(e); process.exit(1); });
