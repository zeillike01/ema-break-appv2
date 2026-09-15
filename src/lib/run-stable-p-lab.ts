/**
 * STABLE-p LAB — the entry is stable. The exit is what's broken.
 * (2026-09-13, after the COST LAB's assumption error was found.)
 *
 * ── THE MISTAKE IN THE LAST EXPERIMENT ────────────────────────────────────
 * The cost lab hand-typed `FEE_R = 0.08` and then reported that halving it
 * would lift net/t from +0.023 to +0.040, calling the gain "real and
 * bankable". It was not a measurement. Every bit of that gain was n × Δfee —
 * 1518 trades × 0.030R = +45.5R against a printed +45.6R. Gross per trade was
 * IDENTICAL to three decimals in all three modes, which is the tell: the lab
 * never changed the market, it changed a number it had invented.
 *
 * Worse, this project already has a single source of truth for cost —
 * `costs.ts`, written on 2026-09-11 precisely because three labs each carried
 * their own cost constant and none of them matched live. The cost lab
 * reintroduced that exact bug one day later, and charged no slippage and no
 * funding at all.
 *
 *     true round trip = taker 0.06% + maker 0.02% + 2 × 0.03% slippage = 0.14%
 *                     → 0.093R at a 1.5% stop, BEFORE funding
 *
 * So the previous conclusion ("gross +0.034R in the recent half is below any
 * achievable cost") was drawn from numbers that were too kind by design.
 *
 * ── WHAT THE MISTAKE REVEALED ─────────────────────────────────────────────
 * Re-reading the by-half table for what was actually stable:
 *
 *     half     n      WR      gross/t
 *     OOS     1518    52%      +0.107R
 *     IS      1511    50%      +0.034R
 *
 * The TRADE COUNT is stable (1518 vs 1511) and the WIN RATE is stable (52% vs
 * 50%). What is unstable is the money. Twenty labs have now attacked the entry
 * — ER regime, 4H slope, trigger swap, timeframe, stop/target grid, confluence,
 * regime routing — while the entry's hit rate sat there at 51±1% in both halves.
 * The entry is the stable part. Nobody has ever asked what the exit does to it.
 *
 * And the exit is inverted: PURE LOCK ratchets the stop to +0.8R while the
 * initial risk is 1R. So the most common winning outcome pays +0.8R gross and
 * the losing outcome pays −1R — a payoff ratio of 0.8 BEFORE cost, which drops
 * to ~0.55 once the real 0.13R + funding comes out. A book whose modal winner
 * is smaller than its loser needs a win rate near 64% to break even. It has 51%.
 * That is a design inversion, not a tuning problem, and no filter can repair it.
 *
 * ── THE QUESTION, ASKED WITHOUT PARAMETERS ────────────────────────────────
 * Fix the entry exactly as it is. Use the project's real cost model. Then for
 * each candidate target k, ask two numbers:
 *
 *     measured  P(hit +kR before −1R)   ← from the tape, no fitting
 *     required  P such that the ±race breaks even at the real cost
 *
 * A target is viable iff measured > required. That is one inequality, no sweep,
 * and it cannot be curve-fitted because nothing is chosen — every k is printed.
 *
 * The ladder itself is reported per half, so the same stability test that
 * exposed the entry can now be applied to the exit.
 *
 * ── SECOND BUG, FOUND IN THIS FILE'S OWN FIRST RUN ────────────────────────
 * The first version priced the incumbent geometry straight off the ladder, in
 * two ways, both wrong:
 *   1. It charged funding on `o.lad.hit[i]`, which is an ABSOLUTE kl index, not
 *      a duration — ~12,000 bars of funding instead of ~20, i.e. −8R per trade.
 *      Same class of error as the hand-typed fee: a number used without being
 *      validated. Caught by comparing the row against its own branch census
 *      (WR came out 35% when 52% of trades touch +1R and the lock pays +0.67R).
 *   2. It treated "+2R was touched" as "TP was hit". The ratchet is path-
 *      dependent: after +1R the stop sits at +0.8R, so any retrace exits there
 *      and the trade never reaches +2R. The incumbent is now walked bar by bar
 *      in `ratchetR`, and it turns out to be the BEST of the simple geometries
 *      (−0.045 net/t vs −0.076 for a pure 1R target) — so the hypothesis that
 *      the 0.8R lock is an inverted winner/loser design is REFUTED.
 *
 * Conservative readings, unchanged: only closed candles, stop checked before
 * target within a bar, continuous sequential book, 1h cooldown, PIT universe.
 *
 * Usage: bun run src/lib/run-stable-p-lab.ts
 */

import type { Kline } from "./types";
import { getCachedKlines } from "./kline-cache";
import { evaluateAdvisor, advisorVetoForMode, type StoredAdvisorMetrics } from "./htf-advisor";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import { emaSeeded, proxySignalAt, macdHistogram, PROXY_EMA_FAST, PROXY_EMA_SLOW, PROXY_WARMUP_BARS } from "./proxy-signal";
import { COSTS, BARS_PER_8H } from "./costs";

// ── Harness constants ────────────────────────────────────────────────────
const SL_PCT = 0.015;
const MAX_HOLD = 150;
const WARMUP = PROXY_WARMUP_BARS;
const ADV_WINDOW = 400;
const COOLDOWN_MS = 60 * 60_000;
const TF_MS: Record<string, number> = { "15m": 900_000, "1h": 3_600_000, "4h": 14_400_000 };

/** Ladder rungs, in R, measured from the entry. */
const RUNGS = [0.5, 0.8, 1.0, 1.5, 2.0, 3.0, 4.0, 6.0];

/**
 * Header block for the confluence report. Each row it introduces is a conditioner
 * carrying its own same-day, same-side null, so the promotion bar has to be stated
 * next to the numbers rather than in prose somewhere else.
 */
const CONFLUENCE_HEADER = [
  "",
  "════════ CONFLUENCE CONDITIONERS · every row against its own same-day same-side null ════════",
  "A confluence filter only SELECTS a subset of the same trigger's signals, so the question is",
  "not whether the subset backtests better — it is whether the selected entries beat a random",
  "entry on the same pair, same day, same side. Promotion bar: diff > 0 and t >= 2.",
  "",
  "condition                          n   gatedP    gated − random     t     incR     OOS      IS   verdict",
].join("\n");

/** Printed verbatim by the confluence block; kept here so the report body stays a single call. */
const COST_LAB_ERR = CONFLUENCE_HEADER;

// ── THE REAL COST MODEL, in R. No hand-typed constants. ───────────────────
const ENTRY_COST_R = (COSTS.takerFeePct + COSTS.entrySlipPct) / 100 / SL_PCT;
const TARGET_COST_R = COSTS.makerFeePct / 100 / SL_PCT;
const STOP_COST_R = (COSTS.takerFeePct + COSTS.exitSlipPct) / 100 / SL_PCT;
/** Funding, always charged against the position, per 15m bar held. */
const FUNDING_PER_BAR_R = (COSTS.fundingPctPer8h / 100 / SL_PCT) / BARS_PER_8H;

const PERIODS = [
  { label: "OOS Mar01→Jun01", start: Date.parse("2026-03-01T00:00:00Z"), end: Date.parse("2026-06-01T00:00:00Z") },
  { label: "IS  Jun01→Sep12", start: Date.parse("2026-06-01T00:00:00Z"), end: Date.parse("2026-09-12T12:00:00Z") },
];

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

type Side = "LONG" | "SHORT";

