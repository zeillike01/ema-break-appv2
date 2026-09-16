/**
 * LAYER2 BOOK TRADE JOURNAL — the live layer2 book's six stop-outs
 * post-mortemed like a professional desk journal. (2026-09-14)
 *
 * ⚠ SEPARATE BOOK, SEPARATE DATA. This lab shares NOTHING with
 * run-proxy-trade-journal.ts — different trades (book="layer2"), a different
 * mechanic (layer2 STATE signal, not the proxy EVENT flip), different rails.
 * Self-contained so one book's conclusions can never leak into the other's.
 *
 * THE TRADES (from paperTrading:getAllTradesRaw, book="layer2" — the book's
 * entire closed record as of 2026-09-14: 6 stops + 1 winner + 4 still open):
 *
 *   #1 XRP SHORT  09-13 23:31Z · stopped 02:27Z (12 bars) · MFE 0.42R · −1.02R
 *   #2 ADA SHORT  09-14 00:01Z · stopped 02:12Z ( 9 bars) · MFE 0.39R · −1.02R
 *   #3 INJ LONG   09-14 02:31Z · stopped 11:47Z (37 bars) · MFE 1.58R · −1.02R
 *   #4 DOT LONG   09-14 04:16Z · stopped 23:57Z (79 bars) · MFE 1.30R · −1.02R
 *   #5 PYTH LONG  09-14 04:16Z · stopped 08:32Z (17 bars) · MFE 1.51R · −1.02R
 *   #6 WLD SHORT  09-14 07:03Z · stopped 17:27Z (42 bars) · MFE 0.83R · −1.02R
 *   control: ZEC LONG 04:18Z → TP 13:32Z (36 bars) · MFE 2.46R · +1.67R
 *
 * ── INTEGRITY FINDING (the journal's #1 lesson, 2026-09-14) ──
 *   The stored config row (strategyConfig, updatedAt 2026-09-14 03:46:38Z)
 *   says btcRegimeEnabled: true + btcRegimeDownBlock: true — yet the four
 *   LONGs (INJ 02:31Z, DOT/PYTH 04:16Z, ZEC 04:31Z) and the three SHORTs
 *   (XRP 23:31Z, ADA 00:01Z, WLD 07:03Z) entered on the SAME closed 4H bars
 *   whose regime classification (BTC EMA75 slope −0.494%, the knife-edge
 *   just under the ±0.5% dead-band → "chop") would have blocked every LONG
 *   (chop-block) — and with the down-block armed, a "down" read blocks BOTH
 *   sides. No single regime value can explain all seven entries → the regime
 *   gate was NOT effective at entry time (fail-open fetch, stale deployed
 *   code, or mid-morning arming — indistinguishable because the signals
 *   table logs only entered signals: 12 rows, 0 blocked). CONSEQUENCE: the
 *   live record is not executing the audited stack; the era surrogate below
 *   (gates ON) measures a different book. Fix the wiring before the forward
 *   record is trusted for gate-level conclusions.
 *
 * Rails verified against the stored rows: SL 1.5% both sides, TP 2.5% both
 * sides (shortTakeProfitPct=null → the live 2.25 config never active in
 * stored data), fills at the signal close, EMA 7/30 core (stored row =
 * source of truth), the live close enforces the engine's 400-bar max hold.
 *
 * METHOD — the proxy journal's discipline on layer2's own rails:
 *   PASS 1  per-trade rebuild: the layer2 STATE signal re-derived at the
 *           signal bar, every shipped gate re-measured with its MARGIN
 *           (per-pair 4H EMA75, pair-mode 4H advisor L2/S1 on 400-bar
 *           windows, BTC-mode 1H advisor L3.5/S2.5 on 720-bar windows, BTC
 *           regime ±0.5%/18), execution quality, walk + 400-bar post-mortem.
 *   PASS 2  mistake classification per trade, tagged.
 *   PASS 3  (ERA=1) the tags graded on the audited full-stack surrogate era
 *           (2026-03-01 → 2026-09-12, run-layer2-fullstack-lab rails copied
 *           exactly). PARITY: must reproduce 6450t / +0.003 / WR 39.1% /
 *           DD 297R / null t 0.44 before any bucket is read.
 *
 * ── RESULT (journal 2026-09-14 + era cohort pass, parity ✓ 6450t/+0.003/39.1%/297R/0.44) ──
 *   Journal facts (the six stops): single-bar stop flushes; MFE-FIRST-then-
 *   reverse on 4 of 6 (the give-back shape — same fingerprint as the proxy
 *   book's stops); all six entered while the pair's own 1H EMA20 trend ran
 *   AGAINST the trade; the four longs cluster at entry phase 17–18 (3–6h
 *   into the 6h block). The ZEC control won from the SAME integrity-tainted
 *   window (chop would have blocked it too) — the integrity finding spares
 *   nobody, winners included.
 *   Era cohort grading (6,450 parity-gated trades):
 *     TAG 1 pair-1h trend: counter-1h SHORT is the BETTER short cohort
 *       (+0.03/t vs −0.09/t with-trend) — mirrors the proxy journal's
 *       finding. Counter-trend entries are NOT the mistake. Naive read dies.
 *     TAG 2 BTC-1h slope-up shorts: mildly adverse (−0.06/t, −27R on 434t
 *       vs +0.01/t otherwise) — real but small; adjacent to the down-block
 *       poison the layer2 grind-fix targets (wired 2026-09-14, layer2-only).
 *     TAG 3 EMA-STRETCH (the measurable poison): monotonic on shorts —
 *       0–0.5% +0.02/t · 0.5–1.0% −0.07/t · 1.0–1.5% −0.20/t (−19R/98t) —
 *       and LONG 1.0–1.5% −0.11/t (−34R/315t). The 1.0–1.5% band is poison
 *       on BOTH sides (≈−53R era). The shipped 1.5% cap already exists;
 *       tightening toward 1.0% is the pre-registered watch candidate
 *       (null test + neighborhood + one-shot holdout before any ship).
 *     TAG 4 4H EMA75 distance: NO structure on layer2 (all cells ≈flat) —
 *       the proxy's deep-stretch degradation does not exist on the state-
 *       signal book, whose stretch cap already pre-filters it.
 *     TAG 5 phase: late-block entries (3–6h) weakly negative (−0.02/t,
 *       −72R/3045t); fresh/mid positive. Weak signature, largest bucket.
 *     TAG 6 clusters: NO difference (+0.00 both) — the 09-14 four-trade
 *       cluster was bad because of the tape, not the clustering.
 *   VERDICT: fix the regime-gate wiring FIRST (integrity finding), then the
 *   stretch-band tightening is the book's one earned next experiment.
 *
 * ── 2026-09-16 EXTENSION — the 09-15 cohort (trades #7–10, all SHORT) ──
 *   Journal facts: a single-shape cluster — "dead-tape drift-down" shorts.
 *   · ALL FOUR entered with the pair's 1H EMA20 running AGAINST the short
 *     (10/10 stop-outs now share the counter-1h fingerprint).
 *   · ALL FOUR had the advisor layer SILENT at decision time (4H pair-mode
 *     0 votes vs 1, 1H BTC-mode 0 vs 2.5) — nothing to veto with. The same
 *     shape that slipped through on 09-15 now draws 6.5-vote BTC 1H
 *     advisor vetoes live (verified 2026-09-16 tick: 12 shorts blocked).
 *   · 3 of 4 in BTC regime "chop" (chop blocks LONGs only, by design),
 *     MFE ≤ 0.17R — these never paid at all (vs 4/6 of the original six
 *     MFE-first-then-reverse). Near-zero-MFE + counter-1h + advisor-silent
 *     is the fingerprint to grade when the churn journal has data.
 *   · The split verdict on the stops themselves: 3 of 4 saw TP print AFTER
 *     the stop (+1.67R × 3 left behind); but #10 ARB never reached TP and
 *     ran +11.06R against after the stop — that stop SAVED ~11R (ARB
 *     squeezed violently; its state gap +0.18% was the weakest conviction
 *     of all ten). Stop-timing is NOT the book's problem; entry selection
 *     is. No new gate earned from this cohort — keep measuring.
 * Usage:  bun run src/lib/run-layer2-trade-journal.ts          (journal only)
 *         ERA=1 bun run src/lib/run-layer2-trade-journal.ts    (+ cohort pass)
 */
