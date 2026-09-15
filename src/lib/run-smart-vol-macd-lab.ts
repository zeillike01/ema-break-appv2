/**
 * SMART VOLUME MACD LAB — the user's Pine indicator, two integrations. (2026-09-13)
 *
 * Indicator (zeillike01, verbatim): split bar volume into buy/sell by candle
 * position — pos = (close−low)/range; buy = vol·pos; sell = vol−buy; netFlow
 * = 2·vol·pos − vol. MACD of netFlow (fast/slow/signal), trade on the
 * macd×signal cross.
 *
 * ARMS — all on the full shipped stack (4H EMA75 gate, tight-ATR, advisors
 * 4H L2/S1 + 1H L3.5/S2.5, 15m EMA7/30 flip gate, sequential, costs):
 *   T-15/26/11sm  — Smart Volume MACD(15,26,11) CROSS as the trigger
 *                    (replaces the price-MACD flip; EMA7/30 gate stays)
 *   T-12/26/10sm  — Smart Volume MACD(12,26,10) CROSS as the trigger
 *   C-0.3 / C-0.5 — shipped price-MACD flip trigger + confluence veto:
 *                    require smartHistogram(15,26,11) ≥ +0.3σ / +0.5σ of its
 *                    trailing 200-bar σ at the signal bar (σ = scale-free).
 *
 * PARITY: shipped price-MACD book must reproduce 1603t/+0.008 LOCK ·
 * 1535t/+0.020 FIXED (advisor-ablation anchors). Without it, nothing prints.
 *
 * BAR: promotion = placebo diff>0 with t≥2, both halves ≥−0.005, plateau
 * across the sibling arms. Descriptive rows do not promote by net/t alone.
 *
 * Usage: bun run src/lib/run-smart-vol-macd-lab.ts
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
const IS_START = Date.parse("2026-06-01T00:00:00Z");
const TF_MS = 900_000, H1 = 3_600_000, H4 = 14_400_000, DAY_MS = 86_400_000;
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
  console.log("════════ SMART VOLUME MACD LAB — trigger arms + confluence arms ════════");

  const k15 = new Map<string, Kline[]>(), k1h = new Map<string, Kline[]>(), k4h = new Map<string, Kline[]>();
  const since15 = ERA_START - (WARMUP + 60) * TF_MS;
  for (const p of [...DATA_PAIRS, "BTC"]) {
    try { const b = toK(await getCachedKlines(p, "15m", { startMs: since15, endMs: ERA_END })); if (b.length >= WARMUP + 10) k15.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "1h", { startMs: ERA_START - 600 * H1, endMs: ERA_END })); if (b.length >= 200) k1h.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "4h", { startMs: ERA_START - 300 * H4, endMs: ERA_END })); if (b.length >= 100) k4h.set(p, b); } catch { /* */ }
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

  interface PC { kl: Kline[]; hist: number[]; smHist: Map<string, number[]>; emaF: number[]; emaS: number[]; tr: number[]; atr: number[]; atrSma: number[] }
  const S = new Map<string, PC>();
  const SM_SETS = [[6, 20, 10], [8, 21, 9], [10, 20, 10], [12, 26, 10], [12, 26, 12], [15, 26, 11], [20, 40, 12], [24, 52, 12]] as const;
  for (const p of DATA_PAIRS) {
    const raw = k15.get(p); if (!raw) continue;
    const from = ERA_START - (WARMUP + 60) * TF_MS;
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
    for (const [f, slw, g] of SM_SETS) {
      // Smart Volume net flow (zeillike01 verbatim): pos-split volume.
      const netFlow = kl.map((b) => {
        const range = b.high - b.low;
        const pos = range > 0 ? (b.close - b.low) / range : 0.5;
        return 2 * b.volume * pos - b.volume;
      });
      const fA = emaSeeded(netFlow, f), sA = emaSeeded(netFlow, slw);
      const line = fA.map((v, i) => v - sA[i]);
      const sig = emaSeeded(line.map((v) => (Number.isFinite(v) ? v : 0)), g);
      hist.set(`sm${f}/${slw}/${g}`, line.map((v, i) => v - sig[i]));
      hist.set(`smline${f}/${slw}/${g}`, line);
    }
    // Confluence σ: trailing 200-bar rolling σ of the smart hist (15/26/11).
    const sm1511 = hist.get("sm15/26/11")!;
    const rollSigma = new Array<number>(kl.length).fill(NaN);
    for (let i = 0; i < kl.length; i++) {
      if (i < 199) continue;
      let s = 0, s2 = 0, ok = true;
      for (let j = i - 199; j <= i; j++) { const v = sm1511[j]; if (!Number.isFinite(v)) { ok = false; break; } s += v; s2 += v * v; }
      if (!ok) continue;
      const m = s / 200;
      rollSigma[i] = Math.sqrt(Math.max(0, s2 / 200 - m * m));
    }
    S.set(p, { kl, hist: hist.get("sm15/26/11")!, smHist: hist, emaF: emaSeeded(closes, PROXY_EMA_FAST), emaS: emaSeeded(closes, PROXY_EMA_SLOW), tr, atr, atrSma });
  }

  // Shipped price-MACD histograms (12/26/10 live default AND 15/26/11) as
  // separate series for the parity row and the inv-confluence base trigger.
  const priceHist = new Map<string, Map<string, number[]>>();
  for (const [p, raw] of k15) {
    const from = ERA_START - (WARMUP + 60) * TF_MS;
    const kl = raw.filter((b) => b.openTime >= from && b.closeTime <= ERA_END);
    if (kl.length < WARMUP + 10) continue;
    const closes = kl.map((k) => k.close);
    const m = new Map<string, number[]>();
    for (const [f, slw, g] of [[12, 26, 10], [15, 26, 11]] as const) {
      const fA = emaSeeded(closes, f), sA = emaSeeded(closes, slw);
      const line = fA.map((v, i) => v - sA[i]);
      const sig = emaSeeded(line.map((v) => (Number.isFinite(v) ? v : 0)), g);
      m.set(`p${f}/${slw}/${g}`, line.map((v, i) => v - sig[i]));
    }
    priceHist.set(p, m);
  }

  const sigmaOf = new Map<string, number[]>();
  for (const [p, pc] of S) {
    const sm = pc.smHist.get("sm15/26/11")!;
    const roll = new Array<number>(pc.kl.length).fill(NaN);
    for (let i = 199; i < pc.kl.length; i++) {
      let s = 0, s2 = 0, ok = true;
      for (let j = i - 199; j <= i; j++) { const v = sm[j]; if (!Number.isFinite(v)) { ok = false; break; } s += v; s2 += v * v; }
      if (!ok) continue;
      const m = s / 200;
      roll[i] = Math.sqrt(Math.max(0, s2 / 200 - m * m));
    }
    sigmaOf.set(p, roll);
  }

  const book = (mode: string, kind: "lock" | "fixed") => {
    const out: BT[] = [];
    for (const [p, pc] of S) {
      const { kl, smHist, emaF, emaS, atr, atrSma } = pc;
      const ph = priceHist.get(p)!;
      const trig = mode === "price" ? ph.get("p12/26/10")!
        : mode === "p1511" ? ph.get("p15/26/11")!
        : mode.startsWith("zc") ? smHist.get(`smline${mode.slice(2)}`)!
        : mode.startsWith("sm") ? smHist.get(mode)!
        : ph.get("p12/26/10")!; // inv* — shipped live trigger
      const invThr = mode.startsWith("inv") ? Number(mode.slice(3)) : 0;
      const conf = invThr > 0 ? smHist.get("sm15/26/11")! : null;
      const sig = sigmaOf.get(p)!;
      let busy = -1, flatFrom = -Infinity;
      for (let i = WARMUP; i < kl.length - 1; i++) {
        const t = kl[i].closeTime;
        if (t < ERA_START || t > ERA_END || !universeAt(p, t)) continue;
        const ef = emaF[i], es = emaS[i];
        if (!Number.isFinite(ef) || !Number.isFinite(es)) continue;
        const hp = trig[i - 1], hc = trig[i];
        if (!Number.isFinite(hp) || !Number.isFinite(hc)) continue;
        let side: Side | null = null;
        if (hp < 0 && hc >= 0 && ef > es) side = "LONG";
        else if (hp > 0 && hc <= 0 && ef < es) side = "SHORT";
        if (side && conf) {
          const c = conf[i], sgv = sig[i];
          if (!Number.isFinite(c) || !Number.isFinite(sgv) || sgv <= 0) continue;
          // Chase veto: veto when smart flow runs strongly OPPOSITE the entry.
          if (side === "LONG" && c < -invThr * sgv) continue;
          if (side === "SHORT" && c > invThr * sgv) continue;
        }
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

  const ARMS: [string, string][] = [
    ["PARITY live 12/26/10", "price"],
    ["price 15/26/11 (ref)", "p1511"],
    ["sm cross 6/20/10", "sm6/20/10"],
    ["sm cross 8/21/9", "sm8/21/9"],
    ["sm cross 10/20/10", "sm10/20/10"],
    ["sm cross 12/26/10", "sm12/26/10"],
    ["sm cross 12/26/12", "sm12/26/12"],
    ["sm cross 15/26/11", "sm15/26/11"],
    ["sm cross 20/40/12", "sm20/40/12"],
    ["sm cross 24/52/12", "sm24/52/12"],
    ["sm zerocross 8/21/9", "zc8/21/9"],
    ["sm zerocross 15/26/11", "zc15/26/11"],
    ["sm zerocross 24/52/12", "zc24/52/12"],
    ["inv-chase-veto 0.5σ", "inv0.5"],
    ["inv-chase-veto 1.0σ", "inv1"],
    ["inv-chase-veto 1.5σ", "inv1.5"],
    ["inv-chase-veto 2.0σ", "inv2"],
  ];
  const books = new Map<string, { l: BT[]; f: BT[] }>();
  for (const [label, mode] of ARMS) books.set(label, { l: book(mode, "lock"), f: book(mode, "fixed") });

  const par = books.get("PARITY live 12/26/10")!;
  const psL = stats(par.l), psF = stats(par.f);
  const eq = (v: number, ref: number) => Math.abs(v - ref) < 5e-4;
  const ok = psL.n === 1694 && eq(psL.netPerT, 0.007) && psF.n === 1609 && eq(psF.netPerT, -0.012);
  console.log(`PARITY (live 12/26/10): LOCK ${psL.n}t ${r3(psL.netPerT)} · FIXED ${psF.n}t ${r3(psF.netPerT)} → ${ok ? "EXACT ✓" : "MISMATCH ✗ (untrusted)"}`);
  if (!ok) return;

  console.log(`\narm                    |    n   | LOCK/t  | FIX/t   | FIX DD | FIX PF |  OOS   |   IS`);
  const pool = books.get("PARITY live 12/26/10")!.f;
  const poolByStratum = new Map<string, BT[]>();
  for (const t of pool) { const k = `${Math.floor(t.t / DAY_MS)}|${t.side}`; const a = poolByStratum.get(k) ?? []; a.push(t); poolByStratum.set(k, a); }
  for (const [label, mode] of ARMS) {
    if (mode === "price") continue;
    const b = books.get(label)!;
    const sf = stats(b.f);
    const oos = b.f.filter((t) => t.t < IS_START), is = b.f.filter((t) => t.t >= IS_START);
    const moos = oos.length ? oos.reduce((x, t) => x + t.r, 0) / oos.length : NaN;
    const mis = is.length ? is.reduce((x, t) => x + t.r, 0) / is.length : NaN;
    console.log(`${label.padEnd(22)} | ${String(sf.n).padStart(5)}t | ${r3(stats(b.l).netPerT)} | ${r3(sf.netPerT)} | ${sf.maxDD.toFixed(0).padStart(5)}R | ${sf.pf.toFixed(3)}  | ${r3(moos)} | ${r3(mis)}`);
  }

  // Placebo nulls (FIXED) vs the live-trigger parity pool strata.
  console.log(`\n── PLACEBO NULL (arm − random same-day/side same-count from live-trigger pool, FIXED, 400 reps) ──`);
  const REPS = 400;
  for (const [label, mode] of ARMS) {
    if (mode === "price") continue;
    const tr = books.get(label)!.f;
    const n = tr.length || 1;
    const gated = tr.reduce((a, t) => a + t.r, 0) / n;
    const strata = new Map<string, number[]>();
    for (const t of tr) { const k = `${Math.floor(t.t / DAY_MS)}|${t.side}`; const a = strata.get(k) ?? []; a.push(t.r); strata.set(k, a); }
    const diffs: number[] = [];
    const rng = mulberry32(0x5eed0001 ^ Math.round(label.length * 7919));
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
    console.log(`  ${label.padEnd(22)} ${r3(mean)} ± ${sd.toFixed(3)}   t ${(mean / sd >= 0 ? "+" : "−")}${Math.abs(mean / sd).toFixed(2)}   (${tr.length}t)`);
  }

  console.log(`\nelapsed ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

main().catch((e) => { console.error(e); process.exit(1); });
