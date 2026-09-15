/**
 * LIVE LEVERAGE LAB — does 50x survive the layer2 rails? (2026-09-16)
 *
 * USER REQUEST: "Make it back to 50x leverage for live and back test."
 * The live engine currently defaults to 20x, and the entry path clamps any
 * request to maxSafeLeverage(stopLossPct) — 33x at the shipped 1.5% stop —
 * because the 09-11 audit found 60x liquidating BEFORE the stop. This lab
 * measures what each leverage level actually does to the audited era book.
 *
 * WHAT LEVERAGE CHANGES (and what it does not):
 *   · P&L in R is leverage-INVARIANT: notional = risk/slDist, fees are a
 *     fixed % of notional, so R per trade is identical at any leverage.
 *   · Leverage changes TWO real things:
 *       1. Liquidation distance (isolated): ≈ 100/lev − maintenance%.
 *          If that sits INSIDE the 1.5% stop, the exchange liquidates the
 *          position before the stop fills → loss = the full margin
 *          (1/(slPct·lev) R) AND the trade forfeits its TP path.
 *       2. Margin posted per trade: notional/lev = 1/(slPct·lev) R of equity.
 *
 * PRE-REGISTERED PROTOCOL (written before any run):
 *   · Engine = run-layer2-fullstack-lab.ts copied exactly (FULL STACK arm
 *     only). PARITY GATE: the no-liquidation book must reproduce the
 *     canonical anchor 6,450 trades · +17.9R · DD 297R — else abort, no
 *     conclusions.
 *   · Liquidation model: level = entry·(1 ∓ (100/lev − 1.0%)) using the
 *     shipped conservative maintenance assumption (real MEXC tiers for small
 *     notionals are ~0.5%, which puts liq FURTHER away — so this is the
 *     pessimistic edge). Walk each trade's 15m bars in order; check liq
 *     BEFORE stop BEFORE TP (if two levels land inside one bar, the worse
 *     outcome wins — conservative against leverage). MAX_HOLD time-exit
 *     unchanged. Liquidated trade R = −margin_in_R = −1/(slPct·lev).
 *   · Levels swept: 10 / 20 (shipped) / 25 / 33 (guard cap at 1.5%) / 40 /
 *     50 (requested) / 60 (the pre-audit default).
 *   · VERDICT RULE: a level "ships" only if era liquidation count = 0 AND
 *     net/WR/DD identical to the 20x book. Any liq event → the level is
 *     refused and its damage is reported.
 *
 * ─── RUN VERDICT (2026-09-16, parity-gated exact) ───────────────────────────
 *   10x–33x : ZERO liquidations, book byte-identical to canonical
 *             (+17.9R · WR 39.1% · DD 297R). 33x = maxSafeLeverage(1.5%) —
 *             the shipped guard's ceiling is empirically exact, not padding.
 *   40x     : liq level lands AT the stop distance → 3,925 liquidations (61%).
 *   50x     : 4,566 liquidations (70.8% of ALL trades) — 638 of them baseline
 *             WINNERS converted to margin-wipes. Book −3,026R vs +17.9R,
 *             WR 39.1%→29.2%, DD 297R→3,048R. REFUSED.
 *   60x     : 5,062 liq (78%), WR 21.5%. (The pre-audit default, confirmed.)
 *   Why: the book's MEDIAN trade breathes 1.57% against entry (MAE p50)
 *   before resolving — deeper than the entire 50x liquidation distance
 *   (1.0%). At 50x, most positions die on their normal breathing, winners
 *   included. No stop width fixes this: a stop that keeps 50x safe (≤0.55%)
 *   is inside the strategy's median wick. 50x is structurally incompatible
 *   with this book's 1.5%-stop rails. Leverage above 33x buys nothing but
 *   liquidations; at ≤33x it buys only margin efficiency (3.33R → 2.02R
 *   posted per trade), never R — P&L is leverage-invariant by construction.
 *
 * Usage: bun run src/lib/run-layer2-leverage-lab.ts
 */

