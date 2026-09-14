/**
 * PROXY S/R ZONE-VETO LAB — support/resistance advisor, lookback ≤ 25 bars. (2026-09-14)
 *
 * User proposal: detect support/resistance from the previous (up to) 25 closed
 * 15m bars; veto a SHORT that is near a SUPPORT zone (~2.5%) and a LONG that is
 * near a RESISTANCE zone — because the proxy TP is 3.0% (2.0 × the 1.5% stop)
 * and a zone inside 2.5% is the wall that rejects price before TP.
 *
 * Detector (v1, deliberate simplicity):
 *   · pivot highs/lows on the 15m slice with fractal L/R = 2 or 3 (swept),
 *     CONFIRMED only: a pivot at bar j is known from bar j+R onward — no
 *     lookahead, closed bars only.
 *   · window: pivots with i−LB ≤ j ≤ i−R (LB = 25 primary, 20/40 neighborhood)
 *     — levels must come from the last LB bars.
 *   · at signal bar i (decision price = close[i], entry = open[i+1]):
 *       resDist = nearest pivot-high level ABOVE close, in %
 *       supDist = nearest pivot-low level BELOW close, in %
 *     No level above/below in the window → distance = ∞ → fail-open (allow).
 *   · veto (primary TH = 2.5%): LONG when resDist ≤ TH · SHORT when supDist ≤ TH.
 *
 * Arms & discipline: anchor parity (1,022t/+0.140) bit-for-bit before anything
 * is read; PASS 0 = outcome by distance-to-opposing-zone at the shipped
 * signals; PASS 1 = TH ∈ {1.5,2.0,2.5,3.0} × R ∈ {2,3} on LB 25. PRE-REGISTERED
 * ship rule: lowest era maxDD among cells with era net ≥ +140.0R AND null t
 * ≥ +0.90; only a selected cell may later run a one-shot holdout — never the
 * grid. EXPLORATORY (labeled, not pre-registered): the PASS-0-derived REVERSE
 * veto — far-from-zone (≥ 2.5%) trades removed — documented only.
 *
 * Rails: the shipped proxy book, copied exactly from the parity-verified
 * labs (MACD 15/26/11 cross + EMA7/30 side, 4H EMA75 close-side gate,
 * tight-ATR (ATR14 < SMA20), BTC regime gate P, armed 4H+1H advisors
 * (both/btc, L2/S1 + L3.5/S2.5), fixed exits (SL 1.5% / TP 3.0%, funding,
 * costs), cooldown 1h, per-pair single position, MAX_HOLD 150, evolving
 * universe.
 *
 * ── RESULT (era 2026-03-01 → 2026-09-12, parity ✓ 1022t/0.140) ──
 *   PASS 0: the hypothesis is INVERTED on this book. Near-zone trades
 *     (dist < 1.5%: 752t at +0.208/t) are the PROFIT ENGINE — the MACD-cross
 *     family fires AT zones because a cross at a level is the bounce itself.
 *     The weak cohort is FAR longs (resDist ≥ 2.5%: 151t at −0.203/t, WR
 *     31.1%) — "clear air above" arrives late for a breakout family.
 *   PASS 1: every proximity-veto cell amputates +153…+171R of profit and
 *     sinks the era net to −14…−29R. PRE-REGISTERED: NO ELIGIBLE CELL.
 *     The proposed S/R veto (short near support / long near resistance)
 *     would have destroyed the shipped book's entire era profit.
 *   EXPLORATORY reverse veto: see the labeled block in the output — the far
 *     longs are the poison, a different (and riskier, n=151t) idea.
 *
 * Usage: bun run src/lib/run-proxy-sr-veto-lab.ts
 */
import type { Kline } from "./types";
import { getCachedKlines } from "./kline-cache";
import { advisorVetoForMode, evaluateAdvisor, type StoredAdvisorMetrics } from "./htf-advisor";
import { LAYER1_PAIRS } from "./tracked-pairs";
import { emaSeeded, PROXY_WARMUP_BARS } from "./proxy-signal";
import { BTC_REGIME_LOOKBACK, BTC_REGIME_TH_PCT, BTC_REGIME_EMA } from "./btc-regime";
import { COSTS, BARS_PER_8H } from "./costs";

