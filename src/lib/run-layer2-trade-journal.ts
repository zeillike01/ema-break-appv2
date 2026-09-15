/**
 * LAYER2 BOOK TRADE JOURNAL — the live book's five stop-outs, post-mortemed
 * like a professional desk journal. (2026-09-14)
 *
 * SEPARATE FROM THE PROXY JOURNAL BY DESIGN (run-proxy-trade-journal.ts):
 * different mechanics (EMA 7/30 STATE core, not MACD flips), different
 * geometry (SL 1.5% / TP 2.5% both sides / MAX_HOLD 400 / fee 0.04R flat),
 * different gate order (75 → 4H-adv pair → 1H-adv btc → regime v1), and its
 * own data windows. No shared trade data, no shared rails.
 *
 * THE TRADES (paperTrading:getAllTradesRaw, book="layer2" — the book's
 * entire closed record as of 2026-09-14: 6 closed, 3 open):
 *
 *   #1 XRP  SHORT  sig 23:20Z 09-13 → stopped 02:27Z (12 bars) −1.020R
 *   #2 ADA  SHORT  sig 00:00Z      → stopped 02:12Z (9 bars)  −1.020R
 *   #3 INJ  LONG   sig 02:30Z      → stopped 11:47Z (37 bars) −1.020R
 *   #4 PYTH LONG   sig 04:15Z      → stopped 08:32Z (17 bars) −1.020R
 *   #5 WLD  SHORT  sig 07:00Z      → stopped 17:27Z (42 bars) −1.020R
 *   contrast: ZEC LONG sig 04:20Z → TP 13:32Z (+1.667R) — the book's only win.
 *
 * TIMELINE FACT (live config row): layer2-v4-downblock stamped
 * btcRegimeDownBlock:true at 2026-09-14 09:06:38Z — every trade here entered
 * BEFORE the down-block went live, and ALL FIVE stops sat in BTC regime
 * "down" at entry (the exact cohort v4 vetoes). The winner (ZEC) sat in
 * "chop" — a different regime cell the v1 rule already blocks for LONGs
 * under the v4 rule too (chop blocks LONG, so v4 would ALSO have blocked
 * the winner; the net v4 effect on this night is measured in PASS 2).
 *
 * METHOD: PASS 1 rebuilds each entry's decision context from the kline cache
 * (all shipped v1 gates with margins + the v4 counterfactual + unread
 * context). PASS 2 (ERA=1) replays the shipped era on the layer2 full-stack
 * surrogate rails (run-layer2-fullstack-lab.ts stream, FULL arm) with the
 * recorded parity anchor (6,450t · +17.9R · +0.003/t) and grades every
 * journal tag against ~6,000 trades.
 *
 * ── RESULT (journal 2026-09-14 + era cohort pass, parity ✓ 6450t/+17.9R) ──
 *   Journal facts: all 5 stops entered BEFORE the v4 down-block went live
 *   (09:06:38Z) and ALL 5 sat in BTC regime "down" — the exact cohort v4
 *   vetoes; ADA passed the 4H advisor at margin 0 (fresh RSI-Div flip-up);
 *   INJ + PYTH reached +1.5R open and died at −1.02R; XRP's post-stop tape
 *   ran +7.4R further against the short (stop late); the winner (ZEC) sat
 *   in "chop" with 6.5% room to structure — a different regime cell.
 *   Era cohort grading (n ≈ 6,450, surrogate FULL arm):
 *     TAG 1 regime "down" is the poison: −0.06/t, −136.9R (2,295t) vs up
 *       +84.5R / chop +70.3R. v4 counterfactual: era +17.9R → +154.8R.
 *       The five live stops were the leading edge of measured poison —
 *       the rule shipped hours too late for them, and it is the right rule.
 *     TAG 2 pair-1H-trend: NOT a mistake tag — SHORT against-trend is the
 *       BETTER short cohort (+0.03 vs −0.09 with-trend). Naive read dies.
 *     TAG 3 swing-S/R distance degrades monotonically ≥3% and the ≥4.5%
 *       bucket is real poison (−0.06/t, −96.3R) — "too much room" again,
 *       mirroring the proxy S/R lab's PASS C. The stops (0.9–3.5%) sat in
 *       the healthy buckets; distance was not their mistake.
 *     TAG 4 MFE give-back: 799 of 6,450 trades reached +1R open and still
 *       ended a loss (−830R era give-back). Same leak the proxy journal
 *       measured (174t/195R) — the trail/lock study is now pointed at by
 *       BOTH books. Biggest cross-book finding.
 *     TAG 5 clustering is structural to the state core (re-asserts ~93% of
 *       bars): 86 era days ≤ −5R, worst −38R. The 09-14 overnight cluster
 *       (−5.1R) is mid-pack. Structural answer: concurrent-position caps /
 *       the daily-loss breaker — note the config row carries
 *       breakerEnabled:false while liveBreakerEnabled:true.
 * Usage:  bun run src/lib/run-layer2-trade-journal.ts          (journal only)
 *         ERA=1 bun run src/lib/run-layer2-trade-journal.ts    (+ cohort pass)
 */