interface Sig { pair: string; idx: number; side: Side; t: number }
/** For a signal: the bar index at which each rung was first touched, else -1. */
interface Ladder { hit: number[]; stopIdx: number; barsHeld: number }
/** One gated signal, walked once, with every rung priced off the same ladder. */
interface Obs {
  pair: string;
  rungTrades: RungTrade[];
  lad: Ladder;
  incR: number;
  /** UTC day bucket, for cluster-robust errors. */
  day: number;
  /** Same-day, same-side placebo touch indicators: [draw][rung]. */
  placebo: number[][];
  /** Same-day placebo with a RANDOM side — separates drift from timing. */
  placeboRS: number[][];
  /** Entry-bar range and the pair's same-day average range: if the trigger picks
   *  systematically wider bars, the stop-before-target tie-break is asymmetric
   *  and part of the measured timing effect is the rule, not the market. */
  range: number;
  dayAvgRange: number;
  /** Causal, side-relative conditioner features known at the signal bar. */
  feats: Record<string, boolean>;
}

/**
 * Paired gated-vs-placebo difference for one rung, with a cluster-robust SE.
 * A conditioner is only worth anything if THIS is positive and significant —
 * "the filtered backtest looked better" is the exact test that has produced
 * every false positive in this project.
 */
function placeboDiff(subset: Obs[], r: number): { gatedP: number; placeboP: number; diff: number; se: number; t: number; n: number } {
  const byDay = new Map<number, number[]>();
  let gs = 0, ps = 0, used = 0;
  for (const o of subset) {
    if (!o.placebo.length) continue;
    const g = o.lad.hit[r] >= 0 ? 1 : 0;
    const pj = o.placebo.reduce((a, v) => a + v[r], 0) / o.placebo.length;
    gs += g; ps += pj; used++;
    const a = byDay.get(o.day);
    if (a) a.push(g - pj); else byDay.set(o.day, [g - pj]);
  }
  if (!used) return { gatedP: NaN, placeboP: NaN, diff: NaN, se: NaN, t: 0, n: 0 };
  const diff = (gs - ps) / used;
  let acc = 0;
  for (const arr of byDay.values()) {
    const mg = arr.reduce((a, b) => a + b, 0) / arr.length;
    acc += (arr.length * (mg - diff)) ** 2;
  }
  const se = Math.sqrt(acc) / used;
  return { gatedP: (gs / used) * 100, placeboP: (ps / used) * 100, diff, se, t: se > 0 ? diff / se : 0, n: used };
}

/** Deterministic PRNG so the placebo draw is reproducible. */
function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Bar indices grouped by UTC day, so a placebo entry can be drawn from the SAME
 * day as the signal it controls for. Restricting to the same day removes the
 * day's drift and regime from the comparison, leaving only the question the lab
 * actually cares about: does this trigger time an entry better than an arbitrary
 * time on the same pair on the same day?
 */
function dayIndex(kl: Kline[]): Map<number, number[]> {
  const m = new Map<number, number[]>();
  for (let i = WARMUP; i < kl.length - 2; i++) {
    const d = Math.floor(kl[i].closeTime / 86_400_000);
    const a = m.get(d);
    if (a) a.push(i); else m.set(d, [i]);
  }
  return m;
}

/**
 * The incumbent PURE LOCK exit, walked bar by bar and priced with the real cost
 * model. This CANNOT be read off the ladder: the ratchet is path-dependent.
 * A ladder only says whether +2R was ever touched; the ratchet exits at +0.8R on
 * the first retrace after +1R, so a trade that later reaches +2R may already have
 * been closed at +0.8R. Pricing the incumbent from the ladder overstates TP and
 * understates lock — which is what the first run of this file did.
 *
 * `start` and `hit`/`barsHeld` are ABSOLUTE kl indices; every duration below is
 * converted to bars-held before being charged funding.
 */
type ExitWhy = "TP" | "LOCK" | "SL" | "TIME";
interface Exit { r: number; exitIdx: number; why: ExitWhy; cost: number }
function ratchetExit(kl: Kline[], start: number, entry: number, side: Side): Exit {
  const isLong = side === "LONG";
  const slDist = entry * SL_PCT;
  const stop = isLong ? entry - slDist : entry + slDist;
  const lock = isLong ? entry + 0.8 * slDist : entry - 0.8 * slDist;
  const touch = isLong ? entry + 1.0 * slDist : entry - 1.0 * slDist;
  const tp = isLong ? entry + 2.0 * slDist : entry - 2.0 * slDist;
  let armed = false;
  for (let i = start; i < Math.min(kl.length, start + MAX_HOLD); i++) {
    const b = kl[i];
    const bars = i - start + 1; // ← duration, not index
    const fund = bars * FUNDING_PER_BAR_R;
    const level = armed ? lock : stop;
    if (isLong ? b.low <= level : b.high >= level) {
      const cost = ENTRY_COST_R + STOP_COST_R + fund;
      return { r: (armed ? 0.8 : -1) - cost, exitIdx: i, why: armed ? "LOCK" : "SL", cost };
    }
    if (!armed && (isLong ? b.high >= touch : b.low <= touch)) armed = true;
    if (isLong ? b.high >= tp : b.low <= tp) {
      const cost = ENTRY_COST_R + TARGET_COST_R + fund;
      return { r: 2 - cost, exitIdx: i, why: "TP", cost };
    }
  }
  const j = Math.min(kl.length, start + MAX_HOLD) - 1;
  const bars = j - start + 1;
  const last = kl[j].close;
  const runR = ((isLong ? last - entry : entry - last) / entry) / SL_PCT;
  const gr = armed ? Math.max(0.8, runR) : runR;
  const cost = ENTRY_COST_R + STOP_COST_R + bars * FUNDING_PER_BAR_R;
  return { r: gr - cost, exitIdx: j, why: "TIME", cost };
}
/** Thin wrapper — ONE exit implementation, so the two cannot drift apart again. */
function ratchetR(kl: Kline[], start: number, entry: number, side: Side): number {
  return ratchetExit(kl, start, entry, side).r;
}

interface BookTrade { pair: string; side: Side; t: number; exitTime: number; r: number; why: ExitWhy; cost: number }
interface BookStats {
  n: number; wr: number; net: number; netPerT: number; grossPerT: number; costPerT: number;
  maxDD: number; pf: number; avgWin: number; avgLoss: number;
}
/**
 * Performance of a SEQUENTIAL book. Drawdown is only meaningful here — the trades
 * are non-overlapping and ordered by exit time, unlike the independent-signal
 * observations used by the ladder.
 */
