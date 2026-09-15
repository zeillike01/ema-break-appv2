/**
 * RSI-DIV (rsiFast − rsiSlow differential) — trigger vs advisor vote. (2026-09-13)
 *
 * The user's Pine "RSI Divergence": divergence = RSI(fast) − RSI(slow) on
 * Close (Pine defaults 5/14). Tested both ways it could enter the stack, on
 * the audited ablation rails (advisors + 4h75 + tight-ATR everywhere):
 *
 *   T: differential zero-cross AS THE TRIGGER (Pine 5/14 and a slower 8/21),
 *      EMA7/30 side-filter unchanged — vs the shipped MACD flip.
 *   A: differential divergence + fresh flip as a 4H advisor vote family
 *      (weights 0.5/1/2, 1H pinned 0) on the shipped MACD 15/26/11 trigger.
 *
 * Parity: weight 0 reproduces the four audited anchors bit-for-bit.
 *
 * Usage: bun run src/lib/run-rsidiv-lab.ts
 */

import type { Kline } from "./types";
import { getCachedKlines } from "./kline-cache";
import { evaluateAdvisor, advisorVetoForMode, rsiSeries, type StoredAdvisorMetrics } from "./htf-advisor";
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
const CFG_1H = { ...CFG_4H_BASE, advisorRsiDivEnabled: false, advisorRsiDivWeight: 0, advisorDivergenceAgeBars: 12, advisorMacdWeight: 0.5, advisorStochRsiRsiPeriod: 8, advisorStochRsiStochPeriod: 8, advisorTfLabel: "1H" };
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