import type { Kline } from "./types";
import { getCachedKlines } from "./kline-cache";
import { ema } from "./layer2-signal";
import { emaSmaSeeded } from "./mexc/mexcFetchers";
import { emaSeeded } from "./proxy-signal";
import { BTC_REGIME_LOOKBACK, BTC_REGIME_TH_PCT, BTC_REGIME_EMA } from "./btc-regime";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import {
  evaluateAdvisor,
  advisorVetoForMode,
  type StoredAdvisorMetrics,
} from "./htf-advisor";

// ── the live trades, verbatim from the DB record (paperTrades, book=layer2) ──
interface LiveTrade {
  id: string; coin: string; side: "LONG" | "SHORT"; control?: boolean;
  signalTime: number; entryTime: number; entryPrice: number;
  slPrice: number; tpPrice: number; exitTime: number; exitPrice: number;
  mfeR: number; maeR: number; realizedR: number; barsHeld: number;
  session: string; spreadPct: number; distToSwingSr: number; atrPctAtEntry: number;
  regime: string; btcTrendAtEntry: string; htfTrend1h: string; btcMoveDuringTrade: number;
}
const LIVE: LiveTrade[] = [
  { id: "k977d6hty23k4wdxgn30js7gvn8eagv5", coin: "XRP", side: "SHORT", signalTime: 1789342200000, entryTime: 1789342298083, entryPrice: 1.3427, slPrice: 1.3628405, tpPrice: 1.3091325, exitTime: 1789352830748, exitPrice: 1.3632493521499998, mfeR: 0.4170700826692489, maeR: 0.8242099252749453, realizedR: -1.020299999999993, barsHeld: 12, session: "late", spreadPct: 0.0074479573976828665, distToSwingSr: 2.1002, atrPctAtEntry: 0.3878860211845429, regime: "trend-down", btcTrendAtEntry: "down", htfTrend1h: "up", btcMoveDuringTrade: -0.2432 },
  { id: "k974qfxdf1mhvqgwg3jqzj71mn8edzv2", coin: "ADA", side: "SHORT", signalTime: 1789344000000, entryTime: 1789344098128, entryPrice: 0.2034, slPrice: 0.20645099999999997, tpPrice: 0.198315, exitTime: 1789351930784, exitPrice: 0.20651293529999995, mfeR: 0.39331366764995684, maeR: 0.6227466404457658, realizedR: -1.0202999999999944, barsHeld: 9, session: "asia", spreadPct: 0.04915212582943671, distToSwingSr: 1.4757, atrPctAtEntry: 0.5656665027053597, regime: "trend-down", btcTrendAtEntry: "down", htfTrend1h: "up", btcMoveDuringTrade: -0.2432 },
  { id: "k974fdaxmtte5wzybvgaw5b4fd8ed11q", coin: "INJ", side: "LONG", signalTime: 1789353000000, entryTime: 1789353098094, entryPrice: 6.125, slPrice: 6.033125, tpPrice: 6.278124999999999, exitTime: 1789386430959, exitPrice: 6.0313150625, mfeR: 1.5782312925170034, maeR: 1.034013605442175, realizedR: -1.0197000000000003, barsHeld: 37, session: "asia", spreadPct: 0.016327863499066602, distToSwingSr: 1.6163, atrPctAtEntry: 0.9121526803255666, regime: "trend-up", btcTrendAtEntry: "up", htfTrend1h: "down", btcMoveDuringTrade: 1.3763 },
  { id: "k97bp0p43hbrtq2q5sab7b19rx8ec8w7", coin: "DOT", side: "LONG", signalTime: 1789359300000, entryTime: 1789359398112, entryPrice: 1.0178, slPrice: 1.0025330000000001, tpPrice: 1.043245, exitTime: 1789430230982, exitPrice: 1.0022322401000001, mfeR: 1.2969149145215264, maeR: 0.9301106962730115, realizedR: -1.0197000000000003, barsHeld: 79, session: "asia", spreadPct: 0.0196540880503123, distToSwingSr: 2.2205, atrPctAtEntry: 0.5321908875457537, regime: "trend-down", btcTrendAtEntry: "up", htfTrend1h: "down", btcMoveDuringTrade: 1.8528 },
  { id: "k973d06a8yw7hjs5x4605dew458edbgp", coin: "PYTH", side: "LONG", signalTime: 1789359300000, entryTime: 1789359398112, entryPrice: 0.05709, slPrice: 0.05623365, tpPrice: 0.05851725, exitTime: 1789374730909, exitPrice: 0.05621677990500001, mfeR: 1.5063934139078663, maeR: 1.2027792374613238, realizedR: -1.0196999999999956, barsHeld: 17, session: "asia", spreadPct: 0.03505696757230357, distToSwingSr: 1.5072, atrPctAtEntry: 0.9769827370527885, regime: "trend-up", btcTrendAtEntry: "up", htfTrend1h: "down", btcMoveDuringTrade: 0.9917 },
  { id: "k972n1771p55gkwsr3xbv463198ecqh4", coin: "WLD", side: "SHORT", signalTime: 1789369200000, entryTime: 1789369385092, entryPrice: 0.3837, slPrice: 0.38945549999999995, tpPrice: 0.3741075, exitTime: 1789406830886, exitPrice: 0.38957233664999996, mfeR: 0.8339848840239765, maeR: 0.7471114586048213, realizedR: -1.0203000000000013, barsHeld: 42, session: "london", spreadPct: 0.02607222004953435, distToSwingSr: 2.268, atrPctAtEntry: 0.5066120320357599, regime: "trend-down", btcTrendAtEntry: "up", htfTrend1h: "up", btcMoveDuringTrade: 1.3969 },
  { id: "k973wg2v75930jv2b0587wbbe18ec40r", coin: "ZEC", side: "LONG", control: true, signalTime: 1789360200000, entryTime: 1789360298095, entryPrice: 1117.94, slPrice: 1101.1709, tpPrice: 1145.8885, exitTime: 1789392730944, exitPrice: 1145.8885, mfeR: 2.458688898032695, maeR: 0.3512412711475337, realizedR: 1.6666666666666667, barsHeld: 36, session: "asia", spreadPct: 0.008050269460401006, distToSwingSr: 6.8054, atrPctAtEntry: 1.0331016684978422, regime: "trend-down", btcTrendAtEntry: "up", htfTrend1h: "down", btcMoveDuringTrade: 0.7448 },
  // ── 2026-09-16 extension: the 09-15 stop-outs (verbatim from the DB) ──
  { id: "k97ek7r1mxcqke4w0j15ztxdex8eetcp", coin: "ADA", side: "SHORT", signalTime: 1789449300000, entryTime: 1789449485080, entryPrice: 0.2031, slPrice: 0.20614649999999998, tpPrice: 0.1980225, exitTime: 1789477631365, exitPrice: 0.20620834394999998, mfeR: 0.06564910553093946, maeR: 1.0175611357295298, realizedR: -1.0203000000000004, barsHeld: 31, session: "asia", spreadPct: 0.04924895345973355, distToSwingSr: 0.4924, atrPctAtEntry: 0.4141804141804163, regime: "chop", btcTrendAtEntry: "down", htfTrend1h: "up", btcMoveDuringTrade: -0.9423 },
  { id: "k97ayea8jwk3fb7qz9x7t19jd58eexs7", coin: "ONDO", side: "SHORT", signalTime: 1789459200000, entryTime: 1789459385089, entryPrice: 0.346, slPrice: 0.35118999999999995, tpPrice: 0.33735, exitTime: 1789477930982, exitPrice: 0.3512953569999999, mfeR: 0.11560693641618355, maeR: 0.8092485549133063, realizedR: -1.0202999999999949, barsHeld: 21, session: "london", spreadPct: 0.028897558156348653, distToSwingSr: 1.9942, atrPctAtEntry: 0.4820965017100022, regime: "chop", btcTrendAtEntry: "down", htfTrend1h: "up", btcMoveDuringTrade: -0.8626 },
  { id: "k97a8qx7d465mgbmfkj5w69tr58ee7yn", coin: "AVAX", side: "SHORT", signalTime: 1789461000000, entryTime: 1789461185086, entryPrice: 7.47, slPrice: 7.582049999999999, tpPrice: 7.28325, exitTime: 1789478530924, exitPrice: 7.584324614999999, mfeR: 0.13386880856760197, maeR: 1.1423471664435623, realizedR: -1.0203000000000015, barsHeld: 19, session: "london", spreadPct: 0.013387776959628431, distToSwingSr: 2.9451, atrPctAtEntry: 0.3836439478014608, regime: "chop", btcTrendAtEntry: "down", htfTrend1h: "up", btcMoveDuringTrade: -0.4274 },
  { id: "k971rykvcxy8ph8w851ch4sj4x8eedkx", coin: "ARB", side: "SHORT", signalTime: 1789464600000, entryTime: 1789464785094, entryPrice: 0.1339, slPrice: 0.1359085, tpPrice: 0.1305525, exitTime: 1789470731411, exitPrice: 0.13594927254999997, mfeR: 0.16928055763006214, maeR: 0.9957679860592509, realizedR: -1.0202999999999922, barsHeld: 7, session: "london", spreadPct: 0.007467981031335649, distToSwingSr: 2.0463, atrPctAtEntry: 0.5697609783212898, regime: "trend-down", btcTrendAtEntry: "down", htfTrend1h: "up", btcMoveDuringTrade: 0.1588 },
];

