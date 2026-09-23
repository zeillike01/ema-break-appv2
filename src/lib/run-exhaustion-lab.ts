/**
 * EXHAUSTION LAB — "is exhaustion the reason the 15m book eats stop-outs into
 * pullbacks, and is the shipped exhaustion machinery set at the right place?"
 *
 * The shipped scorer (computeLayer2Signal) carries two entry-side exhaustion
 * guards, both measured on 2026-09-09 against a 303-trade paper ledger:
 *   - EMA-stretch veto: block the side when price closed more than
 *     maxEmaStretchPct (1.5%) beyond the FAST EMA on the signal candle.
 *   - RSI(7) wick guard: block a LONG when Wilder RSI(7) > 78 (long-only;
 *     the measured short mirror failed).
 * The candidate microstructure scorer adds four more exhaustion terms in
 * ATR units vs the SLOW EMA (extAtr), a close-run streak, RSI(7) both sides,
 * and wick share — and an affirmative "dip into the EMA" pullback filter.
 *
 * This lab answers, on the L1+kline replay with the shipped rlock exit held
 * constant:
 *   Part 1  Counterfactual: shipped guards OFF — what would the book have
 *           looked like with no exhaustion protection at all? (guard audit:
 *           do the shipped guards delete losers or winners?)
 *   Part 2  Threshold curves: sweep maxEmaStretchPct (RSI guard as-shipped)
 *           and maxRsiLong (stretch as-shipped). Re-freshened per arm — a
 *           blocked setup may legitimately re-signal later.
 *   Part 3  Feature attribution on the FIXED shipped entry set: R per bucket
 *           of each exhaustion feature, and overlay cuts (delete entries
 *           failing a candidate term) with day-paired kept-vs-deleted t and
 *           a 500-draw matched-n random-deletion control for the winner.
 *
 * Entry freshness and the exit model follow run-candidate-score-lab.ts /
 * run-2sided-score-lab.ts: a fresh setup = gate ON after OFF (or side change),
 * outcomes via simulateExit with adverse-before-favourable ordering, 192
 * forward bars bound, per-pair outcome completeness.
 *
 * The guards are pure post-side vetoes in computeLayer2Signal (they only null
 * the side after scoring), so Part 1/2 need the score computed exactly once
 * per bar with the guards OFF — each arm is then a cheap filter over the same
 * base decisions. This is bit-equivalent to running the full signal per arm.
 *
 * Read-only over market data: queries the L1 archive (cached pages in
 * data/lab/2sided-l1) and the kline cache. Writes only data/lab/exhaustion-lab.json.
 */

import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { getCachedKlines, type CachedKline } from "./kline-cache";
import { candFeatures, type CandCandle, type CandSnap } from "./candidate-score";
import {
  computeLayer2Signal,
  resolveFundingRate,
  resolvePaperConfig,
  type StrategyConfig,
} from "./layer2-signal";

const LAB_DIR = path.join(process.cwd(), "data", "lab");
const L1_DIR = path.join(LAB_DIR, "2sided-l1");
const CONFIG_JSON = path.join(LAB_DIR, "2sided-config.json");
const OUT_JSON = path.join(LAB_DIR, "exhaustion-lab.json");

const EMA_KLINE_BARS = 400; // strategyEngine.EMA_KLINE_BARS
const MIN_BARS = 60; // strategyEngine.EMA_MIN_BARS
const L1_MAX_STALE_MS = 20 * 60_000;
const FWD_BARS = 192; // 48h of 15m — every outcome fully resolved
const L1_LIMIT = 576;
const MIN_N = 30; // a cut/curve arm below this is reported but cannot win
const CONTROL_DRAWS = 500;

// ── Data loading (identical to run-candidate-score-lab.ts) ───────────────────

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
  const raw = fs.existsSync(CONFIG_JSON)
    ? fs.readFileSync(CONFIG_JSON, "utf8")
    : execSync(`bunx convex run strategyEngine:getConfig '{"book":"paper"}'`, {
        cwd: process.cwd(),
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
      });
  return resolvePaperConfig(JSON.parse(raw) as Record<string, never>);
}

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

