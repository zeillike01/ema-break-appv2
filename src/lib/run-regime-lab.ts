/**
 * REGIME LAB — one alternate book PER REGIME instead of hunting for one book
 * that works in every regime.
 * (2026-09-13, user: "There's no need for one good book. An alternate book
 *  instead for each regime.")
 *
 * ── WHY THIS IS THE RIGHT QUESTION ────────────────────────────────────────
 * Every measurement in this project says the same thing from a different angle:
 * the book's edge has no stable SIGN, only a stable TRIGGER. The momentum book
 * (proxy flip + advisor + 4H EMA75) is gross-profitable in both halves (+0.107
 * OOS / +0.034 IS per trade) yet flips to net-negative once the 0.08R fee lands
 * — and every SELECTION rule tried (ER quartiles, 4H slope alignment, counter-
 * slope, trigger swap, timeframe, stop/target grid, confluence) sign-flipped
 * between the two halves. That is the signature of a book whose P&L is a
 * function of the TAPE, not of the trigger.
 *
 * So stop trying to find one book that works in both tapes. Classify the tape,
 * and run a DIFFERENT book in each:
 *
 *     TREND tape  →  MOMENTUM book   (take the flip as-is)
 *     CHOP  tape  →  FADE book       (take the opposite side)
 *
 * The mechanism is not fitted: a momentum trigger is expected to work when
 * price is travelling and to fail when it is oscillating, and the converse is
 * the classic range-fade. The claim under test is that the two books are each
 * better in their own regime than in the other — and, crucially, that the
 * ROUTING rule (not the classification threshold) is what earns the money.
 *
 * ── THE FLAWS THIS LAB IS BUILT TO NOT REPEAT ─────────────────────────────
 * The project's history of false positives dictates the controls:
 *   1. CAUSAL LABELS ONLY. The regime at signal time t is read from the latest
 *      regime bar whose CLOSE is ≤ t. Kaufman's Efficiency Ratio (ER) at bar i
 *      uses closes up to and including i, so it is knowable at i's close. No
 *      filter may reference a bar that had not closed.
 *   2. INVERSE CONTROL. `routedInv` runs the OPPOSITE assignment (momentum in
 *      chop, fade in trend). If the routing idea is real, the inverse must be
 *      clearly worse — a result that is only better in one direction is a
 *      fitted label, not a regime.
 *   3. REGIME COMPOSITION PER HALF. If TREND happens to cluster in the OOS half
 *      and CHOP in the IS half, then "routed" is just a rerun of the two halves
 *      and proves nothing. The composition table makes that failure visible.
 *   4. PLATEAU, NOT SPIKE. The threshold and the ER lookback are both swept; a
 *      result that exists at one cell only is a spike.
 *   5. SAME HARNESS. Continuous sequential book per pair, 1h cooldown, point-in
 *      -time universe, PURE LOCK exit, fee 0.08R — identical to
 *      run-trigger-lab.ts, so any difference is attributable to the routing.
 *
 * Usage: bun run src/lib/run-regime-lab.ts
 */

import type { Kline } from "./types";
import { getCachedKlines } from "./kline-cache";
import { evaluateAdvisor, advisorVetoForMode, type StoredAdvisorMetrics } from "./htf-advisor";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import { emaSeeded, proxySignalAt, macdHistogram, PROXY_EMA_FAST, PROXY_EMA_SLOW, PROXY_WARMUP_BARS } from "./proxy-signal";

// ── Harness constants (identical to run-trigger-lab.ts) ────────────────────
const SL_PCT = 0.015;
const FEE_R = 0.08;
const MAX_HOLD = 150;
const TOUCH_R = 1.0;
const LOCK_R = 0.8;
const TP_R = 2;
const WARMUP = PROXY_WARMUP_BARS;
const ADV_WINDOW = 400;
const COOLDOWN_MS = 60 * 60_000;
const TF_MS: Record<string, number> = { "15m": 900_000, "1h": 3_600_000, "4h": 14_400_000 };

