/**
 * TWO-SIDED SCORE LAB (2026-09-22) — `bun run backtest:2sided`
 *
 * THE QUESTION
 * The paper-ledger entry audit (166 trades joined to their stored signal rows)
 * found the score's own TWO-SIDED read separates winners from losers while
 * every market-state feature measured at the entry candle is flat (|t| < 1.5):
 *
 *     opposing-side score   wins -17.4  losses -12.0   t = -2.89
 *     score margin |L-S|    wins  52.6  losses  42.8   t = +2.63
 *     decisiveness (m/sum)  wins   .98  losses    .94  t = +1.94
 *     flowBias              wins  .422  losses   .247  t = +2.10
 *     imbalance             wins  .051  losses   .003  t = +1.24
 *     spread / ATR / EMA-spread / dist-to-SR             |t| <= 1.5
 *
 * and the shape lived in the TAILS — the ambiguous fifth was the only
 * unprofitable bucket (-0.062 R/t, 33% WR) and the decisive fifth the best
 * (+0.935 R/t, 68% WR).
 *
 * n = 166 with ~10 features tried is not evidence: noise over 10 arms throws a
 * best arm at |t| ~ 2.0-2.3. So this lab asks ONE question, with the margin
 * gate HELD OUT of the entry rule and the margin used ONLY as a measured term:
 *
 *     does the two-sided read predict R at full sample, and does the tail
 *     structure survive?
 *
 * WHY THIS IS NOT A 6-MONTH BACKTEST (and provably cannot be)
 * The 6-month kline grid (run-6m-rlock-backtest.ts) cannot carry this idea —
 * its header documents that the entry score needs order-flow and order-book
 * inputs that do not exist in historical klines. It is worse than "the data is
 * missing", and Part 2 below PROVES how much worse. The margin decomposes as
 *
 *   margin = ownScore - oppScore
 *          = 26 (EMA trend) +- 6 (EMA gap)
 *            + 2*bookWeight*imbalance + 2*flowWeight*flowBias
 *            + (RSI-pullback bonus, if armed)
 *
 * because every SHARED penalty (spread +4 / -14, ATR spike -28, missing vol
 * -20) is applied to BOTH scores and cancels in the margin EXACTLY. So the
 * margin is (a) immune to the shared-penalty level pollution that makes
 * `minScore` a mixed quantity, and (b) driven almost entirely by the two L1
 * flow terms. Worse for the kline route: inside the entered population the
 * trend term is a NEAR-CONSTANT, because the hard trend gate already requires
 * emaFast > emaSlow for a LONG (and < for a SHORT) — so it contributes +26 to
 * almost every long and -26 to almost every short. A kline-only test of the
 * margin is therefore vacuous by construction: the entire discriminating part
 * of the number is order-flow, which exists for 17 days only.
 *
 * SO THE FULL SAMPLE IS: `marketData:exportLayer1Ticks` — the L1 snapshot
 * archive cleanup.ts retains for 60 days (L1_MAX_AGE_MS). That query exists
 * for precisely this job ("a lab script can join them to 15m candles and score
 * with the real computeLayer2Signal"). The archive actually spans 2026-09-05
 * to 2026-09-22 (17 days), 5-min cadence, 20 pairs: it turns n = 166 into
 * n = thousands, which is the only full-sample test of this idea that exists.
 *
 * WHAT IT IS NOT: an out-of-period test. The window OVERLAPS the 166-trade
 * sample, so this raises the sample size and tests the noise explanation — it
 * does not establish generalization to other regimes. The only generalization
 * test available is the IS/OOS time split inside the window (Part 4).
 *
 * METHOD
 *   1. Page the L1 archive. For every (pair, 15m signal bar) take the L1 read
 *      known at the moment that bar closed (last tick <= closeTime) — the same
 *      closed-candle discipline the engine uses.
 *   2. Score with the REAL computeLayer2Signal under the paper config
 *      (resolvePaperConfig -> funding "off"), on the last 400 closed 15m bars
 *      = EMA_KLINE_BARS exactly as strategyEngine fetches them. The entry gate
 *      is UNCHANGED. The margin never gates anything here.
 *   3. One observation per FRESH setup (the gate flips ON after being off), so
 *      consecutive bars of one setup are not counted as separate evidence —
 *      pseudo-replication would inflate every |t| below.
 *   4. Exit with backtest.ts's own tpMode "rlock" semantics: adverse-first
 *      within-bar ordering (stop, then trail rung, then max target), peak taken
 *      from bar.high, book at the rung. Params = the shipped lock
 *      1.5R / 0.25 / 6R. R is GROSS, (exit - entry) / (entry * stopLossPct%),
 *      matching liveTrades.realizedR so the two tables are comparable.
 *
 * PROMOTION BAR: the top-vs-bottom contrast is tested with a DAY-PAIRED t
 * (per-day mean R in Q5 minus per-day mean R in Q1) — the repo's convention —
 * so cross-pair and within-day dependence cannot buy significance. Read every
 * t against the multiple-comparisons threshold: with k arms, noise's own best
 * arm reaches |t| ~ sqrt(2 ln k).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { execSync } from "node:child_process";
import { getCachedKlines, type CachedKline } from "./kline-cache";
import {
  computeLayer2Signal,
  resolvePaperConfig,
  resolveFundingRate,
  type StrategyConfig,
} from "./layer2-signal";

const LAB_DIR = path.join(process.cwd(), "data", "lab");
const L1_DIR = path.join(LAB_DIR, "2sided-l1");
const CONFIG_JSON = path.join(LAB_DIR, "2sided-config.json");
const OUT_JSON = path.join(LAB_DIR, "2sided-score-lab.json");

const EMA_KLINE_BARS = 400; // strategyEngine.EMA_KLINE_BARS
const MIN_BARS = 60; // strategyEngine.EMA_MIN_BARS
const L1_MAX_STALE_MS = 20 * 60_000; // accept an L1 read up to 20 min old
const FWD_BARS = 192; // 48h of 15m — every observed outcome is fully resolved
const L1_LIMIT = 576; // exportLayer1Ticks max page

// ── L1 archive paging ────────────────────────────────────────────────────────
// Compact export shape (marketData.ts:exportLayer1Ticks):
//   rows: [ timestamp, [ [pair, imbalance, flowBias, spreadPct, atrPct,
//                         candleRangePct, vol24h, fundingRate, fundingValid],
//                         ... ] ]
type L1PairRow = [string, number, number, number, number, number, number, number, number];
type L1Tick = [number, L1PairRow[]];

type L1Page = { rows: L1Tick[]; count: number; nextStart: number | null };

function loadL1Ticks(verbose: boolean): L1Tick[] {
  fs.mkdirSync(L1_DIR, { recursive: true });
  const merged: L1Tick[] = [];
  let start = 0;
  for (let page = 0; page < 400; page++) {
    const file = path.join(L1_DIR, `p${String(page).padStart(3, "0")}.json`);
    let payload: L1Page;
    if (fs.existsSync(file)) {
      payload = JSON.parse(fs.readFileSync(file, "utf8")) as L1Page;
    } else {
      const out = execSync(
        `bunx convex run marketData:exportLayer1Ticks '{"startMs":${start},"endMs":99999999999999,"limit":${L1_LIMIT}}'`,
        { cwd: process.cwd(), encoding: "utf8", maxBuffer: 512 * 1024 * 1024 },
      );
      payload = JSON.parse(out) as L1Page;
      fs.writeFileSync(file, JSON.stringify(payload));
      if (verbose && payload.count > 0) {
        const t = payload.rows[payload.rows.length - 1]![0];
        console.log(`  fetched page ${page}: ${payload.count} ticks -> ${new Date(t).toISOString()}`);
      }
    }
    for (const row of payload.rows) merged.push(row);
    if (payload.nextStart == null) break;
    start = payload.nextStart;
  }
  merged.sort((a, b) => a[0] - b[0]);
  return merged;
}

function loadConfig(): StrategyConfig {
  let raw: string;
  if (fs.existsSync(CONFIG_JSON)) {
    raw = fs.readFileSync(CONFIG_JSON, "utf8");
  } else {
    raw = execSync(`bunx convex run strategyEngine:getConfig '{"book":"paper"}'`, {
      cwd: process.cwd(),
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
    fs.writeFileSync(CONFIG_JSON, raw);
  }
  return resolvePaperConfig(JSON.parse(raw) as Record<string, any>);
}

// ── Per-pair L1 series with a binary search ──────────────────────────────────
type PairSeries = { ts: number[]; rows: L1PairRow[] };

function buildSeries(ticks: L1Tick[]): Map<string, PairSeries> {
  const byPair = new Map<string, PairSeries>();
  for (const [ts, pairs] of ticks) {
    for (const row of pairs) {
      let s = byPair.get(row[0]);
      if (!s) {
        s = { ts: [], rows: [] };
        byPair.set(row[0], s);
      }
      s.ts.push(ts);
      s.rows.push(row);
    }
  }
  return byPair;
}

/** Last L1 read at or before `t`, within L1_MAX_STALE_MS. Null when stale. */
function l1At(s: PairSeries, t: number): L1PairRow | null {
  let lo = 0;
  let hi = s.ts.length - 1;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (s.ts[mid]! <= t) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (best < 0) return null;
  if (t - s.ts[best]! > L1_MAX_STALE_MS) return null;
  return s.rows[best]!;
}