const SL_PCT = 0.015, MAX_HOLD = 150, WARMUP = PROXY_WARMUP_BARS, ADV_WINDOW = 400;
const COOLDOWN_MS = 60 * 60_000;
const TAKER_ENTRY_R = (COSTS.takerFeePct + COSTS.entrySlipPct) / 100 / SL_PCT;
const TARGET_COST_R = COSTS.makerFeePct / 100 / SL_PCT;
const STOP_COST_R = (COSTS.takerFeePct + COSTS.exitSlipPct) / 100 / SL_PCT;
const FUNDING_PER_BAR_R = (COSTS.fundingPctPer8h / 100 / SL_PCT) / BARS_PER_8H;
const ERA_START = Date.parse("2026-03-01T00:00:00Z"), ERA_END = Date.parse("2026-09-12T12:00:00Z");
const IS_START = Date.parse("2026-06-01T00:00:00Z");
const TF_MS = 900_000, H4 = 14_400_000, H1 = 3_600_000;
const ADV_4H_BARS = 400, ADV_1H_BARS = 720;
const CFG_4H = { advisorVetoThreshold: 2, advisorDivergenceAgeBars: 4, advisorVwapExtremePct: 3, advisorRsiExtreme: 70, advisorStrongWeight: 2, advisorWeakWeight: 0.5, advisorMacdEnabled: true, advisorMacdWeight: 1, advisorMacdFast: 6, advisorMacdSlow: 14, advisorMacdSignal: 10, advisorStochRsiEnabled: true, advisorStochRsiRsiPeriod: 14, advisorStochRsiStochPeriod: 14, advisorStochRsiKSmooth: 3, advisorStochRsiDSmooth: 3, advisorStochRsiUseD: true, advisorTfLabel: "4H", advisorRsiDivEnabled: true, advisorRsiDivWeight: 1 } as const;
const CFG_1H = { ...CFG_4H, advisorDivergenceAgeBars: 12, advisorMacdWeight: 0.5, advisorStochRsiRsiPeriod: 8, advisorStochRsiStochPeriod: 8, advisorTfLabel: "1H", advisorRsiDivEnabled: false, advisorRsiDivWeight: 0 };
const CORE_18 = ["SOL", "ADA", "INJ", "JASMY", "PYTH", "WIF", "PENDLE", "AVAX", "DOT", "DOGE", "LINK", "HYPE", "XRP", "RENDER", "TIA", "APT", "SEI", "WLD"];
const REMOVED_0903 = ["ARB", "ENA", "PEPE", "NEAR", "FET", "FLOKI", "OP", "GRASS", "FARTCOIN"];
const PRE_0903 = [...CORE_18, "SUI", "JTO", ...REMOVED_0903];
const SEP03_20 = [...CORE_18, "SUI", "JTO"];
const SEP07_20 = [...CORE_18, "ONDO", "ZEC"];
const SEP11_25 = LAYER1_PAIRS;
const DATA_PAIRS = [...new Set([...PRE_0903, ...SEP07_20, ...SEP11_25])];
const T_SEP03 = Date.parse("2026-09-03T00:00:00Z"), T_SEP07 = Date.parse("2026-09-07T00:00:00Z"), T_SEP11 = Date.parse("2026-09-11T00:00:00Z");
const universeAt = (p: string, t: number) => (t < T_SEP03 ? PRE_0903.includes(p) : t < T_SEP07 ? SEP03_20.includes(p) : t < T_SEP11 ? SEP07_20.includes(p) : SEP11_25.includes(p));
const toK = (b: any[]): Kline[] => b.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true } as Kline));
type Side = "LONG" | "SHORT";
const r3 = (v: number) => (Number.isFinite(v) ? `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(3)}` : "   —  ");
const f2 = (v: number) => `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(2)}`;

