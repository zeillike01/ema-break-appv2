/**
 * RSI-DIV SOURCE=VOLUME — 15m correlation study + exact gate arms, both books. (2026-09-14)
 *
 * Question: "RSI Div source=volume — anything to benefit? Both books (layer2 +
 * proxy)? Study first how it correlates in 15m." Follow-up: "what's the best
 * pair?" (PASS 0b partner-confluence).
 *
 * Prior work: run-rsi-div-lab.ts swept all 13 sources at the 4H ADVISOR level.
 * This lab is the 15m companion: the family (differential = RSI(5) − RSI(14)
 * of log10 volume — the shipped "volume" source definition) computed on 15m
 * CLOSED bars, studied three ways:
 *
 *   PASS 0 (the study): correlation against each book's shipped-entry trades.
 *     For every shipped gate-pass on both books, snapshot the 15m volume-source
 *     flags at signal time and bucket net R / WR by the four flags:
 *       bearDiv: last CONFIRMED pivot-high divergence (vol RSI5−RSI14 negative
 *                at a price high) within age → volume momentum fading INTO strength
 *       bullDiv: volume momentum fading INTO weakness
 *       xDown / xUp: fresh differential sign flip within the family's flip window
 *   PASS 0b (best partner): candidates for splitting the poison cohort
 *     (bearDiv×LONG) — the 4H advisor's PARTIAL votes (av, exhaustion evidence
 *     below the veto threshold) and signal-bar rvol (thin candle). A partner
 *     must kill losers and spare winners without amputating friendly profit.
 *   PASS 1 (the arms): additive gate arms exactly like the source sweep's
 *     armed-advisor construction, applied at 15m on both rails:
 *       proxy  : shipped rails (MACD 15/26/11 core, 4H EMA75, tight-ATR, regime P,
 *                armed 4H+1H advisors) — anchor 1,022t/+0.140.
 *       layer2 : full-stack surrogate rails (EMA 7/30 core, stretch/RSI7,
 *                4H EMA75, 4H advisor "pair" mode, 1H advisor "btc" mode over
 *                720-bar windows (live parity), regime, SL 1.5% / TP 2.5%
 *                brackets, fee 0.04R) — FULL STACK surrogate.
 *     Arms: composite veto (any adverse flag), poison-only (bearDiv×LONG +
 *     bullDiv×SHORT), LONG-only poison (bearDiv×LONG — the mirror is friendly
 *     on the proxy so it stays), trigger (enter ONLY on friendly flag).
 *
 * KEY 15m difference: the differential's RSI periods (5/14 BARS) become a
 * ~1–3.5h mechanism on the entry TF itself — a 15m bearDiv is volume momentum
 * fading INTO the signal bar's price high, i.e. divergence-on-volume read at
 * the moment of entry.
 *
 * Fail-open: a signal bar with insufficient 15m history → flags undefined →
 * the gate allows the trade (a blackout must not freeze the book).
 *
 * ── RESULT (era 2026-03-01 → 2026-09-12, proxy parity ✓ 1022t/0.140) ──
 *   PASS 0 (correlation, proxy): bearDiv×LONG is the only poison — 40t at
 *     −0.368/t, WR 25.0% (volume momentum fading INTO strength at a long
 *     entry). Its mirror bullDiv×SHORT is FRIENDLY (+0.360/t, 51t) — the
 *     family is not side-symmetric on this book. Flip flags xUp/xDown fire
 *     on 57–73% of entries and carry no information. LAYER2: same flags are
 *     FLAT-TO-POSITIVE (bearDiv×LONG +0.027/t) — cross-book sign flip.
 *   PASS 1 (arms):
 *     proxy composite veto : n 401t, +0.175/t, DD 14.3R — but vetoes a
 *       +74.6R cohort (inverted signature; a different, much smaller book).
 *     proxy poison-only    : n 948t, +0.136/t (Δ−0.004), DD 35.5R — DD
 *       improves 6.6R for −13.9R net; FAILS the ship bar (net < 140, null
 *       negative, 40t cohort too small to trust).
 *     proxy LONG-only      : n 989t, +0.152/t, net +150.00R, DD 39.8R —
 *       vetoes EXACTLY the 40 poison trades (−14.70R cohort) and touches
 *       nothing else; all three headline metrics improve (net +6.7R, DD
 *       −2.3R). BUT: 40t in-sample cohort, null t −1.38 (fails the ≥ +0.90
 *       bar), no neighborhood/holdout yet → WATCH, not shipped. First arm
 *       in the project's history to improve net AND DD simultaneously on
 *       the proxy rails.
 *     proxy trigger        : +0.096/t — worse than base.
 *     layer2 (all arms)    : vetoed cohorts +87…+121R — nothing to take.
 *   PASS 0b (best partner): the 4H advisor's PARTIAL votes are the natural
 *     antidote — bearDiv×LONG with av ≥ 1 is NOT poison (+0.039/t, 13t);
 *     the poison lives where the 4H is SILENT (av = 0: −0.563/t over 27t),
 *     deepest cell av=0 AND rvol≥1: 11t at −0.862/t, WR 9.1%. rvol<1 is a
 *     weak splitter (−0.292/t vs −0.368/t overall). But even the surgical
 *     veto (bearDiv×LONG AND av=0 AND rvol≥1) amputates +10.2R of friendly
 *     profit (213t) — a wash on an untrustworthy n; the composite partner
 *     is far blunter (372 friendly longs, +41.9R).
 *   VERDICT: study-only, nothing shipped. The best pair is ALREADY IN THE
 *     STACK (4H advisor partial votes) and already does the job implicitly:
 *     bearDiv longs only die when the 4H is silent. The residual poison is
 *     too small to wire a new veto around. Forward-watch: gateL (the
 *     LONG-only bearDiv veto) is the first re-examination candidate —
 *     pre-registered next steps before it could ever ship: neighborhood
 *     stability (age 3/5, window 300/500) and the one-shot holdout, same
 *     discipline as the E12 watch cell.
 *
 * Usage: bun run src/lib/run-rsidiv-vol-15m-study-lab.ts
 */