type Exit = { r: number; reason: string };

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
  const done = (price: number, reason: string): Exit => ({ r: ((price - entry) * sign) / riskDist, reason });

  let peakR = 0;
  let lockPrice = 0;
  const n = Math.min(fwd.length, FWD_BARS);
  for (let k = 0; k < n; k++) {
    const bar = fwd[k]!;
    if (long ? bar.low <= sl : bar.high >= sl) return done(sl, "Stop Loss");
    if (lockPrice !== 0 && (long ? bar.low <= lockPrice : bar.high >= lockPrice)) {
      return done(lockPrice, "Trail Lock");
    }
    if (long ? bar.high >= maxPrice : bar.low <= maxPrice) return done(maxPrice, "Max Target");
    const barPeakR = long ? (bar.high - entry) / riskDist : (entry - bar.low) / riskDist;
    if (barPeakR > peakR) peakR = barPeakR;
    if (peakR >= lockStartR) {
      const lockR = lockStartR + Math.floor((peakR - lockStartR) / lockStepR) * lockStepR;
      const newLock = entry + sign * riskDist * lockR;
      if (lockPrice === 0 || (long ? newLock > lockPrice : newLock < lockPrice)) lockPrice = newLock;
    }
  }
  const last = n > 0 ? fwd[n - 1]! : null;
  return done(last ? last.close : entry, "End of data");
}

// ── Observation (computed once per bar; arms are pure filters over it) ───────

type Obs = {
  pair: string;
  t: number;
  day: string;
  /** shipped side with stretch/rsi guards OFF (trend gates + funding as-shipped) */
  baseSide: "LONG" | "SHORT" | null;
  ownScore: number; // side-aligned score of baseSide (0 if none)
  oppScore: number;
  lastClose: number;
  emaFast: number; // shipped EMA(fast) value from the signal
  /** candidate exhaustion features (side-aligned where noted at analysis time) */
  extAtr: number; // (price - slowEMA)/ATR, signed (positive = above slow EMA)
  run: number; // signed close streak, capped ±6
  rsi7: number;
  wickUpper: number;
  wickLower: number;
  atrPct: number;
  long: Exit; // outcome if LONG from this bar
  short: Exit; // outcome if SHORT from this bar
};

type Entry = {
  t: number;
  day: string;
  pair: string;
  side: "LONG" | "SHORT";
  r: number;
  reason: string;
  ownScore: number;
  oppScore: number;
  emaFast: number;
  lastClose: number;
  extAtr: number;
  run: number;
  rsi7: number;
  wickUpper: number;
  wickLower: number;
};

// ── Stats ────────────────────────────────────────────────────────────────────

const mean = (xs: number[]): number => (xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length);
const sd = (xs: number[]): number => {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  return Math.sqrt(xs.reduce((a, x) => a + (x - m) * (x - m), 0) / (xs.length - 1));
};
const f2 = (x: number): string => (Number.isFinite(x) ? x.toFixed(2) : "  -  ");
const f1 = (x: number): string => (Number.isFinite(x) ? x.toFixed(1) : "  - ");
const iso = (t: number): string => new Date(t).toISOString().slice(0, 16).replace("T", " ");
const nn = (x: unknown): number => (typeof x === "number" && Number.isFinite(x) ? x : NaN);

function metrics(entries: Entry[]): {
  n: number;
  net: number;
  rPerTrade: number;
  wr: number;
  pf: number;
  maxDD: number;
  netDD: number;
  long: number;
  short: number;
  stopShare: number;
} {
  const sorted = [...entries].sort((a, b) => a.t - b.t);
  const n = sorted.length;
  const net = sorted.reduce((a, e) => a + e.r, 0);
  const wins = sorted.filter((e) => e.r > 0).reduce((a, e) => a + e.r, 0);
  const losses = sorted.filter((e) => e.r <= 0).reduce((a, e) => a + e.r, 0);
  let cum = 0;
  let peak = 0;
  let maxDD = 0;
  for (const e of sorted) {
    cum += e.r;
    if (cum > peak) peak = cum;
    const dd = peak - cum;
    if (dd > maxDD) maxDD = dd;
  }
  const stops = sorted.filter((e) => e.reason === "Stop Loss").length;
  return {
    n,
    net,
    rPerTrade: n > 0 ? net / n : NaN,
    wr: n > 0 ? (sorted.filter((e) => e.r > 0).length / n) * 100 : NaN,
    pf: losses !== 0 ? wins / -losses : wins > 0 ? Infinity : NaN,
    maxDD,
    netDD: maxDD > 0 ? net / maxDD : NaN,
    long: sorted.filter((e) => e.side === "LONG").length,
    short: sorted.filter((e) => e.side === "SHORT").length,
    stopShare: n > 0 ? (stops / n) * 100 : NaN,
  };
}