// ── Regime classifier settings (swept) ────────────────────────────────────
/** ER lookback, in 1h bars: 12 = 12h, 24 = 1 day, 48 = 2 days. */
let ER_LOOKBACK = 24;
/** ER at/above this = TREND tape; below = CHOP tape. */
let ER_TREND_MIN = 0.25;
/** Whose tape defines the regime — the market's (BTC) or the pair's own. */
let REGIME_SRC: "btc" | "pair" = "btc";

const PERIODS = [
  { label: "OOS Mar01→Jun01", start: Date.parse("2026-03-01T00:00:00Z"), end: Date.parse("2026-06-01T00:00:00Z") },
  { label: "IS  Jun01→Sep12", start: Date.parse("2026-06-01T00:00:00Z"), end: Date.parse("2026-09-12T12:00:00Z") },
];
const ALL = { start: PERIODS[0].start, end: PERIODS[1].end };

const CFG_4H = {
  advisorVetoThreshold: 2, advisorDivergenceAgeBars: 4, advisorVwapExtremePct: 3,
  advisorRsiExtreme: 70, advisorStrongWeight: 2, advisorWeakWeight: 0.5,
  advisorMacdEnabled: true, advisorMacdWeight: 1, advisorMacdFast: 6,
  advisorMacdSlow: 14, advisorMacdSignal: 10, advisorStochRsiEnabled: true,
  advisorStochRsiRsiPeriod: 14, advisorStochRsiStochPeriod: 14,
  advisorStochRsiKSmooth: 3, advisorStochRsiDSmooth: 3, advisorStochRsiUseD: true,
  advisorTfLabel: "4H",
};
const CFG_1H = { ...CFG_4H, advisorDivergenceAgeBars: 12, advisorMacdWeight: 0.5, advisorStochRsiRsiPeriod: 8, advisorStochRsiStochPeriod: 8, advisorTfLabel: "1H" };

// ── Point-in-time universe (tracked-pairs.ts changelog) ───────────────────
const CORE_18 = ["SOL", "ADA", "INJ", "JASMY", "PYTH", "WIF", "PENDLE", "AVAX", "DOT", "DOGE", "LINK", "HYPE", "XRP", "RENDER", "TIA", "APT", "SEI", "WLD"];
const REMOVED_0903 = ["ARB", "ENA", "PEPE", "NEAR", "FET", "FLOKI", "OP", "GRASS", "FARTCOIN"];
const PRE_0903 = [...CORE_18, "SUI", "JTO", ...REMOVED_0903];
const SEP03_20 = [...CORE_18, "SUI", "JTO"];
const SEP07_20 = [...CORE_18, "ONDO", "ZEC"];
const SEP11_25 = SEP11_25_SNAPSHOT;
const DATA_PAIRS = [...new Set([...PRE_0903, ...SEP07_20, ...SEP11_25])];
const T_SEP03 = Date.parse("2026-09-03T00:00:00Z");
const T_SEP07 = Date.parse("2026-09-07T00:00:00Z");
const T_SEP11 = Date.parse("2026-09-11T00:00:00Z");
function universeAt(pair: string, t: number): boolean {
  if (t < T_SEP03) return PRE_0903.includes(pair);
  if (t < T_SEP07) return SEP03_20.includes(pair);
  if (t < T_SEP11) return SEP07_20.includes(pair);
  return SEP11_25.includes(pair);
}

function toK(b: { openTime: number; open: number; high: number; low: number; close: number; volume: number; closeTime: number }[]): Kline[] {
  return b.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true } as Kline));
}

/**
 * Kaufman Efficiency Ratio: net travel ÷ total travel over `n` bars.
 * High = a straight line (trend), low = a lot of movement for no progress
 * (chop). Causal: index i uses closes up to and including i.
 */
