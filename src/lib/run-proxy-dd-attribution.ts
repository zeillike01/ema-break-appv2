/**
 * PROXY DD ATTRIBUTION — where does the era's 42R max drawdown come from? (2026-09-14)
 *
 * Rails bit-for-bit from run-proxy-holdout-confluence-lab.ts (R0 = armed 4H+1H advisors
 * + BTC regime gate P, MACD 15/26/11 FIXED, EMA75, tight-ATR — the live config,
 * 1,022t/+0.140 era anchor, parity-gated below). Analysis only: no new arms,
 * no parameter changes, nothing wired.
 * Usage: bun run src/lib/run-proxy-dd-attribution.ts
 */
import type { Kline } from "./types";
import { getCachedKlines } from "./kline-cache";
import { advisorVetoForMode, evaluateAdvisor, type StoredAdvisorMetrics } from "./htf-advisor";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import { emaSeeded, PROXY_WARMUP_BARS } from "./proxy-signal";
import { COSTS, BARS_PER_8H } from "./costs";

const SL_PCT = 0.015, MAX_HOLD = 150, WARMUP = PROXY_WARMUP_BARS, ADV_WINDOW = 400;
const COOLDOWN_MS = 60 * 60_000;
const TAKER_ENTRY_R = (COSTS.takerFeePct + COSTS.entrySlipPct) / 100 / SL_PCT;
const TARGET_COST_R = COSTS.makerFeePct / 100 / SL_PCT;
const STOP_COST_R = (COSTS.takerFeePct + COSTS.exitSlipPct) / 100 / SL_PCT;
const FUNDING_PER_BAR_R = (COSTS.fundingPctPer8h / 100 / SL_PCT) / BARS_PER_8H;
const ERA_START = Date.parse("2026-03-01T00:00:00Z");
const ERA_END = Date.parse("2026-09-12T12:00:00Z");
const TF_MS = 900_000, H4 = 14_400_000, H1 = 3_600_000;
const CFG_4H = { advisorVetoThreshold: 2, advisorDivergenceAgeBars: 4, advisorVwapExtremePct: 3, advisorRsiExtreme: 70, advisorStrongWeight: 2, advisorWeakWeight: 0.5, advisorMacdEnabled: true, advisorMacdWeight: 1, advisorMacdFast: 6, advisorMacdSlow: 14, advisorMacdSignal: 10, advisorStochRsiEnabled: true, advisorStochRsiRsiPeriod: 14, advisorStochRsiStochPeriod: 14, advisorStochRsiKSmooth: 3, advisorStochRsiDSmooth: 3, advisorStochRsiUseD: true, advisorTfLabel: "4H", advisorRsiDivEnabled: true, advisorRsiDivWeight: 1 } as const;
const CFG_1H = { ...CFG_4H, advisorDivergenceAgeBars: 12, advisorMacdWeight: 0.5, advisorStochRsiRsiPeriod: 8, advisorStochRsiStochPeriod: 8, advisorTfLabel: "1H", advisorRsiDivEnabled: false, advisorRsiDivWeight: 0 };
const CORE_18 = ["SOL", "ADA", "INJ", "JASMY", "PYTH", "WIF", "PENDLE", "AVAX", "DOT", "DOGE", "LINK", "HYPE", "XRP", "RENDER", "TIA", "APT", "SEI", "WLD"];
const REMOVED_0903 = ["ARB", "ENA", "PEPE", "NEAR", "FET", "FLOKI", "OP", "GRASS", "FARTCOIN"];
const PRE_0903 = [...CORE_18, "SUI", "JTO", ...REMOVED_0903];
const SEP03_20 = [...CORE_18, "SUI", "JTO"];
const SEP07_20 = [...CORE_18, "ONDO", "ZEC"];
const SEP11_25 = SEP11_25_SNAPSHOT;
const DATA_PAIRS = [...new Set([...PRE_0903, ...SEP07_20, ...SEP11_25])];
const T_SEP03 = Date.parse("2026-09-03T00:00:00Z"), T_SEP07 = Date.parse("2026-09-07T00:00:00Z"), T_SEP11 = Date.parse("2026-09-11T00:00:00Z");
const universeAt = (p: string, t: number) => (t < T_SEP03 ? PRE_0903.includes(p) : t < T_SEP07 ? SEP03_20.includes(p) : t < T_SEP11 ? SEP07_20.includes(p) : SEP11_25.includes(p));
const toK = (b: any[]): Kline[] => b.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true } as Kline));
type Side = "LONG" | "SHORT";
const PARITY_REGIME_P = { n: 1022, netPerT: 0.140 };