import type { Kline } from "./types";
import { getCachedKlines } from "./kline-cache";
import { advisorVetoForMode, evaluateAdvisor, rsiDivFlagsAt, type StoredAdvisorMetrics } from "./htf-advisor";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import { emaSeeded, PROXY_WARMUP_BARS } from "./proxy-signal";
import { ema } from "./layer2-signal";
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
const SEP11_25 = SEP11_25_SNAPSHOT;
const DATA_PAIRS = [...new Set([...PRE_0903, ...SEP07_20, ...SEP11_25])];
const T_SEP03 = Date.parse("2026-09-03T00:00:00Z"), T_SEP07 = Date.parse("2026-09-07T00:00:00Z"), T_SEP11 = Date.parse("2026-09-11T00:00:00Z");
const universeAt = (p: string, t: number) => (t < T_SEP03 ? PRE_0903.includes(p) : t < T_SEP07 ? SEP03_20.includes(p) : t < T_SEP11 ? SEP07_20.includes(p) : SEP11_25.includes(p));
const toK = (b: any[]): Kline[] => b.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true } as Kline));
type Side = "LONG" | "SHORT";
type Flags = { bearDiv: boolean; bullDiv: boolean; xDown: boolean; xUp: boolean };
type Arm = "off" | "gate" | "gate2" | "gateL" | "trig";
const r3 = (v: number) => (Number.isFinite(v) ? `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(3)}` : "   —  ");
const f2 = (v: number) => `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(2)}`;

/** Wilder RSI(7), full closed series (engine-parity, from the fullstack lab). */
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