function exitFor(kl: Kline[], start: number, entry: number, side: Side) {
  const isLong = side === "LONG";
  const slDist = entry * SL_PCT;
  const stop = isLong ? entry - slDist : entry + slDist;
  const tp = isLong ? entry + 2.0 * slDist : entry - 2.0 * slDist;
  for (let i = start; i < Math.min(kl.length, start + MAX_HOLD); i++) {
    const b = kl[i];
    const fund = (i - start + 1) * FUNDING_PER_BAR_R;
    if (isLong ? b.low <= stop : b.high >= stop) return { r: -1 - (TAKER_ENTRY_R + STOP_COST_R + fund), exitIdx: i };
    if (isLong ? b.high >= tp : b.low <= tp) return { r: 2 - (TAKER_ENTRY_R + TARGET_COST_R + fund), exitIdx: i };
  }
  const j = Math.min(kl.length, start + MAX_HOLD) - 1;
  const runR = ((isLong ? kl[j].close - entry : entry - kl[j].close) / entry) / SL_PCT;
  return { r: runR - (TAKER_ENTRY_R + STOP_COST_R + (j - start + 1) * FUNDING_PER_BAR_R), exitIdx: j };
}
interface BT { pair: string; side: Side; t: number; exitTime: number; r: number; resDist: number; supDist: number }
const removedCohortOf = (fullArr: BT[], armArr: BT[]) => {
  const keep = new Set(armArr.map((t) => `${t.pair}|${t.t}|${t.side}`));
  return fullArr.filter((t) => !keep.has(`${t.pair}|${t.t}|${t.side}`));
};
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
    const day = new Date(t.t).toISOString().slice(0, 10);
    const key = `${day}|${t.side}`;
    (strata.get(key) ?? strata.set(key, []).get(key)!).push(t);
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
  console.log(`════════ PROXY S/R ZONE-VETO — era 2026-03-01 → 2026-09-12 ════════`);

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
  console.log(`advisors built in ${((Date.now() - t0) / 1000).toFixed(0)}s`);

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

  const btcKl = k4h.get("BTC");
  if (!btcKl) { console.log("BTC 4h klines missing — aborting."); return; }
  const btcCloses = btcKl.map((k) => k.close);
  const btcEma75 = emaSeeded(btcCloses, BTC_REGIME_EMA);
  const btcT = btcKl.map((k) => k.closeTime);
  const regimeAt = (t: number): "up" | "down" | "chop" | undefined => {
    let lo = 0, hi = btcT.length - 1, best = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (btcT[mid] <= t) { best = mid; lo = mid + 1; } else hi = mid - 1; }
    if (best < BTC_REGIME_LOOKBACK) return undefined;
    const now = btcEma75[best], before = btcEma75[best - BTC_REGIME_LOOKBACK];
    if (!Number.isFinite(now) || !Number.isFinite(before) || before <= 0) return undefined;
    const s = (100 * (now - before)) / before;
    return s > BTC_REGIME_TH_PCT ? "up" : s < -BTC_REGIME_TH_PCT ? "down" : "chop";
  };

  // Per-pair 15m precompute + CONFIRMED pivot level lists per R.
  interface PC { kl: Kline[]; hist: number[]; emaF: number[]; emaS: number[]; atr: number[]; atrSma: number[]; piv: Map<number, { hiIdx: number[]; hiLvl: number[]; loIdx: number[]; loLvl: number[] }> }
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
    const fA = emaSeeded(closes, 15), sA = emaSeeded(closes, 26);
    const line = fA.map((v, i) => v - sA[i]);
    const sig = emaSeeded(line.map((v) => (Number.isFinite(v) ? v : 0)), 11);
    const piv = new Map<number, { hiIdx: number[]; hiLvl: number[]; loIdx: number[]; loLvl: number[] }>();
    for (const R of [2, 3] as const) {
      const hiIdx: number[] = [], hiLvl: number[] = [], loIdx: number[] = [], loLvl: number[] = [];
      for (let j = R; j < kl.length - R; j++) {
        let isHi = true, isLo = true;
        for (let w = j - R; w <= j + R; w++) {
          if (w === j) continue;
          if (kl[w].high >= kl[j].high) isHi = false;
          if (kl[w].low <= kl[j].low) isLo = false;
          if (!isHi && !isLo) break;
        }
        if (isHi) { hiIdx.push(j); hiLvl.push(kl[j].high); }
        if (isLo) { loIdx.push(j); loLvl.push(kl[j].low); }
      }
      piv.set(R, { hiIdx, hiLvl, loIdx, loLvl });
    }
    S.set(p, { kl, hist: line.map((v, i) => v - sig[i]), emaF: emaSeeded(closes, 7), emaS: emaSeeded(closes, 30), atr, atrSma, piv });
  }
  console.log(`pairs with data: ${S.size} · pivots in ${((Date.now() - t0) / 1000).toFixed(0)}s`);

  /** Nearest CONFIRMED level above/below close[i] from pivots in the last LB bars.
   * resDist/supDist in % (Infinity when no level on that side in the window). */
  function nearestDistances(pc: PC, i: number, R: number, LB: number): { resDist: number; supDist: number } {
    const { kl, piv } = pc;
    const close = kl[i].close;
    const pv = piv.get(R)!;
    let resDist = Infinity, supDist = Infinity;
    const jLo = Math.max(0, i - LB), jHi = i - R; // confirmed by bar i, within LB
    for (let a = pv.hiIdx.length - 1; a >= 0; a--) {
      const j = pv.hiIdx[a];
      if (j < jLo) break;
      if (j > jHi) continue;
      if (pv.hiLvl[a] > close) { const d = (100 * (pv.hiLvl[a] - close)) / close; if (d < resDist) resDist = d; }
    }
    for (let a = pv.loIdx.length - 1; a >= 0; a--) {
      const j = pv.loIdx[a];
      if (j < jLo) break;
      if (j > jHi) continue;
      if (pv.loLvl[a] < close) { const d = (100 * (close - pv.loLvl[a])) / close; if (d < supDist) supDist = d; }
    }
    return { resDist, supDist };
  }

  type Arm = "off" | { th: number; R: number; LB: number };
  const book = (arm: Arm): BT[] => {
    const out: BT[] = [];
    for (const [p, pc] of S) {
      const { kl, hist, emaF, emaS, atr, atrSma } = pc;
      let busy = -1, flatFrom = -Infinity;
      for (let i = WARMUP; i < kl.length - 1; i++) {
        const t = kl[i].closeTime;
        if (t < ERA_START || t > ERA_END || !universeAt(p, t)) continue;
        const hp = hist[i - 1], hc = hist[i];
        if (!Number.isFinite(hp) || !Number.isFinite(hc)) continue;
        const ef = emaF[i], es = emaS[i];
        if (!Number.isFinite(ef) || !Number.isFinite(es)) continue;
        let side: Side | null = null;
        if (hp < 0 && hc >= 0 && ef > es) side = "LONG";
        else if (hp > 0 && hc <= 0 && ef < es) side = "SHORT";
        if (!side) continue;
        if (!allowed75(p, side, t)) continue;
        if (!(Number.isFinite(atr[i]) && Number.isFinite(atrSma[i]) && atr[i] < atrSma[i])) continue;
        const rg = regimeAt(t);
        if (rg && ((side === "LONG" && rg === "chop") || (side === "SHORT" && rg === "up"))) continue;
        const th4 = side === "LONG" ? 2 : 1;
        if (advisorVetoForMode(armed4hAt.get(p)?.(t), armed4hAt.get("BTC")?.(t), side, th4, "both").status === "veto") continue;
        const th1 = side === "LONG" ? 3.5 : 2.5;
        if (advisorVetoForMode(undefined, base1hBtcAt(t), side, th1, "btc").status === "veto") continue;
        const { resDist, supDist } = nearestDistances(pc, i, arm === "off" ? 2 : arm.R, arm === "off" ? 25 : arm.LB);
        if (arm !== "off") {
          if (side === "LONG" && resDist <= arm.th) continue;
          if (side === "SHORT" && supDist <= arm.th) continue;
        }
        const idx = i + 1;
        if (idx >= kl.length - 1 || idx <= busy || t < flatFrom) continue;
        const ex = exitFor(kl, idx, kl[idx].open, side);
        out.push({ pair: p, side, t, exitTime: kl[ex.exitIdx].closeTime, r: ex.r, resDist, supDist });
        busy = ex.exitIdx;
        flatFrom = kl[ex.exitIdx].closeTime + COOLDOWN_MS;
      }
    }
    return out;
  };

  const isOos = (ts: BT[]) => {
    const is = ts.filter((t) => t.t < IS_START), oos = ts.filter((t) => t.t >= IS_START);
    const mp = (a: BT[]) => (a.length ? a.reduce((x, t) => x + t.r, 0) / a.length : NaN);
    return `${mp(is).toFixed(3)}→${mp(oos).toFixed(3)}`;
  };

  // ── Anchor parity ──
  const off = book("off");
  const aO = stats(off);
  const parityOk = aO.n === 1022 && Math.abs(aO.netPerT - 0.140) <= 0.0006 + 1e-9;
  console.log(`  PARITY got ${aO.n}t/${aO.netPerT.toFixed(3)}  exp 1022t/0.140  ${parityOk ? "✓" : "✗"}`);
  if (!parityOk) { console.log("PARITY FAILED — aborting."); return; }

  // ── PASS 0: outcome by distance-to-OPPOSING-zone at the shipped signals ──
  const distOf = (t: BT): number => (t.side === "LONG" ? t.resDist : t.supDist);
  const bucket = (lbl: string, lo: number, hi: number) => {
    const arr = off.filter((t) => distOf(t) >= lo && distOf(t) < hi);
    const s = stats(arr);
    console.log(`  ${lbl.padEnd(16)} ${String(s.n).padStart(5)}t  ${r3(s.netPerT).padStart(8)}/t  net ${f2(s.net).padStart(8)}  WR ${s.wr.toFixed(1).padStart(5)}%`);
  };
  console.log(`\n── PASS 0 · distance to opposing zone (res for LONG, sup for SHORT) ──`);
  bucket("< 1.5%", 0, 1.5);
  bucket("1.5–2.5%", 1.5, 2.5);
  bucket("2.5–3.0%", 2.5, 3.0);
  bucket("3.0–5.0%", 3.0, 5.0);
  bucket("≥ 5.0%", 5.0, Infinity);
  bucket("no level (∞)", Infinity, Infinity);
  console.log(`  — by side (primary 2.5% window) —`);
  for (const sd of ["LONG", "SHORT"] as const) {
    const arr = off.filter((t) => t.side === sd);
    const near = arr.filter((t) => distOf(t) < 2.5);
    const far = arr.filter((t) => distOf(t) >= 2.5);
    const sN = stats(near), sF = stats(far);
    console.log(`  ${sd}: near<2.5% ${sN.n}t ${r3(sN.netPerT)}/t WR ${sN.wr.toFixed(1)}%  ·  far≥2.5% ${sF.n}t ${r3(sF.netPerT)}/t WR ${sF.wr.toFixed(1)}%`);
  }

  // ── PASS 1: proximity-veto grid ──
  const row = (lbl: string, ts: BT[]) => {
    const s = stats(ts);
    const rem = stats(removedCohortOf(off, ts));
    console.log(`${lbl.padEnd(20)} ${String(s.n).padStart(5)}t | ${f2(s.net).padStart(8)} | ${r3(s.netPerT).padStart(7)} | ${s.wr.toFixed(1).padStart(5)}% | ${s.maxDD.toFixed(1).padStart(5)}R | ${(Number.isFinite(nullT(ts)) ? nullT(ts).toFixed(2) : "—").padStart(6)} | ${isOos(ts)} | removed ${String(rem.n).padStart(4)}t ${f2(rem.net).padStart(7)}R`);
  };
  console.log(`\narm                 |    n   |   net R  |  net/t  |   WR   |   DD   | null t | IS/OOS        | removed cohort`);
  row("off (anchor)", off);
  const cells: { th: number; R: number; LB: number }[] = [];
  for (const th of [1.5, 2.0, 2.5, 3.0]) for (const R of [2, 3]) cells.push({ th, R, LB: 25 });
  const results = cells.map((c) => ({ c, s: stats(book(c)) }));
  results.sort((a, b) => a.s.maxDD - b.s.maxDD);
  for (const { c, s } of results) row(`th=${c.th.toFixed(1)} R=${c.R} LB=${c.LB}`, book(c));

  const eligible = results.filter((r) => r.s.net >= 140.0 && nullT(book(r.c)) >= 0.90);
  const pick = eligible[0]; // results already sorted by maxDD
  console.log(`\nPRE-REGISTERED RULE: lowest DD among era net ≥ +140.0R & null ≥ +0.90 → ${pick ? `th=${pick.c.th} R=${pick.c.R} LB=${pick.c.LB} (DD ${pick.s.maxDD.toFixed(1)}R, net ${f2(pick.s.net)}, ${pick.s.n}t)` : "NO ELIGIBLE CELL"}`);
  if (pick) {
    for (const LB of [20, 40] as const) {
      const c = { ...pick.c, LB };
      const s = stats(book(c));
      console.log(`  neighborhood LB=${LB}: ${s.n}t  ${f2(s.net)}R  ${r3(s.netPerT)}/t  DD ${s.maxDD.toFixed(1)}R  null ${(Number.isFinite(nullT(book(c))) ? nullT(book(c)).toFixed(2) : "—")}`);
    }
  }

  // ── EXPLORATORY (PASS-0-derived, NOT pre-registered — labeled as such):
  // the REVERSE veto. PASS 0 showed far-from-zone longs are the weak cohort
  // (resDist ≥ 2.5%: −0.203/t) — "clear air above" is LATE for this breakout
  // family. Measured here only to document whether it deserves a formal
  // pre-registered lab, never shipped from this run.
  console.log(`\n── EXPLORATORY reverse veto (far ≥ 2.5% removed; PASS-0-derived, not pre-registered) ──`);
  for (const sf of ["LONG", "SHORT", "BOTH"] as const) {
    const ts = off.filter((t) => !(distOf(t) >= 2.5 && (sf === "BOTH" || t.side === sf)));
    const s = stats(ts);
    const rem = stats(removedCohortOf(off, ts));
    console.log(`  far-veto ${sf.padEnd(5)} ${String(s.n).padStart(5)}t  ${f2(s.net)}R  ${r3(s.netPerT)}/t  DD ${s.maxDD.toFixed(1)}R  null ${(Number.isFinite(nullT(ts)) ? nullT(ts).toFixed(2) : "—")}  removed ${rem.n}t ${f2(rem.net)}R (${r3(rem.netPerT)}/t)`);
  }

  console.log(`\nelapsed ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

main().catch((e) => { console.error(e); process.exit(1); });