function kaufmanER(closes: number[], n: number): number[] {
  const out: number[] = new Array(closes.length).fill(NaN);
  for (let i = n; i < closes.length; i++) {
    let travel = 0;
    for (let j = i - n + 1; j <= i; j++) travel += Math.abs(closes[j] - closes[j - 1]);
    out[i] = travel === 0 ? 0 : Math.abs(closes[i] - closes[i - n]) / travel;
  }
  return out;
}

type Side = "LONG" | "SHORT";
type Regime = "TREND" | "CHOP";
interface Trade { pair: string; side: Side; signalTime: number; exitTime: number; r: number; why: string; regime: Regime; faded: boolean }
interface Stats { n: number; wr: number; sumR: number; maxDD: number; grossR: number }

function exitLock(kl: Kline[], start: number, side: Side): { r: number; exitIdx: number; why: string } | null {
  if (start >= kl.length) return null;
  const e = kl[start].open;
  const isLong = side === "LONG";
  const slDist = e * SL_PCT;
  const initStop = isLong ? e - slDist : e + slDist;
  const lockStop = isLong ? e + LOCK_R * slDist : e - LOCK_R * slDist;
  const touch = isLong ? e + TOUCH_R * slDist : e - TOUCH_R * slDist;
  const tp = isLong ? e + TP_R * slDist : e - TP_R * slDist;
  let locked = false;
  for (let i = start; i < Math.min(kl.length, start + MAX_HOLD); i++) {
    const b = kl[i];
    const stop = locked ? lockStop : initStop;
    if (isLong ? b.low <= stop : b.high >= stop) return { r: locked ? LOCK_R - FEE_R : -1 - FEE_R, exitIdx: i, why: locked ? "LOCK" : "SL" };
    if (!locked && (isLong ? b.high >= touch : b.low <= touch)) locked = true;
    if (isLong ? b.high >= tp : b.low <= tp) return { r: TP_R - FEE_R, exitIdx: i, why: "TP" };
  }
  const j = Math.min(kl.length, start + MAX_HOLD) - 1;
  const last = kl[j].close;
  const runR = ((isLong ? last - e : e - last) / e) / SL_PCT;
  return { r: (locked ? Math.max(LOCK_R, runR) : runR) - FEE_R, exitIdx: j, why: "TIME" };
}

function curve(taken: Trade[]): Stats {
  const n = taken.length;
  if (!n) return { n: 0, wr: NaN, sumR: 0, maxDD: 0, grossR: 0 };
  const chrono = [...taken].sort((a, b) => a.exitTime - b.exitTime);
  let cum = 0, peak = 0, maxDD = 0;
  for (const t of chrono) { cum += t.r; if (cum > peak) peak = cum; if (peak - cum > maxDD) maxDD = peak - cum; }
  return { n, wr: (taken.filter((t) => t.r > 0).length / n) * 100, sumR: cum, maxDD, grossR: cum + n * FEE_R };
}

function advisorStates(kl: Kline[], cfg: typeof CFG_4H): Map<number, StoredAdvisorMetrics> {
  const m = new Map<number, StoredAdvisorMetrics>();
  for (let i = 0; i < kl.length; i++) {
    const st = evaluateAdvisor(kl.slice(Math.max(0, i - ADV_WINDOW + 1), i + 1), cfg);
    if (st) m.set(st.barTime, { longStatus: st.long.status, longVotes: st.long.votes, longReasons: st.long.reasons, shortStatus: st.short.status, shortVotes: st.short.votes, shortReasons: st.short.reasons });
  }
  return m;
}
function mkLookup(m: Map<number, StoredAdvisorMetrics>) {
  const keys = [...m.keys()].sort((a, b) => a - b);
  return (t: number) => {
    let lo = 0, hi = keys.length - 1, best = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (keys[mid] <= t) { best = mid; lo = mid + 1; } else hi = mid - 1; }
    return best >= 0 ? m.get(keys[best]) : undefined;
  };
}
/** Latest regime-bar ER whose CLOSE is ≤ t — the causal read. */
function mkRegimeLookup(times: number[], er: number[]) {
  return (t: number): Regime => {
    let lo = 0, hi = times.length - 1, best = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (times[mid] <= t) { best = mid; lo = mid + 1; } else hi = mid - 1; }
    if (best < 0 || !Number.isFinite(er[best])) return "TREND"; // fail-open = the incumbent book
    return er[best] >= ER_TREND_MIN ? "TREND" : "CHOP";
  };
}

