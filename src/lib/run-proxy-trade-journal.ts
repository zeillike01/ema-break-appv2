/**
 * PROXY BOOK TRADE JOURNAL — the live book's two stop-outs, post-mortemed
 * like a professional desk journal. (2026-09-14)
 *
 * THE TRADES (from paperTrading:getAllTradesRaw, book="proxy", the book's
 * entire live record — 2 trades, both full stops, −1.034R / −$1.68 each):
 *
 *   #1 JASMY SHORT  proxy-v5-btcregime
 *      signal bar 15m closing 2026-09-14 06:45:00Z · entered 06:48:43Z @ 0.003856
 *      SL 0.00391384 (+1.5%) · TP 0.00374032 (−3%) · stopped 15:30:00Z (35 bars)
 *      MFE +1.14R · MAE 1.56R · session asia · 1h fee+funding
 *   #2 WLD SHORT  proxy-v5-btcregime
 *      signal bar 15m closing 2026-09-14 07:30:00Z · entered 07:33:43Z @ 0.383
 *      SL 0.388745 (+1.5%) · TP 0.37151 (−3%) · stopped 17:30:00Z (40 bars)
 *      MFE +0.71R · MAE 1.50R · session london
 *
 * METHOD — three passes, all computed from the kline cache (closed bars only):
 *   PASS 1  per-trade rebuild: every shipped gate re-measured AT the signal
 *           bar with its MARGIN (how close the trade was to being vetoed),
 *           execution quality (fill vs signal close, spread vs stop), and the
 *           full bar walk (excursion order, post-mortem 150 bars forward).
 *   PASS 2  mistake classification per trade — each mistake tagged with the
 *           era cohort evidence below (or marked unproven).
 *   PASS 3  (ERA=1) the mistake-tags are replayed over the shipped era
 *           (2026-03-01 → 2026-09-12, the audited rails) so every journal
 *           lesson is graded against ~1,000 trades, not n=2. PARITY GATE:
 *           the replay must reproduce 1,022t / +0.140 exactly before any
 *           bucket is read.
 *
 * ── RESULT (journal 2026-09-14 + era cohort pass, parity ✓ 1022t/0.140) ──
 *   Journal facts (both trades): single-bar stop flushes (stop-bar range
 *   1.10–1.58% of price, high 2.25–2.33% above entry — not slow bleeds);
 *   MFE FIRST then reverse (+1.14R@1.75h / +0.71R@5.5h, both died at 8.5–9.75h);
 *   BTC rallied +1.24% / +1.75% AGAINST the shorts for the whole window; both
 *   entered deep-stretch below the pair's 4H EMA75 (−7.1% / −4.8%); both
 *   passed the BTC 4H advisor with margin 0 (1 vote vs veto 1 — one whisper
 *   from a veto); post-stop 150-bar follow-up: TP never reached (−2R
 *   left on the table was not a stop-timing miss, the move never came).
 *   Execution was CLEAN (fills at/through signal close in the trader's
 *   favour; JASMY spread 0.078% = 5% of the stop).
 *   Era cohort grading of the naive tags (n > 2 evidence, parity-gated):
 *     TAG 1 short vs pair-1h trend: AGAINST-trend shorts are the BETTER
 *       cohort (+0.28/t, +80.6R, 284t vs +0.19/t with-trend) → NOT a mistake.
 *       The naive journal would have deleted +80R.
 *     TAG 2 short vs BTC-1h slope: flat (+0.24 vs +0.26) → NOT a mistake.
 *     TAG 3 combined contested: weaker (+0.18 vs +0.27) but profitable →
 *       no veto lives here.
 *     TAG 4 4H-EMA75 stretch (REAL): monotonic degradation — SHORT near
 *       EMA75 (> −2%) +0.45/t WR 53.3% · mid (−2…−4%) +0.19/t · deep
 *       (< −4%) +0.14/t. Both stop-outs entered in the weakest cell.
 *       Cohort still positive → stretch-veto NOT shippable (deletes +22R);
 *       the recorded lesson: deep-stretch shorts are the book's worst
 *       population — exactly where the MACD sweep found 15/26/11 helped.
 *     TAG 5 MFE give-back: 174/1,022 trades reached +1R then died at −1.03R
 *       (≈195R era give-back; the two live stops are exactly this shape) —
 *       but 604 trades reach 1R and the winner tail beyond 1R is +805R, so a
 *       naive 1R-lock is incoherent. A trail/lock study is a real next lab,
 *       pre-registered, not a journal footnote.
 * Usage:  bun run src/lib/run-proxy-trade-journal.ts          (journal only)
 *         ERA=1 bun run src/lib/run-proxy-trade-journal.ts    (+ cohort pass)
 */