import type { Kline } from "./types";
import { getCachedKlines } from "./kline-cache";
import { LAYER1_PAIRS } from "./tracked-pairs";
import { ema } from "./layer2-signal";
import { emaSmaSeeded } from "./mexc/mexcFetchers";
import { emaSeeded } from "./proxy-signal";
import { BTC_REGIME_LOOKBACK, BTC_REGIME_TH_PCT, BTC_REGIME_EMA } from "./btc-regime";
import { evaluateAdvisor, advisorVetoForMode, type StoredAdvisorMetrics } from "./htf-advisor";

interface LiveTrade {
  id: string; coin: string; side: "LONG" | "SHORT";
  signalTime: number; entryTime: number; entryPrice: number;
  slPrice: number; tpPrice: number; exitTime: number;
  reason: string; realizedR: number; mfeR: number; maeR: number;
  barsHeld: number; timeToMfe: number; timeToMae: number;
  longScore: number; shortScore: number;
  htfTrend1h: string; btcTrendAtEntry: string; regime: string; session: string;
  spreadPct: number; distToSwingSr: number;
  btcMoveDuringTrade: number; ethMoveDuringTrade: number;
}
const TRADES: LiveTrade[] = [
  { id: "k977d6hty23k4wdxgn30js7gvn8eagv5", coin: "XRP", side: "SHORT", signalTime: 1789342200000, entryTime: 1789342298083, entryPrice: 1.3427, slPrice: 1.3628405, tpPrice: 1.3091325, exitTime: 1789352830748, reason: "Stop Loss", realizedR: -1.020299999999993, mfeR: 0.4170700826692489, maeR: 0.8242099252749453, barsHeld: 12, timeToMfe: 3, timeToMae: 10, longScore: -28.527320788493313, shortScore: 48.52732078849331, htfTrend1h: "up", btcTrendAtEntry: "down", regime: "trend-down", session: "late", spreadPct: 0.0074479573976828665, distToSwingSr: 2.1002, btcMoveDuringTrade: -0.2432, ethMoveDuringTrade: -0.6272 },
  { id: "k974qfxdf1mhvqgwg3jqzj71mn8edzv2", coin: "ADA", side: "SHORT", signalTime: 1789344000000, entryTime: 1789344098128, entryPrice: 0.2034, slPrice: 0.20645099999999997, tpPrice: 0.198315, exitTime: 1789351930784, reason: "Stop Loss", realizedR: -1.0202999999999944, mfeR: 0.39331366764995684, maeR: 0.6227466404457658, barsHeld: 9, timeToMfe: 1, timeToMae: 7, longScore: -31.077251844718035, shortScore: 43.077251844718035, htfTrend1h: "up", btcTrendAtEntry: "down", regime: "trend-down", session: "asia", spreadPct: 0.04915212582943671, distToSwingSr: 1.4757, btcMoveDuringTrade: -0.2432, ethMoveDuringTrade: -0.6272 },
  { id: "k974fdaxmtte5wzybvgaw5b4fd8ed11q", coin: "INJ", side: "LONG", signalTime: 1789353000000, entryTime: 1789353098094, entryPrice: 6.125, slPrice: 6.033125, tpPrice: 6.278124999999999, exitTime: 1789386430959, reason: "Stop Loss", realizedR: -1.0197000000000003, mfeR: 1.5782312925170034, maeR: 1.034013605442175, barsHeld: 37, timeToMfe: 15, timeToMae: 36, longScore: 25.75171705377941, shortScore: -5.7517170537794104, htfTrend1h: "down", btcTrendAtEntry: "up", regime: "trend-up", session: "asia", spreadPct: 0.016327863499066602, distToSwingSr: 1.6163, btcMoveDuringTrade: 1.3763, ethMoveDuringTrade: 1.4854 },
  { id: "k973d06a8yw7hjs5x4605dew458edbgp", coin: "PYTH", side: "LONG", signalTime: 1789359300000, entryTime: 1789359398112, entryPrice: 0.05709, slPrice: 0.05623365, tpPrice: 0.05851725, exitTime: 1789374730909, reason: "Stop Loss", realizedR: -1.0196999999999956, mfeR: 1.5063934139078663, maeR: 1.2027792374613238, barsHeld: 17, timeToMfe: 2, timeToMae: 16, longScore: 36.267723816065136, shortScore: -16.267723816065136, htfTrend1h: "down", btcTrendAtEntry: "up", regime: "trend-up", session: "asia", spreadPct: 0.03505696757230357, distToSwingSr: 1.5072, btcMoveDuringTrade: 0.9917, ethMoveDuringTrade: 1.1949 },
  { id: "k972n1771p55gkwsr3xbv463198ecqh4", coin: "WLD", side: "SHORT", signalTime: 1789369200000, entryTime: 1789369385092, entryPrice: 0.3837, slPrice: 0.38945549999999995, tpPrice: 0.3741075, exitTime: 1789406830886, reason: "Stop Loss", realizedR: -1.0203000000000013, mfeR: 0.8339848840239765, maeR: 0.7471114586048213, barsHeld: 42, timeToMfe: 24, timeToMae: 39, longScore: -26.306715683330005, shortScore: 38.306715683330005, htfTrend1h: "up", btcTrendAtEntry: "up", regime: "trend-down", session: "london", spreadPct: 0.02607222004953435, distToSwingSr: 2.268, btcMoveDuringTrade: 1.3969, ethMoveDuringTrade: 0.5736 },
  { id: "k973wg2v75930jv2b0587wbbe18ec40r", coin: "ZEC", side: "LONG", signalTime: 1789360200000, entryTime: 1789360298095, entryPrice: 1117.94, slPrice: 1101.1709, tpPrice: 1145.8885, exitTime: 1789392730944, reason: "Take Profit", realizedR: 1.6666666666666667, mfeR: 2.458688898032695, maeR: 0.3512412711475337, barsHeld: 36, timeToMfe: 11, timeToMae: 3, longScore: 14.869632488274455, shortScore: 5.130367511725545, htfTrend1h: "down", btcTrendAtEntry: "up", regime: "trend-down", session: "asia", spreadPct: 0.008050269460401006, distToSwingSr: 6.8054, btcMoveDuringTrade: 0.7448, ethMoveDuringTrade: 0.4923 },
];

