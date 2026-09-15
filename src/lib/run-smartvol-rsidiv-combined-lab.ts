/**
 * SMARTVOL × RSI-DIV COMBINED — the queued prerequisite before SmartVol w1.
 * (2026-09-14)
 *
 * Both 4H vote families are individually all-four-arms positive, but they
 * have never been run TOGETHER: both vote on the same channel (4H momentum
 * flips), so stacking could over-veto and starve the book, or be redundant.
 * This lab measures the combination on the shipped armed stack (RSI-Div w1,
 * source open) + BTC regime gate, on the proxy gauntlet rails
 * (run-btc-regime-gate-lab.ts copied exactly: costs, exits, stream,
 * universe, EMA75, regime machinery, day-clustered nulls).
 *
 * Arms: BASE (svm w0 = shipped) · +svm w0.5 / w1 / w2 — each arm a FULL
 * evaluateAdvisor timeline (no additive reconstruction: with two families
 * the exact path is cheap enough and cannot drift). Parity first:
 *   OFF+no-regime  → 1,694/+0.007 · 1,609/−0.012 · 1,603/+0.008 · 1,535/+0.020
 *   BASE+no-regime → 1,269/+0.057 (fixed) · 1,323/+0.055 (lock)
 * Decision bar (pre-registered): w1 ships only if every book lifts vs BASE,
 * the blocked cohort is poison (avg < 0), and OOS does not invert vs IS.
 *
 * Usage: bun run src/lib/run-smartvol-rsidiv-combined-lab.ts
 */

import type { Kline } from "./types";
import { getCachedKlines } from "./kline-cache";
import { evaluateAdvisor, advisorVetoForMode, type StoredAdvisorMetrics } from "./htf-advisor";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import { emaSeeded, PROXY_WARMUP_BARS } from "./proxy-signal";
import { COSTS, BARS_PER_8H } from "./costs";

const SL_PCT = 0.015, MAX_HOLD = 150, WARMUP = PROXY_WARMUP_BARS, ADV_WINDOW = 400;
const COOLDOWN_MS = 60 * 60_000;
// R-denominated costs, parametrized by SL distance (1R = one SL of risk).
const rrCosts = (slPct: number) => ({
  taker: (COSTS.takerFeePct + COSTS.entrySlipPct) / 100 / slPct,
  tgt: COSTS.makerFeePct / 100 / slPct,
  stop: (COSTS.takerFeePct + COSTS.exitSlipPct) / 100 / slPct,
  fund: COSTS.fundingPctPer8h / 100 / slPct / BARS_PER_8H,
});
const ERA_START = Date.parse("2026-03-01T00:00:00Z"), ERA_END = Date.parse("2026-09-12T12:00:00Z");
const IS_START = Date.parse("2026-06-01T00:00:00Z");
const TF_MS: Record<string, number> = { "15m": 900_000, "1h": 3_600_000, "4h": 14_400_000 };
// Shipped armed 4H advisor (RSI-Div w1 open) with the SmartVol weight as the
// only moving part. svmCfg(0) === the shipped config (family off).
const CFG_4H = { advisorVetoThreshold: 2, advisorDivergenceAgeBars: 4, advisorVwapExtremePct: 3, advisorRsiExtreme: 70, advisorStrongWeight: 2, advisorWeakWeight: 0.5, advisorMacdEnabled: true, advisorMacdWeight: 1, advisorMacdFast: 6, advisorMacdSlow: 14, advisorMacdSignal: 10, advisorStochRsiEnabled: true, advisorStochRsiRsiPeriod: 14, advisorStochRsiStochPeriod: 14, advisorStochRsiKSmooth: 3, advisorStochRsiDSmooth: 3, advisorStochRsiUseD: true, advisorTfLabel: "4H", advisorRsiDivEnabled: true, advisorRsiDivWeight: 1, advisorSmartVolEnabled: false, advisorSmartVolWeight: 0, advisorSmartVolFast: 12, advisorSmartVolSlow: 26, advisorSmartVolSignal: 9 } as const;
const svmCfg = (w: number) => ({ ...CFG_4H, advisorSmartVolEnabled: w > 0, advisorSmartVolWeight: w });
const CFG_4H_OFF = { ...CFG_4H, advisorRsiDivEnabled: false, advisorRsiDivWeight: 0, advisorSmartVolEnabled: false, advisorSmartVolWeight: 0 };
const CFG_1H = { ...CFG_4H, advisorDivergenceAgeBars: 12, advisorMacdWeight: 0.5, advisorStochRsiRsiPeriod: 8, advisorStochRsiStochPeriod: 8, advisorTfLabel: "1H", advisorRsiDivEnabled: false, advisorRsiDivWeight: 0, advisorSmartVolEnabled: false, advisorSmartVolWeight: 0 };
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
const PARITY_ARMED: Record<string, { n: number; netPerT: number }> = {
  "15/26/11:fixed": { n: 1269, netPerT: 0.057 },
  "15/26/11:lock": { n: 1323, netPerT: 0.055 },
};