const r0 = (v: number) => `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(1)}R`;
const pct1 = (v: number) => (Number.isNaN(v) ? " — " : `${v.toFixed(0)}%`);

type Route =
  | "momentum" | "fade" | "trendMomentum" | "chopFade" | "routed" | "routedInv"
  // single-cell routes, used only by the per-regime book-quality table
  | "momTrend" | "momChop" | "fadeTrend" | "fadeChop";
const ROUTES: { key: Route; label: string }[] = [
  { key: "momentum", label: "momentum (incumbent, all tapes)" },
  { key: "fade", label: "fade (all tapes)" },
  { key: "trendMomentum", label: "TREND→momentum, CHOP→stand aside" },
  { key: "chopFade", label: "CHOP→fade, TREND→stand aside" },
  { key: "routed", label: "TREND→momentum + CHOP→fade" },
  { key: "routedInv", label: "INVERSE: TREND→fade + CHOP→momentum" },
];
/** Returns the side to trade, or null to stand aside. */
function routeSide(rule: Route, flip: Side, regime: Regime): { side: Side; faded: boolean } | null {
  const opp: Side = flip === "LONG" ? "SHORT" : "LONG";
  switch (rule) {
    case "momentum": return { side: flip, faded: false };
    case "fade": return { side: opp, faded: true };
    case "trendMomentum": return regime === "TREND" ? { side: flip, faded: false } : null;
    case "chopFade": return regime === "CHOP" ? { side: opp, faded: true } : null;
    case "routed": return regime === "TREND" ? { side: flip, faded: false } : { side: opp, faded: true };
    case "routedInv": return regime === "TREND" ? { side: opp, faded: true } : { side: flip, faded: false };
    case "momTrend": return regime === "TREND" ? { side: flip, faded: false } : null;
    case "momChop": return regime === "CHOP" ? { side: flip, faded: false } : null;
    case "fadeTrend": return regime === "TREND" ? { side: opp, faded: true } : null;
    case "fadeChop": return regime === "CHOP" ? { side: opp, faded: true } : null;
  }
}