const ERA_START = Date.parse("2026-03-01T00:00:00Z"), ERA_END = Date.parse("2026-09-12T12:00:00Z");
const WARMUP = 200;
const SL_PCT = 0.015, TP_PCT = 0.025, FEE_RT_R = 0.0006 / SL_PCT;
const MAX_HOLD = 400, COOLDOWN_MS = 60 * 60_000;
const STRETCH_MAX = 1.5, RSI_MAX = 78, ATR_SPIKE_MULT = 2.0;
const TF_MS = 900_000, H4 = 14_400_000, H1 = 3_600_000;
const ERA = process.env.ERA === "1";
const ADV_4H_BARS = 400, ADV_1H_BARS = 720;
const CORE_18 = ["SOL", "ADA", "INJ", "JASMY", "PYTH", "WIF", "PENDLE", "AVAX", "DOT", "DOGE", "LINK", "HYPE", "XRP", "RENDER", "TIA", "APT", "SEI", "WLD"];
const REMOVED_0903 = ["ARB", "ENA", "PEPE", "NEAR", "FET", "FLOKI", "OP", "GRASS", "FARTCOIN"];
const PRE_0903 = [...CORE_18, "SUI", "JTO", ...REMOVED_0903];
const SEP03_20 = [...CORE_18, "SUI", "JTO"];
const SEP07_20 = [...CORE_18, "ONDO", "ZEC"];
const SEP11_25 = LAYER1_PAIRS;
const DATA_PAIRS = [...new Set([...PRE_0903, ...SEP07_20, ...SEP11_25])];
const T_SEP03 = Date.parse("2026-09-03T00:00:00Z"), T_SEP07 = Date.parse("2026-09-07T00:00:00Z"), T_SEP11 = Date.parse("2026-09-11T00:00:00Z");
const universeAt = (p: string, t: number) => t < T_SEP03 ? PRE_0903.includes(p) : t < T_SEP07 ? SEP03_20.includes(p) : t < T_SEP11 ? SEP07_20.includes(p) : SEP11_25.includes(p);
const toK = (b: any[]): Kline[] => b.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true } as Kline));
type Side = "LONG" | "SHORT";
const r2 = (v: number) => `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(2)}`;
const pct = (v: number, d = 2) => `${v >= 0 ? "+" : "−"}${Math.abs(v * 100).toFixed(d)}%`;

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

function atr14(kl: Kline[]): number[] {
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
  return atr;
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

/** layer2 kline-core signal on the bar closing at index i (verbatim lab). */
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

/** Converged 1H EMA20 trend read (the htfTrend1h enrichment, de-biased). */
function trend1hAt(kl: Kline[], t: number): "up" | "down" {
  const ema20 = emaSeeded(kl.map((k) => k.close), 20);
  const tt = kl.map((k) => k.closeTime);
  let lo = 0, hi = tt.length - 1, best = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (tt[mid] <= t) { best = mid; lo = mid + 1; } else hi = mid - 1; }
  if (best < 1 || !Number.isFinite(ema20[best])) return "up";
  return ema20[best] > kl[best - 1].close ? "up" : "down";
}