/** Day-paired t between two entry sets' daily mean R (kept vs deleted etc.). */
function dayPairedT(a: Entry[], b: Entry[]): { t: number; blocks: number } {
  const byBlock = new Map<string, { a: number[]; b: number[] }>();
  for (const e of a) {
    const rec = byBlock.get(e.day) ?? { a: [], b: [] };
    rec.a.push(e.r);
    byBlock.set(e.day, rec);
  }
  for (const e of b) {
    const rec = byBlock.get(e.day) ?? { a: [], b: [] };
    rec.b.push(e.r);
    byBlock.set(e.day, rec);
  }
  const diffs: number[] = [];
  for (const rec of byBlock.values()) {
    if (rec.a.length > 0 && rec.b.length > 0) diffs.push(mean(rec.a) - mean(rec.b));
  }
  if (diffs.length < 2) return { t: NaN, blocks: diffs.length };
  const se = sd(diffs) / Math.sqrt(diffs.length);
  return { t: se === 0 ? 0 : mean(diffs) / se, blocks: diffs.length };
}

// ── Arm machinery ────────────────────────────────────────────────────────────

type Arm = {
  name: string;
  stretchMax: number; // 0 = stretch veto OFF
  rsiMax: number; // 0 = RSI(7) guard OFF (long-only guard, as shipped)
};

const SHIPPED_ARM: Arm = { name: "shipped (1.5% / RSI78)", stretchMax: 1.5, rsiMax: 78 };

/** Side-aligned stretch beyond the fast EMA, in %. Positive = extended in the side's direction. */
function fastStretch(e: Obs, side: "LONG" | "SHORT"): number {
  if (e.emaFast <= 0) return 0;
  return side === "LONG"
    ? ((e.lastClose - e.emaFast) / e.emaFast) * 100
    : ((e.emaFast - e.lastClose) / e.emaFast) * 100;
}

/** Runs a stretch/rsi arm over the full obs stream with per-arm freshness. */
function runStretchRsiArm(obs: Obs[], arm: Arm): Entry[] {
  const out: Entry[] = [];
  const prevGated = new Map<string, boolean>();
  const prevSide = new Map<string, "LONG" | "SHORT" | null>();
  for (const o of obs) {
    const fresh = !(prevGated.get(o.pair) ?? false);
    const wasSide = prevSide.get(o.pair) ?? null;
    let side: "LONG" | "SHORT" | null = null;
    if (o.baseSide !== null) {
      const st = fastStretch(o, o.baseSide);
      const rsiAligned = o.baseSide === "LONG" ? o.rsi7 : 100 - o.rsi7;
      const stretchOk = arm.stretchMax <= 0 || st <= arm.stretchMax;
      // The shipped RSI guard is LONG-only by measurement; mirror it for the
      // curve so both sides get the same sweep treatment (labelled as such).
      const rsiOk = arm.rsiMax <= 0 || rsiAligned <= arm.rsiMax;
      if (stretchOk && rsiOk) side = o.baseSide;
    }
    prevGated.set(o.pair, side !== null);
    prevSide.set(o.pair, side);
    if (side === null || (!fresh && side === wasSide)) continue;
    const ex = side === "LONG" ? o.long : o.short;
    out.push({
      t: o.t,
      day: o.day,
      pair: o.pair,
      side,
      r: ex.r,
      reason: ex.reason,
      ownScore: o.ownScore,
      oppScore: o.oppScore,
      emaFast: o.emaFast,
      lastClose: o.lastClose,
      extAtr: o.extAtr,
      run: o.run,
      rsi7: o.rsi7,
      wickUpper: o.wickUpper,
      wickLower: o.wickLower,
    });
  }
  return out;
}