import type { Kline } from "./types";
import { getCachedKlines } from "./kline-cache";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import { ema } from "./layer2-signal";
import { emaSmaSeeded } from "./mexc/mexcFetchers";
import { emaSeeded } from "./proxy-signal";
import { BTC_REGIME_LOOKBACK, BTC_REGIME_TH_PCT, BTC_REGIME_EMA } from "./btc-regime";
import { evaluateAdvisor, advisorVetoForMode, type StoredAdvisorMetrics } from "./htf-advisor";

const ERA_START = Date.parse("2026-03-01T00:00:00Z"), ERA_END = Date.parse("2026-09-12T12:00:00Z");
const WARMUP = 200;
const SL_PCT = 0.015, TP_PCT = 0.025, FEE_RT_R = 0.0006 / SL_PCT;
const MAX_HOLD = 400, COOLDOWN_MS = 60 * 60_000;
const STRETCH_MAX = 1.5, RSI_MAX = 78, ATR_SPIKE_MULT = 2.0;
const TF_MS = 900_000, H4 = 14_400_000, H1 = 3_600_000;
const MAINT_PCT = 1.0; // LIVE_ASSUMED_MAINTENANCE_PCT — shipped conservative assumption
const LEV_LEVELS = [10, 20, 25, 33, 40, 50, 60];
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
const ADV_4H_BARS = 400, ADV_1H_BARS = 720;

const CFG_4H = {
  advisorVetoThreshold: 2, advisorDivergenceAgeBars: 4, advisorVwapExtremePct: 3, advisorRsiExtreme: 70,
  advisorStrongWeight: 2, advisorWeakWeight: 0.5, advisorLongThreshold: 2, advisorShortThreshold: 1,
  advisorMacdEnabled: true, advisorMacdWeight: 1, advisorMacdFast: 6, advisorMacdSlow: 14, advisorMacdSignal: 10,
  advisorSmartVolEnabled: false, advisorSmartVolWeight: 0,
  advisorRsiDivEnabled: true, advisorRsiDivWeight: 1, advisorRsiDivFast: 5, advisorRsiDivSlow: 14,
  advisorStochRsiEnabled: true, advisorStochRsiRsiPeriod: 14, advisorStochRsiStochPeriod: 14, advisorStochRsiKSmooth: 3, advisorStochRsiDSmooth: 3, advisorStochRsiUseD: true,
} as const;

const CFG_1H = {
  advisorVetoThreshold: 2, advisorDivergenceAgeBars: 12, advisorVwapExtremePct: 3, advisorRsiExtreme: 70,
  advisorStrongWeight: 2, advisorWeakWeight: 0.5, advisorLongThreshold: 3.5, advisorShortThreshold: 2.5,
  advisorMacdEnabled: true, advisorMacdWeight: 0.5, advisorMacdFast: 6, advisorMacdSlow: 14, advisorMacdSignal: 10,
  advisorSmartVolEnabled: false, advisorSmartVolWeight: 0,
  advisorRsiDivEnabled: true, advisorRsiDivWeight: 0,
  advisorStochRsiEnabled: true, advisorStochRsiRsiPeriod: 8, advisorStochRsiStochPeriod: 8, advisorStochRsiKSmooth: 3, advisorStochRsiDSmooth: 3, advisorStochRsiUseD: true,
} as const;

const toStored = (s: NonNullable<ReturnType<typeof evaluateAdvisor>>): StoredAdvisorMetrics => ({
  longStatus: s.long.status, longVotes: s.long.votes, longReasons: s.long.reasons,
  shortStatus: s.short.status, shortVotes: s.short.votes, shortReasons: s.short.reasons,
});

interface Vt { t: number[]; m: (StoredAdvisorMetrics | undefined)[] }