/** Live distToSwingSr recipe (buildTradeEnrichment): min % distance to the
 * 20 most recent closed 4H bars' swing high/low, from the last closed close. */
function swingDist4hAt(kl: Kline[], t: number): number | undefined {
  const tt = kl.map((k) => k.closeTime);
  let lo = 0, hi = tt.length - 1, j = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (tt[mid] <= t) { j = mid; lo = mid + 1; } else hi = mid - 1; }
  if (j < 1) return undefined;
  const recent = kl.slice(Math.max(0, j - 19), j + 1);
  const swingHigh = Math.max(...recent.map((k) => k.high));
  const swingLow = Math.min(...recent.map((k) => k.low));
  const cur = kl[j].close;
  if (cur <= 0) return undefined;
  return (Math.min(Math.abs(cur - swingHigh) / cur, Math.abs(cur - swingLow) / cur)) * 100;
}

/** Position of a time inside its 6h 4H block, in 15m slots (0–23). The state
 * core re-asserts on ~93% of bars, so entry phase is a property of when the
 * per-pair lock/cooldown released — clustering at high phase = late-block
 * congestion, not a signal property. */
const phase24 = (t: number) => { const d = new Date(t); return (d.getUTCHours() * 4 + Math.floor(d.getUTCMinutes() / 15)) % 24; };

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