/** The shipped arm's entry set (base for Part 3 overlays). */
function runShipped(obs: Obs[]): Entry[] {
  const out: Entry[] = [];
  const prevGated = new Map<string, boolean>();
  const prevSide = new Map<string, "LONG" | "SHORT" | null>();
  for (const o of obs) {
    const fresh = !(prevGated.get(o.pair) ?? false);
    const wasSide = prevSide.get(o.pair) ?? null;
    let side: "LONG" | "SHORT" | null = null;
    if (o.baseSide !== null) {
      const st = fastStretch(o, o.baseSide);
      const rsiOk = o.baseSide !== "LONG" || o.rsi7 <= 78; // long-only, as shipped
      if (st <= 1.5 && rsiOk) side = o.baseSide;
    }
    prevGated.set(o.pair, side !== null);
    prevSide.set(o.pair, side);
    if (side === null || (!fresh && side === wasSide)) continue;
    const ex = side === "LONG" ? o.long : o.short;
    out.push({
      t: o.t,
      day: o.day,
      pair: o.pair,
      side,
      r: ex.r,
      reason: ex.reason,
      ownScore: o.ownScore,
      oppScore: o.oppScore,
      emaFast: o.emaFast,
      lastClose: o.lastClose,
      extAtr: o.extAtr,
      run: o.run,
      rsi7: o.rsi7,
      wickUpper: o.wickUpper,
      wickLower: o.wickLower,
    });
  }
  return out;
}

/** Overlay cut on the FIXED shipped entry set: delete entries failing the predicate. */
function overlayCut(shipped: Entry[], name: string, del: (e: Entry) => boolean): {
  name: string;
  kept: Entry[];
  deleted: Entry[];
} {
  const kept: Entry[] = [];
  const deleted: Entry[] = [];
  for (const e of shipped) (del(e) ? deleted : kept).push(e);
  return { name, kept, deleted };
}