function bookStats(ts: BookTrade[]): BookStats {
  const n = ts.length;
  if (!n) return { n: 0, wr: NaN, net: 0, netPerT: NaN, grossPerT: NaN, costPerT: NaN, maxDD: 0, pf: NaN, avgWin: NaN, avgLoss: NaN };
  const chrono = [...ts].sort((a, b) => a.exitTime - b.exitTime);
  let cum = 0, peak = 0, maxDD = 0, costSum = 0;
  for (const t of chrono) {
    cum += t.r; costSum += t.cost;
    if (cum > peak) peak = cum;
    if (peak - cum > maxDD) maxDD = peak - cum;
  }
  const wins = ts.filter((t) => t.r > 0);
  const losses = ts.filter((t) => t.r <= 0);
  const gp = wins.reduce((a, t) => a + t.r, 0);
  const gl = Math.abs(losses.reduce((a, t) => a + t.r, 0));
  return {
    n, wr: (wins.length / n) * 100, net: cum, netPerT: cum / n, grossPerT: (cum + costSum) / n,
    costPerT: costSum / n, maxDD, pf: gp / (gl || 1),
    avgWin: gp / (wins.length || 1), avgLoss: -gl / (losses.length || 1),
  };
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

/**
 * Parameter-free ladder. Walks the tape with ONE rule — a 1R stop — and records
 * the first bar each rung is touched, stopping the walk at the stop. Stop is
 * checked before targets within a bar (conservative).
 * `stopIdx` = -1 means the rung walk ran out of bars without a stop.
 */
function ladderFor(kl: Kline[], start: number, entry: number, side: Side): Ladder {
  const isLong = side === "LONG";
  const slDist = entry * SL_PCT;
  const stop = isLong ? entry - slDist : entry + slDist;
  const hit: number[] = new Array(RUNGS.length).fill(-1);
  for (let i = start; i < Math.min(kl.length, start + MAX_HOLD); i++) {
    const b = kl[i];
    if (isLong ? b.low <= stop : b.high >= stop) return { hit, stopIdx: i, barsHeld: i - start + 1 };
    for (let r = 0; r < RUNGS.length; r++) {
      if (hit[r] >= 0) continue;
      const target = isLong ? entry + RUNGS[r] * slDist : entry - RUNGS[r] * slDist;
      if (isLong ? b.high >= target : b.low <= target) hit[r] = i;
    }
  }
  return { hit, stopIdx: -1, barsHeld: Math.min(kl.length, start + MAX_HOLD) - start };
}

const r3 = (v: number) => (Number.isFinite(v) ? `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(3)}` : "   —  ");
const pct1 = (v: number) => (Number.isNaN(v) ? " — " : `${v.toFixed(0)}%`);

/**
 * One rung traded alone. THREE outcomes, not two:
 *
 *   TP   — the rung was touched before the stop → maker limit fill at +kR
 *   SL   — the stop was touched first          → taker stop-market at −1R
 *   TIME — the 150-bar window ran out without touching either level
 *
 * The TIME case is the one this function got wrong first: it booked a timeout as
 * a full −1R stop. A timeout exits at the market close, so its R can be anything
 * — booking it at −1R systematically overstated every rung's losses, and it is
 * the whole reason the first run showed wider targets degrading monotonically
 * while `ratchetR` (which handles the same case correctly) did not agree.
 *
 * `exitIdx` is BARS HELD, never an absolute kl index — the two must not be mixed.
 */
type RungWhy = "TP" | "SL" | "TIME";
interface RungTrade { k: number; r: number; win: boolean; exitIdx: number; bars: number; why: RungWhy; cost: number }
function priceRung(kl: Kline[], start: number, entry: number, side: Side, lad: Ladder, kIdx: number): RungTrade {
  const hitIdx = lad.hit[kIdx];
  const k = RUNGS[kIdx];
  const isLong = side === "LONG";
  const entryCost = ENTRY_COST_R;
  if (hitIdx >= 0) {
    const bars = hitIdx - start + 1;
    const cost = entryCost + TARGET_COST_R + bars * FUNDING_PER_BAR_R;
    return { k, r: k - cost, win: true, exitIdx: bars, bars, why: "TP", cost };
  }
  if (lad.stopIdx >= 0) {
    const bars = lad.stopIdx - start + 1;
    const cost = entryCost + STOP_COST_R + bars * FUNDING_PER_BAR_R;
    return { k, r: -1 - cost, win: false, exitIdx: bars, bars, why: "SL", cost };
  }
  // TIME: exit at the market close at the end of the window.
  const lastIdx = Math.min(kl.length, start + MAX_HOLD) - 1;
  const bars = lastIdx - start + 1;
  const last = kl[lastIdx].close;
  const runR = ((isLong ? last - entry : entry - last) / entry) / SL_PCT;
  const cost = entryCost + STOP_COST_R + bars * FUNDING_PER_BAR_R;
  return { k, r: runR - cost, win: runR > 0, exitIdx: bars, bars, why: "TIME", cost };
}

/**
 * NOTE ON maxDD: this lab observes every gated signal INDEPENDENTLY, with no
 * occupancy, so the observations overlap in time and `exitIdx` is a per-pair bar
 * count rather than a global clock. Sorting those and taking a running peak gives
 * a drawdown curve for a book that cannot exist. maxDD is therefore NOT reported
 * from here — it is computed on the sequential book only (run-regime-lab.ts).
 */
function stats(rs: RungTrade[]): { n: number; wr: number; sumR: number; netPerT: number; maxDD: number } {
  const n = rs.length;
  if (!n) return { n: 0, wr: NaN, sumR: 0, netPerT: NaN, maxDD: NaN };
  let cum = 0;
  for (const t of rs) cum += t.r;
  return { n, wr: (rs.filter((t) => t.r > 0).length / n) * 100, sumR: cum, netPerT: cum / n, maxDD: NaN };
}

async function main(): Promise<void> {
  const t0 = Date.now();
  console.log("════════ STABLE-p LAB — hold the entry, price the exit for real ════════");
  console.log("cost model from costs.ts (the project's single source of truth), in R at a 1.5% stop:");
  console.log(`  entry leg  ${ENTRY_COST_R.toFixed(4)}R  (taker ${COSTS.takerFeePct}% + entry slip ${COSTS.entrySlipPct}%)`);
  console.log(`  target leg ${TARGET_COST_R.toFixed(4)}R  (maker ${COSTS.makerFeePct}%, limit fill)`);
  console.log(`  stop leg   ${STOP_COST_R.toFixed(4)}R  (taker ${COSTS.takerFeePct}% + exit slip ${COSTS.exitSlipPct}%)`);
  console.log(`  funding    ${FUNDING_PER_BAR_R.toFixed(5)}R per 15m bar (${COSTS.fundingPctPer8h}%/8h)`);
  console.log(`  → a stopped trade pays ${(-1 - ENTRY_COST_R - STOP_COST_R).toFixed(3)}R before funding`);
  console.log(`  → roundTripCostR(1.5%) = ${((COSTS.takerFeePct + COSTS.makerFeePct + 2 * COSTS.entrySlipPct) / 100 / SL_PCT).toFixed(4)}R\n`);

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
  const allowed75 = (pair: string, side: Side, t: number): boolean => {
    const e = ema75.get(pair);
    if (!e) return true;
    let lo = 0, hi = e.t.length - 1, best = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (e.t[mid] <= t) { best = mid; lo = mid + 1; } else hi = mid - 1; }
    if (best < 0 || !Number.isFinite(e.ema[best])) return true;
    return side === "LONG" ? e.close[best] > e.ema[best] : e.close[best] < e.ema[best];
  };
  /** Which gates are switched on. The shipped book has all three. */
  interface GateFlags { ema75: boolean; adv4h: boolean; adv1h: boolean }
  const SHIPPED: GateFlags = { ema75: true, adv4h: true, adv1h: true };

  /**
   * ONE gate implementation, used by the ladder, the book and every ablation arm.
   * Each arm must differ from the others by nothing but its flags, or the
   * ablation is measuring the harness instead of the gates.
   */
  function passes(pair: string, side: Side, t: number, g: GateFlags): boolean {
    if (g.ema75 && !allowed75(pair, side, t)) return false;
    if (g.adv4h) {
      const th4 = side === "LONG" ? 2 : 1;
      if (advisorVetoForMode(lookups.get(`4h:${pair}`)?.(t), lookups.get("4h:BTC")?.(t), side, th4, "both").status === "veto") return false;
    }
    if (g.adv1h) {
      const th1 = side === "LONG" ? 3.5 : 2.5;
      if (advisorVetoForMode(lookups.get(`1h:${pair}`)?.(t), lookups.get("1h:BTC")?.(t), side, th1, "btc").status === "veto") return false;
    }
    return true;
  }

  /** Gated signals (proxy flip + 4H EMA75 + advisor) per half. Entry is FIXED. */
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
        if (!passes(p, s.side, t, SHIPPED)) continue;
        sigs.push({ pair: p, idx: i + 1, side: s.side, t });
      }
      out.set(p, { kl, sigs });
    }
    return out;
  }

  /**
   * Run every signal INDEPENDENTLY (no occupancy), so the ladder is a property
   * of the entry and the tape only — nothing is filtered by sequencing.
   */
  const PLACEBO_DRAWS = 4;
  function observe(books: Map<string, { kl: Kline[]; sigs: Sig[] }>): Obs[] {
    const out: Obs[] = [];
    const rand = mulberry32(0x9e3779b9);
    for (const [p, { kl, sigs }] of books) {
      const days = dayIndex(kl);
      const closes = kl.map((k) => k.close);
      const ema50 = emaSeeded(closes, 50);
      // 20-bar mean volume, computed up to and including each bar (causal).
      const volAvg: number[] = new Array(kl.length).fill(0);
      for (let i = 20; i < kl.length; i++) {
        let sum = 0;
        for (let j = i - 20; j < i; j++) sum += kl[j].volume;
        volAvg[i] = sum / 20;
      }
      // ── HTF alignment inputs + 15m RSI(14), precomputed per pair so the signal
      //    loop does lookups, not indicator maths. HTF MACD line = EMA12 − EMA26
      //    on the HTF's own closes, EMA-seeded like every other series here.
      const macdSigns = (src: Kline[] | undefined) => {
        const t: number[] = [];
        const macd: number[] = [];
        if (src && src.length) {
          const c = src.map((k) => k.close);
          const f = emaSeeded(c, 12);
          const sl = emaSeeded(c, 26);
          for (let i = 0; i < c.length; i++) {
            t.push(src[i].closeTime);
            macd.push(f[i] - sl[i]);
          }
        }
        return { t, macd };
      };
      const h4 = macdSigns(k4h.get(p));
      const h1 = macdSigns(k1h.get(p));
      /** Sign of the HTF MACD line at the last HTF bar that CLOSED at or before t. */
      const htfSignAt = (m: { t: number[]; macd: number[] }, t: number): number => {
        let lo = 0, hi = m.t.length - 1, best = -1;
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          if (m.t[mid] <= t) { best = mid; lo = mid + 1; } else hi = mid - 1;
        }
        const v = best < 0 ? NaN : m.macd[best];
        return Number.isFinite(v) ? Math.sign(v) : 0;
      };
      /** Wilder RSI(14) on the 15m closes — causal, aligned to the same index. */
      const rsi15: number[] = (() => {
        const P = 14;
        const out = new Array<number>(closes.length).fill(NaN);
        if (closes.length <= P) return out;
        let g = 0, l = 0;
        for (let i = 1; i <= P; i++) {
          const d = closes[i] - closes[i - 1];
          if (d > 0) g += d; else l -= d;
        }
        g /= P; l /= P;
        out[P] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
        for (let i = P + 1; i < closes.length; i++) {
          const d = closes[i] - closes[i - 1];
          g = (g * (P - 1) + Math.max(d, 0)) / P;
          l = (l * (P - 1) + Math.max(-d, 0)) / P;
          out[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
        }
        return out;
      })();
      // Volume oscillator: EMA(vol,5) vs EMA(vol,20), in percent. This is volume
      // TREND, not level — a different axis from volExpand below, and the one the
      // cited MACD-volume rule uses. Causal: EMA-seeded, read at the signal bar.
      const volSeries = kl.map((k) => k.volume);
      const volOscF = emaSeeded(volSeries, 5);
      const volOscS = emaSeeded(volSeries, 20);
      const volOsc: number[] = volSeries.map((_, i) =>
        Number.isFinite(volOscF[i]) && Number.isFinite(volOscS[i]) && volOscS[i] > 0
          ? ((volOscF[i] - volOscS[i]) / volOscS[i]) * 100
          : NaN,
      );
      for (const s of sigs) {
        if (s.idx >= kl.length - 1) continue;
        const entry = kl[s.idx].open;
        const lad = ladderFor(kl, s.idx, entry, s.side);
        const day = Math.floor(kl[s.idx - 1].closeTime / 86_400_000);
        const entryBar = kl[s.idx];
        const range = (entryBar.high - entryBar.low) / entryBar.open;
        const dayBars = days.get(day) ?? [];
        const dayAvgRange = dayBars.length
          ? dayBars.reduce((a, j) => a + (kl[j].high - kl[j].low) / kl[j].open, 0) / dayBars.length
          : NaN;
        // ── conditioner features, all known at the signal bar (causal)
        const iSig = s.idx - 1;
        // HTF MACD sign at the last CLOSED 4H / 1H bar at or before this signal bar.
        const sign4h = htfSignAt(h4, kl[iSig].closeTime);
        const sign1h = htfSignAt(h1, kl[iSig].closeTime);
        const rsiNow = rsi15[iSig];
        const e50 = ema50[iSig];
        const alignRaw = Number.isFinite(e50) ? (s.side === "LONG" ? closes[iSig] > e50 : closes[iSig] < e50) : false;
        const slopeRef = iSig >= 5 ? ema50[iSig - 5] : NaN;
        const feats: Record<string, boolean> = {
          ema50Align: alignRaw,
          ema50Trend: alignRaw && Number.isFinite(slopeRef) && (s.side === "LONG" ? e50 > slopeRef : e50 < slopeRef),
          volExpand: volAvg[iSig] > 0 && kl[iSig].volume >= 1.5 * volAvg[iSig],
          wideBar: Number.isFinite(dayAvgRange) && dayAvgRange > 0 && range > dayAvgRange,
          // Cited HTF alignment (4H/1H MACD above zero for longs, below for shorts)
          // and the cited RSI(14) "right side of 50" check, both side-relative.
          htf4h: sign4h !== 0 && (s.side === "LONG" ? sign4h > 0 : sign4h < 0),
          htf1h: sign1h !== 0 && (s.side === "LONG" ? sign1h > 0 : sign1h < 0),
          rsi50: Number.isFinite(rsiNow) && (s.side === "LONG" ? rsiNow > 50 : rsiNow < 50),
          rsiUp: iSig >= 3 && Number.isFinite(rsiNow) && Number.isFinite(rsi15[iSig - 3]) &&
            (s.side === "LONG" ? rsiNow > rsi15[iSig - 3] : rsiNow < rsi15[iSig - 3]),
          // The two halves of the cited XAUUSD MACD-volume confluence, kept apart so
          // each can be judged alone: oscillator sign (side-relative) and "not
          // collapsing" volume (current bar >= 50% of the previous bar's).
          volOscPos: Number.isFinite(volOsc[iSig]) && (s.side === "LONG" ? volOsc[iSig] > 0 : volOsc[iSig] < 0),
          volHoldPrev: iSig >= 1 && kl[iSig].volume >= 0.5 * kl[iSig - 1].volume,
        };
        feats.ema50TrendVol = feats.ema50Trend && feats.volExpand;
        feats.htfAligned = feats.htf4h && feats.htf1h;
        feats.htf4hRsi = feats.htf4h && feats.rsi50;
        feats.htf4hRsiUp = feats.htf4hRsi && feats.rsiUp;
        feats.volOscAndHold = feats.volOscPos && feats.volHoldPrev;
        feats.volOscAndSpike = feats.volOscPos && feats.volExpand;
        // Same-day, SAME-SIDE placebo: holding direction fixed isolates the
        // trigger's TIMING from any directional drift in the window.
        const pool = days.get(day) ?? [];
        const placebo: number[][] = [];
        const placeboRS: number[][] = [];
        if (pool.length) {
          for (let d = 0; d < PLACEBO_DRAWS; d++) {
            const j = pool[Math.floor(rand() * pool.length)];
            const pEntry = kl[j + 1].open;
            const pl = ladderFor(kl, j + 1, pEntry, s.side);
            placebo.push(RUNGS.map((_, r) => (pl.hit[r] >= 0 ? 1 : 0)));
            // Second draw at the SAME bar but a random side: any difference from
            // the same-side draw is directional drift, not timing.
            const otherSide: Side = s.side === "LONG" ? "SHORT" : "LONG";
            const plr = ladderFor(kl, j + 1, pEntry, rand() < 0.5 ? s.side : otherSide);
            placeboRS.push(RUNGS.map((_, r) => (plr.hit[r] >= 0 ? 1 : 0)));
          }
        }
        out.push({
          pair: s.pair, lad, incR: ratchetR(kl, s.idx, entry, s.side), day, placebo, placeboRS, range, dayAvgRange, feats,
          rungTrades: RUNGS.map((_, r) => priceRung(kl, s.idx, entry, s.side, lad, r)),
        });
      }
    }
    return out;
  }

  const bars = { oos: buildSignals(PERIODS[0]), is: buildSignals(PERIODS[1]) };
  const obs = { oos: observe(bars.oos), is: observe(bars.is) };
  console.log(`gated signals: OOS ${obs.oos.length} · IS ${obs.is.length}\n`);

  // ── 1. The ladder — measured touch probability, per half, nothing fitted
  console.log("════════ 1. MFE LADDER · P(touch +kR before −1R), entry fixed ════════");
  console.log("rung      OOS       IS      both    (this is the ENTRY's true hit-rate curve)\n");
  console.log("READ WITH CARE: this curve is CAPPED at 150 bars (37.5h). The textbook benchmark");
  console.log("for a driftless walk, P = 1/(1+k), assumes no time limit, so comparing the two");
  console.log("directly makes the far rungs look artificially thin. Censoring is reported per");
  console.log("rung as TIME% in section 2; only the rungs with low TIME% can be read at all.\n");
  const touchP = new Map<number, { oos: number; is: number; both: number }>();
  for (let r = 0; r < RUNGS.length; r++) {
    const pOos = (obs.oos.filter((o) => o.lad.hit[r] >= 0).length / (obs.oos.length || 1)) * 100;
    const pIs = (obs.is.filter((o) => o.lad.hit[r] >= 0).length / (obs.is.length || 1)) * 100;
    const pBoth = ([...obs.oos, ...obs.is].filter((o) => o.lad.hit[r] >= 0).length / ((obs.oos.length + obs.is.length) || 1)) * 100;
    touchP.set(RUNGS[r], { oos: pOos, is: pIs, both: pBoth });
    console.log(`+${RUNGS[r].toFixed(1)}R   ${pct1(pOos).padStart(6)}   ${pct1(pIs).padStart(6)}   ${pct1(pBoth).padStart(6)}`);
  }

  // ── 2. Measured vs required — ONE inequality per rung, no fitting
  console.log("\n════════ 2. MEASURED vs REQUIRED · the viability test ════════");
  console.log("A rung is viable iff measured P > break-even P at the REAL cost.\n");
  console.log("rung   measured P   required P   verdict            TIME%   net/t(OOS)  net/t(IS)   both?");
  const viable: number[] = [];
  for (let r = 0; r < RUNGS.length; r++) {
    const k = RUNGS[r];
    const all = [...obs.oos, ...obs.is].map((o) => o.rungTrades[r]);
    const sOos = stats(obs.oos.map((o) => o.rungTrades[r]));
    const sIs = stats(obs.is.map((o) => o.rungTrades[r]));
    // cT / cS are MEASURED from the trades actually priced. Inventing them from a
    // guessed bar count (the first version used "4 bars to target, 8 to stop") is
    // the same class of error as the hand-typed fee this lab exists to correct.
    const tp = all.filter((t) => t.why === "TP");
    const rest = all.filter((t) => t.why !== "TP");
    const cT = tp.length ? tp.reduce((a, t) => a + t.cost, 0) / tp.length : 0;
    const cS = rest.length ? rest.reduce((a, t) => a + t.cost, 0) / rest.length : 0;
    const timeShare = (all.filter((t) => t.why === "TIME").length / (all.length || 1)) * 100;
    const measured = touchP.get(k)!.both;
    const reqP = ((1 + cS) / (k - cT + 1 + cS)) * 100;
    // The two-outcome break-even model only describes a pure ±race. Once a
    // meaningful share of non-touches are TIME exits — whose gross is not −1R —
    // the model no longer applies and the rung is reported as censored, not as a
    // verdict. This is the guard the far rungs needed.
    const modelled = timeShare <= 10;
    const ok = modelled && measured > reqP;
    if (ok && sOos.netPerT > 0 && sIs.netPerT > 0) viable.push(k);
    console.log(
      `+${k.toFixed(1)}R   ${pct1(measured).padStart(9)}     ${pct1(reqP).padStart(9)}   ` +
      `${(modelled ? (ok ? "  PASS  " : "  fail  ") : "  n/a censored  ")}   ${pct1(timeShare).padStart(4)}   ` +
      `${r3(sOos.netPerT).padStart(9)}   ${r3(sIs.netPerT).padStart(9)}   ` +
      `${modelled && sOos.netPerT > 0 && sIs.netPerT > 0 ? " YES" : "  — "}`,
    );
  }
  console.log(`\nrungs clearing BOTH the break-even inequality and both halves: ${viable.length ? viable.map((v) => `+${v}R`).join(" · ") : "none"}`);

  // ── 3. Exit-geometry comparison at the real cost, per half
  console.log("\n════════ 3. EXIT GEOMETRY · net R per trade, real cost, per half ════════");
  console.log("Fixed 1R stop throughout. 'LOCK 0.8' is the incumbent's current geometry.\n");
  console.log("geometry                       OOS net/t   IS net/t    both net/t   n       WR  noStop%");
  console.log("(noStop% = share of signals that never touched the stop inside the window — a");
  console.log(" censoring diagnostic, not an exit count for the target rows)\n");
  const geoms: { label: string; r: (o: Obs) => number }[] = [
    { label: "incumbent: lock 0.8R / TP 2R", r: (o) => o.incR },
    { label: "no lock: TP 1.0R", r: (o) => o.rungTrades[RUNGS.indexOf(1.0)].r },
    { label: "no lock: TP 1.5R", r: (o) => o.rungTrades[RUNGS.indexOf(1.5)].r },
    { label: "no lock: TP 2.0R", r: (o) => o.rungTrades[RUNGS.indexOf(2.0)].r },
    { label: "no lock: TP 3.0R", r: (o) => o.rungTrades[RUNGS.indexOf(3.0)].r },
    { label: "no lock: TP 4.0R", r: (o) => o.rungTrades[RUNGS.indexOf(4.0)].r },
    { label: "no lock: TP 6.0R", r: (o) => o.rungTrades[RUNGS.indexOf(6.0)].r },
  ];
  for (const g of geoms) {
    const f = (a: Obs[]) => {
      // exitIdx is BARS HELD for every row — never a mix of an absolute hit index
      // and a bar count, which is what made this row's maxDD meaningless before.
      const rs = a.map((o) => ({ k: 0, r: g.r(o), win: g.r(o) > 0, exitIdx: o.lad.barsHeld, bars: o.lad.barsHeld, why: "TP" as RungWhy, cost: 0 }));
      return stats(rs);
    };
    const oOos = f(obs.oos), oIs = f(obs.is), oBoth = f([...obs.oos, ...obs.is]);
    const timeShare = (obs.oos.concat(obs.is).filter((o) => o.lad.stopIdx < 0).length / (oBoth.n || 1)) * 100;
    console.log(
      `${g.label.padEnd(30)} ${r3(oOos.netPerT).padStart(9)}   ${r3(oIs.netPerT).padStart(8)}   ${r3(oBoth.netPerT).padStart(10)}   ${String(oBoth.n).padStart(5)}  ${pct1(oBoth.wr).padStart(4)}  ${pct1(timeShare).padStart(4)}`,
    );
  }
  console.log("\nincumbent geometry is priced with the same cost model here, so this row is a");
  console.log("like-for-like comparison against the previous lab's hand-typed 0.08R number.");
  const census = { stop: 0, lock: 0, tp: 0 };
  for (const o of [...obs.oos, ...obs.is]) census[ladderCensus(o)]++;
  const cn = [...obs.oos, ...obs.is].length;
  console.log("ladder census (NOT the ratchet's outcome — the ratchet exits at +0.8R on the");
  console.log("first retrace after +1R, so ladder-TP overstates ratchet-TP):");
  console.log(`  ladder MFE +1R touched ${((census.lock + census.tp) / cn * 100).toFixed(0)}% · +2R touched ${((census.tp / cn) * 100).toFixed(0)}% · never +1R ${((census.stop / cn) * 100).toFixed(0)}%`);

  // ── 4. PLACEBO NULL — is the excess edge the TRIGGER, or just the TAPE?
  console.log("\n════════ 4. GATED vs SAME-DAY PLACEBO · errors clustered by UTC day ════════");
  console.log("The ladder's ~+1.5pt excess over 1/(1+k) has no attribution without a null.");
  console.log("Placebo = an arbitrary entry on the SAME pair, SAME day, SAME side, so the");
  console.log("day's drift and the direction are held fixed and only TIMING is under test.\n");
  console.log("rung   gated P   placebo P   rand-side P      diff    cluster SE   naive SE       t  verdict");
  const joint = [...obs.oos, ...obs.is];
  for (let r = 0; r < RUNGS.length; r++) {
    const byDay = new Map<number, number[]>();
    let gatedSum = 0, placeboSum = 0, rsSum = 0, rsN = 0, used = 0;
    for (const o of joint) {
      if (!o.placebo.length) continue;
      const g = o.lad.hit[r] >= 0 ? 1 : 0;
      const pj = o.placebo.reduce((a, v) => a + v[r], 0) / o.placebo.length;
      gatedSum += g; placeboSum += pj; used++;
      for (const v of o.placeboRS) { rsSum += v[r]; rsN++; }
      const a = byDay.get(o.day);
      if (a) a.push(g - pj); else byDay.set(o.day, [g - pj]);
    }
    const gp = gatedSum / used, pp = placeboSum / used, prs = rsN ? rsSum / rsN : NaN;
    const diff = gp - pp;
    // Cluster-robust (sandwich) SE of the mean paired difference, clustered by day:
    // signals arrive in bursts and crypto pairs are cross-correlated, so the naive
    // binomial SE over n signals is far too small.
    let acc = 0;
    for (const arr of byDay.values()) {
      const mg = arr.reduce((a, b) => a + b, 0) / arr.length;
      acc += (arr.length * (mg - diff)) ** 2;
    }
    const se = Math.sqrt(acc) / used;
    const naive = Math.sqrt(Math.max(0, gp * (1 - gp)) / used);
    const t = se > 0 ? diff / se : 0;
    console.log(
      `+${RUNGS[r].toFixed(1)}R   ${pct1(gp * 100).padStart(6)}    ${pct1(pp * 100).padStart(8)}   ${pct1(prs * 100).padStart(9)}   ` +
      `   ${(diff >= 0 ? "+" : "−")}${(Math.abs(diff) * 100).toFixed(1)}pt  ` +
      ` ±${(se * 100).toFixed(1)}pt     ±${(naive * 100).toFixed(1)}pt   ${t.toFixed(2).padStart(6)}  ${Math.abs(t) >= 2 ? "real" : "NOISE"}`,
    );
  }
  console.log("\nDrift check: same-side placebo (61% at +1R) vs random-side placebo. If the");
  console.log("random-side level falls back toward the theoretical 50% for a fair race, then the");
  console.log("same-side placebo's elevation is the window's drift, and the PAIRED gated-vs-");
  console.log("same-side difference is drift-free and measures TIMING alone.");
  console.log("If a rung's t is inside ±2 the trigger's timing is not distinguishable from");
  console.log("random; if t is strongly NEGATIVE the trigger's timing is worse than random.");
  const withDay = joint.filter((o) => Number.isFinite(o.dayAvgRange));
  const meanRange = withDay.reduce((a, o) => a + o.range, 0) / (withDay.length || 1);
  const meanDayRange = withDay.reduce((a, o) => a + o.dayAvgRange, 0) / (withDay.length || 1);
  console.log(`\nentry-bar range check: gated mean ${(meanRange * 100).toFixed(3)}% vs same-day average `);
  console.log(`  ${(meanDayRange * 100).toFixed(3)}%  (ratio ${(meanRange / meanDayRange).toFixed(2)}×)`);
  console.log("  ≈1.0 means the trigger does not select unusually wide bars, so the stop-before-");
  console.log("  target tie-break is not asymmetric between gated and placebo. >>1.0 would mean");
  console.log("  part of the measured timing deficit is the tie-break rule, not the market.");

  // ── HTF ALIGNMENT + RSI — the two cited rules, each against its own null ──
  //
  // The book already gates on the 4H EMA75 and two advisor stacks. These are the
  // cited alternatives: the 4H (and 1H) MACD above zero for longs and below for
  // shorts, plus RSI(14) on the right side of 50. Same null as every other row —
  // the selected entries must beat a random same-day, same-side entry.
  console.log("\n════════ HTF ALIGNMENT + RSI · each row vs its own same-day same-side null ════════");
  console.log("LONG: HTF MACD line > 0, and/or RSI(14) > 50. SHORT mirrors. Promotion bar: diff > 0, t >= 2.\n");
  console.log("condition                             n   gatedP    gated − random     t     incR     OOS      IS   verdict");
  const htfObs = [...obs.oos, ...obs.is];
  const htfRung = RUNGS.indexOf(1.0);
  const htfIsDay = Math.floor(PERIODS[1].start / 86_400_000);
  const htfMean = (a: Obs[]) => (a.length ? a.reduce((s, o) => s + o.incR, 0) / a.length : NaN);
  const HTF_ROWS: { label: string; f: (o: Obs) => boolean }[] = [
    { label: "all gated (baseline)", f: () => true },
    { label: "+ 4H MACD above/below zero (cited)", f: (o) => o.feats.htf4h },
    { label: "+ 1H MACD above/below zero", f: (o) => o.feats.htf1h },
    { label: "+ 4H AND 1H MACD aligned", f: (o) => o.feats.htfAligned },
    { label: "+ RSI(14) 15m right of 50 (cited)", f: (o) => o.feats.rsi50 },
    { label: "+ 4H MACD AND RSI 50 (both cited)", f: (o) => o.feats.htf4hRsi },
    { label: "+ 4H MACD AND RSI 50 AND rising", f: (o) => o.feats.htf4hRsiUp },
  ];
  for (const c of HTF_ROWS) {
    const sub = htfObs.filter(c.f);
    const d = placeboDiff(sub, htfRung);
    const verdict = d.diff > 0 && d.t >= 2 ? "BEATS RANDOM" : "not better than random";
    console.log(
      `${c.label.padEnd(44)}${String(sub.length).padStart(5)}  ${pct1(d.gatedP).padStart(6)}   ` +
      `${(d.diff >= 0 ? "+" : "−")}${(Math.abs(d.diff) * 100).toFixed(1)}pt ±${(d.se * 100).toFixed(1)}`.padEnd(16) +
      `${d.t.toFixed(2).padStart(6)}   ${r3(htfMean(sub)).padStart(7)}  ` +
      `${r3(htfMean(sub.filter((o) => o.day < htfIsDay))).padStart(7)}  ${r3(htfMean(sub.filter((o) => o.day >= htfIsDay))).padStart(7)}   ${verdict}`,
    );
  }

  // ── 5. THE PROXY BOOK OVER THE WHOLE ERA — sequential, real costs
  //
  // WHAT THIS FIXES: earlier labs built one kl per HALF and then merged the two
  // signal lists into a "both" book. But a signal's `idx` indexes the kl it was
  // built from, so merging the two halves' signals and running them against one
  // half's kl silently points every later signal at the wrong bar. Symptom: the
  // "both" column came out at n≈OOS and net/t≈OOS, i.e. it was never the whole
  // era at all. The correct construction is ONE kl spanning the era, ONE signal
  // list, ONE sequential run — and the per-half view is a BUCKETING of the
  // resulting trades, never a separate run.
  console.log("\n════════ 5. PROXY BOOK · WHOLE ERA Mar01→Sep12, sequential, real costs ════════");
  console.log("proxy flip (15m MACD-hist) + 4H EMA75 gate + advisor, taker entry at next open,");
  console.log("PURE LOCK exit (1R stop, ratchet to +0.8R on a 1R touch, +2R target, 150-bar time stop),");
  console.log("one position per pair, 1h cooldown, point-in-time universe.\n");

  /** ONE kl per pair spanning the whole era, with its own signal list. */
  function buildEra(g: GateFlags): Map<string, { kl: Kline[]; sigs: Sig[] }> {
    const from = PERIODS[0].start - (WARMUP + 60) * TF_MS["15m"];
    const out = new Map<string, { kl: Kline[]; sigs: Sig[] }>();
    for (const p of DATA_PAIRS) {
      const raw = k15.get(p);
      if (!raw) continue;
      const kl = raw.filter((b) => b.openTime >= from && b.closeTime <= end);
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
        if (t < PERIODS[0].start || t > end) continue;
        if (!universeAt(p, t)) continue;
        if (!passes(p, s.side, t, g)) continue;
        sigs.push({ pair: p, idx: i + 1, side: s.side, t });
      }
      out.set(p, { kl, sigs });
    }
    return out;
  }

  function runBook(books: Map<string, { kl: Kline[]; sigs: Sig[] }>): BookTrade[] {
    const trades: BookTrade[] = [];
    for (const { kl, sigs } of books.values()) {
      let busyUntilIdx = -1, flatFrom = -Infinity;
      for (const s of sigs) {
        if (s.idx >= kl.length - 1) continue;
        if (s.idx <= busyUntilIdx) continue;
        if (s.t < flatFrom) continue;
        const ex = ratchetExit(kl, s.idx, kl[s.idx].open, s.side);
        trades.push({ pair: s.pair, side: s.side, t: s.t, exitTime: kl[ex.exitIdx].closeTime, r: ex.r, why: ex.why, cost: ex.cost });
        busyUntilIdx = ex.exitIdx;
        flatFrom = kl[ex.exitIdx].closeTime + COOLDOWN_MS;
      }
    }
    return trades;
  }

  const eraTrades = runBook(buildEra(SHIPPED));
  const era = bookStats(eraTrades);
  const maxLoss = eraTrades.reduce((a, t) => Math.min(a, t.r), 0);
  const days = (PERIODS[1].end - PERIODS[0].start) / 86_400_000;

  console.log(`trades ${era.n} over ${days.toFixed(0)} days  (${(era.n / days).toFixed(1)}/day across 20 pairs)`);
  console.log(`win rate ${pct1(era.wr)}   avg win ${r3(era.avgWin)}R   avg loss ${r3(era.avgLoss)}R   worst ${r3(maxLoss)}R`);
  console.log(`net ${r3(era.net)}R   net/trade ${r3(era.netPerT)}   max drawdown ${era.maxDD.toFixed(1)}R   profit factor ${era.pf.toFixed(3)}`);
  console.log(`gross ${r3(era.net + era.costPerT * era.n)}R   gross/trade ${r3(era.grossPerT)}   cost paid ${r3(era.costPerT * era.n)}R   cost/trade ${r3(era.costPerT)}`);

  const mix = { TP: 0, LOCK: 0, SL: 0, TIME: 0 } as Record<ExitWhy, number>;
  for (const t of eraTrades) mix[t.why]++;
  const mixShare = (v: number) => `${((v / (eraTrades.length || 1)) * 100).toFixed(0)}%`;
  console.log(`exit mix: TP ${mixShare(mix.TP)} · LOCK ${mixShare(mix.LOCK)} · SL ${mixShare(mix.SL)} · TIME ${mixShare(mix.TIME)}`);
  const byExit = (w: ExitWhy) => eraTrades.filter((t) => t.why === w);
  console.log(`  contribution: TP ${r3(byExit("TP").reduce((a, t) => a + t.r, 0))}R · LOCK ${r3(byExit("LOCK").reduce((a, t) => a + t.r, 0))}R · SL ${r3(byExit("SL").reduce((a, t) => a + t.r, 0))}R · TIME ${r3(byExit("TIME").reduce((a, t) => a + t.r, 0))}R`);

  console.log("\nhalf        trades   win%    net R     net/t    maxDD");
  for (const p of PERIODS) {
    const h = eraTrades.filter((t) => t.t >= p.start && t.t <= p.end);
    if (!h.length) continue;
    const hSum = h.reduce((a, t) => a + t.r, 0);
    let c = 0, pk = 0, dd = 0;
    for (const t of h) { c += t.r; if (c > pk) pk = c; if (pk - c > dd) dd = pk - c; }
    console.log(
      `${p.label.padEnd(12)}${String(h.length).padStart(5)}   ${pct1((h.filter((t) => t.r > 0).length / h.length) * 100).padStart(5)}   ${r3(hSum).padStart(8)}   ${r3(hSum / h.length).padStart(7)}   ${dd.toFixed(1).padStart(6)}R`,
    );
  }

  console.log("\nmonth     trades   win%    net R     net/t");
  // ── VOLUME CONFLUENCE — the cited MACD-volume rule, against its own null ──
  //
  // Volume LEVEL was already tested (volExpand: >= 1.5x the 20-bar mean) and lost.
  // This is volume TREND — a positive volume oscillator — plus the cited rule's
  // "not collapsing" half. The two halves are measured separately as well as
  // together, because one rule can hold two opposing effects, and only a row with
  // its own null can separate them.
  console.log("\n════════ VOLUME CONFLUENCE · the MACD-volume rule, each row vs its own null ════════");
  console.log("LONG: volume oscillator (EMA5 > EMA20 of volume) positive AND current volume >= 50% of");
  console.log("the previous bar's. SHORT mirrors the oscillator. Promotion bar: diff > 0 and t >= 2.\n");
  console.log("condition                             n   gatedP    gated − random     t     incR     OOS      IS   verdict");
  const volObs = [...obs.oos, ...obs.is];
  const volRung = RUNGS.indexOf(1.0);
  const volIsDay = Math.floor(PERIODS[1].start / 86_400_000);
  const volMean = (a: Obs[]) => (a.length ? a.reduce((s, o) => s + o.incR, 0) / a.length : NaN);
  const VOL_ROWS: { label: string; f: (o: Obs) => boolean }[] = [
    { label: "all gated (baseline)", f: () => true },
    { label: "+ vol oscillator > 0", f: (o) => o.feats.volOscPos },
    { label: "+ vol >= 50% of prev bar", f: (o) => o.feats.volHoldPrev },
    { label: "+ osc > 0 AND vol >= 50% prev (cited)", f: (o) => o.feats.volOscAndHold },
    { label: "+ osc > 0 AND vol >= 1.5x mean (spike)", f: (o) => o.feats.volOscAndSpike },
  ];
  for (const c of VOL_ROWS) {
    const sub = volObs.filter(c.f);
    const d = placeboDiff(sub, volRung);
    const verdict = d.diff > 0 && d.t >= 2 ? "BEATS RANDOM" : "not better than random";
    console.log(
      `${c.label.padEnd(44)}${String(sub.length).padStart(5)}  ${pct1(d.gatedP).padStart(6)}   ` +
      `${(d.diff >= 0 ? "+" : "−")}${(Math.abs(d.diff) * 100).toFixed(1)}pt ±${(d.se * 100).toFixed(1)}`.padEnd(16) +
      `${d.t.toFixed(2).padStart(6)}   ${r3(volMean(sub)).padStart(7)}  ` +
      `${r3(volMean(sub.filter((o) => o.day < volIsDay))).padStart(7)}  ${r3(volMean(sub.filter((o) => o.day >= volIsDay))).padStart(7)}   ${verdict}`,
    );
  }

  const months = new Map<string, BookTrade[]>();
  for (const t of eraTrades) {
    const k = new Date(t.t).toISOString().slice(0, 7);
    const a = months.get(k); if (a) a.push(t); else months.set(k, [t]);
  }
  for (const k of [...months.keys()].sort()) {
    const m = months.get(k)!;
    const mSum = m.reduce((a, t) => a + t.r, 0);
    console.log(
      `${k.padEnd(10)}${String(m.length).padStart(5)}   ${pct1((m.filter((t) => t.r > 0).length / m.length) * 100).padStart(5)}   ${r3(mSum).padStart(8)}   ${r3(mSum / m.length).padStart(7)}`,
    );
  }

  // ── CONFLUENCE CONDITIONERS — can a filter fix the timing?
  //
  // A confluence indicator can only SELECT a subset of the same trigger's signals;
  // it cannot change what the trigger does. So the question is not whether the
  // filtered backtest looks better — that is how every false positive in this
  // project began — but whether the selected entries beat a random entry on the
  // SAME pair, SAME day, SAME side. Each row carries its own placebo null and a
  // day-clustered t, which no earlier confluence test in this project ever had.
  console.log(COST_LAB_ERR);
  const IS_DAY = Math.floor(PERIODS[1].start / 86_400_000);
  const jointObs = [...obs.oos, ...obs.is];
  const idx1 = RUNGS.indexOf(1.0);
  const meanInc = (a: Obs[]) => (a.length ? a.reduce((s, o) => s + o.incR, 0) / a.length : NaN);
  const COND: { label: string; f: (o: Obs) => boolean }[] = [
    { label: "all gated (baseline)", f: () => true },
    { label: "+ EMA50 price side", f: (o) => o.feats.ema50Align },
    { label: "+ EMA50 side AND slope", f: (o) => o.feats.ema50Trend },
    { label: "+ volume >=1.5x 20-bar mean", f: (o) => o.feats.volExpand },
    { label: "+ wide entry bar (> day avg)", f: (o) => o.feats.wideBar },
    { label: "+ EMA50 trend AND volume", f: (o) => o.feats.ema50TrendVol },
  ];
  for (const c of COND) {
    const sub = jointObs.filter(c.f);
    const d = placeboDiff(sub, idx1);
    const oos = meanInc(sub.filter((o) => o.day < IS_DAY));
    const iss = meanInc(sub.filter((o) => o.day >= IS_DAY));
    const verdict = d.diff > 0 && d.t >= 2 ? "BEATS RANDOM" : "not better than random";
    console.log(
      `${c.label.padEnd(33)}${String(sub.length).padStart(5)}  ${pct1(d.gatedP).padStart(6)}   ` +
      `${(d.diff >= 0 ? "+" : "−")}${(Math.abs(d.diff) * 100).toFixed(1)}pt ±${(d.se * 100).toFixed(1)}`.padEnd(16) +
      `${d.t.toFixed(2).padStart(6)}   ${r3(meanInc(sub)).padStart(7)}  ${r3(oos).padStart(7)}  ${r3(iss).padStart(7)}   ${verdict}`,
    );
  }

  // ── 6. GATE ABLATION — what do the 4H EMA75 and the two advisors contribute?
  console.log("\n════════ 6. GATE ABLATION · whole era, same harness, only the flags differ ════════");
  console.log("Each arm is the identical sequential book; the gates are the only difference.\n");
  console.log("variant                                  trades   win%    net R    net/t   gross/t  cost/t   maxDD    PF");
  const ARMS: { label: string; g: GateFlags }[] = [
    { label: "raw proxy flip (no gates)", g: { ema75: false, adv4h: false, adv1h: false } },
    { label: "+ 4H EMA75", g: { ema75: true, adv4h: false, adv1h: false } },
    { label: "+ 4H EMA75 + 4H advisor", g: { ema75: true, adv4h: true, adv1h: false } },
    { label: "+ 4H EMA75 + 1H advisor", g: { ema75: true, adv4h: false, adv1h: true } },
    { label: "SHIPPED: EMA75 + 4H + 1H advisor", g: SHIPPED },
    { label: "advisors only (no EMA75)", g: { ema75: false, adv4h: true, adv1h: true } },
  ];
  const armStats = new Map<string, BookStats>();
  for (const a of ARMS) {
    const s = bookStats(runBook(buildEra(a.g)));
    armStats.set(a.label, s);
    console.log(
      `${a.label.padEnd(40)}${String(s.n).padStart(5)}   ${pct1(s.wr).padStart(5)}   ${r3(s.net).padStart(8)}   ${r3(s.netPerT).padStart(7)}   ${r3(s.grossPerT).padStart(7)}  ${r3(s.costPerT).padStart(6)}   ${s.maxDD.toFixed(0).padStart(5)}R  ${s.pf.toFixed(3)}`,
    );
  }
  console.log("\nMARGINAL EFFECT — what each gate does against the arm it is added to:");
  const show = (from: string, to: string) => {
    const a = armStats.get(from)!, b = armStats.get(to)!;
    console.log(
      `  ${to.padEnd(40)} net/t ${r3(b.netPerT - a.netPerT).padStart(7)}   n ${String(b.n - a.n).padStart(5)}   (${a.n} → ${b.n})`,
    );
  };
  show("raw proxy flip (no gates)", "+ 4H EMA75");
  show("+ 4H EMA75", "+ 4H EMA75 + 4H advisor");
  show("+ 4H EMA75", "+ 4H EMA75 + 1H advisor");
  show("+ 4H EMA75", "SHIPPED: EMA75 + 4H + 1H advisor");

  console.log("\nSAME-HALF VIEW — does any arm change the sign in either half?");
  console.log("arm                                      OOS net/t   IS net/t   OOS n   IS n");
  for (const a of [ARMS[0], ARMS[1], ARMS[ARMS.length - 1]]) {
    const ts = runBook(buildEra(a.g));
    const o = bookStats(ts.filter((t) => t.t < PERIODS[1].start));
    const i = bookStats(ts.filter((t) => t.t >= PERIODS[1].start));
    console.log(
      `${a.label.padEnd(40)} ${r3(o.netPerT).padStart(9)}   ${r3(i.netPerT).padStart(8)}   ${String(o.n).padStart(6)}  ${String(i.n).padStart(6)}`,
    );
  }

  console.log("\nDRIFT BASELINE for scale, from section 4 (same-side placebo on this tape):");
  console.log("  a random same-day, same-side entry touches +1R before −1R 61% of the time;");
  console.log("  the proxy reaches it 52%. So the book's P&L should be read against a tape that");
  console.log("  already pays to be long, not against zero.");

  console.log(`\nelapsed ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

/** Diagnostic retained: a row that disagrees with its own census does not ship. */
function ladderCensus(o: Obs): "stop" | "lock" | "tp" {
  const r1 = o.lad.hit[RUNGS.indexOf(1.0)];
  const r2 = o.lad.hit[RUNGS.indexOf(2.0)];
  if (r1 < 0 && r2 < 0) return "stop";
  if (r2 >= 0) return "tp";
  return "lock";
}

main().catch((e) => { console.error("stable-p lab failed:", e); process.exit(1); });