async function main(): Promise<void> {
  console.log(`════════ LAYER2 BOOK TRADE JOURNAL — 5 stop-outs + 1 TP, 2026-09-13/14 (variant layer2-v1) ════════`);
  console.log(`timeline: layer2-v4-downblock went live 2026-09-14 09:06:38Z — ALL 6 trades predate it (v1 era)`);

  const k15 = new Map<string, Kline[]>(), k1h = new Map<string, Kline[]>(), k4h = new Map<string, Kline[]>();
  const ke15 = new Map<string, Kline[]>(), ke4h = new Map<string, Kline[]>(), ke1h = new Map<string, Kline[]>();
  {
    const from15 = Date.parse("2026-09-12T00:00:00Z"), end = Date.parse("2026-09-14T23:00:00Z");
    const from1h = Date.parse("2026-08-28T00:00:00Z"), from4h = Date.parse("2026-08-20T00:00:00Z");
    for (const p of ["XRP", "ADA", "INJ", "PYTH", "WLD", "ZEC", "BTC"]) {
      k15.set(p, toK(await getCachedKlines(p, "15m", { startMs: from15, endMs: end })));
      k1h.set(p, toK(await getCachedKlines(p, "1h", { startMs: from1h, endMs: end })));
      k4h.set(p, toK(await getCachedKlines(p, "4h", { startMs: from4h, endMs: end })));
    }
  }
  if (ERA) {
    const since15 = ERA_START - (WARMUP + 60) * TF_MS;
    for (const p of [...DATA_PAIRS, "BTC"]) {
      try { const b = toK(await getCachedKlines(p, "15m", { startMs: since15, endMs: ERA_END })); if (b.length >= WARMUP + 10) ke15.set(p, b); } catch { /* */ }
      try { const b = toK(await getCachedKlines(p, "4h", { startMs: ERA_START - (ADV_4H_BARS + 20) * H4, endMs: ERA_END })); ke4h.set(p, b); } catch { /* */ }
      try { const b = toK(await getCachedKlines(p, "1h", { startMs: ERA_START - (ADV_1H_BARS + 40) * H1, endMs: ERA_END })); if (b.length >= 200) ke1h.set(p, b); } catch { /* */ }
    }
    console.log(`ERA cohort mode: loaded ${ke15.size}×15m · ${ke4h.size}×4h · ${ke1h.size}×1h`);
  }

  for (const tr of TRADES) {
    console.log(`\n${"═".repeat(100)}`);
    console.log(`TRADE · ${tr.coin} ${tr.side} · ${tr.reason === "Take Profit" ? "the WINNER (contrast)" : "STOP OUT"} · session ${tr.session} · ${tr.realizedR >= 0 ? "+" : "−"}${Math.abs(tr.realizedR).toFixed(3)}R · entry phase ${phase24(tr.entryTime)}/24 of the 4H block`);
    console.log(`${"═".repeat(100)}`);
    const kl = k15.get(tr.coin)!;
    const sigIdx = kl.findIndex((b) => b.closeTime === tr.signalTime);
    if (sigIdx < 0) { console.log("signal bar not found in cache — aborting this trade"); continue; }
    const closes = kl.map((k) => k.close);
    const eF = ema(closes, 7), eS = ema(closes, 30);
    const atr = atr14(kl);
    const rsi = rsi7Wilder(closes);
    const stretch = tr.side === "LONG" ? ((kl[sigIdx].close - eF[sigIdx]) / eF[sigIdx]) * 100 : ((eF[sigIdx] - kl[sigIdx].close) / eF[sigIdx]) * 100;

    console.log(`\n── A · THE MECHANIC (STATE core — side re-asserts while EMA7 is ${tr.side === "LONG" ? "above" : "below"} EMA30) ──`);
    console.log(`  EMA7 ${eF[sigIdx].toPrecision(6)} vs EMA30 ${eS[sigIdx].toPrecision(6)} · signal close ${kl[sigIdx].close} · EMA-stretch ${pct(stretch / 100)} (veto >1.5%) · RSI7 ${rsi[sigIdx].toFixed(1)} (long veto >78)`);
    console.log(`  stored scores: long ${tr.longScore.toFixed(1)} / short ${tr.shortScore.toFixed(1)} (flow/L1 terms are live-only — the score DECOMPOSITION cannot be replayed offline; the kline-core side agrees: ${((tr.side === "LONG" && eF[sigIdx] > eS[sigIdx]) || (tr.side === "SHORT" && eF[sigIdx] < eS[sigIdx])) ? "yes" : "NO — drift"})`);

    console.log(`\n── B · THE GATES AT DECISION TIME (v1 semantics, margins) ──`);
    const k4 = k4h.get(tr.coin)!;
    const e75 = emaSmaSeeded(k4.map((k) => k.close), 75);
    const t4 = k4.map((k) => k.closeTime);
    const last4 = (() => { let lo = 0, hi = t4.length - 1, b = -1; while (lo <= hi) { const m = (lo + hi) >> 1; if (t4[m] <= tr.signalTime) { b = m; lo = m + 1; } else hi = m - 1; } return b; })();
    const ema75v = e75[last4], close4 = k4[last4].close;
    const v75 = Number.isFinite(ema75v) ? (ema75v > close4 ? "down" : ema75v < close4 ? "up" : "flat") : undefined;
    console.log(`  1. 4H EMA75 gate          : verdict "${v75 ?? "fail-open"}" (4H close ${pct((close4 - ema75v) / ema75v)} vs EMA75) → ${tr.side === "LONG" ? (v75 === "down" ? "BLOCK" : "pass") : v75 === "up" ? "BLOCK" : "pass"}`);
    const vt4 = advisorTimeline(k4, CFG_4H, ADV_4H_BARS);
    const st4 = lookupVt(vt4, tr.signalTime);
    const th4 = tr.side === "LONG" ? 2 : 1;
    const votes4 = tr.side === "LONG" ? st4?.longVotes ?? 0 : st4?.shortVotes ?? 0;
    const reasons4 = (tr.side === "LONG" ? st4?.longReasons : st4?.shortReasons) ?? [];
    console.log(`  2. 4H advisor (pair)      : ${tr.side.toLowerCase()} votes ${votes4} vs veto ${th4} → margin ${th4 - votes4}${reasons4.length ? " · reasons: " + reasons4.join(", ") : ""}`);
    const vt1 = advisorTimeline(k1h.get("BTC")!, CFG_1H, ADV_1H_BARS);
    const st1 = lookupVt(vt1, tr.signalTime);
    const th1 = tr.side === "LONG" ? 3.5 : 2.5;
    const votes1 = tr.side === "LONG" ? st1?.longVotes ?? 0 : st1?.shortVotes ?? 0;
    console.log(`  3. 1H advisor (BTC)       : ${tr.side.toLowerCase()} votes ${votes1} vs veto ${th1} → margin ${(th1 - votes1).toFixed(1)}`);
    const btc4 = k4h.get("BTC")!;
    const btcPrefix = btc4.filter((b) => b.closeTime <= tr.signalTime);
    const e75b = emaSeeded(btcPrefix.map((k) => k.close), BTC_REGIME_EMA);
    const i75 = btcPrefix.length - 2;
    const slope = 100 * (e75b[i75] - e75b[i75 - BTC_REGIME_LOOKBACK]) / e75b[i75 - BTC_REGIME_LOOKBACK];
    const reg = slope > BTC_REGIME_TH_PCT ? "up" : slope < -BTC_REGIME_TH_PCT ? "down" : "chop";
    const v1Blocked = tr.side === "LONG" ? reg === "chop" : reg === "up";
    console.log(`  4. BTC regime gate (v1)   : slope ${slope.toFixed(3)}% → "${reg}" · v1 blocks ${tr.side} only in "${tr.side === "LONG" ? "chop" : "up"}" → ${v1Blocked ? "BLOCK" : "PASS"} (${(BTC_REGIME_TH_PCT - Math.abs(slope)).toFixed(2)}pp from the dead-band edge)`);
    console.log(`  5. v4 down-block counterfactual: regime "${reg}" → ${reg === "down" ? "WOULD BLOCK this entry (rule went live 09:06Z today — this trade predates it)" : "no direct effect (chop blocks LONG under v4 too)"}`);
    const t1h = trend1hAt(k1h.get(tr.coin)!, tr.signalTime);
    const sd = swingDist4hAt(k4, tr.signalTime);
    console.log(`  6. UNREAD CONTEXT (no gate consumes these):`);
    console.log(`     · pair 1H EMA20 trend  : "${t1h}" → ${((tr.side === "LONG" && t1h === "up") || (tr.side === "SHORT" && t1h === "down")) ? "WITH the trade" : "AGAINST the trade"} (stored tag "${tr.htfTrend1h}")`);
    console.log(`     · dist to 4H swing S/R : ${sd?.toFixed(2) ?? "—"}% vs TP 2.5% (stored tag ${tr.distToSwingSr}%) · spread ${tr.spreadPct.toFixed(3)}% = ${((tr.spreadPct / 1.5) * 100).toFixed(1)}% of the 1.5% stop`);

    console.log(`\n── C · THE WALK (entry → exit → post-mortem, ${MAX_HOLD}-bar horizon) ──`);
    const entryIdx = kl.findIndex((b) => b.openTime >= tr.entryTime);
    let mfe = 0, mfeAt = -1, mae = 0, maeAt = -1, exitIdx = -1;
    for (let i = entryIdx; i < kl.length; i++) {
      const b = kl[i];
      const fav = tr.side === "SHORT" ? (tr.entryPrice - b.low) / tr.entryPrice / SL_PCT : (b.high - tr.entryPrice) / tr.entryPrice / SL_PCT;
      const adv = tr.side === "SHORT" ? (b.high - tr.entryPrice) / tr.entryPrice / SL_PCT : (tr.entryPrice - b.low) / tr.entryPrice / SL_PCT;
      if (fav > mfe) { mfe = fav; mfeAt = i; }
      if (adv > mae) { mae = adv; maeAt = i; }
      if (tr.side === "SHORT" ? b.high >= tr.slPrice : b.low <= tr.slPrice) { exitIdx = i; break; }
      if (tr.side === "SHORT" ? b.low <= tr.tpPrice : b.high >= tr.tpPrice) { exitIdx = i; break; }
    }
    console.log(`  recomputed MFE ${r2(mfe)}R @bar ${mfeAt - entryIdx + 1} (stored ${r2(tr.mfeR)} @bar ${tr.timeToMfe}) · MAE ${r2(mae)}R @bar ${maeAt - entryIdx + 1} (stored ${r2(tr.maeR)} @bar ${tr.timeToMae})`);
    const stopBar = kl[exitIdx];
    if (tr.reason === "Stop Loss") {
      console.log(`  stop bar ${new Date(stopBar.openTime).toISOString().slice(5, 16)}Z: range ${((stopBar.high - stopBar.low) / stopBar.close * 100).toFixed(2)}% of price · ${tr.side === "SHORT" ? "high" : "low"} ${pct(((tr.side === "SHORT" ? stopBar.high / tr.entryPrice : stopBar.low / tr.entryPrice) - 1))} vs entry`);
    }
    const pmEnd = Math.min(kl.length, exitIdx + 1 + MAX_HOLD);
    let pmTp = false, worstAfter = 0;
    for (let i = exitIdx + 1; i < pmEnd; i++) {
      const b = kl[i];
      if (tr.side === "SHORT" ? b.low <= tr.tpPrice : b.high >= tr.tpPrice) { pmTp = true; break; }
      const adv = tr.side === "SHORT" ? (b.high - tr.entryPrice) / tr.entryPrice / SL_PCT : (tr.entryPrice - b.low) / tr.entryPrice / SL_PCT;
      if (adv > worstAfter) worstAfter = adv;
    }
    if (tr.reason === "Stop Loss") console.log(`  post-mortem ${MAX_HOLD} bars after the stop: TP ${pmTp ? "WAS eventually reached — the stop was early" : "never reached"} · worst excursion after stop ${r2(worstAfter)}R`);
    console.log(`  macro during trade: BTC ${pct(tr.btcMoveDuringTrade / 100)} · ETH ${pct(tr.ethMoveDuringTrade / 100)}`);
  }

  if (ERA) {
    console.log(`\n${"═".repeat(100)}`);
    console.log(`ERA COHORT PASS — journal tags graded on the layer2 full-stack surrogate (parity-gated)`);
    console.log(`${"═".repeat(100)}`);

    const btc4hKl = ke4h.get("BTC")!;
    const btcCloses = btc4hKl.map((k) => k.close);
    const btcE = emaSeeded(btcCloses, BTC_REGIME_EMA);
    const btcT = btc4hKl.map((k) => k.closeTime);
    const btcRegimeAt = (time: number): "up" | "down" | "chop" | undefined => {
      let lo = 0, hi = btcT.length - 1, best = -1;
      while (lo <= hi) { const mid = (lo + hi) >> 1; if (btcT[mid] <= time) { best = mid; lo = mid + 1; } else hi = mid - 1; }
      if (best < 0 || best < BTC_REGIME_LOOKBACK) return undefined;
      const now = btcE[best], before = btcE[best - BTC_REGIME_LOOKBACK];
      if (!Number.isFinite(now) || !Number.isFinite(before) || before <= 0) return undefined;
      const s = (100 * (now - before)) / before;
      return s > BTC_REGIME_TH_PCT ? "up" : s < -BTC_REGIME_TH_PCT ? "down" : "chop";
    };

    const verdict75 = new Map<string, { t: number[]; v: ("up" | "down" | "flat")[] }>();
    for (const [p, kl] of ke4h) {
      if (p === "BTC") continue;
      const closes = kl.map((k) => k.close);
      const e = emaSmaSeeded(closes, 75);
      verdict75.set(p, { t: kl.map((k) => k.closeTime), v: closes.map((c, i) => { const ev = e[i]; return !Number.isFinite(ev) ? "flat" : ev > c ? "down" : ev < c ? "up" : "flat"; }) });
    }
    const lookup75 = (p: string, time: number): "up" | "down" | "flat" | undefined => {
      const m = verdict75.get(p);
      if (!m) return undefined;
      let lo = 0, hi = m.t.length - 1, best = -1;
      while (lo <= hi) { const mid = (lo + hi) >> 1; if (m.t[mid] <= time) { best = mid; lo = mid + 1; } else hi = mid - 1; }
      return best >= 0 ? m.v[best] : undefined;
    };

    const vt4h = new Map<string, Vt>();
    for (const [p, kl] of ke4h) { if (p === "BTC") continue; vt4h.set(p, advisorTimeline(kl, CFG_4H, ADV_4H_BARS)); }
    const btc1hKl = ke1h.get("BTC")!;
    const vt1hBtc = advisorTimeline(btc1hKl, CFG_1H, ADV_1H_BARS);

    interface BT { pair: string; side: Side; t: number; exitTime: number; r: number; mfeR: number; swingDist: number }
    const exitBracket = (kl: Kline[], start: number, entry: number, side: Side) => {
      const isLong = side === "LONG";
      const tp = isLong ? entry * (1 + TP_PCT) : entry * (1 - TP_PCT);
      const stop = isLong ? entry - entry * SL_PCT : entry + entry * SL_PCT;
      let mfe = 0;
      for (let i = start; i < Math.min(kl.length, start + MAX_HOLD); i++) {
        const b = kl[i];
        const fav = (isLong ? b.high - entry : entry - b.low) / entry / SL_PCT;
        if (fav > mfe) mfe = fav;
        if (isLong ? b.low <= stop : b.high >= stop) return { r: -1 - FEE_RT_R, exitIdx: i, mfeR: mfe };
        if (isLong ? b.high >= tp : b.low <= tp) return { r: TP_PCT / SL_PCT - FEE_RT_R, exitIdx: i, mfeR: mfe };
      }
      const j = Math.min(kl.length, start + MAX_HOLD) - 1;
      const run = ((isLong ? kl[j].close - entry : entry - kl[j].close) / entry) / SL_PCT;
      return { r: run - FEE_RT_R, exitIdx: j, mfeR: mfe };
    };

    const S = new Map<string, { kl: Kline[]; eF: number[]; eS: number[]; atr: number[]; rsi: number[] }>();
    for (const [p, raw] of ke15) {
      if (p === "BTC") continue;
      const from = ERA_START - (WARMUP + 60) * TF_MS;
      const kl = raw.filter((b) => b.openTime >= from && b.closeTime <= ERA_END);
      if (kl.length < WARMUP + 10) continue;
      const closes = kl.map((k) => k.close);
      S.set(p, { kl, eF: ema(closes, 7), eS: ema(closes, 30), atr: atr14(kl), rsi: rsi7Wilder(closes) });
    }

    const book: BT[] = [];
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
        const v75 = lookup75(p, t);
        if (v75 !== undefined && ((side === "LONG" && v75 === "down") || (side === "SHORT" && v75 === "up"))) continue;
        const st4 = lookupVt(vt4h.get(p), t);
        if (advisorVetoForMode(st4, undefined, side, side === "LONG" ? 2 : 1, "pair").status === "veto") continue;
        const st1 = lookupVt(vt1hBtc, t);
        if (advisorVetoForMode(undefined, st1, side, side === "LONG" ? 3.5 : 2.5, "btc").status === "veto") continue;
        const rg = btcRegimeAt(t);
        if (rg && ((side === "LONG" && rg === "chop") || (side === "SHORT" && rg === "up"))) continue;
        const ex = exitBracket(kl, idx, kl[idx].open, side);
        const k4p = ke4h.get(p);
        book.push({ pair: p, side, t, exitTime: kl[ex.exitIdx].closeTime, r: ex.r, mfeR: ex.mfeR, swingDist: k4p ? swingDist4hAt(k4p, t) ?? NaN : NaN });
        busy = ex.exitIdx;
        flatFrom = kl[ex.exitIdx].closeTime + COOLDOWN_MS;
      }
    }

    const net = book.reduce((a, t) => a + t.r, 0);
    const npt = net / (book.length || 1);
    const parityOk = book.length === 6450 && Math.abs(net - 17.9) <= 0.2 && Math.abs(npt - 0.003) <= 0.0015;
    console.log(`  PARITY anchor got ${book.length}t/${net.toFixed(1)}R/${npt.toFixed(3)} per-t expected 6450t/+17.9R/+0.003 ${parityOk ? "✓" : "✗ — buckets below are NOT trustworthy"}`);
    if (!parityOk) return;

    const stat = (ts: BT[]) => {
      const n = ts.length || 1;
      const s = ts.reduce((a, t) => a + t.r, 0);
      return { n: ts.length, net: s, npt: s / n, wr: (100 * ts.filter((t) => t.r > 0).length) / n };
    };
    const row = (lbl: string, ts: BT[]) => {
      const s = stat(ts);
      console.log(`  ${lbl.padEnd(36)} ${String(s.n).padStart(5)}t  ${r2(s.npt).padStart(8)}/t  net ${r2(s.net).padStart(9)}R  WR ${s.wr.toFixed(1).padStart(5)}%`);
    };

    console.log(`\n  TAG 1 · side × BTC regime + the v4 down-block counterfactual (all 5 live stops sat in "down")`);
    for (const r of ["up", "down", "chop"] as const) {
      row(`FULL stack in regime "${r}"`, book.filter((t) => (btcRegimeAt(t.t) ?? "chop") === r));
    }
    const v4book = book.filter((t) => (btcRegimeAt(t.t) ?? "chop") !== "down");
    const sF = stat(book), sV4 = stat(v4book);
    console.log(`  → v4 counterfactual (block all down-regime): ${sV4.n}t net ${r2(sV4.net)}R WR ${sV4.wr.toFixed(1)}% vs FULL ${sF.n}t net ${r2(sF.net)}R WR ${sF.wr.toFixed(1)}%`);

    console.log(`\n  TAG 2 · trade vs the PAIR's own 1H EMA20 trend (all 5 live stops were AGAINST it)`);
    for (const side of ["SHORT", "LONG"] as const) {
      const withT = book.filter((t) => t.side === side && ke1h.get(t.pair) && trend1hAt(ke1h.get(t.pair)!, t.t) === (side === "LONG" ? "up" : "down"));
      const against = book.filter((t) => t.side === side && (!ke1h.get(t.pair) || trend1hAt(ke1h.get(t.pair)!, t.t) !== (side === "LONG" ? "up" : "down")));
      row(`${side} WITH pair-1h trend`, withT);
      row(`${side} AGAINST pair-1h trend`, against);
    }

    console.log(`\n  TAG 3 · distance to 4H swing S/R (the ZEC winner sat ~6.5% away; the stops 0.9–3.5%)`);
    row(`dist < 1.5%`, book.filter((t) => Number.isFinite(t.swingDist) && t.swingDist < 1.5));
    row(`dist 1.5–3%`, book.filter((t) => Number.isFinite(t.swingDist) && t.swingDist >= 1.5 && t.swingDist < 3));
    row(`dist 3–4.5%`, book.filter((t) => Number.isFinite(t.swingDist) && t.swingDist >= 3 && t.swingDist < 4.5));
    row(`dist ≥ 4.5%`, book.filter((t) => Number.isFinite(t.swingDist) && t.swingDist >= 4.5));

    console.log(`\n  TAG 4 · MFE give-back (INJ/PYTH reached +1.5R open and died at −1.02R)`);
    const mfe1 = book.filter((t) => t.mfeR >= 1.0);
    row(`reached MFE ≥ 1R`, mfe1);
    row(`…of which ended a LOSS`, mfe1.filter((t) => t.r < 0));

    console.log(`\n  TAG 5 · day clustering (5 correlated stops in one overnight window = one macro bet ×5)`);
    const daySum = new Map<string, number>();
    for (const t of book) { const d = new Date(t.t).toISOString().slice(0, 10); daySum.set(d, (daySum.get(d) ?? 0) + t.r); }
    const worst = [...daySum.entries()].sort((a, b) => a[1] - b[1]).slice(0, 5);
    for (const [d, r] of worst) console.log(`    ${d}  ${r2(r)}R`);
    const stopDays = [...daySum.entries()].filter(([, r]) => r <= -5);
    console.log(`  → ${stopDays.length} era days ≤ −5R (clustered-stop days); worst single day ${r2(Math.min(...daySum.values()))}R`);
  }
}

await main();