// ── Exit simulation — backtest.ts tpMode "rlock", verbatim semantics ─────────
type Exit = { r: number; reason: string; bars: number; peakR: number };

function simulateExit(args: {
  side: "LONG" | "SHORT";
  entry: number;
  sl: number;
  riskDist: number;
  fwd: CachedKline[];
  lockStartR: number;
  lockStepR: number;
  lockMaxR: number;
}): Exit {
  const { side, entry, sl, riskDist, fwd, lockStartR, lockStepR, lockMaxR } = args;
  const long = side === "LONG";
  const sign = long ? 1 : -1;
  const maxPrice = entry + sign * riskDist * lockMaxR;
  const done = (price: number, reason: string, bars: number, peakR: number): Exit => ({
    r: ((price - entry) * sign) / riskDist,
    reason,
    bars,
    peakR,
  });

  let peakR = 0;
  let lockPrice = 0;
  const n = Math.min(fwd.length, FWD_BARS);
  for (let k = 0; k < n; k++) {
    const bar = fwd[k]!;
    // Conservative within-bar ordering: adverse exits before favourable ones.
    if (long ? bar.low <= sl : bar.high >= sl) return done(sl, "Stop Loss", k + 1, peakR);
    if (lockPrice !== 0 && (long ? bar.low <= lockPrice : bar.high >= lockPrice)) {
      return done(lockPrice, "Trail Lock", k + 1, peakR);
    }
    if (long ? bar.high >= maxPrice : bar.low <= maxPrice) {
      return done(maxPrice, "Max Target", k + 1, peakR);
    }
    const barPeakR = long ? (bar.high - entry) / riskDist : (entry - bar.low) / riskDist;
    if (barPeakR > peakR) peakR = barPeakR;
    if (peakR >= lockStartR) {
      const lockR = lockStartR + Math.floor((peakR - lockStartR) / lockStepR) * lockStepR;
      const newLock = entry + sign * riskDist * lockR;
      if (lockPrice === 0 || (long ? newLock > lockPrice : newLock < lockPrice)) {
        lockPrice = newLock;
      }
    }
  }
  const last = n > 0 ? fwd[n - 1]! : null;
  return done(last ? last.close : entry, "End of data", n, peakR);
}