function exitFor(kl: Kline[], start: number, entry: number, side: Side, kind: "fixed" | "l2bracket") {
  const isLong = side === "LONG";
  const slDist = entry * SL_PCT;
  const stop = isLong ? entry - slDist : entry + slDist;
  if (kind === "l2bracket") {
    const tp = isLong ? entry * (1 + 0.025) : entry * (1 - 0.025);
    const FEE = 0.0006 / SL_PCT;
    for (let i = start; i < Math.min(kl.length, start + 400); i++) {
      const b = kl[i];
      if (isLong ? b.low <= stop : b.high >= stop) return { r: -1 - FEE, exitIdx: i };
      if (isLong ? b.high >= tp : b.low <= tp) return { r: 0.025 / SL_PCT - FEE, exitIdx: i };
    }
    const j = Math.min(kl.length, start + 400) - 1;
    const runR = ((isLong ? kl[j].close - entry : entry - kl[j].close) / entry) / SL_PCT;
    return { r: runR - FEE, exitIdx: j };
  }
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
interface BT { pair: string; side: Side; t: number; exitTime: number; r: number; fl?: Flags; av?: number; rv?: number }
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

/** Gate arm semantics at 15m (applied identically on both rails).
 *   off  : shipped gates only (arm = anchor)
 *   gate : composite veto — any side-adverse flag (LONG: bearDiv|xDown, SHORT: bullDiv|xUp)
 *   gate2: poison-only — LONG&bearDiv AND SHORT&bullDiv
 *   gateL: LONG-only poison — bearDiv on longs (the SHORT mirror is friendly, stays)
 *   trig : trigger — enter ONLY with a side-friendly flag (LONG: bullDiv|xUp, SHORT: bearDiv|xDown) */
const vetoes = (arm: Arm, side: Side, f: Flags | undefined): boolean => {
  if (!f) return false; // fail-open: no flags → no veto
  if (arm === "gate") return side === "LONG" ? (f.bearDiv || f.xDown) : (f.bullDiv || f.xUp);
  if (arm === "gate2") return (side === "LONG" && f.bearDiv) || (side === "SHORT" && f.bullDiv);
  if (arm === "gateL") return side === "LONG" && f.bearDiv;
  return false;
};
const triggerOk = (side: Side, f: Flags | undefined): boolean =>
  !!f && (side === "LONG" ? (f.bullDiv || f.xUp) : (f.bearDiv || f.xDown));

async function main(): Promise<void> {
  const t0 = Date.now();
  console.log(`════════ RSI-DIV(VOL) 15m STUDY — era 2026-03-01 → 2026-09-12 — both books ════════`);

  const k15 = new Map<string, Kline[]>(), k1h = new Map<string, Kline[]>(), k4h = new Map<string, Kline[]>();
  const since15 = ERA_START - (WARMUP + 60) * TF_MS;
  const since1h = ERA_START - (ADV_1H_BARS + 40) * H1;
  const since4h = ERA_START - (ADV_4H_BARS + 20) * H4;
  for (const p of [...DATA_PAIRS, "BTC"]) {
    try { const b = toK(await getCachedKlines(p, "15m", { startMs: since15, endMs: ERA_END })); if (b.length >= WARMUP + 10) k15.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "1h", { startMs: since1h, endMs: ERA_END })); if (b.length >= 200) k1h.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "4h", { startMs: since4h, endMs: ERA_END })); k4h.set(p, b); } catch { /* */ }
  }
  console.log(`loaded ${k15.size}×15m · ${k4h.size}×4h in ${((Date.now() - t0) / 1000).toFixed(0)}s`);

  const advisorStates = (kl: Kline[], cfg: Parameters<typeof evaluateAdvisor>[1], winBars = ADV_WINDOW): Map<number, StoredAdvisorMetrics> => {
    const m = new Map<number, StoredAdvisorMetrics>();
    for (let i = 0; i < kl.length; i++) {
      const st = evaluateAdvisor(kl.slice(Math.max(0, i - winBars + 1), i + 1), cfg);
      if (st) m.set(st.barTime, { longStatus: st.long.status, longVotes: st.long.votes, longReasons: st.long.reasons, shortStatus: st.short.status, shortVotes: st.short.votes, shortReasons: st.short.reasons });
    }
    return m;
  };
  const base4h = new Map<string, Map<number, StoredAdvisorMetrics>>();
  for (const [p, kl] of k4h) base4h.set(p, advisorStates(kl, CFG_4H));
  const btc1hKl = k1h.get("BTC");
  if (!btc1hKl) { console.log("BTC 1H klines missing — aborting."); return; }
  // Live parity: the 1H advisor evaluates 720-bar rolling windows (the tick's
  // fetch size), refreshed at every hourly close — NOT the 400-bar proxy
  // convention. (MIN_BARS = 120, so both satisfy the evaluator.)
  const base1hBtc = advisorStates(btc1hKl, CFG_1H, ADV_1H_BARS);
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

  // Per-pair 15m precompute — flags computed on the SAME filtered slice the
  // books iterate, so indices stay aligned.
  interface PC { kl: Kline[]; hist: number[]; emaF: number[]; emaS: number[]; atr: number[]; atrSma: number[]; rsi7: number[]; eF: number[]; eS: number[]; fl: (Flags | undefined)[]; volMa: number[] }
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
    const fl: (Flags | undefined)[] = new Array(kl.length).fill(undefined);
    for (let i = ADV_WINDOW - 1; i < kl.length; i++) fl[i] = rsiDivFlagsAt(kl.slice(i - ADV_WINDOW + 1, i + 1), "volume", 5, 14, 4);
    const vol = kl.map((k) => k.volume);
    const volMa = new Array<number>(kl.length).fill(NaN);
    for (let i = 14; i < kl.length; i++) { let sv = 0; for (let j = i - 14; j < i; j++) sv += vol[j]; volMa[i] = sv / 14; }
    S.set(p, { kl, hist: line.map((v, i) => v - sig[i]), emaF: emaSeeded(closes, 7), emaS: emaSeeded(closes, 30), atr, atrSma, rsi7: rsi7Wilder(closes), eF: ema(closes, 7), eS: ema(closes, 30), fl, volMa });
  }
  console.log(`pairs with data: ${S.size} · 15m vol-flags in ${((Date.now() - t0) / 1000).toFixed(0)}s`);

  const isOos = (ts: BT[]) => {
    const is = ts.filter((t) => t.t < IS_START), oos = ts.filter((t) => t.t >= IS_START);
    const mp = (a: BT[]) => (a.length ? a.reduce((x, t) => x + t.r, 0) / a.length : NaN);
    return `${mp(is).toFixed(3)}→${mp(oos).toFixed(3)}`;
  };

  // ── PROXY rails (shipped) ──
  const proxyBook = (arm: Arm): BT[] => {
    const out: BT[] = [];
    for (const [p, pc] of S) {
      const { kl, hist, emaF, emaS, atr, atrSma, fl, volMa } = pc;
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
        const f = fl[i];
        if (arm !== "off" && arm !== "trig" && vetoes(arm, side, f)) continue;
        if (arm === "trig" && !triggerOk(side, f)) continue;
        const idx = i + 1;
        if (idx >= kl.length - 1 || idx <= busy || t < flatFrom) continue;
        const ex = exitFor(kl, idx, kl[idx].open, side, "fixed");
        const st4 = armed4hAt.get(p)?.(t);
        const av = st4 ? (side === "LONG" ? (st4.longVotes ?? 0) : (st4.shortVotes ?? 0)) : NaN;
        const rv = Number.isFinite(volMa[i]) && volMa[i] > 0 ? kl[i].volume / volMa[i] : NaN;
        out.push({ pair: p, side, t, exitTime: kl[ex.exitIdx].closeTime, r: ex.r, fl: f, av, rv });
        busy = ex.exitIdx;
        flatFrom = kl[ex.exitIdx].closeTime + COOLDOWN_MS;
      }
    }
    return out;
  };

  // ── LAYER2 rails (full-stack surrogate) ──
  const STRETCH_MAX = 1.5, RSI_MAX = 78, ATR_SPIKE_MULT = 2.0;
  const l2Book = (arm: Arm): BT[] => {
    const out: BT[] = [];
    for (const [p, pc] of S) {
      const { kl, eF, eS, atr, rsi7, fl } = pc;
      let busy = -1, flatFrom = -Infinity;
      for (let i = WARMUP; i < kl.length - 1; i++) {
        const t = kl[i].closeTime;
        if (t < ERA_START || t > ERA_END || !universeAt(p, t)) continue;
        const side: Side = eF[i] > eS[i] ? "LONG" : "SHORT";
        const ef = eF[i], es = eS[i];
        if (!Number.isFinite(ef) || !Number.isFinite(es) || ef <= 0) continue;
        const last = kl[i].close;
        if (last <= 0) continue;
        const stretch = side === "LONG" ? ((last - ef) / ef) * 100 : ((ef - last) / ef) * 100;
        if (stretch > STRETCH_MAX) continue;
        const pc0 = kl[i - 1]?.close;
        if (pc0 && Number.isFinite(atr[i]) && atr[i] > 0) {
          const rangePct = ((kl[i].high - kl[i].low) / kl[i].open) * 100;
          const atrPct = (atr[i] / kl[i].close) * 100;
          // Shipped-lab parity: the ATR-spike term is dead code there
          // (`&& 16 - 28 < 8` is always false) — replicated verbatim.
          if (rangePct / atrPct > ATR_SPIKE_MULT && 16 - 28 < 8) continue;
        }
        if (side === "LONG" && Number.isFinite(rsi7[i]) && rsi7[i] > RSI_MAX) continue;
        const idx = i + 1;
        if (idx >= kl.length - 1 || idx <= busy || t < flatFrom) continue;
        // Engine gate order: EMA75 → 4H advisor (pair) → 1H advisor (btc) → regime.
        let pass = true;
        if (!allowed75(p, side, t)) pass = false;
        if (pass) {
          const st = armed4hAt.get(p)?.(t);
          if (advisorVetoForMode(st, undefined, side, side === "LONG" ? 2 : 1, "pair").status === "veto") pass = false;
        }
        if (pass) {
          const st = base1hBtcAt(t);
          if (advisorVetoForMode(undefined, st, side, side === "LONG" ? 3.5 : 2.5, "btc").status === "veto") pass = false;
        }
        if (pass) {
          const rg = regimeAt(t);
          if (rg && ((side === "LONG" && rg === "chop") || (side === "SHORT" && rg === "up"))) pass = false;
        }
        const f = fl[i];
        if (pass && arm !== "off" && arm !== "trig" && vetoes(arm, side, f)) pass = false;
        if (pass && arm === "trig" && !triggerOk(side, f)) pass = false;
        if (!pass) continue;
        const ex = exitFor(kl, idx, kl[idx].open, side, "l2bracket");
        out.push({ pair: p, side, t, exitTime: kl[ex.exitIdx].closeTime, r: ex.r, fl: f });
        busy = ex.exitIdx;
        flatFrom = kl[ex.exitIdx].closeTime + COOLDOWN_MS;
      }
    }
    return out;
  };

  // ── Parity ──
  const pOff = proxyBook("off");
  const aP = stats(pOff);
  const parityOk = aP.n === 1022 && Math.abs(aP.netPerT - 0.140) <= 0.0006 + 1e-9;
  console.log(`  PARITY proxy got ${aP.n}t/${aP.netPerT.toFixed(3)} exp 1022t/0.140 ${parityOk ? "✓" : "✗"}`);
  if (!parityOk) { console.log("PARITY FAILED — aborting."); return; }
  const lOff = l2Book("off");
  const aL = stats(lOff);
  console.log(`  layer2 FULL STACK surrogate (this lab): ${aL.n}t · ${f2(aL.net)}R · ${r3(aL.netPerT)}/t · DD ${aL.maxDD.toFixed(1)}R\n`);

  // ── PASS 0: flag × outcome correlation on shipped entries ──
  for (const [label, ts] of [["PROXY", pOff], ["LAYER2", lOff]] as const) {
    console.log(`── PASS 0 · ${label} — 15m vol-flags at signal ──`);
    const base = stats(ts);
    console.log(`  all: ${base.n}t · ${r3(base.netPerT)}/t · WR ${base.wr.toFixed(1)}%`);
    const hasFl = ts.filter((t) => t.fl);
    console.log(`  flags defined: ${hasFl.length}/${ts.length} (undefined = insufficient history → fail-open)`);
    const bucket = (lbl: string, pred: (f: Flags) => boolean, pool: BT[] = hasFl) => {
      const arr = pool.filter((t) => t.fl && pred(t.fl));
      const s = stats(arr);
      console.log(`  ${lbl.padEnd(26)} ${String(s.n).padStart(5)}t  ${r3(s.netPerT).padStart(8)}/t  net ${f2(s.net).padStart(8)}  WR ${s.wr.toFixed(1).padStart(5)}%`);
    };
    bucket("bearDiv (vol fade UP)", (f) => f.bearDiv);
    bucket("bullDiv (vol fade DOWN)", (f) => f.bullDiv);
    bucket("bearDiv × LONG only", (f) => f.bearDiv, hasFl.filter((t) => t.side === "LONG"));
    bucket("bullDiv × SHORT only", (f) => f.bullDiv, hasFl.filter((t) => t.side === "SHORT"));
    bucket("xDown (fresh flip down)", (f) => f.xDown);
    bucket("xUp (fresh flip up)", (f) => f.xUp);
    bucket("no flag (quiet)", (f) => !f.bearDiv && !f.bullDiv && !f.xDown && !f.xUp);
    bucket("any flag", (f) => f.bearDiv || f.bullDiv || f.xDown || f.xUp);
    console.log(`  — side-conditioned —`);
    for (const sd of ["LONG", "SHORT"] as const) {
      const arr = hasFl.filter((t) => t.side === sd);
      const b0 = stats(arr);
      const adverse = (f: Flags) => (sd === "LONG" ? f.bearDiv || f.xDown : f.bullDiv || f.xUp);
      const friendly = (f: Flags) => (sd === "LONG" ? f.bullDiv || f.xUp : f.bearDiv || f.xDown);
      const adv = arr.filter((t) => t.fl && adverse(t.fl));
      const fri = arr.filter((t) => t.fl && friendly(t.fl));
      const sA = stats(adv), sF = stats(fri);
      console.log(`  ${sd}: all ${b0.n}t ${r3(b0.netPerT)}/t · adverse-flag ${sA.n}t ${r3(sA.netPerT)}/t · friendly-flag ${sF.n}t ${r3(sF.netPerT)}/t`);
    }
    console.log("");
  }

  // ── PASS 0b: partner-confluence for the poison cohort (PROXY) ──
  // bearDiv×LONG is the only poison (−0.368/t, WR 25.0%, 40t). A partner is
  // only useful if it SPLITS the poison cohort (kills losers, spares winners)
  // without amputating friendly profit. Candidates, all already live at
  // signal time on the shipped stack:
  //   av   : 4H advisor PARTIAL votes for the trade's side (≥1 = the 4H
  //          already carries exhaustion evidence below the veto threshold)
  //   rvol : signal-bar volume ÷ mean of prior 14 bars (<1 = thin candle;
  //          the DD attribution found winners carry heavier signal volume)
  {
    const longs = pOff.filter((t) => t.side === "LONG" && t.fl && t.fl.bearDiv && Number.isFinite(t.rv));
    console.log(`── PASS 0b · PROXY — partner confluence for bearDiv×LONG (${longs.length}t) ──`);
    const cell = (lbl: string, pred: (t: BT) => boolean) => {
      const arr = longs.filter(pred);
      const s = stats(arr);
      console.log(`  ${lbl.padEnd(34)} ${String(s.n).padStart(4)}t  ${r3(s.netPerT).padStart(8)}/t  net ${f2(s.net).padStart(7)}  WR ${s.wr.toFixed(1).padStart(5)}%`);
    };
    const avOn = (t: BT) => (t.av ?? NaN) >= 1;
    const thin = (t: BT) => (t.rv ?? NaN) < 1;
    cell("bearDiv×LONG, ALL", () => true);
    cell("… AND av ≥ 1 (4H partial)", (t) => avOn(t));
    cell("… AND rvol < 1 (thin bar)", (t) => thin(t));
    cell("… AND av ≥ 1 OR rvol < 1", (t) => avOn(t) || thin(t));
    cell("… AND av ≥ 1 AND rvol < 1", (t) => avOn(t) && thin(t));
    cell("… AND av = 0 AND rvol ≥ 1", (t) => !avOn(t) && !thin(t));
    // Bluntness check: friendly longs the partner would also veto.
    const friends = pOff.filter((t) => t.side === "LONG" && t.fl && !t.fl.bearDiv && Number.isFinite(t.rv));
    const sFW = stats(friends.filter((t) => avOn(t) || thin(t)));
    const sFA = stats(friends);
    console.log(`  friendly longs total: ${sFA.n}t ${f2(sFA.net)}R · partner would also veto ${sFW.n}t ${f2(sFW.net)}R (${r3(sFW.netPerT)}/t)`);
    console.log("");
  }

  // ── PASS 1: gate / trigger arms ──
  const row = (lbl: string, ts: BT[], base?: BT[]) => {
    const s = stats(ts);
    const d = base ? s.netPerT - stats(base).netPerT : NaN;
    console.log(`${lbl.padEnd(26)} ${String(s.n).padStart(5)}t | ${f2(s.net).padStart(8)} | ${r3(s.netPerT).padStart(7)} | ${s.wr.toFixed(1).padStart(5)}% | ${s.maxDD.toFixed(1).padStart(5)}R | ${(Number.isFinite(nullT(ts)) ? nullT(ts).toFixed(2) : "—").padStart(6)} | ${isOos(ts)}${Number.isFinite(d) ? ` | Δ ${d >= 0 ? "+" : "−"}${Math.abs(d).toFixed(3)}` : ""}`);
  };
  const removedCohort = (fullArr: BT[], armArr: BT[]) => {
    const keep = new Set(armArr.map((t) => `${t.pair}|${t.t}|${t.side}`));
    return fullArr.filter((t) => !keep.has(`${t.pair}|${t.t}|${t.side}`));
  };
  const pGate = proxyBook("gate"), pGate2 = proxyBook("gate2"), pGateL = proxyBook("gateL"), pTrig = proxyBook("trig");
  const lGate = l2Book("gate"), lGate2 = l2Book("gate2"), lGateL = l2Book("gateL"), lTrig = l2Book("trig");
  console.log(`arm                       |    n   |   net R  |  net/t  |   WR   |   DD   | null t | IS/OOS`);
  console.log(`── PROXY ──`);
  row("off (anchor)", pOff);
  row("gate: veto adverse", pGate, pOff);
  row("gate2: poison-only", pGate2, pOff);
  row("gateL: poison LONG-only", pGateL, pOff);
  row("trig: only friendly", pTrig);
  const cohortLine = (lbl: string, fullArr: BT[], armArr: BT[]) => {
    const s = stats(removedCohort(fullArr, armArr));
    console.log(`  ${lbl}: ${s.n}t  ${f2(s.net)}R  (${r3(s.netPerT)}/t)  WR ${s.wr.toFixed(1)}%`);
  };
  cohortLine("vetoed (composite)", pOff, pGate);
  cohortLine("vetoed (poison-only)", pOff, pGate2);
  cohortLine("vetoed (poison LONG-only)", pOff, pGateL);
  console.log(`── LAYER2 ──`);
  row("off (surrogate)", lOff);
  row("gate: veto adverse", lGate, lOff);
  row("gate2: poison-only", lGate2, lOff);
  row("gateL: poison LONG-only", lGateL, lOff);
  row("trig: only friendly", lTrig);
  cohortLine("vetoed (composite)", lOff, lGate);
  cohortLine("vetoed (poison-only)", lOff, lGate2);
  cohortLine("vetoed (poison LONG-only)", lOff, lGateL);

  console.log(`\nelapsed ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

main().catch((e) => { console.error(e); process.exit(1); });