// ── the audited full-stack surrogate rails (run-layer2-fullstack-lab.ts) ──
const ERA_START = Date.parse("2026-03-01T00:00:00Z"), ERA_END = Date.parse("2026-09-12T12:00:00Z");
const WARMUP = 200;
const SL_PCT = 0.015, TP_PCT = 0.025, FEE_RT_R = 0.0006 / SL_PCT;
const MAX_HOLD = 400, COOLDOWN_MS = 60 * 60_000;
const STRETCH_MAX = 1.5, RSI_MAX = 78;
const TF_MS = 900_000, H4 = 14_400_000, H1 = 3_600_000;
const ADV_4H_BARS = 400, ADV_1H_BARS = 720;
const CFG_4H = {
  advisorVetoThreshold: 2,
  advisorDivergenceAgeBars: 4,
  advisorVwapExtremePct: 3,
  advisorRsiExtreme: 70,
  advisorStrongWeight: 2,
  advisorWeakWeight: 0.5,
  advisorLongThreshold: 2,
  advisorShortThreshold: 1,
  advisorMacdEnabled: true, advisorMacdWeight: 1, advisorMacdFast: 6, advisorMacdSlow: 14, advisorMacdSignal: 10,
  advisorSmartVolEnabled: false, advisorSmartVolWeight: 0,
  advisorRsiDivEnabled: true, advisorRsiDivWeight: 1, advisorRsiDivFast: 5, advisorRsiDivSlow: 14,
  advisorStochRsiEnabled: true, advisorStochRsiRsiPeriod: 14, advisorStochRsiStochPeriod: 14, advisorStochRsiKSmooth: 3, advisorStochRsiDSmooth: 3, advisorStochRsiUseD: true,
} as const;
const CFG_1H = {
  advisorVetoThreshold: 2,
  advisorDivergenceAgeBars: 12,
  advisorVwapExtremePct: 3,
  advisorRsiExtreme: 70,
  advisorStrongWeight: 2,
  advisorWeakWeight: 0.5,
  advisorLongThreshold: 3.5,
  advisorShortThreshold: 2.5,
  advisorMacdEnabled: true, advisorMacdWeight: 0.5, advisorMacdFast: 6, advisorMacdSlow: 14, advisorMacdSignal: 10,
  advisorSmartVolEnabled: false, advisorSmartVolWeight: 0,
  advisorRsiDivEnabled: true, advisorRsiDivWeight: 0,
  advisorStochRsiEnabled: true, advisorStochRsiRsiPeriod: 8, advisorStochRsiStochPeriod: 8, advisorStochRsiKSmooth: 3, advisorStochRsiDSmooth: 3, advisorStochRsiUseD: true,
} as const;
const toStored = (s: NonNullable<ReturnType<typeof evaluateAdvisor>>): StoredAdvisorMetrics => ({
  longStatus: s.long.status, longVotes: s.long.votes, longReasons: s.long.reasons,
  shortStatus: s.short.status, shortVotes: s.short.votes, shortReasons: s.short.reasons,
});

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
const pct = (v: number, d = 2) => `${v >= 0 ? "+" : "−"}${Math.abs(v * 100).toFixed(d)}%`;
const r2 = (v: number) => `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(2)}`;