// ── Observation ──────────────────────────────────────────────────────────────
type Obs = {
  pair: string;
  t: number; // signal bar closeTime = decision time
  day: string; // UTC day key, for the day-paired t
  side: "LONG" | "SHORT";
  ownScore: number;
  oppScore: number;
  margin: number;
  decisiveness: number;
  // margin decomposition (see header) — proves what the number is made of
  dTrend: number;
  dGap: number;
  dBook: number;
  dFlow: number;
  dResid: number;
  imbalance: number;
  flowBias: number;
  spreadPct: number;
  atrPct: number;
  entryPrice: number;
  riskDist: number;
  r: number;
  reason: string;
  bars: number;
  peakR: number;
};

// ── Stats ────────────────────────────────────────────────────────────────────
function mean(xs: number[]): number {
  return xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length;
}
function variance(xs: number[]): number {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  return xs.reduce((a, b) => a + (b - m) * (b - m), 0) / (xs.length - 1);
}
const sd = (xs: number[]): number => Math.sqrt(variance(xs));

/** Welch t on a feature between the win group and the loss group. */
function welchT(a: number[], b: number[]): number {
  if (a.length < 2 || b.length < 2) return 0;
  const se = Math.sqrt(variance(a) / a.length + variance(b) / b.length);
  return se === 0 ? 0 : (mean(a) - mean(b)) / se;
}

/** Pearson-correlation t of a feature against R (df = n - 2). */
function corrT(xs: number[], ys: number[]): number {
  const n = xs.length;
  if (n < 3) return 0;
  const mx = mean(xs);
  const my = mean(ys);
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i]! - mx;
    const dy = ys[i]! - my;
    sxy += dx * dy;
    sxx += dx * dx;
    syy += dy * dy;
  }
  if (sxx === 0 || syy === 0) return 0;
  const r = sxy / Math.sqrt(sxx * syy);
  const clipped = Math.max(-0.999999, Math.min(0.999999, r));
  return clipped * Math.sqrt((n - 2) / (1 - clipped * clipped));
}

/**
 * BLOCK-PAIRED t on the top-vs-bottom quintile contrast: within each block,
 * the mean R of the top bucket minus the mean R of the bottom bucket, then a
 * one-sample t over blocks. Dependence inside a block (shared tape, correlated
 * bars) is absorbed by the block, which is why this — not the naive Welch t —
 * is the promotion bar.
 *
 * Two blockings are reported because they fail in opposite directions:
 *   day      — conservative: absorbs cross-pair correlation too, but yields
 *              only ~13 blocks in this window (thin, low power).
 *   pair-day — 122+ blocks (real power) but treats pairs as independent, so it
 *              is anti-conservative if the whole tape moves together.
 * A claim needs to survive the day blocking to be carried forward.
 */