function advisorTimeline(kl: Kline[], cfg: typeof CFG_4H | typeof CFG_1H, winBars: number): Vt {
  const t: number[] = [], m: (StoredAdvisorMetrics | undefined)[] = [];
  for (let i = 0; i < kl.length; i++) {
    t.push(kl[i].closeTime);
    const from = Math.max(0, i - winBars + 1);
    const w = kl.slice(from, i + 1);
    const st = w.length >= 120 ? evaluateAdvisor(w, cfg) : undefined;
    m.push(st ? toStored(st) : undefined);
  }
  return { t, m };
}

const lookupVt = (v: Vt | undefined, time: number): StoredAdvisorMetrics | undefined => {
  if (!v) return undefined;
  let lo = 0, hi = v.t.length - 1, best = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (v.t[mid] <= time) { best = mid; lo = mid + 1; } else hi = mid - 1; }
  return best >= 0 ? v.m[best] : undefined;
};

interface Trade { pair: string; side: Side; t: number; exitTime: number; r: number }
interface TradePath { r: number; exitIdx: number; maePct: number; liq: boolean; baseR: number }

/** Original shipped bracket (parity + "what would have been" baseline). */
function exitBracket(kl: Kline[], start: number, entry: number, side: Side): { r: number; exitIdx: number } {
  const isLong = side === "LONG";
  const slD = entry * SL_PCT;
  const tp = isLong ? entry * (1 + TP_PCT) : entry * (1 - TP_PCT);
  const stop = isLong ? entry - slD : entry + slD;
  for (let i = start; i < Math.min(kl.length, start + MAX_HOLD); i++) {
    const b = kl[i];
    if (isLong ? b.low <= stop : b.high >= stop) return { r: -1 - FEE_RT_R, exitIdx: i };
    if (isLong ? b.high >= tp : b.low <= tp) return { r: TP_PCT / SL_PCT - FEE_RT_R, exitIdx: i };
  }
  const j = Math.min(kl.length, start + MAX_HOLD) - 1;
  const run = ((isLong ? kl[j].close - entry : entry - kl[j].close) / entry) / SL_PCT;
  return { r: run - FEE_RT_R, exitIdx: j };
}

/** Same walk with an isolated-margin liquidation level.
 *  ORDERING CONVENTION (fair-conservative, stated): when the liq level sits
 *  STRUCTURALLY inside the stop (100/lev − maint ≤ stopPct — the ≥40x cases),
 *  any bar reaching the liq level liquidates first, because every path to the
 *  stop crosses liq on the way. When liq is BEYOND the stop (≤33x), an in-bar
 *  excursion to liq must have crossed the stop first on any sane path, so the
 *  STOP is credited — unless the bar OPEN itself gapped beyond the liq level
 *  (price traded clean through everything in one print), which liquidates.
 *  Real-exchange caveat recorded: MEXC fires on MARK price (smoother than
 *  last-trade wicks) at ~1m granularity, so single-bar wick paths are less
 *  liq-prone live than a naive 15m path read — this model does NOT rely on
 *  that mercy. */
