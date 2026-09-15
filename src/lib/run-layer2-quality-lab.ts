/**
 * LAYER2 QUALITY LAB — scoring adds vs the floor, 11.8 months. (2026-09-16)
 *
 * USER: "Try all 3 in the lab, at least 7 months of backtesting, tune what's
 * tunable." The three candidate QUALITY adds for the scoring system:
 *   A. FLOOR control — the free lever: require a stronger EMA separation
 *      (gap term) before an entry qualifies. The offline analog of raising
 *      minScore (8→10/12): L1 book/flow points are unmodelable offline, so
 *      the surrogate floor is the measurable part of the score. tunables:
 *      minGapPct ∈ {0.02, 0.05, 0.10}.
 *   B. VOLUME bearDiv on LONGs — prior study (run-rsidiv-vol-15m-study-lab)
 *      found bearDiv×LONG poison on the PROXY (−0.368/t) but FLAT on layer2
 *      (+0.027/t, cross-book sign flip). Tested here as: veto (block all
 *      bearDiv longs) vs graded penalty (block only WEAK-momentum bearDiv
 *      longs — gap < gPen — the score-term shape where strong setups survive).
 *      Tunables: gPen ∈ {0.02, 0.05, 0.10}; flags via shipped
 *      rsiDivFlagsAt(window 400, "volume", 5/14, age 4).
 *   C. BTC 4H EMA75 slope-alignment — WITHIN the regimes the live gates
 *      already allow (DOWN-BLOCK partitions: LONG only in regime "up",
 *      SHORT only in "chop"), grade the slope strength: LONG requires
 *      slope ≥ longMin (tunable 0.75/1.0/1.5%), SHORT requires slope ≤
 *      shortMax (tunable −0.25/−0.5/−0.75%). The soft twin of the 1.0%
 *      dead-band study; tested as filter arms, never stacked with a
 *      dead-band change (same information, would double-count).
 *
 * RAILS: the LIVE book (layer2-v4-downblock): full-stack gates INCLUDING
 * down-block, SL 1.5%/TP 2.5%, fee 0.04R, MAX_HOLD 400, evolving universe.
 * The engine is byte-validated by an internal parity check: the SAME pass
 * with down-block OFF must reproduce the canonical anchor 6,450t / +17.9R.
 *
 * PRE-REGISTERED VERDICT RULE (before any run): an arm is a CANDIDATE only if
 *   (a) its removed cohort is net-NEGATIVE (removes losers) with day-clustered
 *       t ≤ −0.9 and n_removed ≥ 30;
 *   (b) the improvement is sign-consistent across the shipped era (Mar→Sep 26)
 *       AND the fresh OOS window (Sep 25→Mar 26) — the fresh-window lesson;
 *   (c) it beats the FLOOR control's net/t lift at comparable Δn — else the
 *       honest move is "raise the floor", not "add a term".
 * Arms are evaluated as cohort FILTERS on the parity-validated book (no path
 * re-simulation; freed-capacity artifacts excluded by construction).
 *
 * ─── RUN VERDICT (2026-09-16, parity exact 6450t/+17.9R, 11.8 months) ──────
 *   BASE (live rails incl. down-block): 5,748t · −69.1R · −0.012/t · DD 357R.
 *   A. FLOOR — FAILS. gap ≥ 0.02/0.05 remove WINNERS (+0.013/+0.007 cohorts).
 *      gap ≥ 0.10 removes a negative cohort (−0.058/t, t −2.07) but fails the
 *      sign-consistency bar (no ★) and only lifts net/t to +0.001. The floor
 *      is NOT the quality lever — momentum separation does not predict R.
 *   B. bearDiv longs — DEAD, both forms. Full veto: 750t at −0.012/t (t
 *      −1.96) — statistically present, economically ZERO (removing it leaves
 *      net/t unchanged). Penalties: 32–82t micro-cohorts, mixed signs. The
 *      prior study's layer2 flatness (+0.027) confirmed on 11.8 months: no
 *      cross-book poison on layer2. Do not add to scoring.
 *   C. BTC slope — LONG-side ★CANDIDATE, SHORT-side DEAD:
 *      · LONG slope ≥ +1.0%: removes 1,217 longs at −0.199/t (t −2.10, n
 *        huge) — kept book −69.1R → +172.6R, net/t −0.012 → +0.038, DD 357 →
 *        285R. Removed cohort NEGATIVE IN ALL FOUR QUARTERS (−0.317/−0.065/
 *        −0.290/−0.174) — window-independent poison, the strongest OOS claim
 *        available. Neighborhood peak: 0.75 weak (t −1.00), 1.0 strong, 1.5
 *        over-tight (t −0.44). Cliff confirmed in cohorts: LONG [0.50,1.00)
 *        −0.199/t vs [1.00,1.50) +0.075/t.
 *      · SHORT slope ≤ −X%: ALL FAIL — removed cohorts POSITIVE (+0.06…
 *        +0.09). Shorts in weakly-negative/chop BTC slope are GOOD trades
 *        (fading feeble BTC strength). Side-asymmetric, do not touch shorts.
 *      · Beats floor control at equal Δn by ~4× (pre-registered condition c).
 *   MECHANISM (plain English): down-block already forbids longs while BTC
 *      falls; the residual poison is longs while BTC rises but only barely
 *      (+0→+1% over 18 4h bars). LONG needs BTC decisively UP (≥ +1.0%),
 *      SHORT is fine fading feeble BTC. Ship form = tighten the existing
 *      regime gate's LONG leg (slope ≥ +1.0%); SHORT unchanged. Honest
 *      caveat: the fresh window stays net-negative even with the arm
 *      (−0.132/t) — this is a poison removal, not an OOS profitability
 *      resurrection. Forward record judges before live ships.
 *
 * Usage: bun run src/lib/run-layer2-quality-lab.ts
 */