// ── Main ─────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const L: string[] = [];
  const w = (s = ""): void => {
    L.push(s);
    console.log(s);
  };

  const cfg = loadConfig();
  // Guards-off twin of the shipped config: identical except the two vetoes.
  const cfgNoGuards: StrategyConfig = {
    ...cfg,
    maxEmaStretchPct: 0,
    rsiLongGuard: false,
  };

  w("=".repeat(78));
  w("EXHAUSTION LAB — audit the shipped 15m exhaustion gates + candidate ATR-unit terms");
  w("=".repeat(78));
  w(`config (paper, funding ${cfg.fundingMode}): EMA ${cfg.emaFast}/${cfg.emaSlow} · minScore ${cfg.minScore} · minGap ${cfg.minGap}`);
  w(`  stop ${cfg.stopLossPct}% · lock ${cfg.trailLockStartR}R/${cfg.trailLockStepR}/${cfg.trailLockMaxR}R · trend gates L=${cfg.longTrendGate} S=${cfg.shortTrendGate}`);
  w(`  shipped exhaustion: maxEmaStretchPct ${cfg.maxEmaStretchPct}% (fast EMA) · RSI(7) wick guard ${cfg.rsiLongGuard ? cfg.maxRsiLong : "off"} (long-only)`);
  w(`  exit model held constant · gross R · 192-bar forward bound · per-pair completeness`);
  w();

  w("Loading L1 snapshot archive (data/lab/2sided-l1, shared with backtest:2sided)...");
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

  const allBars = new Map<string, CachedKline[]>();
  for (const pair of series.keys()) {
    allBars.set(pair, await getCachedKlines(pair, "15m", { localOnly: true }));
  }
  const winStart = t0;
  const fwdMs = FWD_BARS * 15 * 60_000;

  const obs: Obs[] = [];
  let barsScored = 0;
  let staleSkipped = 0;
  let warmupSkipped = 0;
  let noFeature = 0;

  for (const [pair, s] of series) {
    const bars = allBars.get(pair) ?? [];
    if (bars.length < MIN_BARS) continue;
    const pairLast = bars[bars.length - 1]!.closeTime;
    const winEnd = Math.min(t1, pairLast - fwdMs);
    for (let i = 0; i < bars.length; i++) {
      const bar = bars[i]!;
      if (bar.closeTime < winStart || bar.closeTime > winEnd) continue;
      const m = l1At(s, bar.closeTime);
      if (!m) {
        staleSkipped++;
        continue;
      }
      const from = Math.max(0, i + 1 - EMA_KLINE_BARS);
      const slice = bars.slice(from, i + 1);
      const closes = slice.map((b) => b.close);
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
        continue;
      }
      const funding = resolveFundingRate(m[7], m[8] === 1);

      // One signal pass with the exhaustion guards OFF — every arm is a pure
      // filter over this (the guards only null the side after scoring).
      const sig = computeLayer2Signal(closes, imb, flow, funding, atr, range, spread, vol, cfgNoGuards);

      // Candidate exhaustion features from the same closed bars.
      const candles: CandCandle[] = slice.map((b) => ({
        open: b.open,
        high: b.high,
        low: b.low,
        close: b.close,
      }));
      const snap: CandSnap = {
        candles,
        lastPrice: bar.close,
        imbalance: imb,
        flowBias: flow,
        spreadPct: spread,
        fundingRate: funding ?? 0,
        volume24: vol,
      };
      const f = candFeatures(snap);
      if (!f) {
        noFeature++;
        continue;
      }

      const riskDist = bar.close * (cfg.stopLossPct / 100);
      const fwd = bars.slice(i + 1);
      const lock = {
        riskDist,
        fwd,
        lockStartR: cfg.trailLockStartR,
        lockStepR: cfg.trailLockStepR,
        lockMaxR: cfg.trailLockMaxR,
      };
      const longEx = simulateExit({
        side: "LONG",
        entry: bar.close,
        sl: bar.close * (1 - cfg.stopLossPct / 100),
        ...lock,
      });
      const shortEx = simulateExit({
        side: "SHORT",
        entry: bar.close,
        sl: bar.close * (1 + cfg.stopLossPct / 100),
        ...lock,
      });

      obs.push({
        pair,
        t: bar.closeTime,
        day: new Date(bar.closeTime).toISOString().slice(0, 10),
        baseSide: sig.side,
        ownScore: sig.side === "LONG" ? sig.longScore : sig.side === "SHORT" ? sig.shortScore : 0,
        oppScore: sig.side === "LONG" ? sig.shortScore : sig.side === "SHORT" ? sig.longScore : 0,
        lastClose: bar.close,
        emaFast: sig.emaFast,
        extAtr: f.extAtr,
        run: f.run,
        rsi7: f.rsi7,
        wickUpper: f.wickUpper,
        wickLower: f.wickLower,
        atrPct: f.atrPct,
        long: longEx,
        short: shortEx,
      });
      barsScored++;
    }
  }
  obs.sort((a, b) => a.t - b.t);

  w(`  scored ${barsScored} bars (stale ${staleSkipped}, warmup ${warmupSkipped}, no-features ${noFeature}) → ${obs.length} observations`);
  const baseGated = obs.filter((o) => o.baseSide !== null).length;
  w(`  guard-off base gates ${baseGated} bars (${((baseGated / Math.max(1, obs.length)) * 100).toFixed(1)}%)`);
  w();

  // ── Part 1: guard audit — counterfactual with no exhaustion protection ────
  w("── PART 1 · GUARD AUDIT — shipped vs no-exhaustion counterfactual ──");
  const noExh = runStretchRsiArm(obs, { name: "no-exh", stretchMax: 0, rsiMax: 0 });
  const shipped = runShipped(obs);
  const mNoExh = metrics(noExh);
  const mShipped = metrics(shipped);
  const row = (name: string, m: ReturnType<typeof metrics>): string =>
    `${name.padEnd(24)} n=${String(m.n).padStart(5)}  netR ${f2(m.net).padStart(8)}  R/t ${f2(m.rPerTrade)}  WR ${f1(m.wr)}%  PF ${f2(m.pf)}  maxDD ${f2(m.maxDD)}  net/DD ${f2(m.netDD)}  stops ${f1(m.stopShare)}%  L/S ${m.long}/${m.short}`;
  w(row("no exhaustion guards", mNoExh));
  w(row(SHIPPED_ARM.name, mShipped));
  const shippedKeys = new Set(shipped.map((e) => `${e.t}|${e.pair}|${e.side}`));
  const deletedByShipped = noExh.filter((e) => !shippedKeys.has(`${e.t}|${e.pair}|${e.side}`));
  const mDeleted = metrics(deletedByShipped);
  w(`  deleted by shipped guards: n=${mDeleted.n}  netR ${f2(mDeleted.net)}  R/t ${f2(mDeleted.rPerTrade)}  WR ${f1(mDeleted.wr)}%`);
  const keptVsDeleted = dayPairedT(shipped, deletedByShipped);
  w(`  kept-vs-deleted day-paired t: ${f2(keptVsDeleted.t)} (${keptVsDeleted.blocks} day blocks) — positive = guards delete losers`);
  w();

  // ── Part 2: threshold curves ──────────────────────────────────────────────
  w("── PART 2 · THRESHOLD CURVES (each arm re-freshened) ──");
  w("-- stretch curve (vs FAST EMA, RSI guard as-shipped 78 long-only) --");
  for (const v of [0, 0.5, 0.75, 1.0, 1.5, 2.0, 2.5, 4.0]) {
    // SHIPPED guard semantics (RSI long-only), per-arm re-freshened.
    const entries = runShippedVariant(obs, v, 78);
    const m = metrics(entries);
    w(`  stretch ≤${String(v).padEnd(4)}%  n=${String(m.n).padStart(5)}  netR ${f2(m.net).padStart(8)}  R/t ${f2(m.rPerTrade)}  WR ${f1(m.wr)}%  PF ${f2(m.pf)}  maxDD ${f2(m.maxDD)}  net/DD ${f2(m.netDD)}`);
  }
  w("-- RSI(7) curve (stretch as-shipped 1.5%) --");
  for (const v of [0, 65, 70, 75, 78, 82, 86, 90]) {
    const entries = runShippedVariant(obs, 1.5, v);
    const m = metrics(entries);
    w(`  RSI ≤${String(v).padEnd(4)}   n=${String(m.n).padStart(5)}  netR ${f2(m.net).padStart(8)}  R/t ${f2(m.rPerTrade)}  WR ${f1(m.wr)}%  PF ${f2(m.pf)}  maxDD ${f2(m.maxDD)}  net/DD ${f2(m.netDD)}`);
  }
  w();

  // ── Part 3: candidate-term overlays on the FIXED shipped entry set ────────
  w("── PART 3 · CANDIDATE EXHAUSTION TERMS as overlay cuts on shipped entries ──");
  w(`(fixed entry set n=${shipped.length}; a cut deletes entries failing its test)`);
  const sideAligned = (e: Entry): { extAtr: number; run: number; rsi: number; wickAgainst: number } => ({
    extAtr: e.side === "LONG" ? e.extAtr : -e.extAtr,
    run: e.side === "LONG" ? e.run : -e.run,
    rsi: e.side === "LONG" ? e.rsi7 : 100 - e.rsi7,
    wickAgainst: e.side === "LONG" ? e.wickUpper : e.wickLower,
  });

  type Cut = { name: string; del: (e: Entry) => boolean };
  const cuts: Cut[] = [
    { name: "del fastStretch≥2.0%", del: (e) => fastStretchObs(e) >= 2.0 },
    { name: "del extAtr≥2.0 (slow EMA)", del: (e) => sideAligned(e).extAtr >= 2.0 },
    { name: "del extAtr≥1.25", del: (e) => sideAligned(e).extAtr >= 1.25 },
    { name: "del run≥5 aligned", del: (e) => sideAligned(e).run >= 5 },
    { name: "del run≥3 aligned", del: (e) => sideAligned(e).run >= 3 },
    { name: "del RSI7≥80 aligned", del: (e) => sideAligned(e).rsi >= 80 },
    { name: "del RSI7≥70 aligned", del: (e) => sideAligned(e).rsi >= 70 },
    { name: "del wick≥0.7 against", del: (e) => sideAligned(e).wickAgainst >= 0.7 },
    { name: "require dip: extAtr<0.55", del: (e) => sideAligned(e).extAtr >= 0.55 },
    {
      name: "ALL candidate terms",
      del: (e) => {
        const a = sideAligned(e);
        return a.extAtr >= 2.0 || a.run >= 5 || a.rsi >= 80 || a.wickAgainst >= 0.7;
      },
    },
  ];

  const cutRows: Array<{ name: string; kept: Entry[]; deleted: Entry[]; mKept: ReturnType<typeof metrics>; mDel: ReturnType<typeof metrics>; t: number; blocks: number }> = [];
  for (const c of cuts) {
    const { kept, deleted } = overlayCut(shipped, c.name, c.del);
    if (kept.length < MIN_N) {
      w(`  ${c.name.padEnd(28)} kept n=${kept.length} — below MIN_N, skipped`);
      continue;
    }
    const mKept = metrics(kept);
    const mDel = metrics(deleted);
    const dp = dayPairedT(kept, deleted);
    cutRows.push({ name: c.name, kept, deleted, mKept, mDel, t: dp.t, blocks: dp.blocks });
    w(`  ${c.name.padEnd(28)} kept n=${String(mKept.n).padStart(5)} R/t ${f2(mKept.rPerTrade)}  netR ${f2(mKept.net)}  maxDD ${f2(mKept.maxDD)}  | del n=${String(mDel.n).padStart(4)} R/t ${f2(mDel.rPerTrade)} (netR ${f2(mDel.net)})  t ${f2(dp.t)}`);
  }
  w();

  // ── Part 3b: feature-bucket attribution ───────────────────────────────────
  w("── PART 3b · FEATURE BUCKETS on shipped entries (side-aligned; avg R per bucket) ──");
  const bucketReport = (title: string, key: (e: Entry) => number, edges: number[]): void => {
    const buckets = new Map<string, { n: number; sum: number; wins: number }>();
    for (const e of shipped) {
      const v = key(e);
      let label = `≥${edges[edges.length - 1]}`;
      for (let i = 0; i < edges.length; i++) {
        if (v < edges[i]!) {
          label = i === 0 ? `<${edges[0]}` : `[${edges[i - 1]},${edges[i]})`;
          break;
        }
      }
      const rec = buckets.get(label) ?? { n: 0, sum: 0, wins: 0 };
      rec.n++;
      rec.sum += e.r;
      if (e.r > 0) rec.wins++;
      buckets.set(label, rec);
    }
    const ordered = [...buckets.entries()].sort((a, b) => {
      const pa = a[0].startsWith("<") ? -1e9 : a[0].startsWith("≥") ? 1e9 : parseFloat(a[0].replace(/[\[\,]/g, ""));
      const pb = b[0].startsWith("<") ? -1e9 : b[0].startsWith("≥") ? 1e9 : parseFloat(b[0].replace(/[\[\,]/g, ""));
      return pa - pb;
    });
    const line = ordered
      .map(([label, b]) => `${label}: n=${b.n} R/t ${f2(b.sum / Math.max(1, b.n))} WR ${f1((b.wins / Math.max(1, b.n)) * 100)}%`)
      .join("  ·  ");
    w(`  ${title}\n    ${line}`);
  };
  bucketReport("fast stretch % (side-aligned)", (e) => fastStretchObs(e), [0, 0.5, 1.0, 1.5, 2.5]);
  bucketReport("extAtr vs slow EMA", (e) => sideAligned(e).extAtr, [-1, -0.2, 0.55, 1.25, 2.0]);
  bucketReport("close-run aligned", (e) => sideAligned(e).run, [-4, -1, 2, 5]);
  bucketReport("RSI7 aligned", (e) => sideAligned(e).rsi, [20, 30, 50, 70, 80]);
  bucketReport("wick against side", (e) => sideAligned(e).wickAgainst, [0.3, 0.58, 0.7]);
  w();

  // ── Promotion bar on the best cut ─────────────────────────────────────────
  const winner = [...cutRows].sort(
    (a, b) => b.mKept.rPerTrade - a.mKept.rPerTrade,
  )[0];
  if (winner) {
    w(`── PROMOTION BAR on best R/t cut: "${winner.name}" ──`);
    const total = shipped.length;
    const ndel = winner.deleted.length;
    const rand: { net: number; dd: number }[] = [];
    for (let d = 0; d < CONTROL_DRAWS; d++) {
      const idx = new Set<number>();
      while (idx.size < ndel) idx.add(Math.floor(Math.random() * total));
      const kept: Entry[] = [];
      for (let i = 0; i < total; i++) if (!idx.has(i)) kept.push(shipped[i]!);
      const m = metrics(kept);
      rand.push({ net: m.net, dd: m.maxDD });
    }
    const p = (arr: number[], q: number): number => {
      const s = [...arr].sort((a, b) => a - b);
      return s[Math.min(s.length - 1, Math.floor(q * s.length))]!;
    };
    const beatNet = rand.filter((r) => winner.mKept.net <= r.net).length / CONTROL_DRAWS;
    const p90DD = p(rand.map((r) => r.dd), 0.9);
    const ddCut = 1 - winner.mKept.maxDD / Math.max(1e-9, mShipped.maxDD);
    const p90Cut = 1 - p90DD / Math.max(1e-9, mShipped.maxDD);
    w(`  netR ${f2(winner.mKept.net)} vs random-deletion control: only ${(beatNet * 100).toFixed(1)}% of ${CONTROL_DRAWS} draws keep MORE netR (filter beats ${(100 - beatNet * 100).toFixed(1)}%)`);
    w(`  maxDD cut ${f1(ddCut * 100)}% (control p90 cut ${f1(p90Cut * 100)}%)`);
    w(`  day-paired kept-vs-deleted t ${f2(winner.t)} over ${winner.blocks} day blocks`);
    // IS/OOS honesty: split the kept set at the 60th-percentile day boundary.
    const days = [...new Set(shipped.map((e) => e.day))].sort();
    const splitDay = days[Math.floor(days.length * 0.6)] ?? days[0]!;
    const isM = metrics(winner.kept.filter((e) => e.day < splitDay));
    const oosM = metrics(winner.kept.filter((e) => e.day >= splitDay));
    w(`  IS (${days[0]}..${splitDay}):  n=${isM.n} R/t ${f2(isM.rPerTrade)}  netR ${f2(isM.net)}  maxDD ${f2(isM.maxDD)}`);
    w(`  OOS (${splitDay}..):       n=${oosM.n} R/t ${f2(oosM.rPerTrade)}  netR ${f2(oosM.net)}  maxDD ${f2(oosM.maxDD)}`);
    const verdict =
      beatNet <= 0.05 && winner.t >= 2.5 && isM.rPerTrade > 0 && oosM.rPerTrade > 0
        ? "PASS — arm it in the config panel as a config change"
        : "NULL — do not change the shipped thresholds";
    w(`  VERDICT: ${verdict}`);
    w();

    fs.writeFileSync(
      OUT_JSON,
      JSON.stringify(
        {
          generatedAt: new Date().toISOString(),
          window: { from: obs[0]!.t, to: obs[obs.length - 1]!.t, obs: obs.length, pairs: series.size },
          exit: { stopLossPct: cfg.stopLossPct, lock: [cfg.trailLockStartR, cfg.trailLockStepR, cfg.trailLockMaxR] },
          part1: { noExh: mNoExh, shipped: mShipped, deleted: mDeleted, keptVsDeletedT: keptVsDeleted },
          part3: cutRows.map((c) => ({
            name: c.name,
            keptN: c.mKept.n,
            keptNetR: c.mKept.net,
            keptRPerTrade: c.mKept.rPerTrade,
            keptMaxDD: c.mKept.maxDD,
            delN: c.mDel.n,
            delRPerTrade: c.mDel.rPerTrade,
            t: c.t,
            blocks: c.blocks,
          })),
          winner: {
            name: winner.name,
            m: winner.mKept,
            control: { draws: CONTROL_DRAWS, shareNetLte: beatNet, p90DD, ddCut, p90Cut, t: winner.t, blocks: winner.blocks },
            is: isM,
            oos: oosM,
            verdict,
          },
        },
        null,
        2,
      ),
    );
    w(`wrote ${OUT_JSON}`);
  }
}

/** Side-aligned fast-EMA stretch on an entry. */
function fastStretchObs(e: Entry): number {
  if (e.emaFast <= 0) return 0;
  return e.side === "LONG"
    ? ((e.lastClose - e.emaFast) / e.emaFast) * 100
    : ((e.emaFast - e.lastClose) / e.emaFast) * 100;
}

/**
 * A stretch/rsi sweep arm with SHIPPED guard semantics (RSI long-only) and
 * per-arm freshness — the same loop as runShipped with parameterised knobs.
 */
function runShippedVariant(obs: Obs[], stretchMax: number, rsiMax: number): Entry[] {
  const out: Entry[] = [];
  const prevGated = new Map<string, boolean>();
  const prevSide = new Map<string, "LONG" | "SHORT" | null>();
  for (const o of obs) {
    const fresh = !(prevGated.get(o.pair) ?? false);
    const wasSide = prevSide.get(o.pair) ?? null;
    let side: "LONG" | "SHORT" | null = null;
    if (o.baseSide !== null) {
      const st = fastStretch(o, o.baseSide);
      const rsiOk = o.baseSide !== "LONG" || rsiMax <= 0 || o.rsi7 <= rsiMax;
      if (stretchMax <= 0 || st <= stretchMax) {
        if (rsiOk) side = o.baseSide;
      }
    }
    prevGated.set(o.pair, side !== null);
    prevSide.set(o.pair, side);
    if (side === null || (!fresh && side === wasSide)) continue;
    const ex = side === "LONG" ? o.long : o.short;
    out.push({
      t: o.t,
      day: o.day,
      pair: o.pair,
      side,
      r: ex.r,
      reason: ex.reason,
      ownScore: o.ownScore,
      oppScore: o.oppScore,
      emaFast: o.emaFast,
      lastClose: o.lastClose,
      extAtr: o.extAtr,
      run: o.run,
      rsi7: o.rsi7,
      wickUpper: o.wickUpper,
      wickLower: o.wickLower,
    });
  }
  return out;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