function exitFor(kl: Kline[], start: number, entry: number, side: Side, kind: "lock" | "fixed", exo: { slPct: number; tpMult: number } = { slPct: SL_PCT, tpMult: 2 }) {
  const isLong = side === "LONG";
  const c = rrCosts(exo.slPct);
  const slDist = entry * exo.slPct;
  const stop = isLong ? entry - slDist : entry + slDist;
  const touch = isLong ? entry + 1.0 * slDist : entry - 1.0 * slDist;
  const tp = isLong ? entry + exo.tpMult * slDist : entry - exo.tpMult * slDist;
  const lock = isLong ? entry + 0.8 * slDist : entry - 0.8 * slDist;
  let armed = false;
  for (let i = start; i < Math.min(kl.length, start + MAX_HOLD); i++) {
    const b = kl[i];
    const fund = (i - start + 1) * c.fund;
    const level = kind === "lock" && armed ? lock : stop;
    if (isLong ? b.low <= level : b.high >= level) {
      const cost = c.taker + c.stop + fund;
      return { r: (kind === "lock" && armed ? 0.8 : -1) - cost, exitIdx: i, tag: kind === "lock" && armed ? "lock" : "sl" };
    }
    if (kind === "lock" && !armed && (isLong ? b.high >= touch : b.low <= touch)) armed = true;
    if (isLong ? b.high >= tp : b.low <= tp) {
      const cost = c.taker + c.tgt + fund;
      return { r: exo.tpMult - cost, exitIdx: i, tag: "tp" };
    }
  }
  const j = Math.min(kl.length, start + MAX_HOLD) - 1;
  const runR = ((isLong ? kl[j].close - entry : entry - kl[j].close) / entry) / exo.slPct;
  let armed2 = false;
  if (kind === "lock") for (let i = start; i <= j; i++) { const b = kl[i]; if (isLong ? b.high >= touch : b.low <= touch) { armed2 = true; break; } }
  const gr = kind === "lock" && armed2 ? Math.max(0.8, runR) : runR;
  const cost = c.taker + c.stop + (j - start + 1) * c.fund;
  return { r: gr - cost, exitIdx: j, tag: "to" };
}
interface BT { pair: string; side: Side; t: number; exitTime: number; r: number; tag?: string }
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
    const key = `${new Date(t.t).toISOString().slice(0, 10)}|${t.side}`;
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

