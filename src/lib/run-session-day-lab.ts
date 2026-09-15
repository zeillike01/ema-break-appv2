/**
 * SESSION & WEEKDAY DECOMPOSITION — when is the book profitable? (2026-09-13)
 *
 * Buckets every executed trade by ENTRY bar time (UTC):
 *   sessions: Asia 00–08 · London 08–16 · NY 16–24 (funding stamps sit on boundaries)
 *   weekdays: Sun–Sat (crypto trades 7d — weekends included)
 *   blocks:   2-hour UTC blocks for the primary trigger (intraday shape)
 *
 * Both triggers (shipped 12/26/10 and adopted 15/26/11), full shipped stack
 * (advisors 4H L2/S1 + 1H L3.5/S2.5, 4H EMA75, tight-ATR, 15m EMA 7/30 gate).
 * Error bars are day-clustered (t vs 0) per bucket; ~22 cells shown → expect
 * ~1 false |t|>2 by chance. Descriptive report, NOT a promotion test.
 *
 * Parity: NEW LOCK must print 1603t +0.008 · NEW FIXED 1535t +0.020 ·
 *         OLD LOCK 1694t +0.007 · OLD FIXED 1609t −0.012 (ablation anchors).
 *
 * Usage: bun run src/lib/run-session-day-lab.ts
 */

import type { Kline } from "./types";
import { getCachedKlines } from "./kline-cache";
import { evaluateAdvisor, advisorVetoForMode, type StoredAdvisorMetrics } from "./htf-advisor";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import { emaSeeded, PROXY_WARMUP_BARS, PROXY_EMA_FAST, PROXY_EMA_SLOW } from "./proxy-signal";
import { COSTS, BARS_PER_8H } from "./costs";

const SL_PCT = 0.015, MAX_HOLD = 150, WARMUP = PROXY_WARMUP_BARS, ADV_WINDOW = 400;
const COOLDOWN_MS = 60 * 60_000;
const TAKER_ENTRY_R = (COSTS.takerFeePct + COSTS.entrySlipPct) / 100 / SL_PCT;
const TARGET_COST_R = COSTS.makerFeePct / 100 / SL_PCT;
const STOP_COST_R = (COSTS.takerFeePct + COSTS.exitSlipPct) / 100 / SL_PCT;
const FUNDING_PER_BAR_R = (COSTS.fundingPctPer8h / 100 / SL_PCT) / BARS_PER_8H;
const ERA_START = Date.parse("2026-03-01T00:00:00Z"), ERA_END = Date.parse("2026-09-12T12:00:00Z");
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
const r1 = (v: number) => (Number.isFinite(v) ? `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(1)}` : "—");
const DAY_MS = 86_400_000;
const WD = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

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

/** day-clustered mean and t-vs-0 for a subset of trades */
function clusterStats(trades: BT[]) {
  const n = trades.length;
  if (!n) return { n: 0, net: NaN, mean: NaN, wr: NaN, t: NaN, holdH: NaN };
  const net = trades.reduce((a, x) => a + x.r, 0);
  const m = net / n;
  const byDay = new Map<number, { s: number; c: number }>();
  for (const x of trades) { const d = Math.floor(x.t / DAY_MS); const e = byDay.get(d) ?? { s: 0, c: 0 }; e.s += x.r; e.c++; byDay.set(d, e); }
  const D = byDay.size;
  let se = NaN;
  if (D >= 2) {
    let ss = 0;
    for (const { s, c } of byDay.values()) ss += (s - c * m) ** 2;
    se = Math.sqrt((D / (D - 1)) * ss) / n;
  }
  const hold = trades.reduce((a, x) => a + (x.exitTime - x.t), 0) / n / 3_600_000;
  return { n, net, mean: m, wr: (100 * trades.filter((x) => x.r > 0).length) / n, t: m / (se || 1e-9), holdH: hold };
}