import type { Kline } from "./types";
import { getCachedKlines } from "./kline-cache";
import { advisorVetoForMode, evaluateAdvisor, type StoredAdvisorMetrics } from "./htf-advisor";
import { btcRegimeFromKlines, btcRegimeBlocks, BTC_REGIME_MIN_BARS } from "./btc-regime";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import { emaSeeded, PROXY_WARMUP_BARS } from "./proxy-signal";
import { COSTS, BARS_PER_8H } from "./costs";

// ── the two live trades, verbatim from the DB record (paperTrading) ──
interface LiveTrade {
  id: string; coin: string; side: "LONG" | "SHORT";
  signalTime: number; entryTime: number; entryPrice: number;
  slPrice: number; tpPrice: number; exitTime: number; exitPrice: number;
  mfeR: number; maeR: number; realizedR: number;
  // stored enrichment (live-fetch values, seed-biased EMAs — flagged where relevant)
  htfTrend1h: string; btcTrendAtEntry: string; regime: string; session: string;
  spreadPct: number; distToSwingSr: number; atrPctAtEntry: number; volAtExit: number;
  btcMoveDuringTrade: number; oiAtEntry: number; fundingRate: number;
}
const TRADES: LiveTrade[] = [
  {
    id: "k970xccwtntqqgd3jqgjpgj1ad8ec6a2", coin: "JASMY", side: "SHORT",
    signalTime: 1789368300000, entryTime: 1789368523021, entryPrice: 0.003856,
    slPrice: 0.00391384, tpPrice: 0.00374032, exitTime: 1789399800000, exitPrice: 0.00391579692,
    mfeR: 1.1411, maeR: 1.556, realizedR: -1.0338333333333298,
    htfTrend1h: "up", btcTrendAtEntry: "up", regime: "trend-down", session: "asia",
    spreadPct: 0.07781091946570869, distToSwingSr: 1.8154, atrPctAtEntry: 0.4663212435233161,
    volAtExit: 0.7014, btcMoveDuringTrade: 1.1457, oiAtEntry: 147149580, fundingRate: 0.0001,
  },
  {
    id: "k97a6d09yyxtv34zt666gq47n58edpdy", coin: "WLD", side: "SHORT",
    signalTime: 1789371000000, entryTime: 1789371223015, entryPrice: 0.383,
    slPrice: 0.38874499999999995, tpPrice: 0.37151, exitTime: 1789407000000, exitPrice: 0.38893937249999994,
    mfeR: 0.7137, maeR: 1.497, realizedR: -1.033833333333331,
    htfTrend1h: "up", btcTrendAtEntry: "up", regime: "trend-down", session: "london",
    spreadPct: 0.02610625244745829, distToSwingSr: 2.1149, atrPctAtEntry: 0.4976886370414555,
    volAtExit: 0.7677, btcMoveDuringTrade: 1.5684, oiAtEntry: 81526560, fundingRate: -0.000006,
  },
];

// ── shipped proxy rails (proxy-v5-btcregime, era constants) ──
const SL_PCT = 0.015, MAX_HOLD = 150, WARMUP = PROXY_WARMUP_BARS, ADV_WINDOW = 400;
const COOLDOWN_MS = 60 * 60_000;
const TAKER_ENTRY_R = (COSTS.takerFeePct + COSTS.entrySlipPct) / 100 / SL_PCT;
const TARGET_COST_R = COSTS.makerFeePct / 100 / SL_PCT;
const STOP_COST_R = (COSTS.takerFeePct + COSTS.exitSlipPct) / 100 / SL_PCT;
const FUNDING_PER_BAR_R = (COSTS.fundingPctPer8h / 100 / SL_PCT) / BARS_PER_8H;
const ERA = process.env.ERA === "1";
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
const pct = (v: number, d = 2) => `${v >= 0 ? "+" : "−"}${Math.abs(v * 100).toFixed(d)}%`;
const r2 = (v: number) => `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(2)}`;

// Wilder ATR(14) + SMA20 ref — the tight-ATR gate's exact lab-parity maths.
function atrSeries(kl: Kline[]): { atr: number[]; sma: number[] } {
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
  const sma = new Array<number>(kl.length).fill(NaN);
  for (let i = 19; i < kl.length; i++) {
    let acc = 0, ok = true;
    for (let j = i - 19; j <= i; j++) { const v = atr[j]; if (!Number.isFinite(v)) { ok = false; break; } acc += v; }
    if (ok) sma[i] = acc / 20;
  }
  return { atr, sma };
}

/** Enrichment-equivalent 1H trend tag on clean (converged) EMAs: EMA20(1h)
 * above the previous 1h close → up, below → down. (The LIVE enrichment read
 * a 60-bar fetch — its EMAs carry seed bias; this is the converged read.) */
function trend1hAt(kl: Kline[], t: number): "up" | "down" {
  const ema = emaSeeded(kl.map((k) => k.close), 20);
  const tt = kl.map((k) => k.closeTime);
  let lo = 0, hi = tt.length - 1, best = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (tt[mid] <= t) { best = mid; lo = mid + 1; } else hi = mid - 1; }
  if (best < 1 || !Number.isFinite(ema[best])) return "up";
  return ema[best] > kl[best - 1].close ? "up" : "down";
}