function rsiWilder(src: number[], period: number): number[] {
  const out = new Array<number>(src.length).fill(NaN);
  if (src.length <= period) return out;
  let g = 0, l = 0;
  for (let i = 1; i <= period; i++) { const ch = src[i] - src[i - 1]; if (ch >= 0) g += ch; else l -= ch; }
  g /= period; l /= period;
  out[period] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  for (let i = period + 1; i < src.length; i++) {
    const ch = src[i] - src[i - 1];
    g = (g * (period - 1) + Math.max(ch, 0)) / period;
    l = (l * (period - 1) + Math.max(-ch, 0)) / period;
    out[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  }
  return out;
}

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
interface BT { pair: string; side: Side; t: number; exitTime: number; r: number; reg: string; rvol: number; atrR: number; ei: number; xi: number; entry: number; bsl: number }
function stats(ts: BT[]) {
  const n = ts.length || 1;
  const net = ts.reduce((a, t) => a + t.r, 0);
  const chrono = [...ts].sort((a, b) => a.exitTime - b.exitTime);
  let c = 0, pk = 0, dd = 0;
  for (const t of chrono) { c += t.r; if (c > pk) pk = c; if (pk - c > dd) dd = pk - c; }
  return { n: ts.length, wr: (100 * ts.filter((t) => t.r > 0).length) / n, net, netPerT: net / n, maxDD: dd };
}

async function main(): Promise<void> {
  const t0 = Date.now();
  console.log(`════════ PROXY DD ATTRIBUTION — era 2026-03-01 → 2026-09-12 — R0 live config ════════`);

  const k15 = new Map<string, Kline[]>(), k1h = new Map<string, Kline[]>(), k4h = new Map<string, Kline[]>();
  const since15 = ERA_START - (WARMUP + 60) * TF_MS;
  const since1h = ERA_START - 600 * H1;
  const since4h = ERA_START - 300 * H4;
  for (const p of [...DATA_PAIRS, "BTC"]) {
    try { const b = toK(await getCachedKlines(p, "15m", { startMs: since15, endMs: ERA_END })); if (b.length >= WARMUP + 10) k15.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "1h", { startMs: since1h, endMs: ERA_END })); if (b.length >= 200) k1h.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "4h", { startMs: since4h, endMs: ERA_END })); if (b.length >= 100) k4h.set(p, b); } catch { /* */ }
  }
  console.log(`loaded ${k15.size}×15m · ${k4h.size}×4h in ${((Date.now() - t0) / 1000).toFixed(0)}s`);

  const advisorStates = (kl: Kline[], cfg: Parameters<typeof evaluateAdvisor>[1]): Map<number, StoredAdvisorMetrics> => {
    const m = new Map<number, StoredAdvisorMetrics>();
    for (let i = 0; i < kl.length; i++) {
      const st = evaluateAdvisor(kl.slice(Math.max(0, i - ADV_WINDOW + 1), i + 1), cfg);
      if (st) m.set(st.barTime, { longStatus: st.long.status, longVotes: st.long.votes, longReasons: st.long.reasons, shortStatus: st.short.status, shortVotes: st.short.votes, shortReasons: st.short.reasons });
    }
    return m;
  };
  const base4h = new Map<string, Map<number, StoredAdvisorMetrics>>();
  for (const [p, kl] of k4h) base4h.set(p, advisorStates(kl, CFG_4H));
  const btc1hKl = k1h.get("BTC");
  if (!btc1hKl) { console.log("BTC 1H klines missing — aborting."); return; }
  const base1hBtc = advisorStates(btc1hKl, CFG_1H);

  const btcKl = k4h.get("BTC");
  if (!btcKl) { console.log("BTC 4h klines missing — aborting."); return; }
  const btcCloses = btcKl.map((k) => k.close);
  const btcEma75 = emaSeeded(btcCloses, 75);
  const btcT = btcKl.map((k) => k.closeTime);
  const regimeP = (t: number): "up" | "down" | "chop" => {
    let lo = 0, hi = btcT.length - 1, best = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (btcT[mid] <= t) { best = mid; lo = mid + 1; } else hi = mid - 1; }
    if (best < 18 || !Number.isFinite(btcEma75[best]) || !Number.isFinite(btcEma75[best - 18])) return "chop";
    const slope = (btcEma75[best] - btcEma75[best - 18]) / btcEma75[best - 18];
    return slope > 0.005 ? "up" : slope < -0.005 ? "down" : "chop";
  };
  const regimeOkP = (side: Side, t: number): boolean => {
    const r = regimeP(t);
    if (side === "LONG") return r !== "chop";
    return r !== "up";
  };
  const btcSlopeAt = (t: number): number => {
    let lo = 0, hi = btcT.length - 1, best = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (btcT[mid] <= t) { best = mid; lo = mid + 1; } else hi = mid - 1; }
    if (best < 18 || !Number.isFinite(btcEma75[best]) || !Number.isFinite(btcEma75[best - 18])) return NaN;
    return (btcEma75[best] - btcEma75[best - 18]) / btcEma75[best - 18];
  };

  const mkLookup = <T,>(m: Map<number, T>) => {
    const keys = [...m.keys()].sort((a, b) => a - b);
    return (t: number): T | undefined => {
      let lo = 0, hi = keys.length - 1, best = -1;
      while (lo <= hi) { const mid = (lo + hi) >> 1; if (keys[mid] <= t) { best = mid; lo = mid + 1; } else hi = mid - 1; }
      return best >= 0 ? m.get(keys[best]) : undefined;
    };
  };
  const armed4hAt = new Map<string, (t: number) => StoredAdvisorMetrics | undefined>();
  for (const [p, m] of base4h) armed4hAt.set(p, mkLookup(m));
  const base1hBtcAt = mkLookup(base1hBtc);
  const makeAdvisorOk = (pair: string, side: Side, t: number): boolean => {
    const th4 = side === "LONG" ? 2 : 1;
    if (advisorVetoForMode(armed4hAt.get(pair)?.(t), armed4hAt.get("BTC")?.(t), side, th4, "both").status === "veto") return false;
    const th1 = side === "LONG" ? 3.5 : 2.5;
    if (advisorVetoForMode(undefined, base1hBtcAt(t), side, th1, "btc").status === "veto") return false;
    return true;
  };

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

  interface PC { kl: Kline[]; hist: Map<string, number[]>; emaF: number[]; emaS: number[]; atr: number[]; atrSma: number[]; vol: number[]; volMa: number[] }
  const S = new Map<string, PC>();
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
    const vol = kl.map((k) => k.volume);
    const volMa = new Array<number>(kl.length).fill(NaN);
    for (let i = 14; i < kl.length; i++) { let sv = 0; for (let j = i - 14; j < i; j++) sv += vol[j]; volMa[i] = sv / 14; }
    const hist = new Map<string, number[]>();
    for (const [f, slw, g] of [[12, 26, 10], [15, 26, 11], [6, 26, 10]] as const) {
      const fastArr = emaSeeded(closes, f), slowArr = emaSeeded(closes, slw);
      const line = fastArr.map((v, i) => v - slowArr[i]);
      const sig = emaSeeded(line.map((v) => (Number.isFinite(v) ? v : 0)), g);
      hist.set(`${f}/${slw}/${g}`, line.map((v, i) => v - sig[i]));
    }
    S.set(p, { kl, hist, emaF: emaSeeded(closes, 7), emaS: emaSeeded(closes, 30), atr, atrSma, vol, volMa });
  }
  console.log(`pairs with data: ${S.size} · 4H states in ${((Date.now() - t0) / 1000).toFixed(0)}s`);

  const book = (): BT[] => {
    const out: BT[] = [];
    for (const [p, pc] of S) {
      const { kl, hist, emaF, emaS, atr, atrSma, vol, volMa } = pc;
      const h = hist.get(`15/26/11`)!;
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
        if (!regimeOkP(side, t)) continue;
        if (!makeAdvisorOk(p, side, t)) continue;
        const idx = i + 1;
        if (idx >= kl.length - 1 || idx <= busy || t < flatFrom) continue;
        const reg = regimeP(t);
        const rvol = Number.isFinite(volMa[i]) && volMa[i] > 0 ? vol[i] / volMa[i] : NaN;
        const atrR = Number.isFinite(atrSma[i]) && atrSma[i] > 0 ? atr[i] / atrSma[i] : NaN;
        const ex = exitFor(kl, idx, kl[idx].open, side, "fixed");
        out.push({ pair: p, side, t, exitTime: kl[ex.exitIdx].closeTime, r: ex.r, reg, rvol, atrR, ei: idx, xi: ex.exitIdx, entry: kl[idx].open, bsl: btcSlopeAt(t) });
        busy = ex.exitIdx;
        flatFrom = kl[ex.exitIdx].closeTime + COOLDOWN_MS;
      }
    }
    return out;
  };

  const R0 = book();
  const s = stats(R0);
  const parityOk = s.n === PARITY_REGIME_P.n && Math.abs(s.netPerT - PARITY_REGIME_P.netPerT) <= 0.0006 + 1e-9;
  console.log(`  PARITY R0  got ${s.n}t/${s.netPerT.toFixed(3)}  exp ${PARITY_REGIME_P.n}t/${PARITY_REGIME_P.netPerT.toFixed(3)}  ${parityOk ? "✓" : "✗"}`);
  if (!parityOk) { console.log("PARITY FAILED — aborting."); return; }

  const f2 = (v: number) => `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(2)}`;
  const ym = (t: number) => new Date(t).toISOString().slice(0, 7);
  const dstr = (t: number) => new Date(t).toISOString().slice(0, 10);
  const byKey = <K extends string>(arr: BT[], kf: (t: BT) => K) => {
    const m = new Map<K, { n: number; net: number }>();
    for (const t of arr) { const k = kf(t); const e = m.get(k) ?? { n: 0, net: 0 }; e.n++; e.net += t.r; m.set(k, e); }
    return m;
  };
  const printMap = (label: string, m: Map<string, { n: number; net: number }>) => {
    console.log(`\n${label}`);
    for (const [k, v] of [...m.entries()].sort((a, b) => a[1].net - b[1].net)) console.log(`  ${k.padEnd(12)} ${String(v.n).padStart(5)}t  ${f2(v.net)}R  (${(v.net / v.n >= 0 ? "+" : "−")}${Math.abs(v.net / v.n).toFixed(3)}/t)`);
  };

  // ── 1. Curve, max-DD window (exit-ordered convention, must match stats) ──
  const chrono = [...R0].sort((a, b) => a.exitTime - b.exitTime);
  let c = 0, pkv = 0, pkT = chrono[0]?.t ?? 0, mdd = 0, ddPeakT = 0, ddTrT = 0;
  for (const tr of chrono) {
    c += tr.r;
    if (c >= pkv) { pkv = c; pkT = tr.exitTime; }
    const d = pkv - c;
    if (d > mdd) { mdd = d; ddPeakT = pkT; ddTrT = tr.exitTime; }
  }
  console.log(`\n── 1. Curve shape (exit-ordered) ──`);
  console.log(`  era net ${f2(s.net)}R · maxDD ${mdd.toFixed(1)}R (stats ${s.maxDD.toFixed(1)}R) · WR ${s.wr.toFixed(1)}%`);
  console.log(`  DD window: peak ${dstr(ddPeakT)} (equity ${f2(pkv)}R) → trough ${dstr(ddTrT)} · ${((ddTrT - ddPeakT) / 86_400_000).toFixed(0)} days underwater to trough`);

  const ddWin = chrono.filter((t) => t.exitTime > ddPeakT && t.exitTime <= ddTrT);
  const ddWinNet = ddWin.reduce((a, t) => a + t.r, 0);
  console.log(`  trades in DD window: ${ddWin.length} · net ${f2(ddWinNet)}R`);
  printMap("  DD window by month:", byKey(ddWin, (t) => ym(t.t)));
  printMap("  DD window by side:", byKey(ddWin, (t) => t.side));
  printMap("  DD window by regime at signal:", byKey(ddWin, (t) => t.reg));
  printMap("  DD window top pairs:", byKey(ddWin, (t) => t.pair));

  // ── 2. Position clustering (per-pair lock allows cross-pair overlap) ──
  const conc = (arr: BT[]) => {
    const ev: [number, number][] = [];
    for (const t of arr) { ev.push([t.t, 1]); ev.push([t.exitTime + 1, -1]); }
    ev.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    let cur = 0, mx = 0, sum = 0, cnt = 0;
    for (const [, d] of ev) { cur += d; if (d > 0) { sum += cur; cnt++; } if (cur > mx) mx = cur; }
    return { mx, avg: cnt ? sum / cnt : 0 };
  };
  const cAll = conc(R0), cDD = conc(ddWin);
  console.log(`\n── 2. Position clustering (cross-pair overlap; per-pair lock only) ──`);
  console.log(`  whole era : max ${cAll.mx} simultaneous · avg ${cAll.avg.toFixed(2)} concurrent per entry`);
  console.log(`  DD window : max ${cDD.mx} simultaneous · avg ${cDD.avg.toFixed(2)} concurrent per entry`);

  // ── 3. Whole-era decomposition ──
  const wins = R0.filter((t) => t.r > 0), losses = R0.filter((t) => t.r <= 0);
  const aw = wins.reduce((a, t) => a + t.r, 0) / (wins.length || 1);
  const al = losses.reduce((a, t) => a + t.r, 0) / (losses.length || 1);
  console.log(`\n── 3. Whole-era anatomy ──`);
  console.log(`  wins ${wins.length} (avg ${f2(aw)}) · losses ${losses.length} (avg ${f2(al)}) · payoff ${(aw / Math.abs(al)).toFixed(2)} · expectancy ${f2(s.netPerT)}`);
  const bucket = (t: BT) => (t.r <= -1.0 ? "full stop (−1R)" : t.r < 0 ? "timeout/lock loss" : t.r < 1.8 ? "lock/timeout win" : "TP (+2R)");
  printMap("  exit-type ledger:", byKey(R0, bucket));
  printMap("  era by month:", byKey(R0, (t) => ym(t.t)));
  printMap("  era by side:", byKey(R0, (t) => t.side));
  printMap("  era by regime:", byKey(R0, (t) => t.reg));
  printMap("  worst 8 pairs (era):", new Map([...byKey(R0, (t) => t.pair)].sort((a, b) => a[1].net - b[1].net).slice(0, 8)));

  // ── 4. Worst trades & streaks ──
  console.log(`\n── 4. Worst 10 single trades ──`);
  for (const t of [...R0].sort((a, b) => a.r - b.r).slice(0, 10)) console.log(`  ${dstr(t.t)} ${t.pair.padEnd(9)} ${t.side.padEnd(5)} reg=${t.reg.padEnd(4)} ${f2(t.r)}R`);
  let streak = 0, bestStreak = 0, streakSum = 0, curSum = 0, streakEndT = 0;
  for (const t of chrono) {
    if (t.r <= 0) { streak++; curSum += t.r; if (streak > bestStreak) { bestStreak = streak; streakSum = curSum; streakEndT = t.exitTime; } }
    else { streak = 0; curSum = 0; }
  }
  console.log(`\n  worst loss streak: ${bestStreak} consecutive losers · ${f2(streakSum)}R · ending ${dstr(streakEndT)}`);

  // ── 5. Signal-candle volume: was the DD window quiet? ──
  const med = (a: number[]) => { const b = a.filter(Number.isFinite).sort((x, y) => x - y); return b.length ? b[b.length >> 1] : NaN; };
  const rvolBucket = (rv: number) => (!Number.isFinite(rv) ? "n/a" : rv < 0.75 ? "<0.75×" : rv < 1.0 ? "0.75–1×" : rv < 1.5 ? "1–1.5×" : "≥1.5×");
  const pctBelow = (arr: BT[], th: number) => { const vs = arr.map((t) => t.rvol).filter(Number.isFinite); return vs.length ? (100 * vs.filter((v) => v < th).length) / vs.length : NaN; };
  const july = R0.filter((t) => ym(t.t) === "2026-07");
  console.log(`\n── 5. Signal-candle volume (rvol = bar vol ÷ mean vol of prior 14 bars) ──`);
  console.log(`  median rvol — era ${(med(R0.map((t) => t.rvol))).toFixed(2)}× · DD window ${(med(ddWin.map((t) => t.rvol))).toFixed(2)}× · July ${(med(july.map((t) => t.rvol))).toFixed(2)}×`);
  const monthMed = new Map<string, number>();
  for (const m of new Set(R0.map((t) => ym(t.t)))) monthMed.set(m, med(R0.filter((t) => ym(t.t) === m).map((t) => t.rvol)));
  console.log(`  median rvol by month: ${[...monthMed.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([m, v]) => `${m} ${v.toFixed(2)}×`).join(" · ")}`);
  console.log(`  share of signals below 1× : era ${pctBelow(R0, 1).toFixed(0)}% · DD window ${pctBelow(ddWin, 1).toFixed(0)}%`);
  console.log(`  share below 1.5× (old veto line): era ${pctBelow(R0, 1.5).toFixed(0)}% · DD window ${pctBelow(ddWin, 1.5).toFixed(0)}%`);
  printMap("  era net by rvol bucket:", byKey(R0, (t) => rvolBucket(t.rvol)));
  printMap("  DD-window net by rvol bucket:", byKey(ddWin, (t) => rvolBucket(t.rvol)));
  printMap("  DD-window SHORTS by rvol bucket:", byKey(ddWin.filter((t) => t.side === "SHORT"), (t) => rvolBucket(t.rvol)));
  console.log(`  winners median rvol ${med(wins.map((t) => t.rvol)).toFixed(2)}× vs losers ${med(losses.map((t) => t.rvol)).toFixed(2)}× (era)`);
  console.log(`  median atrR at entry — era ${med(R0.map((t) => t.atrR)).toFixed(2)} · DD window ${med(ddWin.map((t) => t.atrR)).toFixed(2)}`);
  printMap("  July ex-post: with old 1.5× volume veto:", byKey(july, (t) => (Number.isFinite(t.rvol) && t.rvol < 1.5 ? "rvol<1.5 (vetoed)" : "rvol≥1.5 (kept)")));
  printMap("  Jun28–Jul23 ex-post with 1.5× veto:", byKey(ddWin, (t) => (Number.isFinite(t.rvol) && t.rvol < 1.5 ? "rvol<1.5 (vetoed)" : "rvol≥1.5 (kept)")));

  // ── 6. Anatomy of full stops: BTC & EMA75 behavior during the trade ──
  const stops = R0.filter((t) => t.r <= -1.0), tps = R0.filter((t) => t.r >= 1.8);
  const btc15 = k15.get("BTC");
  const lbCl = (arr: Kline[], ts: number) => { let lo = 0, hi = arr.length - 1, b = -1; while (lo <= hi) { const m = (lo + hi) >> 1; if (arr[m].closeTime >= ts) { b = m; hi = m - 1; } else lo = m + 1; } return b; };
  const emaAt = (p: string, ts: number) => { const e = ema75.get(p); if (!e) return NaN; let lo = 0, hi = e.t.length - 1, b = -1; while (lo <= hi) { const m = (lo + hi) >> 1; if (e.t[m] <= ts) { b = m; lo = m + 1; } else hi = m - 1; } return b >= 0 ? e.ema[b] : NaN; };
  const feats = (tr: BT) => {
    const e75 = emaAt(tr.pair, tr.t);
    const stretch = Number.isFinite(e75) && e75 > 0 ? (tr.side === "LONG" ? (tr.entry / e75 - 1) : (1 - tr.entry / e75)) * 100 : NaN;
    let crossed = false;
    const e = ema75.get(tr.pair);
    if (e) for (let j = 0; j < e.t.length; j++) { if (e.t[j] > tr.t && e.t[j] <= tr.exitTime) { if (tr.side === "LONG" ? e.close[j] < e.ema[j] : e.close[j] > e.ema[j]) { crossed = true; break; } } }
    let bret = NaN;
    if (btc15) { const i0 = lbCl(btc15, tr.t + 1), i1 = lbCl(btc15, tr.exitTime); if (i0 >= 0 && i1 >= 0) bret = (tr.side === "LONG" ? 1 : -1) * (btc15[i1].close / btc15[i0].open - 1) * 100; }
    return { stretch, crossed, bret };
  };
  const sumFeats = (arr: BT[]) => {
    const st = arr.map((t) => feats(t));
    const vals = (k: "stretch" | "bret") => st.map((f) => f[k]).filter(Number.isFinite);
    const share = (pred: (f: ReturnType<typeof feats>) => boolean) => (100 * st.filter(pred).length) / (st.length || 1);
    return { medSt: med(vals("stretch")), near: share((f) => Number.isFinite(f.stretch) && f.stretch < 0.5), far: share((f) => Number.isFinite(f.stretch) && f.stretch > 2), crossed: share((f) => f.crossed), medB: med(vals("bret")), bAgt: share((f) => Number.isFinite(f.bret) && f.bret < -0.25), bAgtBig: share((f) => Number.isFinite(f.bret) && f.bret < -0.75) };
  };
  const fs = sumFeats(stops), ft = sumFeats(tps);
  console.log(`\n── 6. Anatomy of full stops (${stops.length}) vs TPs (${tps.length}) — BTC & EMA75 behavior ──`);
  console.log(`  entry dist to pair 4H EMA75 (dir-adj): stops median ${fs.medSt.toFixed(2)}% (within 0.5%: ${fs.near.toFixed(0)}% · beyond 2%: ${fs.far.toFixed(0)}%) · TPs median ${ft.medSt.toFixed(2)}% (${ft.near.toFixed(0)}% / ${ft.far.toFixed(0)}%)`);
  console.log(`  pair 4H closed across EMA75 against the trade during window: stops ${fs.crossed.toFixed(0)}% · TPs ${ft.crossed.toFixed(0)}%`);
  console.log(`  BTC move during trade (direction-adj median): stops ${fs.medB.toFixed(2)}% · TPs ${ft.medB.toFixed(2)}%`);
  console.log(`  BTC moved >0.25% AGAINST: stops ${fs.bAgt.toFixed(0)}% (strong >0.75%: ${fs.bAgtBig.toFixed(0)}%) · TPs ${ft.bAgt.toFixed(0)}% (${ft.bAgtBig.toFixed(0)}%)`);
  const joint = (arr: BT[]) => { let flip = 0, idio = 0, midr = 0; for (const tr of arr) { const f = feats(tr); const agt = Number.isFinite(f.bret) && f.bret < -0.25; if (agt && f.crossed) flip++; else if (!agt && !f.crossed && Number.isFinite(f.bret) && f.bret >= 0) idio++; else midr++; } return { flip, idio, midr }; };
  const js = joint(stops), jd = joint(ddWin.filter((t) => t.r <= -1.0));
  console.log(`  stop taxonomy (era): regime-flip (BTC against + pair crossed EMA75) ${js.flip} (${(100 * js.flip / (stops.length || 1)).toFixed(0)}%) · idiosyncratic (BTC with + no cross) ${js.idio} (${(100 * js.idio / (stops.length || 1)).toFixed(0)}%) · mixed ${js.midr} (${(100 * js.midr / (stops.length || 1)).toFixed(0)}%)`);
  console.log(`  stop taxonomy (DD-window stops only): flip ${jd.flip} (${(100 * jd.flip / (ddWin.filter((t) => t.r <= -1.0).length || 1)).toFixed(0)}%) · idio ${jd.idio} (${(100 * jd.idio / (ddWin.filter((t) => t.r <= -1.0).length || 1)).toFixed(0)}%) · mixed ${jd.midr}`);
  const slopeStops = { neg: stops.filter((t) => Number.isFinite(t.bsl) && (t.side === "LONG" ? t.bsl < 0 : t.bsl > 0)).length, pos: stops.filter((t) => Number.isFinite(t.bsl) && (t.side === "LONG" ? t.bsl >= 0 : t.bsl <= 0)).length };
  console.log(`  stops with BTC 4H EMA75 slope AGAINST at entry: ${slopeStops.neg} (${(100 * slopeStops.neg / (stops.length || 1)).toFixed(0)}%)`);
  console.log(`\nelapsed ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

main().catch((e) => { console.error(e); process.exit(1); });