async function main(): Promise<void> {
  const t0 = Date.now();
  console.log("════════ SMARTVOL × RSI-DIV COMBINED — shipped stack + regime gate ════════");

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

  // Full timelines per SmartVol weight (exact evaluateAdvisor path — two
  // families make additive reconstruction error-prone; this cannot drift).
  const weights = [0, 0.5, 1, 2] as const;
  const maps4h = new Map<number, Map<string, Map<number, StoredAdvisorMetrics>>>();
  const off4h = new Map<string, Map<number, StoredAdvisorMetrics>>();
  for (const w of weights) {
    const m = new Map<string, Map<number, StoredAdvisorMetrics>>();
    for (const [p, kl] of k4h) m.set(p, advisorStates(kl, svmCfg(w)));
    maps4h.set(w, m);
    console.log(`4H states svm w${w} in ${((Date.now() - t0) / 1000).toFixed(0)}s`);
  }
  for (const [p, kl] of k4h) off4h.set(p, advisorStates(kl, CFG_4H_OFF));
  console.log(`4H states (family OFF) in ${((Date.now() - t0) / 1000).toFixed(0)}s`);
  const btc1hKl = k1h.get("BTC");
  if (!btc1hKl) { console.log("BTC 1H klines missing — aborting."); return; }
  const base1hBtc = advisorStates(btc1hKl, CFG_1H);
  console.log(`1H states in ${((Date.now() - t0) / 1000).toFixed(0)}s`);

  // BTC regime machinery (identical to the gauntlet: emaSeeded, ±0.5% / 18b).
  const btcKl = k4h.get("BTC");
  if (!btcKl) { console.log("BTC 4H klines missing — aborting."); return; }
  const btcCloses = btcKl.map((k) => k.close);
  const btcEma75 = emaSeeded(btcCloses, 75);
  const btcT = btcKl.map((k) => k.closeTime);
  const regimeFor = (t: number): "up" | "down" | "chop" => {
    let lo = 0, hi = btcT.length - 1, best = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (btcT[mid] <= t) { best = mid; lo = mid + 1; } else hi = mid - 1; }
    if (best < 18 || !Number.isFinite(btcEma75[best]) || !Number.isFinite(btcEma75[best - 18])) return "chop";
    const slope = (btcEma75[best] - btcEma75[best - 18]) / btcEma75[best - 18];
    return slope > 0.005 ? "up" : slope < -0.005 ? "down" : "chop";
  };
  // Shipped rule: block LONG in chop, SHORT in up. allowAll for parity.
  const regimeOk = (side: Side, t: number): boolean => {
    const r = regimeFor(t);
    if (side === "LONG") return r !== "chop";
    return r !== "up";
  };
  const allowAll = () => true;

  const mkLookup = <T,>(m: Map<number, T>) => {
    const keys = [...m.keys()].sort((a, b) => a - b);
    return (t: number): T | undefined => {
      let lo = 0, hi = keys.length - 1, best = -1;
      while (lo <= hi) { const mid = (lo + hi) >> 1; if (keys[mid] <= t) { best = mid; lo = mid + 1; } else hi = mid - 1; }
      return best >= 0 ? m.get(keys[best]) : undefined;
    };
  };
  const at4h = new Map<number, Map<string, (t: number) => StoredAdvisorMetrics | undefined>>();
  for (const w of weights) {
    const per = new Map<string, (t: number) => StoredAdvisorMetrics | undefined>();
    for (const [p, m] of maps4h.get(w)!) per.set(p, mkLookup(m));
    at4h.set(w, per);
  }
  const offAt = new Map<string, (t: number) => StoredAdvisorMetrics | undefined>();
  for (const [p, m] of off4h) offAt.set(p, mkLookup(m));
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

  // makeAdvisorOk(svmW, familyOn): the exact engine gate — 4H pair+BTC "both"
  // at L2/S1, 1H BTC-only at L3.5/S2.5. All delegated to advisorVetoForMode.
  const makeAdvisorOk = (svmW: number, familyOn: boolean) => (pair: string, side: Side, t: number): boolean => {
    const pairAt = familyOn ? at4h.get(svmW)! : offAt;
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

  const book = (f: number, slw: number, g: number, advisorOk: (pair: string, side: Side, t: number) => boolean, kind: "lock" | "fixed", regOk: (side: Side, t: number) => boolean, exo?: { slPct: number; tpMult: number }) => {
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
        if (!regOk(side, t)) continue;
        const idx = i + 1;
        if (idx >= kl.length - 1 || idx <= busy || t < flatFrom) continue;
        const ex = exitFor(kl, idx, kl[idx].open, side, kind, exo);
        out.push({ pair: p, side, t, exitTime: kl[ex.exitIdx].closeTime, r: ex.r, tag: ex.tag });
        busy = ex.exitIdx;
        flatFrom = kl[ex.exitIdx].closeTime + COOLDOWN_MS;
      }
    }
    return out;
  };

  // ── Parity ──
  console.log("\n── parity ──");
  let parityOk = true;
  for (const [f, slw, g] of [[12, 26, 10], [15, 26, 11]] as const) {
    for (const kind of ["lock", "fixed"] as const) {
      const s = stats(book(f, slw, g, makeAdvisorOk(0, false), kind, allowAll));
      const exp = PARITY_OFF[`${f}/${slw}/${g}:${kind}`];
      const pass = s.n === exp.n && Math.abs(s.netPerT - exp.netPerT) <= 0.0005 + 1e-9;
      parityOk = parityOk && pass;
      console.log(`  OFF   ${f}/${slw}/${g} ${kind.padEnd(5)}  got ${s.n}t/${s.netPerT.toFixed(3)}  exp ${exp.n}t/${exp.netPerT.toFixed(3)}  ${pass ? "✓" : "✗"}`);
    }
  }
  for (const kind of ["lock", "fixed"] as const) {
    const s = stats(book(15, 26, 11, makeAdvisorOk(0, true), kind, allowAll));
    const exp = PARITY_ARMED[`15/26/11:${kind}`];
    const pass = s.n === exp.n && Math.abs(s.netPerT - exp.netPerT) <= 0.0005 + 1e-9;
    parityOk = parityOk && pass;
    console.log(`  ARMED 15/26/11 ${kind.padEnd(5)}  got ${s.n}t/${s.netPerT.toFixed(3)}  exp ${exp.n}t/${exp.netPerT.toFixed(3)}  ${pass ? "✓" : "✗"}`);
  }
  if (!parityOk) { console.log("\nPARITY FAILED — aborting."); return; }
  console.log("  parity ✓ — audited rails confirmed");

  // ── Arms: shipped stack (w0) + SmartVol w0.5/1/2, regime gate ON ──
  const mp = (a: BT[]) => (a.length ? a.reduce((x, t) => x + t.r, 0) / a.length : NaN);
  console.log("\n── arms · regime gate ON · RSI-Div w1 in every arm ──");
  console.log("arm       book            |    n   |  net R  |  net/t  |   Δ    |   WR  |  maxDD |  null t |  OOS   |   IS");
  const baseBooks = new Map<string, BT[]>();
  const comboBooks = new Map<string, BT[]>();
  for (const [label, f, slw, g] of [["NEW", 15, 26, 11], ["OLD", 12, 26, 10]] as const) {
    for (const kind of ["lock", "fixed"] as const) {
      const key = `${label}:${kind}`;
      const b = book(f, slw, g, makeAdvisorOk(0, true), kind, regimeOk);
      baseBooks.set(key, b);
      const bs = stats(b);
      const bnt = nullT(b);
      console.log(`svm w0.0  ${key.padEnd(15)} | ${String(bs.n).padStart(5)}t | ${bs.net >= 0 ? "+" : "−"}${Math.abs(bs.net).toFixed(1).padStart(6)} | ${r3(bs.netPerT)} |   base | ${bs.wr.toFixed(0).padStart(5)}% | ${bs.maxDD.toFixed(0).padStart(5)}R | ${(Number.isFinite(bnt) ? (bnt >= 0 ? "+" : "") + bnt.toFixed(2) : "  —").padStart(7)} | ${r3(mp(b.filter((t) => t.t < IS_START)))} | ${r3(mp(b.filter((t) => t.t >= IS_START)))}`);
      for (const w of [0.5, 1, 2] as const) {
        const tr = book(f, slw, g, makeAdvisorOk(w, true), kind, regimeOk);
        comboBooks.set(`${key}:w${w}`, tr);
        const s = stats(tr);
        const nt = nullT(tr);
        console.log(`svm w${w.toFixed(1)}  ${key.padEnd(15)} | ${String(s.n).padStart(5)}t | ${s.net >= 0 ? "+" : "−"}${Math.abs(s.net).toFixed(1).padStart(6)} | ${r3(s.netPerT)} | ${r3(s.netPerT - bs.netPerT)} | ${s.wr.toFixed(0).padStart(5)}% | ${s.maxDD.toFixed(0).padStart(5)}R | ${(Number.isFinite(nt) ? (nt >= 0 ? "+" : "") + nt.toFixed(2) : "  —").padStart(7)} | ${r3(mp(tr.filter((t) => t.t < IS_START)))} | ${r3(mp(tr.filter((t) => t.t >= IS_START)))}`);
      }
    }
  }

  // ── Blocked cohort of the primary candidate (NEW:fixed w1 vs BASE) ──
  const key = (t: BT) => `${t.pair}|${t.t}|${t.side}`;
  const baseKeys = new Set(baseBooks.get("NEW:fixed")!.map(key));
  for (const w of [0.5, 1, 2] as const) {
    const combo = comboBooks.get(`NEW:fixed:w${w}`)!;
    const comboKeys = new Set(combo.map(key));
    const blocked = baseBooks.get("NEW:fixed")!.filter((t) => !comboKeys.has(key(t)));
    const added = combo.filter((t) => !baseKeys.has(key(t)));
    const s = stats(blocked);
    const sa = stats(added);
    console.log(`\nw${w} blocked cohort: ${s.n}t · net ${s.net >= 0 ? "+" : ""}${s.net.toFixed(1)}R · avg ${r3(s.netPerT)}/t · WR ${s.wr.toFixed(1)}%   (path-added: ${sa.n}t ${sa.net >= 0 ? "+" : ""}${sa.net.toFixed(1)}R)`);
  }

  // ── GEOMETRY (2026-09-14): sizing schemes on the real live-arm path —
  // start $50, chronological ENTRY order, net R (costs already deducted).
  // Schemes: flat-$ (no compounding) · fixed-fraction ladder · full/half/
  // quarter Kelly (f* = μ/σ² of the R sequence) · square-root risk.
  console.log("\n── geometry · live arm (NEW:fixed) · start $50 ──");
  {
    const seq = [...baseBooks.get("NEW:fixed")!].sort((a, b) => a.t - b.t);
    const rs = seq.map((t) => t.r);
    const mu = rs.reduce((a, b) => a + b, 0) / rs.length;
    const varr = rs.reduce((a, b) => a + (b - mu) ** 2, 0) / (rs.length - 1);
    const kelly = mu / varr;
    console.log(`  per-trade R: μ=${mu.toFixed(3)} · σ=${Math.sqrt(varr).toFixed(3)} · full Kelly f* = μ/σ² = ${(100 * kelly).toFixed(1)}% of equity`);
    const sim = (name: string, riskR: (eq: number) => number, dollar = false) => {
      let eq = 50, pk = 50, dd = 0, below = 0, longest = 0, minEq = 50;
      for (const t of seq) {
        eq = dollar ? eq + riskR(50) * t.r : eq * (1 + riskR(eq) * t.r);
        if (eq < 0) eq = 0;
        if (eq < minEq) minEq = eq;
        if (eq > pk) { pk = eq; below = 0; } else { below++; if (below > longest) longest = below; }
        if (pk > 0 && (pk - eq) / pk > dd) dd = (pk - eq) / pk;
      }
      console.log(`  ${name.padEnd(22)} $50 → $${eq.toFixed(2).padStart(8)}  (${(eq / 50).toFixed(2)}×) · maxDD ${(100 * dd).toFixed(0).padStart(3)}% · minEq $${minEq.toFixed(2)} · underwater ${String(longest).padStart(3)} trades`);
    };
    sim("flat $0.50/trade", () => 0.01, true);
    sim("fixed 0.5%", () => 0.005);
    sim("fixed 1%", () => 0.01);
    sim("fixed 2%", () => 0.02);
    sim(`full Kelly ${(100 * kelly).toFixed(1)}%`, () => kelly);
    sim(`half Kelly ${(100 * kelly / 2).toFixed(1)}%`, () => kelly / 2);
    sim(`quarter Kelly ${(100 * kelly / 4).toFixed(1)}%`, () => kelly / 4);
    sim("sqrt 1%·√(eq/50)", (eq) => 0.01 * Math.sqrt(Math.max(eq, 1) / 50));
  }

  // ── R:R sweep (2026-09-14): bracket geometry on the live arm. ──
  // Identical signals + full stack (EMA75, tight-ATR, 4H/1H advisors, regime);
  // only SL distance × TP multiple vary. Costs recomputed per SL distance:
  // a tighter stop makes every cost MORE expensive in R terms, a wider one cheaper.
  console.log("\n── R:R sweep · live arm (NEW 15/26/11 · fixed) · full stack ──");
  {
    const adv = makeAdvisorOk(0, true);
    const mean = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN);
    for (const sl of [0.0075, 0.01, 0.015, 0.02]) {
      const c = rrCosts(sl);
      const beBase = (1 + c.taker + c.stop) / (1 + c.taker + c.stop + (2 - c.taker - c.tgt)) * 100;
      console.log(`\n  SL ${(100 * sl).toFixed(2)}% = 1R · cost/roundtrip ${(c.taker + c.stop).toFixed(3)}R · shipped 2:1 BE WR ${beBase.toFixed(0)}%`);
      console.log("  R:R    |    n   |  net R  |  net/t  |   WR   |  maxDD |  IS    |  OOS   | hold | exits tp/sl/to");
      for (const tp of [1, 1.5, 2, 2.5, 3, 4]) {
        const b = book(15, 26, 11, adv, "fixed", regimeOk, { slPct: sl, tpMult: tp });
        const s = stats(b);
        const holdH = mean(b.map((t) => (t.exitTime - t.t) / 3_600_000));
        const is = mean(b.filter((t) => t.t < IS_START).map((t) => t.r));
        const oos = mean(b.filter((t) => t.t >= IS_START).map((t) => t.r));
        const mix = { tp: 0, sl: 0, to: 0 };
        for (const t of b) mix[t.tag === "tp" ? "tp" : t.tag === "sl" ? "sl" : "to"]++;
        const pct = (v: number) => (s.n ? ((100 * v) / s.n).toFixed(0) : "0");
        console.log(`  ${tp.toFixed(1)}:1  | ${String(s.n).padStart(5)}t | ${s.net >= 0 ? "+" : "−"}${Math.abs(s.net).toFixed(1).padStart(6)} | ${r3(s.netPerT)} | ${(s.n ? s.wr : 0).toFixed(1).padStart(5)}% | ${s.maxDD.toFixed(0).padStart(5)}R | ${r3(is)} | ${r3(oos)} | ${holdH.toFixed(1).padStart(4)}h | ${pct(mix.tp)}/${pct(mix.sl)}/${pct(mix.to)}%`);
      }
    }
  }

  console.log(`\n(${((Date.now() - t0) / 1000).toFixed(0)}s total)`);
}

main().catch((e) => { console.error(e); process.exit(1); });