/** BTC 1h EMA20-slope percentile classification — the live
 * btcTrendAtEntry enrichment, recomputed on clean history (720-bar slope
 * window, p33/p67 ranks, current slope classified). */
function btcSlopeClass(btc1h: Kline[], t: number): "up" | "chop" | "down" {
  const tt = btc1h.map((k) => k.closeTime);
  let lo = 0, hi = tt.length - 1, j = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (tt[mid] <= t) { j = mid; lo = mid + 1; } else hi = mid - 1; }
  const win = btc1h.slice(Math.max(0, j + 1 - 721), j + 1);
  if (win.length < 25) return "chop";
  const closes = win.map((k) => k.close);
  const k = 2 / 21;
  let ema = closes[0];
  const slopes: number[] = [];
  for (let i = 1; i < closes.length; i++) {
    const prev = ema;
    ema = closes[i] * k + ema * (1 - k);
    if (prev > 0) slopes.push((ema - prev) / prev);
  }
  if (slopes.length < 5) return "chop";
  const sorted = [...slopes].sort((a, b) => a - b);
  const p33 = sorted[Math.floor(sorted.length * 0.33)];
  const p67 = sorted[Math.floor(sorted.length * 0.67)];
  const cur = slopes[slopes.length - 1];
  return cur > p67 ? "up" : cur < p33 ? "down" : "chop";
}

/** 4H EMA50 24h-slope regime — the live `regime` enrichment, converged. */
function regime4hAt(kl: Kline[], t: number): string {
  const closes = kl.map((k) => k.close);
  const k = 2 / 51;
  let ema = closes[0];
  const emas: number[] = [ema];
  for (let i = 1; i < closes.length; i++) { ema = closes[i] * k + ema * (1 - k); emas.push(ema); }
  const tt = kl.map((x) => x.closeTime);
  let lo = 0, hi = tt.length - 1, j = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (tt[mid] <= t) { j = mid; lo = mid + 1; } else hi = mid - 1; }
  if (j < 6) return "unknown";
  const now = emas[j], ago = emas[j - 6];
  const slope = ((now - ago) / ago) * 100;
  return slope > 0.3 ? "trend-up" : slope < -0.3 ? "trend-down" : "chop";
}