function pairedT(
  top: Obs[],
  bottom: Obs[],
  key: (o: Obs) => string,
): { t: number; blocks: number; diffs: number[] } {
  const byBlock = new Map<string, { a: number[]; b: number[] }>();
  for (const o of top) {
    const e = byBlock.get(key(o)) ?? { a: [], b: [] };
    e.a.push(o.r);
    byBlock.set(key(o), e);
  }
  for (const o of bottom) {
    const e = byBlock.get(key(o)) ?? { a: [], b: [] };
    e.b.push(o.r);
    byBlock.set(key(o), e);
  }
  const diffs: number[] = [];
  for (const e of byBlock.values()) {
    if (e.a.length > 0 && e.b.length > 0) diffs.push(mean(e.a) - mean(e.b));
  }
  if (diffs.length < 2) return { t: 0, blocks: diffs.length, diffs };
  const se = sd(diffs) / Math.sqrt(diffs.length);
  return { t: se === 0 ? 0 : mean(diffs) / se, blocks: diffs.length, diffs };
}

const dayPairedT = (top: Obs[], bottom: Obs[]): ReturnType<typeof pairedT> =>
  pairedT(top, bottom, (o) => o.day);
const pairDayPairedT = (top: Obs[], bottom: Obs[]): ReturnType<typeof pairedT> =>
  pairedT(top, bottom, (o) => `${o.pair}|${o.day}`);

/** Share of observations sitting on the feature's single most common value. */
function degeneracy(obs: Obs[], key: (o: Obs) => number): number {
  const counts = new Map<number, number>();
  for (const o of obs) {
    const v = key(o);
    counts.set(v, (counts.get(v) ?? 0) + 1);
  }
  let top = 0;
  for (const c of counts.values()) if (c > top) top = c;
  return obs.length === 0 ? 0 : top / obs.length;
}

function quintiles(obs: Obs[], key: (o: Obs) => number): Obs[][] {
  const sorted = [...obs].sort((a, b) => key(a) - key(b));
  const out: Obs[][] = [[], [], [], [], []];
  sorted.forEach((o, i) => out[Math.min(4, Math.floor((i * 5) / sorted.length))]!.push(o));
  return out;
}

const f2 = (x: number): string => (Number.isFinite(x) ? x.toFixed(2) : "  -  ");
/** Coerce an exported L1 field to a finite number (Convex rows can omit one). */
const nn = (x: unknown): number => (typeof x === "number" && Number.isFinite(x) ? x : NaN);
const f3 = (x: number): string => (Number.isFinite(x) ? x.toFixed(3) : "   -   ");
const iso = (t: number): string => new Date(t).toISOString().slice(0, 16).replace("T", " ");