/** Wilder RSI(7), full closed series (engine-parity — the long guard's read). */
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

/** Wilder ATR(14) — context read. */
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

/** Verdict timeline: one stored advisor row per closed HTF bar (live shape). */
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

/** Converged 1H EMA20 trend read (the htfTrend1h enrichment, de-biased). */
function trend1hAt(kl: Kline[], t: number): "up" | "down" {
  const ema20 = emaSeeded(kl.map((k) => k.close), 20);
  const tt = kl.map((k) => k.closeTime);
  let lo = 0, hi = tt.length - 1, best = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (tt[mid] <= t) { best = mid; lo = mid + 1; } else hi = mid - 1; }
  if (best < 1 || !Number.isFinite(ema20[best])) return "up";
  return ema20[best] > kl[best - 1].close ? "up" : "down";
}

/** BTC 1h EMA20-slope percentile class (the btcTrendAtEntry tag, clean). */
function btcSlopeClass(btc1h: Kline[], t: number): "up" | "chop" | "down" {
  const tt = btc1h.map((k) => k.closeTime);
  let lo = 0, hi = tt.length - 1, j = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (tt[mid] <= t) { j = mid; lo = mid + 1; } else hi = mid - 1; }
  const win = btc1h.slice(Math.max(0, j + 1 - 721), j + 1);
  if (win.length < 25) return "chop";
  const closes = win.map((k) => k.close);
  const k = 2 / 21;
  let emaV = closes[0];
  const slopes: number[] = [];
  for (let i = 1; i < closes.length; i++) {
    const prev = emaV;
    emaV = closes[i] * k + emaV * (1 - k);
    if (prev > 0) slopes.push((emaV - prev) / prev);
  }
  if (slopes.length < 5) return "chop";
  const sorted = [...slopes].sort((a, b) => a - b);
  const p33 = sorted[Math.floor(sorted.length * 0.33)];
  const p67 = sorted[Math.floor(sorted.length * 0.67)];
  const cur = slopes[slopes.length - 1];
  return cur > p67 ? "up" : cur < p33 ? "down" : "chop";
}

/** Entry phase within the 6h block (0–23 × 15m bars). */
const phaseOf = (t: number) => Math.floor(t / TF_MS) % 24;
const phaseLbl = (p: number) => (p <= 1 ? "fresh 0–30m" : p <= 3 ? "early 0.5–1h" : p <= 11 ? "mid 1–3h" : "late 3–6h");