async function main(): Promise<void> {
  console.log(`════════ PROXY BOOK TRADE JOURNAL — 2 stop-outs, 2026-09-14 (variant proxy-v5-btcregime) ════════`);

  // ── load klines. The JOURNAL windows (JASMY/WLD/BTC, tight) always load —
  // the two stop-outs post-date the era. ERA mode additionally loads the full
  // era universe (ke15/ke1h/ke4h) exactly like the audited labs. ──
  const k15 = new Map<string, Kline[]>(), k1h = new Map<string, Kline[]>(), k4h = new Map<string, Kline[]>();
  const ke15 = new Map<string, Kline[]>(), ke1h = new Map<string, Kline[]>(), ke4h = new Map<string, Kline[]>();
  {
    const from15 = Date.parse("2026-09-11T00:00:00Z"), end = Date.parse("2026-09-14T20:00:00Z");
    const from1h = Date.parse("2026-09-01T00:00:00Z"), from4h = Date.parse("2026-08-20T00:00:00Z");
    for (const p of ["JASMY", "WLD", "BTC"]) {
      k15.set(p, toK(await getCachedKlines(p, "15m", { startMs: from15, endMs: end })));
      k1h.set(p, toK(await getCachedKlines(p, "1h", { startMs: from1h, endMs: end })));
      k4h.set(p, toK(await getCachedKlines(p, "4h", { startMs: from4h, endMs: end })));
    }
  }
  if (ERA) {
    const since15 = ERA_START - (WARMUP + 60) * TF_MS;
    const since1h = ERA_START - (ADV_WINDOW + 60) * H1;
    const since4h = ERA_START - 300 * H4;
    for (const p of [...DATA_PAIRS, "BTC"]) {
      try { const b = toK(await getCachedKlines(p, "15m", { startMs: since15, endMs: ERA_END })); if (b.length >= WARMUP + 10) ke15.set(p, b); } catch { /* */ }
      try { const b = toK(await getCachedKlines(p, "1h", { startMs: since1h, endMs: ERA_END })); if (b.length >= 200) ke1h.set(p, b); } catch { /* */ }
      try { const b = toK(await getCachedKlines(p, "4h", { startMs: since4h, endMs: ERA_END })); if (b.length >= 100) ke4h.set(p, b); } catch { /* */ }
    }
    console.log(`ERA cohort mode: loaded ${ke15.size}×15m · ${ke1h.size}×1h · ${ke4h.size}×4h`);
  }

  const advisorStates = (kl: Kline[], cfg: Parameters<typeof evaluateAdvisor>[1]): Map<number, StoredAdvisorMetrics> => {
    const m = new Map<number, StoredAdvisorMetrics>();
    for (let i = 0; i < kl.length; i++) {
      const st = evaluateAdvisor(kl.slice(Math.max(0, i - ADV_WINDOW + 1), i + 1), cfg);
      if (st) m.set(st.barTime, { longStatus: st.long.status, longVotes: st.long.votes, longReasons: st.long.reasons, shortStatus: st.short.status, shortVotes: st.short.votes, shortReasons: st.short.reasons });
    }
    return m;
  };

  // ══════════ PASS 1 — per-trade rebuild ══════════
  for (const tr of TRADES) {
    console.log(`\n${"═".repeat(100)}`);
    console.log(`TRADE #${TRADES.indexOf(tr) + 1} · ${tr.coin} ${tr.side} · variant proxy-v5-btcregime · ${tr.session} session`);
    console.log(`${"═".repeat(100)}`);
    const kl = k15.get(tr.coin)!;
    const sigIdx = kl.findIndex((b) => b.closeTime === tr.signalTime);
    if (sigIdx < 0) { console.log("signal bar not found in cache — aborting this trade"); continue; }
    const sigBar = kl[sigIdx];
    const closes = kl.map((k) => k.close);

    // A. the mechanic — MACD 12/26/10 (proxy-signal defaults, the engine's
    // trigger that day before the 15/26/11 config flip shipped later on 09-14)
    const hist = ((): number[] => {
      const f = emaSeeded(closes, 12), s = emaSeeded(closes, 26);
      const line = f.map((v, i) => v - s[i]);
      const sig = emaSeeded(line.map((v) => (Number.isFinite(v) ? v : 0)), 10);
      return line.map((v, i) => v - sig[i]);
    })();
    const e7 = emaSeeded(closes, 7), e30 = emaSeeded(closes, 30);
    const hPrev = hist[sigIdx - 1], hCur = hist[sigIdx];
    const flipMag = Math.abs(hCur) / (Math.abs(hPrev) || 1e-12);
    const emaGap = (e30[sigIdx] - e7[sigIdx]) / e30[sigIdx]; // short-bias gap (positive = price below EMA30)
    console.log(`\n── A · THE MECHANIC (signal bar ${new Date(sigBar.openTime).toISOString().slice(5, 16)} → ${new Date(tr.signalTime).toISOString().slice(11, 16)}Z) ──`);
    console.log(`  MACD hist flip ${hPrev.toFixed(6)} → ${hCur.toFixed(6)} (flip strength ${flipMag.toFixed(2)}×) · EMA7 ${e7[sigIdx].toFixed(6)} vs EMA30 ${e30[sigIdx].toFixed(6)} (gap ${pct(emaGap)})`);
    console.log(`  signal close ${sigBar.close.toFixed(6)} · bar range ${((sigBar.high - sigBar.low) / sigBar.close * 100).toFixed(2)}% of price · entry filled ${tr.entryPrice.toFixed(6)} (Δ vs close ${pct((tr.entryPrice - sigBar.close) / sigBar.close, 3)})`);

    // B. every shipped gate, re-measured with its margin
    console.log(`\n── B · THE GATES AT DECISION TIME (all shipped rules, margin to veto) ──`);
    // B1 4H EMA75 (pair side)
    const k4 = k4h.get(tr.coin)!;
    const e75 = emaSeeded(k4.map((k) => k.close), 75);
    const t4 = k4.map((k) => k.closeTime);
    const last4 = (() => { let lo = 0, hi = t4.length - 1, b = -1; while (lo <= hi) { const m = (lo + hi) >> 1; if (t4[m] <= tr.signalTime) { b = m; lo = m + 1; } else hi = m - 1; } return b; })();
    const ema75v = e75[last4], close4 = k4[last4].close;
    console.log(`  1. 4H EMA75 regime gate   : 4H close ${close4.toPrecision(6)} ${close4 < ema75v ? "BELOW" : "above"} EMA75 ${ema75v.toPrecision(6)} → margin ${pct((close4 - ema75v) / ema75v)} (short allowed below; PASS)`);
    // B2 tight-ATR
    const { atr, sma } = atrSeries(kl);
    console.log(`  2. tight-ATR gate         : ATR14 ${atr[sigIdx].toFixed(6)} vs SMA20(ATR) ${sma[sigIdx].toFixed(6)} → ATR ${(atr[sigIdx] / sma[sigIdx] * 100).toFixed(1)}% of ref (must be <100%; margin ${pct(atr[sigIdx] / sma[sigIdx] - 1)})`);
    // B3 BTC regime side gate
    const btc4 = k4h.get("BTC")!;
    const btcPrefix = btc4.filter((b) => b.closeTime <= tr.signalTime);
    const reg = btcRegimeFromKlines(btcPrefix);
    console.log(`  3. BTC regime side gate   : slope ${(reg!.slopePct).toFixed(3)}% over 18×4h → "${reg!.regime}" (short blocked only in "up"; ${(reg!.slopePct + 0.5).toFixed(2)}pp ${reg!.slopePct < -0.5 ? "beyond" : "inside"} the −0.5% dead-band edge)`);
    // B4 advisors (pair 4H + BTC 4H at th 2/1, BTC 1H at th 2.5)
    const base4hPair = advisorStates(k4h.get(tr.coin)!, CFG_4H);
    const base4hBtc = advisorStates(btc4, CFG_4H);
    const base1hBtc = advisorStates(k1h.get("BTC")!, CFG_1H);
    const lookup = <T,>(m: Map<number, T>) => {
      const keys = [...m.keys()].sort((a, b) => a - b);
      return (t: number): T | undefined => { let lo = 0, hi = keys.length - 1, b = -1; while (lo <= hi) { const mid = (lo + hi) >> 1; if (keys[mid] <= t) { b = mid; lo = mid + 1; } else hi = mid - 1; } return b >= 0 ? m.get(keys[b]) : undefined; };
    };
    const v4p = lookup(base4hPair)(tr.signalTime), v4b = lookup(base4hBtc)(tr.signalTime), v1b = lookup(base1hBtc)(tr.signalTime);
    const th4 = tr.side === "LONG" ? 2 : 1, th1 = tr.side === "LONG" ? 3.5 : 2.5;
    console.log(`  4. 4H advisor (pair)      : short votes ${v4p?.shortVotes ?? "?"} vs veto ${th4} (${v4p?.shortReasons?.length ? v4p.shortReasons.join(", ") : "no reasons"}) → margin ${th4 - (v4p?.shortVotes ?? 0)}`);
    console.log(`  5. 4H advisor (BTC)       : short votes ${v4b?.shortVotes ?? "?"} vs veto ${th4} → margin ${th4 - (v4b?.shortVotes ?? 0)}`);
    console.log(`  6. 1H advisor (BTC)       : short votes ${v1b?.shortVotes ?? "?"} vs veto ${th1} → margin ${(th1 - (v1b?.shortVotes ?? 0)).toFixed(1)}`);
    // B5 the tags the book recorded but no gate reads
    const t1h = trend1hAt(k1h.get(tr.coin)!, tr.signalTime);
    const btc1hClass = btcSlopeClass(k1h.get("BTC")!, tr.signalTime);
    const reg4 = regime4hAt(k4, tr.signalTime);
    console.log(`  7. UNREAD CONTEXT (no gate consumes these):`);
    console.log(`     · pair 1H EMA20 trend  : "${t1h}" → ${tr.side === "SHORT" ? (t1h === "up" ? "AGAINST the short" : "with the short") : t1h === "down" ? "AGAINST the long" : "with the long"}`);
    console.log(`     · BTC 1H EMA20 slope   : "${btc1hClass}" → ${tr.side === "SHORT" ? (btc1hClass === "up" ? "AGAINST the short" : "with the short") : btc1hClass === "down" ? "AGAINST the long" : "with the long"} (stored tag was "${tr.btcTrendAtEntry}")`);
    console.log(`     · pair 4H EMA50 regime : "${reg4}" (stored tag "${tr.regime}") · spread at entry ${tr.spreadPct.toFixed(3)}% = ${(tr.spreadPct / 1.5).toFixed(2)}× the whole 1.5% stop`);

    // C. the walk — what actually happened
    console.log(`\n── C · THE WALK (entry bar → stop bar → post-mortem) ──`);
    const entryIdx = kl.findIndex((b) => b.openTime >= tr.entryTime);
    const stop = tr.slPrice;
    let mfe = 0, mfeAt = -1, mae = 0, maeAt = -1, exitIdx = -1;
    for (let i = entryIdx; i < kl.length; i++) {
      const b = kl[i];
      const fav = tr.side === "SHORT" ? (tr.entryPrice - b.low) / tr.entryPrice / SL_PCT : (b.high - tr.entryPrice) / tr.entryPrice / SL_PCT;
      const adv = tr.side === "SHORT" ? (b.high - tr.entryPrice) / tr.entryPrice / SL_PCT : (tr.entryPrice - b.low) / tr.entryPrice / SL_PCT;
      if (fav > mfe) { mfe = fav; mfeAt = i; }
      if (adv > mae) { mae = adv; maeAt = i; }
      if (tr.side === "SHORT" ? b.high >= tr.slPrice : b.low <= tr.slPrice) { exitIdx = i; break; }
    }
    const barsTo = (i: number) => (i < 0 ? "—" : `${i - entryIdx + 1} bars (${((i - entryIdx + 1) * 15) / 60}h)`);
    console.log(`  MFE ${r2(mfe)}R at bar ${mfeAt - entryIdx + 1} ${barsTo(mfeAt)} · MAE ${r2(mae)}R at bar ${maeAt - entryIdx + 1} ${barsTo(maeAt)} (excursion order: MFE ${mfeAt < maeAt ? "FIRST" : mfeAt > maeAt ? "LAST" : "same bar"} — ${mfeAt < maeAt ? "the trade paid, then reversed" : mfeAt > maeAt ? "bled before paying" : "?"})`);
    const stopBar = kl[exitIdx];
    console.log(`  stop bar ${new Date(stopBar.openTime).toISOString().slice(5, 16)}Z: range ${((stopBar.high - stopBar.low) / stopBar.close * 100).toFixed(2)}% of price (${(stopBar.high - stopBar.low).toFixed(6)}), high ${(stopBar.high / tr.entryPrice * 100 - 100).toFixed(2)}% above entry — a single-bar flush through the stop, not a slow bleed`);
    // post-mortem: 150 bars forward — did the original thesis pay after the stop?
    const pmEnd = Math.min(kl.length, exitIdx + 1 + MAX_HOLD);
    let pmTp = false, pmTpAt = -1, worstAfter = 0;
    for (let i = exitIdx + 1; i < pmEnd; i++) {
      const b = kl[i];
      if (tr.side === "SHORT" ? b.low <= tr.tpPrice : b.high >= tr.tpPrice) { pmTp = true; pmTpAt = i; break; }
      const adv = tr.side === "SHORT" ? (b.high - tr.entryPrice) / tr.entryPrice / SL_PCT : (tr.entryPrice - b.low) / tr.entryPrice / SL_PCT;
      if (adv > worstAfter) worstAfter = adv;
    }
    console.log(`  post-mortem ${MAX_HOLD} bars after the stop: TP ${pmTp ? `HIT at bar ${pmTpAt - exitIdx} (+2R left on the table — the stop was ${((pmTpAt - exitIdx) * 15) / 60}h early)` : "never reached"} · worst excursion after stop ${r2(worstAfter)}R`);
    // BTC during trade
    const btc1 = k1h.get("BTC")!;
    const btcMove = (() => {
      const from = btc1.findIndex((b) => b.closeTime >= tr.entryTime);
      const to = btc1.findIndex((b) => b.closeTime >= tr.exitTime);
      if (from < 0 || to < 0) return NaN;
      return (btc1[to].close - btc1[from - 1 < 0 ? 0 : from - 1].close) / btc1[from - 1 < 0 ? 0 : from - 1].close;
    })();
    console.log(`  BTC over the trade window: ${pct(btcMove)} (stored tag ${pct(tr.btcMoveDuringTrade / 100)}) — ${btcMove > 0 ? "macro momentum ran AGAINST the short the whole way" : "macro moved with the short"}`);
  }

  // ══════════ PASS 2/3 — era cohort validation of the journal's mistake-tags ══════════
  if (ERA) {
    console.log(`\n${"═".repeat(100)}`);
    console.log(`ERA COHORT PASS — the journal's mistake-tags graded on the shipped era (parity-gated)`);
    console.log(`${"═".repeat(100)}`);

    // advisor states + regime lookups, exactly the audited lab shape
    const base4h = new Map<string, Map<number, StoredAdvisorMetrics>>();
    for (const [p, kl] of ke4h) base4h.set(p, advisorStates(kl, CFG_4H));
    const btc1hKl = ke1h.get("BTC")!;
    const base1hBtc = advisorStates(btc1hKl, CFG_1H);
    const mkLookup = <T,>(m: Map<number, T>) => {
      const keys = [...m.keys()].sort((a, b) => a - b);
      return (t: number): T | undefined => { let lo = 0, hi = keys.length - 1, b = -1; while (lo <= hi) { const mid = (lo + hi) >> 1; if (keys[mid] <= t) { b = mid; lo = mid + 1; } else hi = mid - 1; } return b >= 0 ? m.get(keys[b]) : undefined; };
    };
    const armed4hAt = new Map<string, (t: number) => StoredAdvisorMetrics | undefined>();
    for (const [p, m] of base4h) armed4hAt.set(p, mkLookup(m));
    const armed4hBtcAt = armed4hAt.get("BTC")!;
    const base1hBtcAt = mkLookup(base1hBtc);

    const ema75 = new Map<string, { t: number[]; close: number[]; ema: number[] }>();
    for (const [p, kl] of ke4h) {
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

    // BTC regime per 4h bar via the SHARED module. The module reads the last
    // CLOSED bar as length−2 (live passes the forming bar last), so each
    // cached bar i is fed with one extra bar appended (slice 0..i+2) to make
    // bar i the "forming" one — that reproduces the audited lab's read of the
    // full-series EMA at the last bar with closeTime ≤ t, byte for byte.
    const btcKl = ke4h.get("BTC")!;
    const btcRegimeAt = (() => {
      const m = new Map<number, ReturnType<typeof btcRegimeFromKlines>>();
      for (let i = BTC_REGIME_MIN_BARS - 2; i < btcKl.length; i++) m.set(btcKl[i].closeTime, btcRegimeFromKlines(btcKl.slice(0, i + 2)));
      const keys = [...m.keys()].sort((a, b) => a - b);
      return (t: number) => { let lo = 0, hi = keys.length - 1, b = -1; while (lo <= hi) { const mid = (lo + hi) >> 1; if (keys[mid] <= t) { b = mid; lo = mid + 1; } else hi = mid - 1; } return b >= 0 ? m.get(keys[b]) : undefined; };
    })();

    interface BT { pair: string; side: Side; t: number; exitTime: number; r: number; t1h: string; btc1h: string; ema75Dist: number; mfeR: number }
    type Side = "LONG" | "SHORT";
    const exitFor = (kl: Kline[], start: number, entry: number, side: Side) => {
      const isLong = side === "LONG";
      const slDist = entry * SL_PCT;
      const stop = isLong ? entry - slDist : entry + slDist;
      const tp = isLong ? entry + 2.0 * slDist : entry - 2.0 * slDist;
      let mfe = 0;
      for (let i = start; i < Math.min(kl.length, start + MAX_HOLD); i++) {
        const b = kl[i];
        const fav = (isLong ? b.high - entry : entry - b.low) / entry / SL_PCT;
        if (fav > mfe) mfe = fav;
        const fund = (i - start + 1) * FUNDING_PER_BAR_R;
        if (isLong ? b.low <= stop : b.high >= stop) return { r: -1 - (TAKER_ENTRY_R + STOP_COST_R + fund), exitIdx: i, mfeR: mfe };
        if (isLong ? b.high >= tp : b.low <= tp) return { r: 2 - (TAKER_ENTRY_R + TARGET_COST_R + fund), exitIdx: i, mfeR: mfe };
      }
      const j = Math.min(kl.length, start + MAX_HOLD) - 1;
      const runR = ((isLong ? kl[j].close - entry : entry - kl[j].close) / entry) / SL_PCT;
      return { r: runR - (TAKER_ENTRY_R + STOP_COST_R + (j - start + 1) * FUNDING_PER_BAR_R), exitIdx: j, mfeR: mfe };
    };

    const S = new Map<string, { kl: Kline[]; hist: number[]; emaF: number[]; emaS: number[]; atr: number[]; atrSma: number[] }>();
    for (const p of DATA_PAIRS) {
      const raw = ke15.get(p); if (!raw) continue;
      const from = ERA_START - (WARMUP + 60) * TF_MS;
      const kl = raw.filter((b) => b.openTime >= from && b.closeTime <= ERA_END);
      if (kl.length < WARMUP + 10) continue;
      const closes = kl.map((k) => k.close);
      const { atr, sma } = atrSeries(kl);
      const fA = emaSeeded(closes, 15), sA = emaSeeded(closes, 26);
      const line = fA.map((v, i) => v - sA[i]);
      const sig = emaSeeded(line.map((v) => (Number.isFinite(v) ? v : 0)), 11);
      S.set(p, { kl, hist: line.map((v, i) => v - sig[i]), emaF: emaSeeded(closes, 7), emaS: emaSeeded(closes, 30), atr, atrSma: sma });
    }

    const book: BT[] = [];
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
        const reg = btcRegimeAt(t);
        if (!reg || btcRegimeBlocks(reg.regime, side)) continue;
        const th4 = side === "LONG" ? 2 : 1;
        if (advisorVetoForMode(armed4hAt.get(p)?.(t), armed4hBtcAt(t), side, th4, "both").status === "veto") continue;
        const th1 = side === "LONG" ? 3.5 : 2.5;
        if (advisorVetoForMode(undefined, base1hBtcAt(t), side, th1, "btc").status === "veto") continue;
        const idx = i + 1;
        if (idx >= kl.length - 1 || idx <= busy || t < flatFrom) continue;
        const ex = exitFor(kl, idx, kl[idx].open, side);
        const e75 = ema75.get(p);
        let d75 = NaN;
        if (e75) { let lo = 0, hi = e75.t.length - 1, b = -1; while (lo <= hi) { const m = (lo + hi) >> 1; if (e75.t[m] <= t) { b = m; lo = m + 1; } else hi = m - 1; } if (b >= 0 && Number.isFinite(e75.ema[b])) d75 = (e75.close[b] - e75.ema[b]) / e75.ema[b]; }
        book.push({ pair: p, side, t, exitTime: kl[ex.exitIdx].closeTime, r: ex.r, t1h: ke1h.get(p) ? trend1hAt(ke1h.get(p)!, t) : "up", btc1h: btcSlopeClass(btc1hKl, t), ema75Dist: d75, mfeR: ex.mfeR });
        busy = ex.exitIdx;
        flatFrom = kl[ex.exitIdx].closeTime + COOLDOWN_MS;
      }
    }

    // PARITY GATE (MACD 15/26/11 era rails → the audited 1,022t / +0.140)
    const net = book.reduce((a, t) => a + t.r, 0);
    const npt = net / (book.length || 1);
    const parityOk = book.length === 1022 && Math.abs(npt - 0.140) <= 0.0006 + 1e-9;
    console.log(`  PARITY anchor got ${book.length}t/${npt.toFixed(3)} expected 1022t/0.140 ${parityOk ? "✓" : "✗ — buckets below are NOT trustworthy"}`);
    if (!parityOk) return;

    const stat = (ts: BT[]) => {
      const n = ts.length || 1;
      const s = ts.reduce((a, t) => a + t.r, 0);
      return { n: ts.length, net: s, npt: s / n, wr: (100 * ts.filter((t) => t.r > 0).length) / n };
    };
    const row = (lbl: string, ts: BT[]) => {
      const s = stat(ts);
      console.log(`  ${lbl.padEnd(34)} ${String(s.n).padStart(5)}t  ${r2(s.npt).padStart(7)}/t  net ${r2(s.net).padStart(8)}R  WR ${s.wr.toFixed(1).padStart(5)}%`);
    };

    console.log(`\n  TAG 1 · trade vs the PAIR's own 1H EMA20 trend (the both-stops tag)`);
    row(`SHORT with 1h trend (down)`, book.filter((t) => t.side === "SHORT" && t.t1h === "down"));
    row(`SHORT AGAINST 1h trend (up)`, book.filter((t) => t.side === "SHORT" && t.t1h === "up"));
    row(`LONG with 1h trend (up)`, book.filter((t) => t.side === "LONG" && t.t1h === "up"));
    row(`LONG AGAINST 1h trend (down)`, book.filter((t) => t.side === "LONG" && t.t1h === "down"));

    console.log(`\n  TAG 2 · trade vs BTC's own 1H EMA20-slope class (the btcTrendAtEntry tag)`);
    row(`SHORT · BTC slope up`, book.filter((t) => t.side === "SHORT" && t.btc1h === "up"));
    row(`SHORT · BTC slope chop/down`, book.filter((t) => t.side === "SHORT" && t.btc1h !== "up"));
    row(`LONG · BTC slope down`, book.filter((t) => t.side === "LONG" && t.btc1h === "down"));
    row(`LONG · BTC slope chop/up`, book.filter((t) => t.side === "LONG" && t.btc1h !== "down"));

    console.log(`\n  TAG 3 · the COMBINED contested tag (both stop-outs were SHORT against pair-1h-up AND BTC-1h-up)`);
    row(`SHORT contested (both against)`, book.filter((t) => t.side === "SHORT" && t.t1h === "up" && t.btc1h === "up"));
    row(`SHORT uncontested`, book.filter((t) => t.side === "SHORT" && !(t.t1h === "up" && t.btc1h === "up")));
    row(`LONG contested (both against)`, book.filter((t) => t.side === "LONG" && t.t1h === "down" && t.btc1h === "down"));
    row(`LONG uncontested`, book.filter((t) => t.side === "LONG" && !(t.t1h === "down" && t.btc1h === "down")));

    console.log(`\n  TAG 4 · entry stretch below/above the pair's 4H EMA75 (both stops entered −4.8% / −7.1% BELOW)`);
    row(`SHORT near EMA75 (> −2%)`, book.filter((t) => t.side === "SHORT" && Number.isFinite(t.ema75Dist) && t.ema75Dist > -0.02));
    row(`SHORT mid (−2…−4%)`, book.filter((t) => t.side === "SHORT" && Number.isFinite(t.ema75Dist) && t.ema75Dist <= -0.02 && t.ema75Dist > -0.04));
    row(`SHORT deep stretch (< −4%)`, book.filter((t) => t.side === "SHORT" && Number.isFinite(t.ema75Dist) && t.ema75Dist <= -0.04));
    row(`LONG near EMA75 (< +2%)`, book.filter((t) => t.side === "LONG" && Number.isFinite(t.ema75Dist) && t.ema75Dist < 0.02));
    row(`LONG deep stretch (> +4%)`, book.filter((t) => t.side === "LONG" && Number.isFinite(t.ema75Dist) && t.ema75Dist > 0.04));

    console.log(`\n  TAG 5 · MFE give-back anatomy (both stops reached +0.71…+1.14R, then reversed — no trail exists)`);
    const mfe1 = book.filter((t) => t.mfeR >= 1.0), mfe1Stop = mfe1.filter((t) => t.r < 0);
    row(`all trades reaching MFE ≥ 1R`, mfe1);
    row(`…of which still ended a LOSS`, mfe1Stop);
    const giveback = -mfe1Stop.reduce((a, t) => a + t.r, 0);
    console.log(`  → ${mfe1Stop.length} trades gave back ≥ 1R of open profit to end negative — era cost ≈ ${r2(giveback)}R (a 1R-lock rule would have captured it, at the price of capping every runner beyond +1R: ${r2(mfe1.filter((t) => t.r > 0).reduce((a, t) => a + t.r, 0))}R of winner tail would be renegotiated)`);
  }
}

await main();