// ── Main ─────────────────────────────────────────────────────────────────────
async function main(): Promise<void> {
  const L: string[] = [];
  const w = (s = ""): void => {
    L.push(s);
    console.log(s);
  };

  const cfg = loadConfig();
  w("=".repeat(78));
  w("TWO-SIDED SCORE LAB — does the score's two-sided read predict R at full sample?");
  w("=".repeat(78));
  w(`config: emaFast ${cfg.emaFast} / emaSlow ${cfg.emaSlow} · gapThreshold ${cfg.gapThreshold}`);
  w(`        bookWeight ${cfg.bookWeight} · flowWeight ${cfg.flowWeight} · fundingMode ${cfg.fundingMode}`);
  w(`        minScore ${cfg.minScore} · minGap ${cfg.minGap} · stopLossPct ${cfg.stopLossPct}%`);
  w(`        rsiPullbackMode ${cfg.rsiPullbackMode} (weight ${cfg.rsiPullbackWeight}) · longTrendGate ${cfg.longTrendGate} · shortTrendGate ${cfg.shortTrendGate}`);
  w(`        lock ${cfg.trailLockStartR}R / ${cfg.trailLockStepR} / ${cfg.trailLockMaxR}R`);
  w();

  w("Loading L1 snapshot archive (marketData:exportLayer1Ticks, paged + cached)...");
  const ticks = loadL1Ticks(true);
  if (ticks.length === 0) {
    w("No L1 ticks available — cannot run.");
    return;
  }
  const t0 = ticks[0]![0];
  const t1 = ticks[ticks.length - 1]![0];
  const series = buildSeries(ticks);
  w(`  ${ticks.length} ticks · ${series.size} pairs · ${iso(t0)} -> ${iso(t1)} UTC (${((t1 - t0) / 86400000).toFixed(1)} days)`);
  w();

  // Outcome-completeness bound: only score bars with FWD_BARS of forward data,
  // so no outcome is right-censored by the end of the kline record.
  const allBars = new Map<string, CachedKline[]>();
  for (const pair of series.keys()) {
    allBars.set(pair, await getCachedKlines(pair, "15m", { localOnly: true }));
  }
  const winStart = t0;
  // PER-PAIR outcome bound: score a bar only if THAT pair has FWD_BARS of
  // forward data, so no outcome is right-censored by the end of its record.
  // This must not be a global min across pairs — one pair whose cache ends
  // early would truncate the entire window (it did: 13 days -> 5 on the first
  // run, which left the day-paired test with 6 blocks and no power).
  const fwdMs = FWD_BARS * 15 * 60_000;

  const obs: Obs[] = [];
  let barsScored = 0;
  let staleSkipped = 0;
  let warmupSkipped = 0;
  let gatedBars = 0;
  const vetoCounts: Record<string, number> = {};

  for (const [pair, s] of series) {
    const bars = allBars.get(pair) ?? [];
    if (bars.length < MIN_BARS) continue;
    const pairLast = bars[bars.length - 1]!.closeTime;
    const winEnd = Math.min(t1, pairLast - fwdMs);
    let prevGated = false;
    for (let i = 0; i < bars.length; i++) {
      const bar = bars[i]!;
      if (bar.closeTime < winStart || bar.closeTime > winEnd) continue;
      const m = l1At(s, bar.closeTime);
      if (!m) {
        staleSkipped++;
        prevGated = false;
        continue;
      }
      const from = Math.max(0, i + 1 - EMA_KLINE_BARS);
      const closes = bars.slice(from, i + 1).map((b) => b.close);
      if (closes.length < MIN_BARS) {
        warmupSkipped++;
        continue;
      }
      const imb = nn(m[1]);
      const flow = nn(m[2]);
      const spread = nn(m[3]);
      const atr = nn(m[4]);
      const range = nn(m[5]);
      const vol = nn(m[6]);
      if (![imb, flow, spread, atr, range, vol].every(Number.isFinite)) {
        staleSkipped++;
        prevGated = false;
        continue;
      }
      const funding = resolveFundingRate(m[7], m[8] === 1);
      const sig = computeLayer2Signal(
        closes,
        imb,
        flow,
        funding,
        atr,
        range,
        spread,
        vol,
        cfg,
      );
      barsScored++;
      const gated = sig.side !== null;
      if (!gated) {
        if (sig.trendBlocked) vetoCounts["trend gate"] = (vetoCounts["trend gate"] ?? 0) + 1;
        else if (sig.stretchBlocked) vetoCounts["EMA stretch"] = (vetoCounts["EMA stretch"] ?? 0) + 1;
        else if (sig.rsiLongBlocked) vetoCounts["RSI(7) wick guard"] = (vetoCounts["RSI(7) wick guard"] ?? 0) + 1;
        else if (sig.rsiPullbackBlocked) vetoCounts["RSI pullback"] = (vetoCounts["RSI pullback"] ?? 0) + 1;
        else if (sig.blockers.length > 0) vetoCounts[`blocker: ${sig.blockers[0]}`] = (vetoCounts[`blocker: ${sig.blockers[0]}`] ?? 0) + 1;
        else vetoCounts["score below minScore / minGap"] = (vetoCounts["score below minScore / minGap"] ?? 0) + 1;
        prevGated = false;
        continue;
      }
      gatedBars++;
      // Same setup continuing on a later bar is not independent evidence.
      if (prevGated) continue;
      prevGated = true;

      const side = sig.side;
      if (side === null) continue; // unreachable: the gate passed above
      const ownScore = side === "LONG" ? sig.longScore : sig.shortScore;
      const oppScore = side === "LONG" ? sig.shortScore : sig.longScore;
      const margin = ownScore - oppScore;
      const denom = Math.abs(ownScore) + Math.abs(oppScore);
      const decisiveness = denom > 0 ? margin / denom : 0;

      // Margin decomposition (header formula). dResid must be ~0 or the
      // formula is wrong — reported as a check in Part 2.
      const emaGapPct =
        sig.emaSlow > 0 ? ((sig.emaFast - sig.emaSlow) / sig.emaSlow) * 100 : 0;
      const trendUp = sig.emaFast > sig.emaSlow;
      const dTrend = side === "LONG" ? (trendUp ? 26 : -26) : trendUp ? -26 : 26;
      const gapUp = emaGapPct > cfg.gapThreshold;
      const gapDn = emaGapPct < -cfg.gapThreshold;
      const dGap = side === "LONG" ? (gapUp ? 6 : gapDn ? -6 : 0) : gapDn ? 6 : gapUp ? -6 : 0;
      // dTrend/dGap already carry the side sign. The flow terms below are the
      // LONG-side (L-S) contributions: `longScore += imbScore; shortScore -=
      // imbScore` adds +2*imbScore to L-S, which is -2*imbScore for a SHORT
      // (whose margin is S-L). Missing this flip inflated the residual to 60%
      // of the margin's variance on the first run and made the decomposition
      // check fail — which is exactly what that check is for.
      const sgn = side === "LONG" ? 1 : -1;
      const dBook = sgn * 2 * cfg.bookWeight * imb;
      const dFlow = sgn * 2 * cfg.flowWeight * flow;
      const dResid = margin - (dTrend + dGap + dBook + dFlow);

      const entryPrice = bar.close;
      const riskDist = entryPrice * (cfg.stopLossPct / 100);
      const sl = side === "LONG" ? entryPrice - riskDist : entryPrice + riskDist;
      const exit = simulateExit({
        side,
        entry: entryPrice,
        sl,
        riskDist,
        fwd: bars.slice(i + 1),
        lockStartR: cfg.trailLockStartR,
        lockStepR: cfg.trailLockStepR,
        lockMaxR: cfg.trailLockMaxR,
      });

      obs.push({
        pair,
        t: bar.closeTime,
        day: new Date(bar.closeTime).toISOString().slice(0, 10),
        side,
        ownScore,
        oppScore,
        margin,
        decisiveness,
        dTrend,
        dGap,
        dBook,
        dFlow,
        dResid,
        imbalance: imb,
        flowBias: flow,
        spreadPct: spread,
        atrPct: atr,
        entryPrice,
        riskDist,
        r: exit.r,
        reason: exit.reason,
        bars: exit.bars,
        peakR: exit.peakR,
      });
    }
  }

  obs.sort((a, b) => a.t - b.t);
  const wins = obs.filter((o) => o.r > 0);
  const losses = obs.filter((o) => o.r <= 0);
  const days = [...new Set(obs.map((o) => o.day))].sort();

  w("-".repeat(78));
  w("PART 1 — SAMPLE CONSTRUCTION");
  w("-".repeat(78));
  w(`scored (pair, 15m bar) cells        ${barsScored}`);
  w(`  skipped: stale L1 read            ${staleSkipped}`);
  w(`  skipped: EMA warmup               ${warmupSkipped}`);
  w(`gate PASSED (any bar)               ${gatedBars}`);
  w(`FRESH setups = observations         ${obs.length}`);
  w(`window analysed                     ${iso(obs[0]?.t ?? 0)} -> ${iso(obs[obs.length - 1]?.t ?? 0)} UTC`);
  w(`  (bounded below by the L1 archive, above by last bar - ${FWD_BARS} fwd bars: no censored outcome)`);
  w(`UTC days ${days.length} · pairs ${new Set(obs.map((o) => o.pair)).size} · LONG ${obs.filter((o) => o.side === "LONG").length} / SHORT ${obs.filter((o) => o.side === "SHORT").length}`);
  w();
  w(`book: n ${obs.length} · net ${f2(obs.reduce((a, o) => a + o.r, 0))}R · R/trade ${f3(mean(obs.map((o) => o.r)))}`);
  w(`      WR ${f2((wins.length / Math.max(1, obs.length)) * 100)}% · avg win ${f3(mean(wins.map((o) => o.r)))}R · avg loss ${f3(mean(losses.map((o) => o.r)))}R`);
  w(`      max excursion (peakR) p50 ${f2(median(obs.map((o) => o.peakR)))} · exit mix ${exitMix(obs)}`);
  w();
  w("why bars drop out of the gate (all scored bars):");
  for (const [k, v] of Object.entries(vetoCounts).sort((a, b) => b[1] - a[1])) {
    w(`  ${String(v).padStart(6)}  ${k}`);
  }
  w();

  w("-".repeat(78));
  w("PART 2 — WHAT THE MARGIN IS MADE OF (the kline-replay impossibility proof)");
  w("-".repeat(78));
  w("margin = ownScore - oppScore, decomposed at every observation:");
  w();
  w(`  term                      sd        var share    note`);
  const terms: [string, (o: Obs) => number, string][] = [
    ["EMA trend (26)", (o) => o.dTrend, "near-constant inside the gate"],
    ["EMA gap (+-6)", (o) => o.dGap, "one-sided, so it does not cancel"],
    ["book imbalance (2*w*i)", (o) => o.dBook, "L1 — 17 days of history only"],
    ["trade flow (2*w*f)", (o) => o.dFlow, "L1 — 17 days of history only"],
    ["residual (RSI-pb + rest)", (o) => o.dResid, "must be ~0 or the formula is wrong"],
  ];
  const termSds = terms.map(([, k]) => sd(obs.map(k)));
  const totalVar = termSds.reduce((a, s) => a + s * s, 0);
  terms.forEach(([name, , note], i) => {
    const s = termSds[i]!;
    w(`  ${name.padEnd(25)} ${f2(s).padStart(6)}      ${f2((100 * s * s) / Math.max(1e-9, totalVar)).padStart(5)}%    ${note}`);
  });
  w(`  ${"TOTAL".padEnd(25)} ${f2(Math.sqrt(totalVar)).padStart(6)}`);
  w();
  const maxResid = Math.max(...obs.map((o) => Math.abs(o.dResid)));
  w(`  check: |residual| max ${maxResid.toExponential(2)}  ->  ${maxResid < 1e-6 ? "decomposition EXACT" : "DECOMPOSITION MISMATCH"}`);
  w(`  check: margin sd ${f2(sd(obs.map((o) => o.margin)))} · L1 flow terms (book+flow) sd ${f2(sd(obs.map((o) => o.dBook + o.dFlow)))}`);
  w();
  w("  CONSEQUENCE: the trend term is pinned near +-26 by the hard trend gate,");
  w("  and the shared penalties cancel identically. So the margin's entire");
  w("  variance is the two L1 flow terms. A kline-only (6-month) replay of the");
  w("  margin would measure a CONSTANT — vacuous by construction, not merely");
  w("  data-limited. The 17-day L1 archive is the only possible full sample.");
  w();

  w("-".repeat(78));
  w("PART 3 — FEATURE -> R AT FULL SAMPLE (margin gate HELD OUT)");
  w("-".repeat(78));
  w(`  feature                 |  wins mean | losses mean |  Welch t | corr t |`);
  w(`  ${"-".repeat(70)}`);
  const feats: [string, (o: Obs) => number][] = [
    ["counter-case (oppScore)", (o) => o.oppScore],
    ["score margin (own-opp)", (o) => o.margin],
    ["own score", (o) => o.ownScore],
    ["decisiveness (m/sum)", (o) => o.decisiveness],
    ["book imbalance", (o) => o.imbalance],
    ["trade flow bias", (o) => o.flowBias],
    ["spread %", (o) => o.spreadPct],
    ["ATR %", (o) => o.atrPct],
  ];
  for (const [name, k] of feats) {
    const a = wins.map(k);
    const b = losses.map(k);
    const xs = obs.map(k);
    const ys = obs.map((o) => o.r);
    w(
      `  ${name.padEnd(24)}| ${f2(mean(a)).padStart(10)} | ${f2(mean(b)).padStart(11)} | ${f2(welchT(a, b)).padStart(8)} | ${f2(corrT(xs, ys)).padStart(6)} |`,
    );
  }
  w();
  w();
  w(`  degeneracy check (share of obs on the feature's modal value):`);
  for (const [name, k] of feats) {
    const d = degeneracy(obs, k);
    const zeroPad = name === "trade flow bias" ? " <- 0 is the L1 fetcher's missing-data fallback" : "";
    w(`    ${name.padEnd(24)} ${f2(d * 100).padStart(6)}%  ${d > 0.5 ? "<- DEGENERATE: cannot be split or tested" : ""}${zeroPad}`);
  }
  w(`  arms tested k = ${feats.length + 2} (features + 2 quintile contrasts). Multiple-comparisons`);
  w(`  threshold for noise's own best arm: |t| ~ sqrt(2 ln k) = ${f2(Math.sqrt(2 * Math.log(feats.length + 2)))}.`);
  w(`  n = ${obs.length}, but observations are clustered by pair-day (${new Set(obs.map((o) => o.pair + o.day)).size} clusters) —`);
  w(`  the Welch/corr t above are ANTI-CONSERVATIVE. The promotion bar is the`);
  w(`  day-paired t in Part 5.`);
  w();

  w("-".repeat(78));
  w("PART 4 — DOES THE TAIL STRUCTURE SURVIVE? (quintiles of the margin)");
  w("-".repeat(78));
  // PRE-REGISTERED (the 166-trade finding, named before this run): margin and
  // counter-case. The rest were measured as CONTROLS and are therefore
  // exploratory — promoting one of them now would be the exact
  // multiple-comparisons error this lab is built to avoid, so they are tested
  // here but flagged, and the arm count k below covers all of them.
  const qKeys: [string, (o: Obs) => number][] = [
    ["score margin", (o) => o.margin],
    ["counter-case (oppScore)", (o) => o.oppScore],
    ["decisiveness", (o) => o.decisiveness],
    ["ATR % (exploratory)", (o) => o.atrPct],
    ["spread % (exploratory)", (o) => o.spreadPct],
  ];
  const contrasts: Record<string, { top: Obs[]; bottom: Obs[] }> = {};
  for (const [name, k] of qKeys) {
    const q = quintiles(obs, k);
    w();
    w(`  ${name} quintiles:`);
    w(`    bucket      n |   net R |   R/trade |      WR |   range`);
    q.forEach((bucket, i) => {
      const ks = bucket.map(k);
      const net = bucket.reduce((a, o) => a + o.r, 0);
      const wr = (bucket.filter((o) => o.r > 0).length / Math.max(1, bucket.length)) * 100;
      w(
        `    Q${i + 1}       ${String(bucket.length).padStart(4)} | ${f2(net).padStart(7)} | ${f3(net / Math.max(1, bucket.length)).padStart(9)} | ${f2(wr).padStart(6)}% | ${f2(Math.min(...ks))} .. ${f2(Math.max(...ks))}`,
      );
    });
    contrasts[name] = { top: q[4]!, bottom: q[0]! };
  }
  w();

  w("-".repeat(78));
  w("PART 5 — PROMOTION BAR (day-paired t) AND THE IS/OOS SPLIT");
  w("-".repeat(78));
  const mid = obs[Math.floor(obs.length / 2)]!.t;
  const is = obs.filter((o) => o.t < mid);
  const oos = obs.filter((o) => o.t >= mid);
  w(`  time split at ${iso(mid)} UTC: IS n ${is.length} · OOS n ${oos.length}`);
  w();
  w(`  rows 1-2 are PRE-REGISTERED; rows 3-5 are exploratory controls.`);
  w(`  contrast (Q5 - Q1)          | day-paired t | days | pair-day t |  IS R/t | OOS R/t | verdict`);
  w(`  ${"-".repeat(90)}`);
  const verdicts: string[] = [];
  for (const [name, k] of qKeys) {
    const c = contrasts[name]!;
    const dp = dayPairedT(c.top, c.bottom);
    const pd = pairDayPairedT(c.top, c.bottom);
    const isQ = quintiles(is, k);
    const oosQ = quintiles(oos, k);
    const rt = (b: Obs[]): number => mean(b.map((o) => o.r));
    const isC = rt(isQ[4]!) - rt(isQ[0]!);
    const oosC = rt(oosQ[4]!) - rt(oosQ[0]!);
    const degenerate = degeneracy(obs, k) > 0.5;
    // Consistency means the SAME direction in both halves — a contrast that is
    // negative in both (low ATR better, tight spread better) is consistent, not
    // a flip. Requiring both halves positive would misreport it as a flip.
    const sameSign = isC !== 0 && oosC !== 0 && Math.sign(isC) === Math.sign(oosC);
    const passes = !degenerate && sameSign && Math.abs(dp.t) > 2.0;
    const dir = isC > 0 ? "Q5>Q1" : "Q5<Q1";
    const verdict = degenerate
      ? "DEGENERATE (untied split impossible)"
      : !sameSign
        ? "SIGN FLIPS (IS vs OOS disagree)"
        : passes
          ? `PASSES (dir ${dir})`
          : `sign consistent (${dir}), t weak`;
    verdicts.push(`${name}: ${verdict}`);
    w(
      `  ${name.padEnd(26)}| ${f2(dp.t).padStart(12)} | ${String(dp.blocks).padStart(4)} | ${f2(pd.t).padStart(10)} | ${f2(isC).padStart(7)} | ${f2(oosC).padStart(7)} | ${verdict}`,
    );
  }
  w();
  w(`  threshold |t| > 2.0 with the sign holding in BOTH halves. With`);
  w(`  ${qKeys.length + feats.length} arms tested here, noise's own best arm reaches |t| ~ ${f2(Math.sqrt(2 * Math.log(qKeys.length + feats.length)))} on the`);
  w(`  naive statistics — so a day-paired |t| that clears 2.0 is the only`);
  w(`  result worth carrying forward.`);
  w();
  for (const v of verdicts) w(`  ${v}`);
  w();

  // ── Persist ────────────────────────────────────────────────────────────────
  fs.mkdirSync(LAB_DIR, { recursive: true });
  fs.writeFileSync(
    OUT_JSON,
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        config: {
          emaFast: cfg.emaFast,
          emaSlow: cfg.emaSlow,
          bookWeight: cfg.bookWeight,
          flowWeight: cfg.flowWeight,
          minScore: cfg.minScore,
          minGap: cfg.minGap,
          stopLossPct: cfg.stopLossPct,
          fundingMode: cfg.fundingMode,
          rsiPullbackMode: cfg.rsiPullbackMode,
          lock: [cfg.trailLockStartR, cfg.trailLockStepR, cfg.trailLockMaxR],
        },
        l1: { ticks: ticks.length, pairs: series.size, from: t0, to: t1 },
        sample: {
          barsScored,
          staleSkipped,
          warmupSkipped,
          gatedBars,
          observations: obs.length,
          days: days.length,
          netR: obs.reduce((a, o) => a + o.r, 0),
          rPerTrade: mean(obs.map((o) => o.r)),
          winRate: wins.length / Math.max(1, obs.length),
        },
        observations: obs,
      },
      null,
      2,
    ),
  );
  w(`observations written to ${OUT_JSON}`);
}

function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
}

function exitMix(obs: Obs[]): string {
  const c = new Map<string, number>();
  for (const o of obs) c.set(o.reason, (c.get(o.reason) ?? 0) + 1);
  return [...c.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `${k} ${v}`)
    .join(" · ");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