async function main(): Promise<void> {
  const t0 = Date.now();
  console.log(`════════ LAYER2 BOOK TRADE JOURNAL — 10 stop-outs + 1 control, 2026-09-13/15 (variant layer2-v1) ════════`);

  // Journal windows (the seven pairs + BTC) always load; ERA mode adds the era universe.
  const k15 = new Map<string, Kline[]>(), k1h = new Map<string, Kline[]>(), k4h = new Map<string, Kline[]>();
  {
    const from15 = Date.parse("2026-09-11T00:00:00Z"), end = Date.parse("2026-09-20T00:00:00Z"); // end covers the 09-15 stops + their 400-bar post-mortem
    const from1h = Date.parse("2026-08-01T00:00:00Z"), from4h = Date.parse("2026-06-01T00:00:00Z");
    for (const p of ["XRP", "ADA", "INJ", "DOT", "PYTH", "WLD", "ZEC", "ONDO", "AVAX", "ARB", "BTC"]) {
      try { k15.set(p, toK(await getCachedKlines(p, "15m", { startMs: from15, endMs: end }))); } catch { /* */ }
      try { k1h.set(p, toK(await getCachedKlines(p, "1h", { startMs: from1h, endMs: end }))); } catch { /* */ }
      try { k4h.set(p, toK(await getCachedKlines(p, "4h", { startMs: from4h, endMs: end }))); } catch { /* */ }
    }
  }
  const ke15 = new Map<string, Kline[]>(), ke4h = new Map<string, Kline[]>(), ke1h = new Map<string, Kline[]>();
  if (process.env.ERA === "1") {
    const since15 = ERA_START - (WARMUP + 60) * TF_MS;
    for (const p of [...DATA_PAIRS, "BTC"]) {
      try { const b = toK(await getCachedKlines(p, "15m", { startMs: since15, endMs: ERA_END })); if (b.length >= WARMUP + 10) ke15.set(p, b); } catch { /* */ }
      try { const b = toK(await getCachedKlines(p, "4h", { startMs: ERA_START - (ADV_4H_BARS + 20) * H4, endMs: ERA_END })); ke4h.set(p, b); } catch { /* */ }
    }
    try { const b = toK(await getCachedKlines("BTC", "1h", { startMs: ERA_START - (ADV_1H_BARS + 40) * H1, endMs: ERA_END })); ke1h.set("BTC", b); } catch { /* */ }
    for (const p of DATA_PAIRS) {
      if (ke1h.has(p)) continue;
      try { const b = toK(await getCachedKlines(p, "1h", { startMs: ERA_START - 300 * H1, endMs: ERA_END })); if (b.length >= 100) ke1h.set(p, b); } catch { /* */ }
    }
    console.log(`ERA cohort mode: loaded ${ke15.size}×15m · ${ke4h.size}×4h · ${ke1h.size}×1h`);
  }

  // ══════════ PASS 1 — per-trade rebuild ══════════
  for (const tr of LIVE) {
    console.log(`\n${"═".repeat(100)}`);
    console.log(`${tr.control ? "CONTROL (winner) · " : `TRADE #${LIVE.filter((x) => !x.control).indexOf(tr) + 1} · `}${tr.coin} ${tr.side} · layer2-v1 · ${tr.session} session`);
    console.log(`${"═".repeat(100)}`);
    const kl = k15.get(tr.coin)!;
    const sigIdx = kl.findIndex((b) => b.closeTime === tr.signalTime);
    if (sigIdx < 0) { console.log("signal bar not found — skipping"); continue; }
    const closes = kl.map((k) => k.close);
    const eF = ema(closes, 7), eS = ema(closes, 30), atr = atr14(kl), rsi = rsi7Wilder(closes);
    const ef = eF[sigIdx], es = eS[sigIdx];
    const stretch = tr.side === "LONG" ? ((kl[sigIdx].close - ef) / ef) * 100 : ((ef - kl[sigIdx].close) / ef) * 100;
    const gap = ((es - ef) / es) * (tr.side === "LONG" ? -1 : 1); // positive = state supports the side
    const phase = phaseOf(tr.signalTime);

    console.log(`\n── A · THE MECHANIC (STATE signal — re-asserts while EMA7 ${tr.side === "LONG" ? ">" : "<"} EMA30) ──`);
    console.log(`  EMA7 ${ef.toPrecision(6)} vs EMA30 ${es.toPrecision(6)} · state gap ${pct(gap, 2)} · stretch vs EMA7 ${pct(stretch / 100)} (veto cap 1.5%)`);
    console.log(`  RSI7 ${Number.isFinite(rsi[sigIdx]) ? rsi[sigIdx].toFixed(1) : "—"} (long guard ≤ ${RSI_MAX}) · ATR14 ${atr[sigIdx].toPrecision(3)} (${tr.atrPctAtEntry.toFixed(2)}% of price) · signal-bar range ${((kl[sigIdx].high - kl[sigIdx].low) / kl[sigIdx].close * 100).toFixed(2)}%`);
    console.log(`  entry phase ${phase}/23 (${phaseLbl(phase)} into the 6h block) · entry filled at the signal close ${tr.entryPrice.toPrecision(6)} · spread ${tr.spreadPct.toFixed(3)}%`);

    console.log(`\n── B · THE GATES AT DECISION TIME (layer2's own stack, margin to veto) ──`);
    // 1. per-pair 4H EMA75
    const k4 = k4h.get(tr.coin)!;
    const e75 = emaSmaSeeded(k4.map((k) => k.close), 75);
    const t4 = k4.map((k) => k.closeTime);
    const last4 = (() => { let lo = 0, hi = t4.length - 1, b = -1; while (lo <= hi) { const m = (lo + hi) >> 1; if (t4[m] <= tr.signalTime) { b = m; lo = m + 1; } else hi = m - 1; } return b; })();
    const ev75 = e75[last4], c75 = k4[last4].close;
    const verdict75 = !Number.isFinite(ev75) ? "flat" : ev75 > c75 ? "down" : ev75 < c75 ? "up" : "flat";
    const gate75 = tr.side === "LONG" ? verdict75 === "down" : verdict75 === "up";
    console.log(`  1. per-pair 4H EMA75      : verdict "${verdict75}" → ${gate75 ? "BLOCKS " + tr.side : "allows " + tr.side} · margin ${pct((tr.side === "LONG" ? c75 - ev75 : ev75 - c75) / ev75)} from the flip edge`);
    // 2. 4H advisor pair-mode
    const st4 = lookupVt(advisorTimeline(k4, CFG_4H, ADV_4H_BARS), tr.signalTime);
    const th4 = tr.side === "LONG" ? 2 : 1;
    const reasons4 = st4 ? ((tr.side === "LONG" ? st4.longReasons : st4.shortReasons) ?? []) : [];
    const v4 = tr.side === "LONG" ? st4?.longVotes ?? 0 : st4?.shortVotes ?? 0;
    console.log(`  2. 4H advisor (pair mode) : ${tr.side} votes ${v4} vs veto ${th4} → margin ${th4 - v4}${reasons4.length ? " · " + reasons4.join(", ") : " · silent"}`);
    // 3. 1H advisor BTC-mode
    const st1 = lookupVt(advisorTimeline(k1h.get("BTC")!, CFG_1H, ADV_1H_BARS), tr.signalTime);
    const th1 = tr.side === "LONG" ? 3.5 : 2.5;
    const v1 = tr.side === "LONG" ? st1?.longVotes ?? 0 : st1?.shortVotes ?? 0;
    console.log(`  3. 1H advisor (BTC mode)  : ${tr.side} votes ${v1} vs veto ${th1} → margin ${(th1 - v1).toFixed(1)}`);
    // 4. BTC regime (shared module semantics; last CLOSED 4h bar)
    const btc4 = k4h.get("BTC")!;
    const btcC = btc4.map((k) => k.close);
    const btcE = emaSeeded(btcC, BTC_REGIME_EMA);
    const btcT = btc4.map((k) => k.closeTime);
    const bi = (() => { let lo = 0, hi = btcT.length - 1, b = -1; while (lo <= hi) { const m = (lo + hi) >> 1; if (btcT[m] <= tr.signalTime) { b = m; lo = m + 1; } else hi = m - 1; } return b; })();
    const nowE = btcE[bi], beforeE = btcE[bi - BTC_REGIME_LOOKBACK];
    const slope = (100 * (nowE - beforeE)) / beforeE;
    const reg = slope > BTC_REGIME_TH_PCT ? "up" : slope < -BTC_REGIME_TH_PCT ? "down" : "chop";
    const blocks = (tr.side === "LONG" && reg === "chop") || (tr.side === "SHORT" && reg === "up");
    console.log(`  4. BTC regime side gate   : slope ${slope.toFixed(3)}% over 18×4h → "${reg}" → ${blocks ? "BLOCKS " + tr.side + "  ⚠ LIVE BOOK ENTERED ANYWAY — gate not effective at this timestamp (integrity finding)" : "allows " + tr.side}`);
    // unread context
    const t1h = trend1hAt(k1h.get(tr.coin)!, tr.signalTime);
    const btc1h = btcSlopeClass(k1h.get("BTC")!, tr.signalTime);
    console.log(`  5. UNREAD CONTEXT: pair-1H EMA20 "${t1h}" (${tr.side === "SHORT" ? (t1h === "up" ? "AGAINST the short" : "with the short") : t1h === "down" ? "AGAINST the long" : "with the long"}) · BTC-1H slope "${btc1h}" · stored tags: regime "${tr.regime}", BTC "${tr.btcTrendAtEntry}", 1H "${tr.htfTrend1h}"`);

    console.log(`\n── C · THE WALK ──`);
    const entryIdx = kl.findIndex((b) => b.openTime >= tr.entryTime);
    const walkEnd = (() => { const j = kl.findIndex((b) => b.closeTime >= tr.exitTime); return j === -1 ? kl.length - 1 : j; })();
    let mfe = 0, mfeAt = -1, mae = 0, maeAt = -1, exitIdx = -1;
    for (let i = Math.max(0, entryIdx); i <= walkEnd && i < kl.length; i++) {
      const b = kl[i];
      const fav = tr.side === "SHORT" ? (tr.entryPrice - b.low) / tr.entryPrice / SL_PCT : (b.high - tr.entryPrice) / tr.entryPrice / SL_PCT;
      const adv = tr.side === "SHORT" ? (b.high - tr.entryPrice) / tr.entryPrice / SL_PCT : (tr.entryPrice - b.low) / tr.entryPrice / SL_PCT;
      if (fav > mfe) { mfe = fav; mfeAt = i; }
      if (adv > mae) { mae = adv; maeAt = i; }
      if (tr.side === "SHORT" ? b.high >= tr.slPrice : b.low <= tr.slPrice) { exitIdx = i; break; }
    }
    const stopped = exitIdx >= 0;
    if (!stopped) exitIdx = walkEnd;
    const bars = (i: number) => `${i - Math.max(0, entryIdx) + 1} bars (${(((i - Math.max(0, entryIdx) + 1) * 15) / 60).toFixed(1)}h)`;
    console.log(`  MFE ${r2(mfe)}R at ${mfeAt >= 0 ? bars(mfeAt) : "—"} · MAE ${r2(mae)}R at ${maeAt >= 0 ? bars(maeAt) : "—"} (MFE ${mfeAt < maeAt ? "FIRST — paid, then reversed" : mfeAt > maeAt ? "LAST — bled before paying" : "same bar"})`);
    if (stopped) {
      const sb = kl[exitIdx];
      console.log(`  stop bar ${new Date(sb.openTime).toISOString().slice(5, 16)}Z: range ${((sb.high - sb.low) / sb.close * 100).toFixed(2)}% of price, ${tr.side === "SHORT" ? "high" : "low"} ${pct((tr.side === "SHORT" ? sb.high / tr.entryPrice - 1 : 1 - sb.low / tr.entryPrice))} beyond entry`);
      const pmEnd = Math.min(kl.length, exitIdx + 1 + MAX_HOLD);
      let pmTp = false, pmAt = -1, worstAfter = 0;
      for (let i = exitIdx + 1; i < pmEnd; i++) {
        const b = kl[i];
        if (tr.side === "SHORT" ? b.low <= tr.tpPrice : b.high >= tr.tpPrice) { pmTp = true; pmAt = i; break; }
        const adv = tr.side === "SHORT" ? (b.high - tr.entryPrice) / tr.entryPrice / SL_PCT : (tr.entryPrice - b.low) / tr.entryPrice / SL_PCT;
        if (adv > worstAfter) worstAfter = adv;
      }
      console.log(`  post-mortem ${MAX_HOLD} bars after the stop: TP ${pmTp ? `reached ${bars(pmAt)} later — the stop cost +1.67R` : "never reached"} · worst excursion after stop ${r2(worstAfter)}R`);
    } else {
      console.log(`  live exit: ${tr.realizedR > 0 ? "Take Profit" : "other"} — excursion scan capped at the exit bar (walk matches the stored MFE/MAE)`);
    }
    console.log(`  stored MFE/MAE: ${r2(tr.mfeR)}R / ${r2(tr.maeR)}R · BTC over window ${pct(tr.btcMoveDuringTrade / 100)}`);
  }

  // ══════════ PASS 3 — era cohort validation (parity-gated) ══════════
  if (process.env.ERA === "1") {
    console.log(`\n${"═".repeat(100)}`);
    console.log(`ERA COHORT PASS — the journal's mistake-tags graded on the full-stack surrogate era (parity-gated)`);
    console.log(`${"═".repeat(100)}`);

    interface PC { kl: Kline[]; eF: number[]; eS: number[]; atr: number[]; rsi: number[] }
    const S = new Map<string, PC>();
    for (const [p, raw] of ke15) {
      if (p === "BTC") continue;
      const from = ERA_START - (WARMUP + 60) * TF_MS;
      const kl = raw.filter((b) => b.openTime >= from && b.closeTime <= ERA_END);
      if (kl.length < WARMUP + 10) continue;
      const closes = kl.map((k) => k.close);
      S.set(p, { kl, eF: ema(closes, 7), eS: ema(closes, 30), atr: atr14(kl), rsi: rsi7Wilder(closes) });
    }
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
    const btcKl = ke4h.get("BTC")!;
    const btcC = btcKl.map((k) => k.close);
    const btcE = emaSeeded(btcC, BTC_REGIME_EMA);
    const btcT = btcKl.map((k) => k.closeTime);
    const btcRegimeAt = (time: number): "up" | "down" | "chop" | undefined => {
      let lo = 0, hi = btcT.length - 1, best = -1;
      while (lo <= hi) { const mid = (lo + hi) >> 1; if (btcT[mid] <= time) { best = mid; lo = mid + 1; } else hi = mid - 1; }
      const i = best;
      if (i < 0 || i < BTC_REGIME_LOOKBACK) return undefined;
      const nowE = btcE[i], beforeE = btcE[i - BTC_REGIME_LOOKBACK];
      if (!Number.isFinite(nowE) || !Number.isFinite(beforeE) || beforeE <= 0) return undefined;
      const s = (100 * (nowE - beforeE)) / beforeE;
      return s > BTC_REGIME_TH_PCT ? "up" : s < -BTC_REGIME_TH_PCT ? "down" : "chop";
    };
    const vt4h = new Map<string, Vt>();
    for (const [p, kl] of ke4h) { if (p !== "BTC") vt4h.set(p, advisorTimeline(kl, CFG_4H, ADV_4H_BARS)); }
    const btc1hKl = ke1h.get("BTC");
    const vt1hBtc = btc1hKl && btc1hKl.length >= 120 ? advisorTimeline(btc1hKl, CFG_1H, ADV_1H_BARS) : undefined;

    type Side = "LONG" | "SHORT";
    interface BT { pair: string; side: Side; t: number; exitTime: number; r: number; t1h: string; btc1h: string; stretch: number; phase: number; e75Dist: number }
    const exitBracket = (kl: Kline[], start: number, entry: number, side: Side): { r: number; exitIdx: number } => {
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
    };

    const book: BT[] = [];
    for (const [p, pc] of S) {
      const { kl, eF, eS, atr, rsi } = pc;
      let busy = -1, flatFrom = -Infinity;
      for (let i = WARMUP; i < kl.length - 1; i++) {
        const t = kl[i].closeTime;
        if (t < ERA_START || t > ERA_END || !universeAt(p, t)) continue;
        const side: Side = eF[i] > eS[i] ? "LONG" : "SHORT";
        // STATE signal with the shipped caps (stretch ≤1.5%, ATR-spike
        // range>2×ATR veto — the lab's `16-28<8` is TRUE so that check is
        // live, RSI long guard) — copied line-for-line from the lab's signalAt.
        const ef = eF[i], es = eS[i];
        if (!Number.isFinite(ef) || !Number.isFinite(es)) continue;
        if (side === "LONG" && !(ef > es)) continue;
        if (side === "SHORT" && !(ef < es)) continue;
        const last = kl[i].close;
        if (ef <= 0 || last <= 0) continue;
        const stretch = side === "LONG" ? ((last - ef) / ef) * 100 : ((ef - last) / ef) * 100;
        if (stretch > STRETCH_MAX) continue;
        if (kl[i - 1] && Number.isFinite(atr[i]) && atr[i] > 0) {
          const rangePct = ((kl[i].high - kl[i].low) / kl[i].open) * 100;
          const atrPct = (atr[i] / kl[i].close) * 100;
          if (rangePct / atrPct > 2.0) continue;
        }
        if (side === "LONG" && Number.isFinite(rsi[i]) && rsi[i] > RSI_MAX) continue;
        const idx = i + 1;
        if (idx >= kl.length - 1 || idx <= busy || t < flatFrom) continue;
        // Engine gate order: EMA75 → 4H advisor → 1H advisor → regime (fail-open).
        const v75 = lookup75(p, t);
        if (v75 !== undefined && ((side === "LONG" && v75 === "down") || (side === "SHORT" && v75 === "up"))) continue;
        const st4 = lookupVt(vt4h.get(p), t);
        if (advisorVetoForMode(st4, undefined, side, side === "LONG" ? 2 : 1, "pair").status === "veto") continue;
        if (vt1hBtc) {
          const st1 = lookupVt(vt1hBtc, t);
          if (advisorVetoForMode(undefined, st1, side, side === "LONG" ? 3.5 : 2.5, "btc").status === "veto") continue;
        }
        const r = btcRegimeAt(t);
        if (r && ((side === "LONG" && r === "chop") || (side === "SHORT" && r === "up"))) continue;
        const ex = exitBracket(kl, idx, kl[idx].open, side);
        // 4H EMA75 signed distance at the signal (LONG: close−ema over ema;
        // SHORT: negated so positive always means with-side room).
        const k4p = ke4h.get(p)!;
        const e75s = emaSmaSeeded(k4p.map((k) => k.close), 75);
        const t75 = k4p.map((k) => k.closeTime);
        let d75 = NaN;
        { let lo = 0, hi = t75.length - 1, b = -1; while (lo <= hi) { const m = (lo + hi) >> 1; if (t75[m] <= t) { b = m; lo = m + 1; } else hi = m - 1; } if (b >= 0 && Number.isFinite(e75s[b])) d75 = (k4p[b].close - e75s[b]) / e75s[b]; }
        const k1p = ke1h.get(p) ?? k1h.get(p);
        book.push({ pair: p, side, t, exitTime: kl[ex.exitIdx].closeTime, r: ex.r, t1h: k1p ? trend1hAt(k1p, t) : "up", btc1h: btc1hKl ? btcSlopeClass(btc1hKl, t) : "chop", stretch, phase: phaseOf(t), e75Dist: d75 * (side === "SHORT" ? -1 : 1) });
        busy = ex.exitIdx;
        flatFrom = kl[ex.exitIdx].closeTime + COOLDOWN_MS;
      }
    }

    const net = book.reduce((a, t) => a + t.r, 0);
    const npt = net / (book.length || 1);
    const wr = (100 * book.filter((t) => t.r > 0).length) / (book.length || 1);
    const chrono = [...book].sort((a, b) => a.exitTime - b.exitTime);
    let c = 0, pk = 0, dd = 0;
    for (const t of chrono) { c += t.r; if (c > pk) pk = c; if (pk - c > dd) dd = pk - c; }
    // day-clustered null (the lab's placebo)
    const daySum = new Map<string, number>();
    {
      const strata = new Map<string, BT[]>();
      for (const t of book) { const k = `${Math.floor(t.t / 86_400_000)}|${t.side}`; const arr = strata.get(k) ?? []; arr.push(t); strata.set(k, arr); }
      for (const [, arr] of strata) {
        if (arr.length < 2) continue;
        const m0 = arr.reduce((x, v) => x + v.r, 0) / arr.length;
        for (const t of arr) { const day = new Date(t.t).toISOString().slice(0, 10); daySum.set(day, (daySum.get(day) ?? 0) + (t.r - m0)); }
      }
    }
    const ds = [...daySum.values()];
    let nullT = NaN;
    if (ds.length >= 2) { const m = ds.reduce((x, v) => x + v, 0) / ds.length; const sd = Math.sqrt(ds.reduce((x, v) => x + (v - m) ** 2, 0) / (ds.length - 1)); nullT = sd > 0 ? m / (sd / Math.sqrt(ds.length)) : NaN; }
    const parityOk = book.length === 6450 && Math.abs(npt - 0.003) <= 0.001 + 1e-9 && Math.abs(wr - 39.1) <= 0.15 && Math.abs(nullT - 0.44) <= 0.05;
    console.log(`  PARITY anchor got ${book.length}t/${npt.toFixed(3)}/WR ${wr.toFixed(1)}%/DD ${dd.toFixed(0)}R/null ${Number.isFinite(nullT) ? nullT.toFixed(2) : "—"} expected 6450t/+0.003/WR 39.1%/DD 297R/null 0.44 ${parityOk ? "✓" : "✗ — buckets below are NOT trustworthy"}`);
    if (!parityOk) return;

    const stat = (ts: BT[]) => { const n = ts.length || 1; const s = ts.reduce((a, t) => a + t.r, 0); return { n: ts.length, net: s, npt: s / n, wr: (100 * ts.filter((t) => t.r > 0).length) / n }; };
    const row = (lbl: string, ts: BT[]) => { const s = stat(ts); console.log(`  ${lbl.padEnd(34)} ${String(s.n).padStart(5)}t  ${r2(s.npt).padStart(7)}/t  net ${r2(s.net).padStart(8)}R  WR ${s.wr.toFixed(1).padStart(5)}%`); };

    console.log(`\n  TAG 1 · trade vs the PAIR's own 1H EMA20 trend (five of six stops were counter-1h)`);
    row(`SHORT AGAINST 1h trend (up)`, book.filter((t) => t.side === "SHORT" && t.t1h === "up"));
    row(`SHORT with 1h trend (down)`, book.filter((t) => t.side === "SHORT" && t.t1h === "down"));
    row(`LONG AGAINST 1h trend (down)`, book.filter((t) => t.side === "LONG" && t.t1h === "down"));
    row(`LONG with 1h trend (up)`, book.filter((t) => t.side === "LONG" && t.t1h === "up"));

    console.log(`\n  TAG 2 · trade vs BTC's own 1H EMA20-slope class`);
    row(`SHORT · BTC slope up`, book.filter((t) => t.side === "SHORT" && t.btc1h === "up"));
    row(`SHORT · BTC slope chop/down`, book.filter((t) => t.side === "SHORT" && t.btc1h !== "up"));
    row(`LONG · BTC slope down`, book.filter((t) => t.side === "LONG" && t.btc1h === "down"));
    row(`LONG · BTC slope chop/up`, book.filter((t) => t.side === "LONG" && t.btc1h !== "down"));

    console.log(`\n  TAG 3 · EMA-stretch at entry (the 1.5% cap admits 0–1.5%)`);
    row(`SHORT stretch 0–0.5%`, book.filter((t) => t.side === "SHORT" && t.stretch <= 0.5));
    row(`SHORT stretch 0.5–1.0%`, book.filter((t) => t.side === "SHORT" && t.stretch > 0.5 && t.stretch <= 1.0));
    row(`SHORT stretch 1.0–1.5%`, book.filter((t) => t.side === "SHORT" && t.stretch > 1.0));
    row(`LONG stretch 0–0.5%`, book.filter((t) => t.side === "LONG" && t.stretch <= 0.5));
    row(`LONG stretch 1.0–1.5%`, book.filter((t) => t.side === "LONG" && t.stretch > 1.0));

    console.log(`\n  TAG 4 · 4H EMA75 signed distance (positive = with-side room)`);
    row(`SHORT deep below EMA75 (<−4%)`, book.filter((t) => t.side === "SHORT" && Number.isFinite(t.e75Dist) && t.e75Dist < -0.04));
    row(`SHORT near EMA75 (>−2%)`, book.filter((t) => t.side === "SHORT" && Number.isFinite(t.e75Dist) && t.e75Dist > -0.02));
    row(`LONG deep above EMA75 (>+4%)`, book.filter((t) => t.side === "LONG" && Number.isFinite(t.e75Dist) && t.e75Dist > 0.04));
    row(`LONG near EMA75 (<+2%)`, book.filter((t) => t.side === "LONG" && Number.isFinite(t.e75Dist) && t.e75Dist < 0.02));

    console.log(`\n  TAG 5 · entry phase in the 6h block (the 09-14 cluster: DOT+PYTH phase 17, ZEC 18)`);
    row(`fresh 0–30m (phase 0–1)`, book.filter((t) => t.phase <= 1));
    row(`early 0.5–1h (phase 2–3)`, book.filter((t) => t.phase > 1 && t.phase <= 3));
    row(`mid 1–3h (phase 4–11)`, book.filter((t) => t.phase > 3 && t.phase <= 11));
    row(`late 3–6h (phase 12–23)`, book.filter((t) => t.phase > 11));

    console.log(`\n  TAG 6 · CORRELATION CLUSTERS — entries within 60 min of the previous book-wide entry`);
    const sorted = [...book].sort((a, b) => a.t - b.t);
    const clusteredSet = new Set<BT>();
    let prevT = -Infinity;
    for (const t of sorted) {
      if (t.t - prevT <= 60 * 60_000) clusteredSet.add(t);
      prevT = t.t;
    }
    row(`entries ≤60m after a prior entry`, [...clusteredSet]);
    row(`entries >60m from any prior`, book.filter((t) => !clusteredSet.has(t)));
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