function exitBracketLiq(kl: Kline[], start: number, entry: number, side: Side, lev: number, baseR: number): TradePath {
  const isLong = side === "LONG";
  const slD = entry * SL_PCT;
  const tp = isLong ? entry * (1 + TP_PCT) : entry * (1 - TP_PCT);
  const stop = isLong ? entry - slD : entry + slD;
  const liqDistPct = 100 / lev - MAINT_PCT;
  const liqLevel = isLong ? entry * (1 - liqDistPct / 100) : entry * (1 + liqDistPct / 100);
  const structLiqFirst = liqDistPct <= SL_PCT * 100; // liq inside the stop distance
  const liqR = -(1 / (SL_PCT * lev)); // full isolated margin lost, in R
  let mae = 0;
  for (let i = start; i < Math.min(kl.length, start + MAX_HOLD); i++) {
    const b = kl[i];
    const adv = isLong ? ((entry - b.low) / entry) * 100 : ((b.high - entry) / entry) * 100;
    if (adv > mae) mae = adv;
    if (isLong ? b.low <= liqLevel : b.high >= liqLevel) {
      if (structLiqFirst) return { r: liqR, exitIdx: i, maePct: mae, liq: true, baseR };
      const openedBeyondLiq = isLong ? b.open <= liqLevel : b.open >= liqLevel;
      if (openedBeyondLiq) return { r: liqR, exitIdx: i, maePct: mae, liq: true, baseR };
    }
    if (isLong ? b.low <= stop : b.high >= stop) return { r: -1 - FEE_RT_R, exitIdx: i, maePct: mae, liq: false, baseR };
    if (isLong ? b.high >= tp : b.low <= tp) return { r: TP_PCT / SL_PCT - FEE_RT_R, exitIdx: i, maePct: mae, liq: false, baseR };
  }
  const j = Math.min(kl.length, start + MAX_HOLD) - 1;
  const run = ((isLong ? kl[j].close - entry : entry - kl[j].close) / entry) / SL_PCT;
  return { r: run - FEE_RT_R, exitIdx: j, maePct: mae, liq: false, baseR };
}

/** Honest MAE probe: walk the CANONICAL exit (no liq interference) and record
 *  the worst adverse excursion reached before the trade was closed. */
function walkMae(kl: Kline[], start: number, entry: number, side: Side): number {
  const isLong = side === "LONG";
  const slD = entry * SL_PCT;
  const tp = isLong ? entry * (1 + TP_PCT) : entry * (1 - TP_PCT);
  const stop = isLong ? entry - slD : entry + slD;
  let mae = 0;
  for (let i = start; i < Math.min(kl.length, start + MAX_HOLD); i++) {
    const b = kl[i];
    const adv = isLong ? ((entry - b.low) / entry) * 100 : ((b.high - entry) / entry) * 100;
    if (adv > mae) mae = adv;
    if (isLong ? b.low <= stop : b.high >= stop) return mae;
    if (isLong ? b.high >= tp : b.low <= tp) return mae;
  }
  return mae;
}

/** layer2 kline-core signal on the bar closing at index i (LIVE row: 7/30). */
function signalAt(kl: Kline[], i: number, eF: number[], eS: number[], atr: number[], side: Side): boolean {
  const ef = eF[i], es = eS[i];
  if (!Number.isFinite(ef) || !Number.isFinite(es)) return false;
  if (side === "LONG" && !(ef > es)) return false;
  if (side === "SHORT" && !(ef < es)) return false;
  const last = kl[i].close;
  if (ef <= 0 || last <= 0) return false;
  const stretch = side === "LONG" ? ((last - ef) / ef) * 100 : ((ef - last) / ef) * 100;
  if (stretch > STRETCH_MAX) return false;
  const pc = kl[i - 1]?.close;
  if (pc && Number.isFinite(atr[i]) && atr[i] > 0) {
    const rangePct = ((kl[i].high - kl[i].low) / kl[i].open) * 100;
    const atrPct = (atr[i] / kl[i].close) * 100;
    if (rangePct / atrPct > ATR_SPIKE_MULT && 16 - 28 < 8) return false;
  }
  return true;
}