async function main(): Promise<void> {
  const t0 = Date.now();
  console.log("════════ REGIME LAB — one alternate book per regime ════════");
  console.log("TREND tape = Kaufman ER ≥ threshold · CHOP tape = below");
  console.log("TREND book = MOMENTUM (take the flip) · CHOP book = FADE (take the opposite)");
  console.log("causal labels (latest regime bar CLOSED ≤ signal), PURE LOCK exit, PIT universe, fee 0.08R\n");

  const k15 = new Map<string, Kline[]>();
  const k1h = new Map<string, Kline[]>();
  const k4h = new Map<string, Kline[]>();
  const since15 = PERIODS[0].start - (WARMUP + 60) * TF_MS["15m"];
  const since1h = PERIODS[0].start - 600 * TF_MS["1h"];
  const since4h = PERIODS[0].start - 300 * TF_MS["4h"];
  const end = PERIODS[1].end;
  for (const p of [...DATA_PAIRS, "BTC"]) {
    try { const b = toK(await getCachedKlines(p, "15m", { startMs: since15, endMs: end })); if (b.length >= WARMUP + 10) k15.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "1h", { startMs: since1h, endMs: end })); if (b.length >= 200) k1h.set(p, b); } catch { /* */ }
    try { const b = toK(await getCachedKlines(p, "4h", { startMs: since4h, endMs: end })); if (b.length >= 100) k4h.set(p, b); } catch { /* */ }
  }
  console.log(`loaded 15m ${k15.size} · 1h ${k1h.size} · 4h ${k4h.size} in ${((Date.now() - t0) / 1000).toFixed(0)}s`);

  const lookups = new Map<string, (t: number) => StoredAdvisorMetrics | undefined>();
  for (const [p, kl] of k4h) lookups.set(`4h:${p}`, mkLookup(advisorStates(kl, CFG_4H)));
  for (const [p, kl] of k1h) lookups.set(`1h:${p}`, mkLookup(advisorStates(kl, CFG_1H)));
  console.log(`advisor states in ${((Date.now() - t0) / 1000).toFixed(0)}s\n`);

  const ema75 = new Map<string, { t: number[]; close: number[]; ema: number[] }>();
  for (const [p, kl] of k4h) {
    const closes = kl.map((k) => k.close);
    ema75.set(p, { t: kl.map((k) => k.closeTime), close: closes, ema: emaSeeded(closes, 75) });
  }
  const idx4h = (pair: string, t: number): number => {
    const e = ema75.get(pair);
    if (!e) return -1;
    let lo = 0, hi = e.t.length - 1, best = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (e.t[mid] <= t) { best = mid; lo = mid + 1; } else hi = mid - 1; }
    return best;
  };
  const allowed75 = (pair: string, side: Side, t: number): boolean => {
    const e = ema75.get(pair);
    const i = idx4h(pair, t);
    if (!e || i < 0 || !Number.isFinite(e.ema[i])) return true;
    return side === "LONG" ? e.close[i] > e.ema[i] : e.close[i] < e.ema[i];
  };
  const advisorOk = (pair: string, side: Side, t: number): boolean => {
    const th4 = side === "LONG" ? 2 : 1;
    if (advisorVetoForMode(lookups.get(`4h:${pair}`)?.(t), lookups.get("4h:BTC")?.(t), side, th4, "both").status === "veto") return false;
    const th1 = side === "LONG" ? 3.5 : 2.5;
    if (advisorVetoForMode(lookups.get(`1h:${pair}`)?.(t), lookups.get("1h:BTC")?.(t), side, th1, "btc").status === "veto") return false;
    return true;
  };

  /** Regime lookups, rebuilt whenever ER_LOOKBACK / source changes. */
  let regimeFor: (pair: string, t: number) => Regime = () => "TREND";
  function buildRegimes(): void {
    const perPair = new Map<string, (t: number) => Regime>();
    for (const [p, kl] of k1h) perPair.set(p, mkRegimeLookup(kl.map((k) => k.closeTime), kaufmanER(kl.map((k) => k.close), ER_LOOKBACK)));
    const market = perPair.get("BTC");
    regimeFor = REGIME_SRC === "btc"
      ? (p, t) => (market ? market(t) : "TREND")
      : (p, t) => perPair.get(p)?.(t) ?? "TREND";
  }

  /** Signal list per pair, built once — proxy flip + the incumbent's own gates. */
  interface Sig { pair: string; idx: number; side: Side; t: number }
  function buildSignals(period: { start: number; end: number }): Map<string, { kl: Kline[]; sigs: Sig[] }> {
    const out = new Map<string, { kl: Kline[]; sigs: Sig[] }>();
    const from = period.start - (WARMUP + 60) * TF_MS["15m"];
    for (const p of DATA_PAIRS) {
      const raw = k15.get(p);
      if (!raw) continue;
      const kl = raw.filter((b) => b.openTime >= from && b.closeTime <= period.end);
      if (kl.length < WARMUP + 10) continue;
      const closes = kl.map((k) => k.close);
      const hist = macdHistogram(closes);
      const emaF = emaSeeded(closes, PROXY_EMA_FAST);
      const emaS = emaSeeded(closes, PROXY_EMA_SLOW);
      const sigs: Sig[] = [];
      for (let i = WARMUP; i < kl.length - 1; i++) {
        const s = proxySignalAt(closes, i, { hist, emaFastArr: emaF, emaSlowArr: emaS });
        if (!s) continue;
        const t = kl[i].closeTime;
        if (t < period.start || t > period.end) continue;
        if (!universeAt(p, t)) continue;
        sigs.push({ pair: p, idx: i + 1, side: s.side, t });
      }
      out.set(p, { kl, sigs });
    }
    return out;
  }

  /**
   * Run one routing rule. The sequential book (busy-until + cooldown) is applied
   * PER RULE, not once, because each rule takes a different subset — otherwise
   * the stand-aside rules would inherit the incumbent's occupancy.
   */
  function run(rule: Route, books: Map<string, { kl: Kline[]; sigs: Sig[] }>): Trade[] {
    const taken: Trade[] = [];
    for (const { kl, sigs } of books.values()) {
      let flatFrom = -Infinity, busyUntilIdx = -1;
      for (const s of sigs) {
        if (s.idx >= kl.length - 1) continue;
        if (s.idx <= busyUntilIdx) continue;
        if (s.t < flatFrom) continue;
        const regime = regimeFor(s.pair, s.t);
        const r = routeSide(rule, s.side, regime);
        if (!r) continue;
        if (!allowed75(s.pair, r.side, s.t)) continue;
        if (!advisorOk(s.pair, r.side, s.t)) continue;
        const ex = exitLock(kl, s.idx, r.side);
        if (!ex) continue;
        taken.push({ pair: s.pair, side: r.side, signalTime: s.t, exitTime: kl[ex.exitIdx].closeTime, r: ex.r, why: ex.why, regime, faded: r.faded });
        busyUntilIdx = ex.exitIdx;
        flatFrom = kl[ex.exitIdx].closeTime + COOLDOWN_MS;
      }
    }
    return taken;
  }

  const bars = { oos: buildSignals(PERIODS[0]), is: buildSignals(PERIODS[1]) };
  const both = new Map<string, { kl: Kline[]; sigs: Sig[] }>();
  for (const [p, v] of bars.oos) {
    const other = bars.is.get(p);
    both.set(p, other ? { kl: v.kl, sigs: [...v.sigs, ...other.sigs] } : v);
  }

  // ── 1. Regime composition per half (the "is this just the two halves?" check)
  buildRegimes();
  console.log("════════ REGIME COMPOSITION (causal) ════════");
  console.log(`source=${REGIME_SRC} · ER(${ER_LOOKBACK}h) threshold ${ER_TREND_MIN}`);
  for (const [name, v] of [["OOS", bars.oos], ["IS ", bars.is]] as const) {
    let trend = 0, chop = 0, runs = 0, prev: Regime | null = null;
    for (const { sigs } of v.values()) {
      for (const s of sigs) {
        const rg = regimeFor(s.pair, s.t);
        if (rg === "TREND") trend++; else chop++;
        if (prev !== null && rg !== prev) runs++;
        prev = rg;
      }
    }
    const tot = trend + chop;
    console.log(`  ${name}: TREND ${pct1((trend / tot) * 100)} · CHOP ${pct1((chop / tot) * 100)} · ${runs} regime flips across ${tot} signals`);
  }
  console.log("");

  // ── 2. The routing table
  console.log("════════ ROUTING TABLE · both halves ════════");
  console.log("route                                     OOS net/DD/WR        IS net/DD/WR       BOTH?   n     WR    gross/t   net/t");
  for (const { key, label } of ROUTES) {
    const oos = curve(run(key, bars.oos));
    const is = curve(run(key, bars.is));
    const all = curve(run(key, both));
    const bothPos = oos.sumR > 0 && is.sumR > 0;
    console.log(
      label.padEnd(42) +
      `${r0(oos.sumR).padStart(8)}/${oos.maxDD.toFixed(0).padStart(4)}R/${pct1(oos.wr).padStart(4)}` +
      `${r0(is.sumR).padStart(12)}/${is.maxDD.toFixed(0).padStart(4)}R/${pct1(is.wr).padStart(4)}` +
      `  ${bothPos ? " YES  " : "  —   "}` +
      `  ${String(all.n).padStart(4)}  ${pct1(all.wr).padStart(4)}  ${(all.grossR / (all.n || 1)).toFixed(3).padStart(7)}  ${(all.sumR / (all.n || 1)).toFixed(3).padStart(6)}`,
    );
  }

  // ── 3. Plateau: threshold × ER lookback × regime source
  console.log("\n════════ PLATEAU · routed book, threshold × ER lookback ════════");
  console.log("src  ER   thr    OOS net/DD        IS net/DD       BOTH?   n     WR    gross/t");
  const survivors: string[] = [];
  for (const src of ["btc", "pair"] as const) {
    for (const lb of [12, 24, 48]) {
      for (const thr of [0.15, 0.2, 0.25, 0.3, 0.35, 0.4]) {
        REGIME_SRC = src; ER_LOOKBACK = lb; ER_TREND_MIN = thr;
        buildRegimes();
        const oos = curve(run("routed", bars.oos));
        const is = curve(run("routed", bars.is));
        const all = curve(run("routed", both));
        const bothPos = oos.sumR > 0 && is.sumR > 0;
        if (bothPos) survivors.push(`${src}·ER${lb}·${thr}`);
        console.log(
          `${src.padEnd(5)}${String(lb).padEnd(5)}${String(thr).padEnd(7)}` +
          `  ${r0(oos.sumR).padStart(7)}/${oos.maxDD.toFixed(0).padStart(4)}R` +
          `  ${r0(is.sumR).padStart(7)}/${is.maxDD.toFixed(0).padStart(4)}R` +
          `  ${bothPos ? " YES  " : "  —   "}` +
          `  ${String(all.n).padStart(4)}  ${pct1(all.wr).padStart(4)}  ${(all.grossR / (all.n || 1)).toFixed(3).padStart(7)}`,
        );
      }
    }
  }
  console.log(survivors.length ? `\nsurvivors (positive in both halves): ${survivors.join(" · ")}` : "\nno cell of the routed book is positive in both halves");

  // ── 4. Per-regime book quality — the actual claim under test
  REGIME_SRC = "btc"; ER_LOOKBACK = 24; ER_TREND_MIN = 0.25;
  buildRegimes();
  console.log("\n════════ BOOK QUALITY INSIDE ITS OWN REGIME vs THE OTHER (Mar01→Sep12) ════════");
  console.log("Each cell is run as its OWN book (its own exits priced on the tape), so the");
  console.log("comparison is book-vs-book, not a reflection of one book's ledger.\n");
  console.log("book      tape    n     WR     net       gross/t   net/t    maxDD");
  const cells: { book: string; tape: Regime; route: Route; note: string }[] = [
    { book: "MOMENTUM", tape: "TREND", route: "momTrend", note: "own regime" },
    { book: "MOMENTUM", tape: "CHOP", route: "momChop", note: "wrong regime" },
    { book: "FADE", tape: "CHOP", route: "fadeChop", note: "own regime" },
    { book: "FADE", tape: "TREND", route: "fadeTrend", note: "wrong regime" },
  ];
  for (const c of cells) {
    const s = curve(run(c.route, both));
    console.log(
      `${c.book.padEnd(10)}${c.tape.padEnd(8)}${String(s.n).padStart(4)}  ${pct1(s.wr).padStart(4)}  ${r0(s.sumR).padStart(8)}  ${(s.grossR / (s.n || 1)).toFixed(3).padStart(7)}  ${(s.sumR / (s.n || 1)).toFixed(3).padStart(6)}  ${s.maxDD.toFixed(0).padStart(5)}R   (${c.note})`,
    );
  }

  console.log(`\nelapsed ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

main().catch((e) => { console.error("regime lab failed:", e); process.exit(1); });