const PARITY = {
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

async function main(): Promise<void> {
  const t0 = Date.now();
  console.log("════════ RSI-DIV — trigger arms + 4H advisor vote arms ════════");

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
  const advisorStates = (kl: Kline[], cfg: typeof CFG_4H_BASE): Map<number, StoredAdvisorMetrics> => {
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
  // 1H built once, rsiDiv pinned OFF there (the tested scope is 4H-only).
  for (const [p, kl] of k1h) lookups.set(`1h:${p}`, mkLookup(advisorStates(kl, CFG_1H)));
  const rdCfg = (w: number) => ({ ...CFG_4H_BASE, advisorRsiDivEnabled: w > 0, advisorRsiDivWeight: w, advisorRsiDivFast: 5, advisorRsiDivSlow: 14 });
  for (const w of [0, 0.5, 1, 2]) {
    for (const [p, kl] of k4h) lookups.set(`4h@w${w}:${p}`, mkLookup(advisorStates(kl, rdCfg(w))));
  }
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
  const advisorOkWith = (prefix: string) => (pair: string, side: Side, t: number): boolean => {
    const th4 = side === "LONG" ? 2 : 1;
    if (advisorVetoForMode(lookups.get(`${prefix}${pair}`)?.(t), lookups.get(`${prefix}BTC`)?.(t), side, th4, "both").status === "veto") return false;
    const th1 = side === "LONG" ? 3.5 : 2.5;
    if (advisorVetoForMode(lookups.get(`1h:${pair}`)?.(t), lookups.get(`1h:BTC`)?.(t), side, th1, "btc").status === "veto") return false;
    return true;
  };
  const okW0 = advisorOkWith("4h@w0:");

  interface PC { kl: Kline[]; hist: Map<string, number[]>; rdiff: Map<string, number[]>; emaF: number[]; emaS: number[]; atr: number[]; atrSma: number[] }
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
    // Pine differential: RSI(fast) − RSI(slow) on Close, two param sets.
    const rdiff = new Map<string, number[]>();
    for (const [f, s] of [[5, 14], [8, 21]] as const) {
      const rf = rsiSeries(closes, f), rs = rsiSeries(closes, s);
      rdiff.set(`${f}/${s}`, rf.map((v, i) => v - rs[i]));
    }
    S.set(p, { kl, hist, rdiff, emaF: emaSeeded(closes, 7), emaS: emaSeeded(closes, 30), atr, atrSma });
  }

  // kind "macd1210"/"macd1511" = shipped MACD flips; "rsi<f>/<s>" = the Pine
  // differential zero-cross as the trigger (EMA side-filter still applies).
  type Trigger = "macd1210" | "macd1511" | "rsi5/14" | "rsi8/21";
  const book = (trigger: Trigger, advisorOk: (pair: string, side: Side, t: number) => boolean, kind: "lock" | "fixed") => {
    const out: BT[] = [];
    for (const [p, pc] of S) {
      const { kl, hist, rdiff, emaF, emaS, atr, atrSma } = pc;
      const h = trigger.startsWith("macd") ? hist.get(trigger === "macd1210" ? "12/26/10" : "15/26/11")! : rdiff.get(trigger.slice(3))!;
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

  // ── Parity: shipped trigger + rsiDiv weight 0 = the four anchors ──
  let parityOk = true;
  for (const [trg, key] of [["macd1210", "12/26/10"], ["macd1511", "15/26/11"]] as const) {
    for (const kind of ["lock", "fixed"] as const) {
      const s = stats(book(trg, okW0, kind));
      const exp = (PARITY as Record<string, { n: number; netPerT: number }>)[`${key}:${kind}`];
      const pass = s.n === exp.n && Math.abs(s.netPerT - exp.netPerT) <= 0.0005 + 1e-9;
      parityOk = parityOk && pass;
      console.log(`  PARITY ${key} ${kind.padEnd(5)}  got ${s.n}t/${s.netPerT >= 0 ? "+" : ""}${s.netPerT.toFixed(3)}  exp ${exp.n}t/${exp.netPerT >= 0 ? "+" : ""}${exp.netPerT.toFixed(3)}  ${pass ? "✓" : "✗"}`);
    }
  }
  if (!parityOk) { console.log("\nPARITY FAILED — aborting."); return; }
  console.log("  parity ✓ — audited rails confirmed\n");

  const mp = (a: BT[]) => (a.length ? a.reduce((x, t) => x + t.r, 0) / a.length : NaN);
  const row = (trg: Trigger, ok: (pair: string, side: Side, t: number) => boolean, kind: "lock" | "fixed", label: string) => {
    const tr = book(trg, ok, kind);
    const s = stats(tr);
    const nt = nullT(tr);
    console.log(`  ${kind.toUpperCase()}  ${label.padEnd(26)} ${String(s.n).padStart(5)}t  net/t ${r3(s.netPerT).padStart(8)}  DD ${s.maxDD.toFixed(0).padStart(4)}R  PF ${Number.isFinite(s.pf) ? s.pf.toFixed(3) : " —"}  null t ${(Number.isFinite(nt) ? (nt >= 0 ? "+" : "") + nt.toFixed(2) : " —").padStart(6)}  OOS ${r3(mp(tr.filter((t) => t.t < IS_START)))}  IS ${r3(mp(tr.filter((t) => t.t >= IS_START)))}`);
  };

  console.log("── T: Pine differential AS the trigger (gates on) ──");
  for (const kind of ["lock", "fixed"] as const) {
    row("rsi5/14", okW0, kind, "T rsi-div 5/14");
    row("rsi8/21", okW0, kind, "T rsi-div 8/21");
    row("macd1511", okW0, kind, "T shipped MACD 15/26/11");
  }

  console.log("\n── A: rsi-div as 4H advisor votes (shipped trigger, 1H off) ──");
  for (const kind of ["lock", "fixed"] as const) {
    row("macd1511", okW0, kind, "A w=0.0 (shipped)");
    for (const w of [0.5, 1, 2]) row("macd1511", advisorOkWith(`4h@w${w}:`), kind, `A w=${w.toFixed(1)}`);
  }
  console.log(`\n(${((Date.now() - t0) / 1000).toFixed(0)}s total)`);
}

main().catch((e) => { console.error(e); process.exit(1); });