function rsi7Wilder(closes: number[]): number[] {
  const out = new Array<number>(closes.length).fill(NaN);
  if (closes.length < 8) return out;
  let g = 0, l = 0;
  for (let i = 1; i <= 7; i++) { const ch = closes[i] - closes[i - 1]; if (ch >= 0) g += ch; else l -= ch; }
  g /= 7; l /= 7;
  out[7] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  for (let i = 8; i < closes.length; i++) {
    const ch = closes[i] - closes[i - 1];
    g = (g * 6 + Math.max(ch, 0)) / 7;
    l = (l * 6 + Math.max(-ch, 0)) / 7;
    out[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  }
  return out;
}

async function main(): Promise<void> {
  const t0 = Date.now();
  console.log(`════════ LIVE LEVERAGE LAB — era 2026-03-01 → 2026-09-12 ════════`);
  console.log(`FULL STACK rails · SL 1.5% / TP 2.5% · maintenance assumption ${MAINT_PCT}% · levels ${LEV_LEVELS.join("/")}x`);

  const k15 = new Map<string, Kline[]>(), k4h = new Map<string, Kline[]>();
  const since15 = ERA_START - (WARMUP + 60) * TF_MS;
  for (const p of [...DATA_PAIRS, "BTC"]) {
    try { const b = toK(await getCachedKlines(p, "15m", { startMs: since15, endMs: ERA_END })); if (b.length >= WARMUP + 10) k15.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "4h", { startMs: ERA_START - (ADV_4H_BARS + 20) * H4, endMs: ERA_END })); k4h.set(p, b); } catch { /* */ }
  }
  console.log(`loaded ${k15.size}×15m · ${k4h.size}×4h in ${((Date.now() - t0) / 1000).toFixed(0)}s`);

  interface PC { kl: Kline[]; eF: number[]; eS: number[]; atr: number[]; rsi: number[] }
  const S = new Map<string, PC>();
  for (const [p, raw] of k15) {
    if (p === "BTC") continue;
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
    S.set(p, { kl, eF: ema(closes, 7), eS: ema(closes, 30), atr, rsi: rsi7Wilder(closes) });
  }

  const verdict75 = new Map<string, { t: number[]; v: ("up" | "down" | "flat")[] }>();
  for (const [p, kl] of k4h) {
    if (p === "BTC") continue;
    const closes = kl.map((k) => k.close);
    const e = emaSmaSeeded(closes, 75);
    const v: ("up" | "down" | "flat")[] = closes.map((c, i) => {
      const ev = e[i];
      if (!Number.isFinite(ev)) return "flat";
      return ev > c ? "down" : ev < c ? "up" : "flat";
    });
    verdict75.set(p, { t: kl.map((k) => k.closeTime), v });
  }
  const lookup75 = (p: string, time: number): "up" | "down" | "flat" | undefined => {
    const m = verdict75.get(p);
    if (!m) return undefined;
    let lo = 0, hi = m.t.length - 1, best = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (m.t[mid] <= time) { best = mid; lo = mid + 1; } else hi = mid - 1; }
    return best >= 0 ? m.v[best] : undefined;
  };

  const btcKl = k4h.get("BTC");
  if (!btcKl) { console.log("BTC 4h klines missing — aborting."); return; }
  const btcCloses = btcKl.map((k) => k.close);
  const btcE = emaSeeded(btcCloses, BTC_REGIME_EMA);
  const btcT = btcKl.map((k) => k.closeTime);
  const btcRegimeAt = (time: number, th: number, lb: number): "up" | "down" | "chop" | undefined => {
    let lo = 0, hi = btcT.length - 1, best = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (btcT[mid] <= time) { best = mid; lo = mid + 1; } else hi = mid - 1; }
    if (best < 0) return undefined;
    const i = best;
    if (i < lb) return undefined;
    const now = btcE[i], before = btcE[i - lb];
    if (!Number.isFinite(now) || !Number.isFinite(before) || before <= 0) return undefined;
    const s = (100 * (now - before)) / before;
    return s > th ? "up" : s < -th ? "down" : "chop";
  };

  const vt4h = new Map<string, Vt>();
  for (const [p, kl] of k4h) {
    if (p === "BTC") continue;
    vt4h.set(p, advisorTimeline(kl, CFG_4H, ADV_4H_BARS));
  }
  let btc1h: Kline[] | undefined;
  try { btc1h = toK(await getCachedKlines("BTC", "1h", { startMs: ERA_START - (ADV_1H_BARS + 40) * H1, endMs: ERA_END })); } catch { /* */ }
  const vt1hBtc = btc1h && btc1h.length >= 120 ? advisorTimeline(btc1h, CFG_1H, ADV_1H_BARS) : undefined;
  console.log(`advisor timelines built (${((Date.now() - t0) / 1000).toFixed(0)}s)`);

  // ── Build the era book once; simulate every leverage on the SAME trades ──
  interface SimTrade { pair: string; side: Side; t: number; startIdx: number; entry: number }
  const candidates: SimTrade[] = [];
  for (const [p, pc] of S) {
    const { kl, eF, eS, atr, rsi } = pc;
    let busy = -1, flatFrom = -Infinity;
    for (let i = WARMUP; i < kl.length - 1; i++) {
      const t = kl[i].closeTime;
      if (t < ERA_START || t > ERA_END || !universeAt(p, t)) continue;
      const side: Side = eF[i] > eS[i] ? "LONG" : "SHORT";
      if (!signalAt(kl, i, eF, eS, atr, side)) continue;
      if (side === "LONG" && Number.isFinite(rsi[i]) && rsi[i] > RSI_MAX) continue;
      const idx = i + 1;
      if (idx >= kl.length - 1 || idx <= busy || t < flatFrom) continue;
      // Engine gate order: EMA75 → 4H advisor → 1H advisor → regime.
      let pass = true;
      const v75 = lookup75(p, t);
      if (v75 !== undefined && ((side === "LONG" && v75 === "down") || (side === "SHORT" && v75 === "up"))) pass = false;
      if (pass) {
        const st = lookupVt(vt4h.get(p), t);
        if (advisorVetoForMode(st, undefined, side, side === "LONG" ? 2 : 1, "pair").status === "veto") pass = false;
      }
      if (pass && vt1hBtc) {
        const st = lookupVt(vt1hBtc, t);
        if (advisorVetoForMode(undefined, st, side, side === "LONG" ? 3.5 : 2.5, "btc").status === "veto") pass = false;
      }
      if (pass) {
        const r = btcRegimeAt(t, BTC_REGIME_TH_PCT, BTC_REGIME_LOOKBACK);
        if (r && ((side === "LONG" && r === "chop") || (side === "SHORT" && r === "up"))) pass = false;
      }
      if (!pass) continue;
      const base = exitBracket(kl, idx, kl[idx].open, side);
      candidates.push({ pair: p, side, t, startIdx: idx, entry: kl[idx].open });
      // consume bracket for path bookkeeping (busy/cooldown identical to canonical)
      busy = base.exitIdx;
      flatFrom = kl[base.exitIdx].closeTime + COOLDOWN_MS;
    }
  }
  // Attach paths + baseline outcomes (baseline = shipped 20x-equivalent book).
  const trades: (SimTrade & { baseR: number; exitTime: number })[] = candidates.map((c) => {
    const kl = S.get(c.pair)!.kl;
    const base = exitBracket(kl, c.startIdx, c.entry, c.side);
    return { ...c, baseR: base.r, exitTime: kl[base.exitIdx].closeTime };
  });
  const stats = (rs: number[]) => {
    const n = rs.length || 1;
    const net = rs.reduce((a, b) => a + b, 0);
    return { n: rs.length, net, netPerT: net / n, wr: (100 * rs.filter((r) => r > 0).length) / n };
  };
  const base = stats(trades.map((t) => t.baseR));
  const baseNet = base.net, baseN = base.n;
  console.log(`\nPARITY GATE: ${baseN}t · net ${baseNet >= 0 ? "+" : "−"}${Math.abs(baseNet).toFixed(1)}R (canonical: 6450t · +17.9R)`);
  if (baseN !== 6450 || Math.abs(baseNet - 17.9) > 0.05) {
    console.log(`❌ PARITY FAILED — engine does not reproduce the canonical book. Aborting; no conclusions.`);
    return;
  }
  console.log(`✓ parity exact — conclusions below are trustworthy\n`);

  // DD needs chronological exits per leverage run.
  const ddOf = (rs: { exitTime: number; r: number }[]) => {
    const chrono = [...rs].sort((a, b) => a.exitTime - b.exitTime);
    let c = 0, pk = 0, dd = 0;
    for (const x of chrono) { c += x.r; if (c > pk) pk = c; if (pk - c > dd) dd = pk - c; }
    return dd;
  };
  const baseDD = ddOf(trades.map((t) => ({ exitTime: t.exitTime, r: t.baseR })));

  console.log(`lev  |  liq dist  |  liq'd  |  winners→liq  |   net R   |  Δ vs 20x  |  net/t   |  WR   |   DD   | margin/trade`);
  for (const lev of LEV_LEVELS) {
    const exits: { exitTime: number; r: number }[] = [];
    let liqN = 0, winnersLost = 0, net = 0;
    for (const t of trades) {
      const kl = S.get(t.pair)!.kl;
      const p = exitBracketLiq(kl, t.startIdx, t.entry, t.side, lev, t.baseR);
      exits.push({ exitTime: kl[p.exitIdx].closeTime, r: p.r });
      net += p.r;
      if (p.liq) { liqN++; if (t.baseR > 1) winnersLost++; }
    }
    void baseDD;
    const s = stats(exits.map((e) => e.r));
    const dd = ddOf(exits);
    const liqDist = 100 / lev - MAINT_PCT;
    const marginR = 1 / (SL_PCT * lev);
    const ships = liqN === 0 ? "  ✓ SAFE" : "  ✗ REFUSED";
    console.log(
      `${String(lev).padStart(3)}x | ${liqDist.toFixed(2).padStart(6)}% | ${String(liqN).padStart(6)} | ${String(winnersLost).padStart(13)} | ` +
      `${(net >= 0 ? "+" : "−") + Math.abs(net).toFixed(1).padStart(7)} | ${(net - baseNet >= 0 ? "+" : "−") + Math.abs(net - baseNet).toFixed(1).padStart(7)} | ` +
      `${r3(s.netPerT)} | ${s.wr.toFixed(1).padStart(4)}% | ${dd.toFixed(0).padStart(5)}R | ${marginR.toFixed(2)}R${ships}`,
    );
  }
  void baseDD;

  // MAE distribution — how close the book's PATHS get to each liq level
  // (honest probe: canonical exits only, liq logic never interferes).
  const maes = trades.map((t) => {
    const kl = S.get(t.pair)!.kl;
    return walkMae(kl, t.startIdx, t.entry, t.side);
  }).sort((a, b) => a - b);
  const q = (p: number) => maes[Math.min(maes.length - 1, Math.floor(p * maes.length))];
  console.log(`\nMAE distribution (worst adverse excursion per trade, % of entry):`);
  console.log(`  p50 ${q(0.5).toFixed(2)}% · p90 ${q(0.9).toFixed(2)}% · p95 ${q(0.95).toFixed(2)}% · p99 ${q(0.99).toFixed(2)}% · max ${maes[maes.length - 1].toFixed(2)}%`);
  console.log(`  share of trades with MAE ≥ 1.00% (50x liq level): ${(100 * maes.filter((m) => m >= 1.0).length / maes.length).toFixed(1)}%`);
  console.log(`  share with MAE ≥ 2.03% (33x liq level): ${(100 * maes.filter((m) => m >= 2.03).length / maes.length).toFixed(1)}%`);
  console.log(`  share with MAE ≥ 4.00% (20x liq level): ${(100 * maes.filter((m) => m >= 4.0).length / maes.length).toFixed(1)}%`);

  console.log(`\nVERDICT RULE (pre-registered): a level ships only with ZERO era liquidations`);
  console.log(`elapsed ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

main().catch((e) => { console.error(e); process.exit(1); });