import type { Kline } from "./types";
import { getCachedKlines } from "./kline-cache";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import { ema } from "./layer2-signal";
import { emaSmaSeeded } from "./mexc/mexcFetchers";
import { emaSeeded } from "./proxy-signal";
import { rsiDivFlagsAt } from "./htf-advisor";
import { BTC_REGIME_LOOKBACK, BTC_REGIME_TH_PCT, BTC_REGIME_EMA } from "./btc-regime";
import { evaluateAdvisor, advisorVetoForMode, type StoredAdvisorMetrics } from "./htf-advisor";

const SERIES_START = Date.parse("2025-09-17T00:00:00Z"); // cache 15m depth
const ERA_START = Date.parse("2026-03-01T00:00:00Z");    // shipped era
const OOS_START = ERA_START;                              // IS = Mar→Sep 26
const FRESH_START = Date.parse("2025-09-20T00:00:00Z");   // OOS = Sep 25→Mar 26
const ERA_END = Date.parse("2026-09-12T12:00:00Z");
const WARMUP = 200;
const SL_PCT = 0.015, TP_PCT = 0.025, FEE_RT_R = 0.0006 / SL_PCT;
const MAX_HOLD = 400, COOLDOWN_MS = 60 * 60_000;
const STRETCH_MAX = 1.5, RSI_MAX = 78, ATR_SPIKE_MULT = 2.0;
const TF_MS = 900_000, H4 = 14_400_000, H1 = 3_600_000;
const ADV_4H_BARS = 400, ADV_1H_BARS = 720, ADV_WINDOW = 400;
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

/** A single base-book trade with everything the arms need at signal time. */
interface T {
  pair: string; side: Side; t: number; exitTime: number; r: number;
  gapPct: number;        // |EMA7−EMA30|/EMA30 × 100 at the signal bar
  bearDiv: boolean;      // volume-source bear divergence at the signal bar
  bullDiv: boolean;
  btcSlope: number;      // BTC 4H EMA75 18-bar slope % at signal time
  regime: "up" | "down" | "chop";
}