async function main(): Promise<void> {
  const t0 = Date.now();
  console.log("════════ SESSION & WEEKDAY DECOMPOSITION — shipped stack, both triggers ════════");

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

  interface PC { kl: Kline[]; hist: Map<string, number[]>; emaF: number[]; emaS: number[]; tr: number[]; atr: number[]; atrSma: number[] }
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
    S.set(p, { kl, hist, emaF: emaSeeded(closes, PROXY_EMA_FAST), emaS: emaSeeded(closes, PROXY_EMA_SLOW), tr, atr, atrSma });
  }

  const book = (f: number, slw: number, g: number, kind: "lock" | "fixed") => {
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

  const NEW = { f: 15, slw: 26, g: 11, label: "NEW 15/26/11" };
  const OLD = { f: 12, slw: 26, g: 10, label: "OLD 12/26/10" };

  const books = new Map<string, BT[]>();
  for (const T of [OLD, NEW]) for (const kind of ["lock", "fixed"] as const) books.set(`${T.label}|${kind}`, book(T.f, T.slw, T.g, kind));

  // Parity
  const pNewL = clusterStats(books.get(`${NEW.label}|lock`)!), pNewF = clusterStats(books.get(`${NEW.label}|fixed`)!);
  const pOldL = clusterStats(books.get(`${OLD.label}|lock`)!), pOldF = clusterStats(books.get(`${OLD.label}|fixed`)!);
  const eq3 = (v: number, ref: number) => Math.abs(v - ref) < 5e-4;
  const ok = pNewL.n === 1603 && eq3(pNewL.mean, 0.008) && pNewF.n === 1535 && eq3(pNewF.mean, 0.020) && pOldL.n === 1694 && eq3(pOldL.mean, 0.007) && pOldF.n === 1609 && eq3(pOldF.mean, -0.012);
  console.log(`PARITY: NEW L ${pNewL.n}t ${r3(pNewL.mean)} · NEW F ${pNewF.n}t ${r3(pNewF.mean)} · OLD L ${pOldL.n}t ${r3(pOldL.mean)} · OLD F ${pOldF.n}t ${r3(pOldF.mean)} → ${ok ? "EXACT ✓" : "MISMATCH ✗"}`);
  if (!ok) { console.error("parity failed; aborting"); return; }

  const SESSIONS: [string, number, number][] = [["Asia 00–08", 0, 8], ["London 08–16", 8, 16], ["NY 16–24", 16, 24]];
  const hourOf = (t: number) => new Date(t).getUTCHours();
  const dayOf = (t: number) => new Date(t).getUTCDay();

  const row = (label: string, tr: BT[], width = 14) => {
    const s = clusterStats(tr);
    console.log(`  ${label.padEnd(width)} ${String(s.n).padStart(5)}t  net ${r1(s.net).padStart(7)}R  /t ${r3(s.mean)}  WR ${s.wr.toFixed(0).padStart(3)}%  t ${Number.isFinite(s.t) ? (s.t >= 0 ? "+" : "−") + Math.abs(s.t).toFixed(2) : " —"}  hold ${Number.isFinite(s.holdH) ? s.holdH.toFixed(1) : "—"}h`);
  };

  console.log(`\n── SESSIONS (entry hour, UTC) — all four books ──`);
  for (const T of [OLD, NEW]) {
    for (const kind of ["lock", "fixed"] as const) {
      const tr = books.get(`${T.label}|${kind}`)!;
      console.log(`  · ${T.label} ${kind.toUpperCase()} (total ${tr.length}t ${r3(clusterStats(tr).mean)}/t)`);
      for (const [name, h0, h1] of SESSIONS) row(name, tr.filter((x) => { const h = hourOf(x.t); return h >= h0 && h < h1; }));
    }
  }

  console.log(`\n── WEEKDAYS — FIXED exit (live) ──`);
  for (const T of [OLD, NEW]) {
    const tr = books.get(`${T.label}|fixed`)!;
    console.log(`  · ${T.label} FIXED`);
    for (let d = 0; d < 7; d++) row(WD[d], tr.filter((x) => dayOf(x.t) === d));
    const wk = tr.filter((x) => dayOf(x.t) >= 1 && dayOf(x.t) <= 5), we = tr.filter((x) => dayOf(x.t) === 0 || dayOf(x.t) === 6);
    row("Mon–Fri", wk), row("Sat+Sun", we);
  }

  console.log(`\n── 2-HOUR BLOCKS — NEW 15/26/11 FIXED (12 cells, multiplicity: expect ~0.6 false |t|>2) ──`);
  const trN = books.get(`${NEW.label}|fixed`)!;
  for (let h = 0; h < 24; h += 2) {
    const inBlk = trN.filter((x) => { const hh = hourOf(x.t); return hh >= h && hh < h + 2; });
    row(`${String(h).padStart(2)}–${String(h + 2).padStart(2)} UTC`, inBlk, 10);
  }

  console.log(`\n── SIDE × SESSION — NEW FIXED (long vs short within each session) ──`);
  for (const [name, h0, h1] of SESSIONS) {
    const ses = trN.filter((x) => { const h = hourOf(x.t); return h >= h0 && h < h1; });
    row(`${name} LONG`, ses.filter((x) => x.side === "LONG"));
    row(`${name} SHORT`, ses.filter((x) => x.side === "SHORT"));
  }

  console.log(`\nelapsed ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

main().catch((e) => { console.error(e); process.exit(1); });