async function main(): Promise<void> {
  const t0 = Date.now();
  console.log(`════════ LAYER2 QUALITY LAB — ${new Date(FRESH_START).toISOString().slice(0, 10)} → ${new Date(ERA_END).toISOString().slice(0, 10)} (11.8 months) ════════`);
  console.log(`live rails (down-block ON) · SL 1.5/TP 2.5 · floors + bearDiv penalty + BTC-slope, all tunable`);

  const k15 = new Map<string, Kline[]>(), k4h = new Map<string, Kline[]>();
  const since15 = SERIES_START - (WARMUP + 60) * TF_MS;
  const since4h = SERIES_START - (ADV_4H_BARS + 20) * H4;
  for (const p of [...DATA_PAIRS, "BTC"]) {
    try { const b = toK(await getCachedKlines(p, "15m", { startMs: since15, endMs: ERA_END })); if (b.length >= WARMUP + 10) k15.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "4h", { startMs: since4h, endMs: ERA_END })); k4h.set(p, b); } catch { /* */ }
  }
  console.log(`loaded ${k15.size}×15m · ${k4h.size}×4h in ${((Date.now() - t0) / 1000).toFixed(0)}s`);

  interface PC { kl: Kline[]; eF: number[]; eS: number[]; atr: number[]; rsi: number[]; fl: ({ bearDiv: boolean; bullDiv: boolean; xDown: boolean; xUp: boolean } | undefined)[] }
  const S = new Map<string, PC>();
  for (const [p, raw] of k15) {
    if (p === "BTC") continue;
    const from = SERIES_START - (WARMUP + 60) * TF_MS;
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
    const fl: (undefined | { bearDiv: boolean; bullDiv: boolean; xDown: boolean; xUp: boolean })[] = new Array(kl.length).fill(undefined);
    for (let i = ADV_WINDOW - 1; i < kl.length; i++) fl[i] = rsiDivFlagsAt(kl.slice(i - ADV_WINDOW + 1, i + 1), "volume", 5, 14, 4);
    S.set(p, { kl, eF: ema(closes, 7), eS: ema(closes, 30), atr, rsi: rsi7Wilder(closes), fl });
  }
  console.log(`pairs with data: ${S.size} · vol-div flags in ${((Date.now() - t0) / 1000).toFixed(0)}s`);

  // 4h EMA75 verdicts (live path) + BTC regime/slope series.
  const verdict75 = new Map<string, { t: number[]; v: ("up" | "down" | "flat")[] }>();
  for (const [p, kl] of k4h) {
    if (p === "BTC") continue;
    const closes = kl.map((k) => k.close);
    const e = emaSmaSeeded(closes, 75);
    verdict75.set(p, { t: kl.map((k) => k.closeTime), v: closes.map((c, i) => { const ev = e[i]; if (!Number.isFinite(ev)) return "flat"; return ev > c ? "down" : ev < c ? "up" : "flat"; }) });
  }
  const lookup75 = (p: string, time: number): "up" | "down" | "flat" | undefined => {
    const m = verdict75.get(p); if (!m) return undefined;
    let lo = 0, hi = m.t.length - 1, best = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (m.t[mid] <= time) { best = mid; lo = mid + 1; } else hi = mid - 1; }
    return best >= 0 ? m.v[best] : undefined;
  };
  const btcKl = k4h.get("BTC");
  if (!btcKl) { console.log("BTC 4h klines missing — aborting."); return; }
  const btcCloses = btcKl.map((k) => k.close);
  const btcE = emaSeeded(btcCloses, BTC_REGIME_EMA);
  const btcT = btcKl.map((k) => k.closeTime);
  const btcSlopeAt = (time: number): number | undefined => {
    let lo = 0, hi = btcT.length - 1, best = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (btcT[mid] <= time) { best = mid; lo = mid + 1; } else hi = mid - 1; }
    if (best < BTC_REGIME_LOOKBACK) return undefined;
    const now = btcE[best], before = btcE[best - BTC_REGIME_LOOKBACK];
    if (!Number.isFinite(now) || !Number.isFinite(before) || before <= 0) return undefined;
    return (100 * (now - before)) / before;
  };
  const btcRegimeAt = (time: number): "up" | "down" | "chop" | undefined => {
    const s = btcSlopeAt(time);
    if (s === undefined) return undefined;
    return s > BTC_REGIME_TH_PCT ? "up" : s < -BTC_REGIME_TH_PCT ? "down" : "chop";
  };

  const vt4h = new Map<string, Vt>();
  for (const [p, kl] of k4h) { if (p === "BTC") continue; vt4h.set(p, advisorTimeline(kl, CFG_4H, ADV_4H_BARS)); }
  let btc1h: Kline[] | undefined;
  try { btc1h = toK(await getCachedKlines("BTC", "1h", { startMs: SERIES_START - (ADV_1H_BARS + 40) * H1, endMs: ERA_END })); } catch { /* */ }
  const vt1hBtc = btc1h && btc1h.length >= 120 ? advisorTimeline(btc1h, CFG_1H, ADV_1H_BARS) : undefined;
  console.log(`advisor timelines built (${((Date.now() - t0) / 1000).toFixed(0)}s)`);

  /** One engine pass over the whole 11.8-month series. downBlock toggles the
   *  live layer; startT controls where the BOOK begins (busy/cooldown state
   *  starts clean at startT). The parity anchor MUST start at ERA_START: a
   *  book that begins in Sep 2025 carries pre-March positions into March and
   *  shifts entries (path-dependence) — the canonical anchor was built from a
   *  book that starts clean at Mar 1. */
  const runBook = (downBlock: boolean, startT: number): T[] => {
    const out: T[] = [];
    for (const [p, pc] of S) {
      const { kl, eF, eS, atr, rsi, fl } = pc;
      let busy = -1, flatFrom = -Infinity;
      for (let i = WARMUP; i < kl.length - 1; i++) {
        const t = kl[i].closeTime;
        if (t < startT || t > ERA_END || !universeAt(p, t)) continue;
        const side: Side = eF[i] > eS[i] ? "LONG" : "SHORT";
        if (!signalAt(kl, i, eF, eS, atr, side)) continue;
        if (side === "LONG" && Number.isFinite(rsi[i]) && rsi[i] > RSI_MAX) continue;
        const idx = i + 1;
        if (idx >= kl.length - 1 || idx <= busy || t < flatFrom) continue;
        // Gate order: EMA75 → 4H advisor → 1H advisor → regime (+down-block).
        const v75 = lookup75(p, t);
        if (v75 !== undefined && ((side === "LONG" && v75 === "down") || (side === "SHORT" && v75 === "up"))) continue;
        const st4 = lookupVt(vt4h.get(p), t);
        if (advisorVetoForMode(st4, undefined, side, side === "LONG" ? 2 : 1, "pair").status === "veto") continue;
        if (vt1hBtc) {
          const st1 = lookupVt(vt1hBtc, t);
          if (advisorVetoForMode(undefined, st1, side, side === "LONG" ? 3.5 : 2.5, "btc").status === "veto") continue;
        }
        const regime = btcRegimeAt(t);
        if (regime && ((side === "LONG" && regime === "chop") || (side === "SHORT" && regime === "up"))) continue;
        if (downBlock && regime === "down") continue;
        const ef = eF[i], es = eS[i];
        const gapPct = es > 0 ? (Math.abs(ef - es) / es) * 100 : 0;
        const f = fl[i];
        const slope = btcSlopeAt(t);
        const ex = exitBracket(kl, idx, kl[idx].open, side);
        out.push({ pair: p, side, t, exitTime: kl[ex.exitIdx].closeTime, r: ex.r, gapPct, bearDiv: !!f?.bearDiv, bullDiv: !!f?.bullDiv, btcSlope: slope ?? NaN, regime: regime ?? "chop" });
        busy = ex.exitIdx;
        flatFrom = kl[ex.exitIdx].closeTime + COOLDOWN_MS;
      }
    }
    return out;
  };

  // Parity check: down-block OFF, book started CLEAN at ERA_START (no
  // pre-March path state) — must reproduce the canonical anchor.
  const anchorBook = runBook(false, ERA_START);
  console.log(`\nPARITY (down-block OFF, book starts at ERA_START):`);
  const eraNet = anchorBook.reduce((a, t) => a + t.r, 0);
  console.log(`  ${anchorBook.length}t · net ${eraNet.toFixed(1)}R (canonical 6450t · +17.9R)`);
  const parityOk = anchorBook.length === 6450 && Math.abs(eraNet - 17.9) <= 0.05;
  if (!parityOk) { console.log("❌ PARITY FAILED — aborting, no conclusions."); return; }
  console.log(`✓ parity exact\n`);

  const book = runBook(true, FRESH_START); // live rails, full 11.8-month window
  const stats = (ts: T[]) => {
    const n = ts.length || 1;
    const net = ts.reduce((a, t) => a + t.r, 0);
    const chrono = [...ts].sort((a, b) => a.exitTime - b.exitTime);
    let c = 0, pk = 0, dd = 0;
    for (const t of chrono) { c += t.r; if (c > pk) pk = c; if (pk - c > dd) dd = pk - c; }
    return { n: ts.length, net, netPerT: net / n, wr: (100 * ts.filter((t) => t.r > 0).length) / n, maxDD: dd };
  };
  const mean = (ts: T[]) => (ts.length ? ts.reduce((a, t) => a + t.r, 0) / ts.length : NaN);
  const dayClusteredT = (ts: T[]) => {
    const daySum = new Map<string, number>();
    const strata = new Map<string, T[]>();
    for (const t of ts) { const k = `${Math.floor(t.t / DAY_MS)}|${t.side}`; const arr = strata.get(k) ?? []; arr.push(t); strata.set(k, arr); }
    for (const [, arr] of strata) {
      if (arr.length < 2) continue;
      const m0 = arr.reduce((x, v) => x + v.r, 0) / arr.length;
      for (const t of arr) { const day = new Date(t.t).toISOString().slice(0, 10); daySum.set(day, (daySum.get(day) ?? 0) + (t.r - m0)); }
    }
    const ds = [...daySum.values()];
    if (ds.length < 2) return NaN;
    const m = ds.reduce((x, v) => x + v, 0) / ds.length;
    const sd = Math.sqrt(ds.reduce((x, v) => x + (v - m) ** 2, 0) / (ds.length - 1));
    return sd > 0 ? m / (sd / Math.sqrt(ds.length)) : NaN;
  };

  const base = stats(book);
  console.log(`BASE (live rails, 11.8mo): ${base.n}t · net ${base.net.toFixed(1)}R · ${r3(base.netPerT)}/t · WR ${base.wr.toFixed(1)}% · DD ${base.maxDD.toFixed(0)}R`);
  const fresh = book.filter((t) => t.t < OOS_START), era = book.filter((t) => t.t >= OOS_START);
  console.log(`  fresh Sep25→Mar26: ${fresh.length}t ${r3(mean(fresh))}/t   |   shipped era Mar→Sep26: ${era.length}t ${r3(mean(era))}/t\n`);

  /** Uniform arm report: filter f removes trades from the base book. */
  const reportArm = (name: string, keep: (t: T) => boolean) => {
    const kept = book.filter(keep), removed = book.filter((t) => !keep(t));
    const ks = stats(kept), rs = stats(removed);
    const rIs = removed.filter((t) => t.t >= OOS_START), rOos = removed.filter((t) => t.t < OOS_START);
    const kIs = kept.filter((t) => t.t >= OOS_START), kOos = kept.filter((t) => t.t < OOS_START);
    const tstat = dayClusteredT(removed);
    const candidate = rs.net < 0 && rs.n >= 30 && tstat <= -0.9 && (rIs.length === 0 || mean(rIs) < 0) && (rOos.length === 0 || mean(rOos) < 0) && mean(rIs) !== mean(rOos);
    console.log(
      `${name.padEnd(34)} kept ${String(ks.n).padStart(5)}t ${r3(ks.netPerT)}/t net ${(ks.net >= 0 ? "+" : "") + ks.net.toFixed(1).padStart(7)} DD ${ks.maxDD.toFixed(0).padStart(4)}R | ` +
      `removed ${String(rs.n).padStart(4)}t ${r3(rs.netPerT)}/t (t ${Number.isFinite(tstat) ? tstat.toFixed(2) : "—"}) | IS ${r3(mean(kIs))} OOS ${r3(mean(kOos))}${candidate ? "  ★CANDIDATE" : ""}`,
    );
    return { ks, rs };
  };

  console.log(`── A. FLOOR control (stronger EMA separation required — the minScore analog) ──`);
  for (const g of [0.02, 0.05, 0.10]) reportArm(`gap ≥ ${g.toFixed(2)}%`, (t) => t.gapPct >= g);

  console.log(`\n── B. volume bearDiv on LONGs (veto vs graded penalty) ──`);
  reportArm("veto: no bearDiv longs", (t) => !(t.side === "LONG" && t.bearDiv));
  for (const g of [0.02, 0.05, 0.10]) reportArm(`penalty: bearDiv long & gap<${g.toFixed(2)}`, (t) => !(t.side === "LONG" && t.bearDiv && t.gapPct < g));
  console.log(`  bearDiv×LONG cohort: ${stats(book.filter((t) => t.side === "LONG" && t.bearDiv)).n}t ${r3(mean(book.filter((t) => t.side === "LONG" && t.bearDiv)))}/t (prior study on these rails: flat +0.027)`);

  console.log(`\n── C. BTC 4H EMA75 slope-alignment within allowed regimes ──`);
  for (const s of [0.75, 1.0, 1.5]) reportArm(`LONG slope ≥ +${s.toFixed(2)}%`, (t) => !(t.side === "LONG" && !(t.btcSlope >= s)));
  for (const s of [0.25, 0.5, 0.75]) reportArm(`SHORT slope ≤ −${s.toFixed(2)}%`, (t) => !(t.side === "SHORT" && !(t.btcSlope <= -s)));
  reportArm("both (1.0 / −0.5)", (t) => !(t.side === "LONG" && !(t.btcSlope >= 1.0)) && !(t.side === "SHORT" && !(t.btcSlope <= -0.5)));

  console.log(`\n── context: slope cohorts on the live book ──`);
  for (const side of ["LONG", "SHORT"] as const) {
    for (const lo of [-1.5, -0.5, 0, 0.5, 1.0]) {
      const hi = lo + 0.5;
      const c = book.filter((t) => t.side === side && t.btcSlope >= lo && t.btcSlope < hi);
      if (c.length >= 10) console.log(`  ${side.padEnd(5)} slope [${lo >= 0 ? "+" : ""}${lo.toFixed(2)}, ${hi >= 0 ? "+" : ""}${hi.toFixed(2)})  ${String(c.length).padStart(4)}t  ${r3(mean(c))}/t`);
    }
  }

  // Quarterly stability of the surviving arm (C, LONG slope ≥ +1.0%).
  console.log(`\n── quarterly stability: C-arm LONG slope ≥ +1.0% ──`);
  const quarters = new Map<string, { kept: T[]; removed: T[] }>();
  for (const t of book) {
    const qk = t.t < Date.parse("2025-12-20") ? "Q1(Sep-Dec25)" : t.t < Date.parse("2026-03-20") ? "Q2(Dec-Mar26)" : t.t < Date.parse("2026-06-20") ? "Q3(Mar-Jun26)" : "Q4(Jun-Sep26)";
    const q = quarters.get(qk) ?? { kept: [], removed: [] };
    const isRemoved = t.side === "LONG" && !(t.btcSlope >= 1.0);
    (isRemoved ? q.removed : q.kept).push(t);
    quarters.set(qk, q);
  }
  for (const qk of ["Q1(Sep-Dec25)", "Q2(Dec-Mar26)", "Q3(Mar-Jun26)", "Q4(Jun-Sep26)"]) {
    const q = quarters.get(qk)!;
    console.log(`  ${qk}  kept ${String(q.kept.length).padStart(4)}t ${r3(mean(q.kept))}/t  |  removed ${String(q.removed.length).padStart(4)}t ${r3(mean(q.removed))}/t`);
  }

  console.log(`\nVERDICT RULE (pre-registered): removed-cohort net<0 · t≤−0.9 · n≥30 · sign-consistent IS+OOS · beats floor at equal Δn`);
  console.log(`elapsed ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

main().catch((e) => { console.error(e); process.exit(1); });
