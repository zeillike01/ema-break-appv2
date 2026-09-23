/**
 * CANDIDATE SCORE LAB — `bun run lab:candidatescore`
 *
 * THE QUESTION
 * An externally proposed two-sided microstructure scorer (EMA 8/21 stack,
 * book imbalance ±22, 5s taker flow ±22, funding ±6, spread/ATR-spike/volume
 * shared penalties, an exhaustion overlay of extension/run/RSI/wick terms)
 * was handed over for evaluation: "how about this scoring — find the sweet
 * spot." This lab answers two sub-questions with numbers:
 *
 *   1. STRUCTURE — which overlay family earns its place (exhaustion on/off ×
 *      microstructure on/off), and
 *   2. THRESHOLDS — within each structure, the (minScore × edge) surface,
 *      because every shared penalty in this design acts ONLY through
 *      minScore (they cancel in the margin — pinned by unit test), so the
 *      sweet spot lives or dies on the two threshold knobs.
 *
 * WHY THE FULL SAMPLE IS THE 17-DAY L1 ARCHIVE
 * The proposal's snapshot inputs (imbalance, flowBias, spread, funding,
 * volume24) exist nowhere in historical klines — but marketData's L1 tick
 * archive records exactly those fields at 5-min cadence, and the kline cache
 * supplies snap.candles. So, like backtest:2sided, the full sample is
 * `marketData:exportLayer1Ticks` (cached under data/lab/2sided-l1), joined
 * to closed 15m bars: ~20 pairs × ~17 days. Candle-derived inputs (EMA,
 * ATR over slice(-21), RSI(7), runs, wicks) are computed from the bars
 * themselves, exactly as the proposal does.
 *
 * METHOD
 *   - Eligibility mirrors backtest:2sided: ≥60 bars warmup, an L1 read ≤20
 *     min old at the bar close, finite used fields, and ≥192 forward bars so
 *     no outcome is right-censored.
 *   - Outcomes: the SHIPPED exit (backtest.ts rlock semantics: adverse-first
 *     within-bar, stop 1.5%, lock 1.5R/0.25/6R, gross R) for BOTH sides per
 *     bar — held constant across every cell, so the sweep varies the ENTRY
 *     SCORING only and stays comparable to the shipped benchmark. The
 *     proposal's own ATR-based stopTakePrices is deliberately NOT adopted:
 *     its worst-case R:R is 0.175:1 and the shipped exit is validated
 *     against live exchange fills to ~3 bps.
 *   - One observation per FRESH setup (gate flips ON, or side changes), so
 *     consecutive bars of one setup are not separate evidence.
 *   - PROMOTION BAR for the winning cell: (a) netR above the p90 of a
 *     volume-matched control (random bars thinned to the winner's n, side =
 *     EMA8-vs-21 trend anchor — i.e. "trend side + luck"), decided on netR
 *     at matched n, NOT net/DD: a ~50/50 two-sided book nets opposing sides
 *     against each other and shrinks its own measured drawdown, so net/DD is
 *     not comparable across books with different side mixes, (b) same-sign
 *     R/trade in both time halves, (c) day-paired |t| > 2.0 on the winner's
 *     own-margin Q5−Q1. The sweep tests k = 100 cells, so noise's own best
 *     cell reaches |t| ~ sqrt(2 ln k) — read (c) against that.
 *
 * LIMITS STATED UP FRONT
 *   - In-sample threshold selection: the window never trained the proposal's
 *     weights (they came from outside), but minScore/edge ARE picked on this
 *     sample — hence the IS/OOS split and the control.
 *   - flowBias = 0 doubles as the L1 fetcher's missing-data fallback; its
 *     degeneracy share is printed, because weight 22 on a possibly-missing
 *     field is the single largest fragility in the proposal.
 *   - 17 days cannot speak to other regimes; a pass here is a pass on this
 *     tape only.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { execSync } from "node:child_process";
import { getCachedKlines, type CachedKline } from "./kline-cache";
import {
  CAND_AS_WRITTEN_SETTINGS,
  CAND_DEFAULT_SETTINGS,
  candFeatures,
  scoreCandidate,
  type CandFeatures,
  type CandSettings,
} from "./candidate-score";
import { resolveFundingRate, resolvePaperConfig, type StrategyConfig } from "./layer2-signal";

const LAB_DIR = path.join(process.cwd(), "data", "lab");
const L1_DIR = path.join(LAB_DIR, "2sided-l1");
const CONFIG_JSON = path.join(LAB_DIR, "2sided-config.json");
const SHIPPED_JSON = path.join(LAB_DIR, "2sided-score-lab.json");
const OUT_JSON = path.join(LAB_DIR, "candidate-score-lab.json");

const EMA_KLINE_BARS = 400; // strategyEngine.EMA_KLINE_BARS
const MIN_BARS = 60; // strategyEngine.EMA_MIN_BARS
const L1_MAX_STALE_MS = 20 * 60_000;
const FWD_BARS = 192; // 48h of 15m — every outcome fully resolved
const L1_LIMIT = 576;
const MIN_N = 30; // a cell below this is reported but cannot win
const CONTROL_DRAWS = 500;

// ── L1 archive paging (shared cache with backtest:2sided) ────────────────────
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

// ── Eligible bar (features + both-side outcomes precomputed once) ────────────
type Elig = {
  pair: string;
  t: number;
  day: string;
  f: CandFeatures;
  long: Exit;
  short: Exit;
  anchor: "LONG" | "SHORT" | null;
};

type Entry = { t: number; day: string; side: "LONG" | "SHORT"; r: number; reason: string; margin: number };

// ── Stats ────────────────────────────────────────────────────────────────────
const mean = (xs: number[]): number => (xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length);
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
  };
}

/** One observation per FRESH setup (gate ON after OFF, or side change). */
function runCell(elig: Elig[], s: CandSettings): Entry[] {
  const out: Entry[] = [];
  let prevPair = "";
  let prevGated = false;
  let prevSide: "LONG" | "SHORT" | null = null;
  for (const e of elig) {
    if (e.pair !== prevPair) {
      prevPair = e.pair;
      prevGated = false;
      prevSide = null;
    }
    const d = scoreCandidate(e.f, s);
    const gated = d.side !== null;
    const fresh = gated && (!prevGated || d.side !== prevSide);
    prevGated = gated;
    prevSide = d.side;
    if (!fresh || d.side === null) continue;
    const side = d.side;
    const ex = side === "LONG" ? e.long : e.short;
    const own = side === "LONG" ? d.longScore : d.shortScore;
    const opp = side === "LONG" ? d.shortScore : d.longScore;
    out.push({ t: e.t, day: e.day, side, r: ex.r, reason: ex.reason, margin: own - opp });
  }
  return out;
}

/** Day-paired t of top-vs-bottom margin quintile (repo promotion convention). */
function dayPairedT(entries: Entry[]): { t: number; blocks: number } {
  if (entries.length < 10) return { t: NaN, blocks: 0 };
  const sorted = [...entries].sort((a, b) => a.margin - b.margin);
  const q1 = sorted.slice(0, Math.max(1, Math.floor(sorted.length / 5)));
  const q5 = sorted.slice(sorted.length - Math.max(1, Math.floor(sorted.length / 5)));
  const byDay = new Map<string, { a: number[]; b: number[] }>();
  for (const e of q5) {
    const rec = byDay.get(e.day) ?? { a: [], b: [] };
    rec.a.push(e.r);
    byDay.set(e.day, rec);
  }
  for (const e of q1) {
    const rec = byDay.get(e.day) ?? { a: [], b: [] };
    rec.b.push(e.r);
    byDay.set(e.day, rec);
  }
  const diffs: number[] = [];
  for (const rec of byDay.values()) {
    if (rec.a.length > 0 && rec.b.length > 0) diffs.push(mean(rec.a) - mean(rec.b));
  }
  if (diffs.length < 2) return { t: NaN, blocks: diffs.length };
  const m = mean(diffs);
  const varr = diffs.reduce((a, d) => a + (d - m) * (d - m), 0) / (diffs.length - 1);
  const se = Math.sqrt(varr / diffs.length);
  return { t: se === 0 ? 0 : m / se, blocks: diffs.length };
}

function exitMix(entries: Entry[]): string {
  const c = new Map<string, number>();
  for (const e of entries) c.set(e.reason, (c.get(e.reason) ?? 0) + 1);
  return [...c.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `${k} ${v}`)
    .join(" · ");
}

// Deterministic RNG for the control draws (reproducible across runs).
function makeRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

type CellResult = { structure: string; minScore: number; edge: number; m: ReturnType<typeof metrics> };

async function main(): Promise<void> {
  const L: string[] = [];
  const w = (s = ""): void => {
    L.push(s);
    console.log(s);
  };

  const cfg = loadConfig();
  w("=".repeat(78));
  w("CANDIDATE SCORE LAB — sweep the proposed microstructure scorer for its sweet spot");
  w("=".repeat(78));
  w(`outcome model (SHIPPED, held constant across all cells):`);
  w(`  stop ${cfg.stopLossPct}% · lock ${cfg.trailLockStartR}R / ${cfg.trailLockStepR} / ${cfg.trailLockMaxR}R · gross R`);
  w(`proposal constants: base 50 · trend +16/−10 · book/flow weight 22 · EMA 8/21 · spike guard held ON`);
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

  // ── Build the eligible-bar universe once ──────────────────────────────────
  const elig: Elig[] = [];
  let staleSkipped = 0;
  let warmupSkipped = 0;
  let noAnchor = 0;
  let flowZero = 0;
  let imbZero = 0;
  const fwdMs = FWD_BARS * 15 * 60_000;

  for (const [pair, s] of series) {
    const bars = await getCachedKlines(pair, "15m", { localOnly: true });
    if (bars.length < MIN_BARS) continue;
    const pairLast = bars[bars.length - 1]!.closeTime;
    const winEnd = Math.min(t1, pairLast - fwdMs);
    for (let i = 0; i < bars.length; i++) {
      const bar = bars[i]!;
      if (bar.closeTime < t0 || bar.closeTime > winEnd) continue;
      const m = l1At(s, bar.closeTime);
      if (!m) {
        staleSkipped++;
        continue;
      }
      const imb = nn(m[1]);
      const flow = nn(m[2]);
      const spread = nn(m[3]);
      const vol = nn(m[6]);
      if (![imb, flow, spread, vol].every(Number.isFinite)) {
        staleSkipped++;
        continue;
      }
      const from = Math.max(0, i + 1 - EMA_KLINE_BARS);
      const window = bars.slice(from, i + 1);
      if (window.length < MIN_BARS) {
        warmupSkipped++;
        continue;
      }
      const funding = resolveFundingRate(m[7], m[8] === 1) ?? 0;
      const f = candFeatures({
        candles: window,
        lastPrice: bar.close,
        imbalance: imb,
        flowBias: flow,
        spreadPct: spread,
        fundingRate: funding,
        volume24: vol,
      });
      if (!f) {
        warmupSkipped++;
        continue;
      }
      if (flow === 0) flowZero++;
      if (imb === 0) imbZero++;
      const riskDist = bar.close * (cfg.stopLossPct / 100);
      const fwd = bars.slice(i + 1);
      const lock = {
        riskDist,
        fwd,
        lockStartR: cfg.trailLockStartR,
        lockStepR: cfg.trailLockStepR,
        lockMaxR: cfg.trailLockMaxR,
      };
      const anchor = f.emaFast > f.emaSlow ? "LONG" : f.emaFast < f.emaSlow ? "SHORT" : null;
      if (anchor === null) noAnchor++;
      elig.push({
        pair,
        t: bar.closeTime,
        day: new Date(bar.closeTime).toISOString().slice(0, 10),
        f,
        long: simulateExit({ ...lock, side: "LONG", entry: bar.close, sl: bar.close - riskDist }),
        short: simulateExit({ ...lock, side: "SHORT", entry: bar.close, sl: bar.close + riskDist }),
        anchor,
      });
    }
  }
  elig.sort((a, b) => (a.pair < b.pair ? -1 : a.pair > b.pair ? 1 : a.t - b.t));

  const windowMs = elig.length > 0 ? elig[elig.length - 1]!.t - elig[0]!.t : 0;
  w("-".repeat(78));
  w("PART 1 — SAMPLE");
  w("-".repeat(78));
  w(`eligible (pair, 15m bar) cells    ${elig.length}`);
  w(`  skipped: stale/invalid L1 read  ${staleSkipped}`);
  w(`  skipped: warmup < ${String(MIN_BARS).padStart(2)} bars        ${warmupSkipped}`);
  w(`window analysed                   ${elig.length > 0 ? iso(elig[0]!.t) : "-"} -> ${elig.length > 0 ? iso(elig[elig.length - 1]!.t) : "-"} UTC (${(windowMs / 86400000).toFixed(1)} days)`);
  w(`pairs ${new Set(elig.map((e) => e.pair)).size} · EMA ties (no trend anchor) ${noAnchor}`);
  w(`flowBias == 0 share              ${((100 * flowZero) / Math.max(1, elig.length)).toFixed(1)}%   <- 0 doubles as the fetcher's missing-data fallback`);
  w(`imbalance == 0 share             ${((100 * imbZero) / Math.max(1, elig.length)).toFixed(1)}%`);
  w();

  if (elig.length < 200) {
    w("Sample too small — cannot run.");
    return;
  }

  // ── Benchmark: the shipped scorer on this exact window ────────────────────
  w("-".repeat(78));
  w("PART 2 — BENCHMARKS (same window, same exit model)");
  w("-".repeat(78));
  let shippedM: ReturnType<typeof metrics> | null = null;
  if (fs.existsSync(SHIPPED_JSON)) {
    const shipped = JSON.parse(fs.readFileSync(SHIPPED_JSON, "utf8")) as {
      observations?: { t: number; day: string; side: "LONG" | "SHORT"; r: number; margin: number }[];
    };
    const obs = shipped.observations ?? [];
    if (obs.length > 0) {
      shippedM = metrics(
        obs.map((o) => ({ t: o.t, day: o.day, side: o.side, r: o.r, reason: "", margin: o.margin })),
      );
      w(`SHIPPED computeLayer2Signal   n ${shippedM.n} · net ${f2(shippedM.net)}R · R/trade ${f3(shippedM.rPerTrade)} · WR ${f1(shippedM.wr)}% · PF ${f2(shippedM.pf)} · maxDD ${f2(shippedM.maxDD)} · net/DD ${f2(shippedM.netDD)}`);
      w(`  (from ${path.basename(SHIPPED_JSON)} — same archive, freshness and exit conventions; the shipped run additionally required two archived fields to be finite, so eligibility differs marginally)`);
    }
  }
  if (!shippedM) w("shipped benchmark unavailable (data/lab/2sided-score-lab.json missing or empty)");
  const asWritten = metrics(runCell(elig, CAND_AS_WRITTEN_SETTINGS));
  w(`PROPOSAL as-written (bare, no spike guard, 64/6)`);
  w(`  n ${asWritten.n} · net ${f2(asWritten.net)}R · R/trade ${f3(asWritten.rPerTrade)} · WR ${f1(asWritten.wr)}% · PF ${f2(asWritten.pf)} · maxDD ${f2(asWritten.maxDD)} · net/DD ${f2(asWritten.netDD)}`);
  const allOn = metrics(runCell(elig, CAND_DEFAULT_SETTINGS));
  w(`PROPOSAL all-on default (exh+micro, 64/6)`);
  w(`  n ${allOn.n} · net ${f2(allOn.net)}R · R/trade ${f3(allOn.rPerTrade)} · WR ${f1(allOn.wr)}% · PF ${f2(allOn.pf)} · maxDD ${f2(allOn.maxDD)} · net/DD ${f2(allOn.netDD)}`);
  w();

  // ── The sweep ─────────────────────────────────────────────────────────────
  const MIN_SCORES = [56, 60, 64, 68, 72];
  const EDGES = [0, 4, 6, 8, 12];
  const STRUCTURES: { name: string; useExhaustion: boolean; useImbalance: boolean; useFlow: boolean }[] = [
    { name: "exh+micro", useExhaustion: true, useImbalance: true, useFlow: true },
    { name: "exh only", useExhaustion: true, useImbalance: false, useFlow: false },
    { name: "micro only", useExhaustion: false, useImbalance: true, useFlow: true },
    { name: "bare", useExhaustion: false, useImbalance: false, useFlow: false },
  ];

  const cells: CellResult[] = [];
  for (const st of STRUCTURES) {
    for (const minScore of MIN_SCORES) {
      for (const edge of EDGES) {
        const s: CandSettings = {
          ...CAND_DEFAULT_SETTINGS,
          ...st,
          minScore,
          edge,
        };
        cells.push({ structure: st.name, minScore, edge, m: metrics(runCell(elig, s)) });
      }
    }
  }

  w("-".repeat(78));
  w("PART 3 — THE SURFACE (net R / maxDD · n)  rows minScore · cols edge");
  w("-".repeat(78));
  for (const st of STRUCTURES) {
    w();
    w(`  structure: ${st.name}`);
    w(`  ${"minScore".padEnd(10)}${EDGES.map((e) => String(e).padStart(12)).join("")}`);
    for (const minScore of MIN_SCORES) {
      let row = `  ${String(minScore).padEnd(10)}`;
      for (const edge of EDGES) {
        const c = cells.find((x) => x.structure === st.name && x.minScore === minScore && x.edge === edge)!;
        const tag = c.m.n < MIN_N ? "·" : f1(c.m.netDD);
        row += `${`${tag}(${c.m.n})`.padStart(12)}`;
      }
      w(row);
    }
  }
  w();
  w(`  cells with n >= ${MIN_N}: ${cells.filter((c) => c.m.n >= MIN_N).length} of ${cells.length}`);

  const k = cells.length;
  const noiseT = Math.sqrt(2 * Math.log(k));
  const eligible = cells.filter((c) => c.m.n >= MIN_N);
  const winner = eligible.reduce<CellResult | null>(
    (best, c) =>
      best === null ||
      (Number.isFinite(c.m.netDD) && (!Number.isFinite(best.m.netDD) || c.m.netDD > best.m.netDD))
        ? c
        : best,
    null,
  );

  w();
  w("-".repeat(78));
  w("PART 4 — WINNER, CONTROL, IS/OOS, PROMOTION BAR");
  w("-".repeat(78));
  if (!winner) {
    w("No cell reached the minimum sample — NULL.");
    return;
  }
  const winSettings: CandSettings = {
    ...CAND_DEFAULT_SETTINGS,
    ...STRUCTURES.find((s) => s.name === winner.structure)!,
    minScore: winner.minScore,
    edge: winner.edge,
  };
  const winEntries = runCell(elig, winSettings);
  const wm = winner.m;
  w(`WINNER: ${winner.structure} · minScore ${winner.minScore} · edge ${winner.edge}`);
  w(`  n ${wm.n} · net ${f2(wm.net)}R · R/trade ${f3(wm.rPerTrade)} · WR ${f1(wm.wr)}% · PF ${f2(wm.pf)} · maxDD ${f2(wm.maxDD)} · net/DD ${f2(wm.netDD)}`);
  w(`  side mix LONG ${wm.long} / SHORT ${wm.short} · exits: ${exitMix(winEntries)}`);
  if (shippedM) {
    w(`  vs SHIPPED: R/trade ${f3(wm.rPerTrade)} vs ${f3(shippedM.rPerTrade)} · net/DD ${f2(wm.netDD)} vs ${f2(shippedM.netDD)} · net ${f2(wm.net)}R vs ${f2(shippedM.net)}R`);
  }
  w(`  sweep size k = ${k} cells -> noise's own best cell reaches |t| ~ ${f2(noiseT)}`);
  w();

  // Control: volume-matched random books from the same pool, side = EMA trend
  // anchor ("trend side + luck") — what the thresholds must beat.
  const pool = elig.filter((e) => e.anchor !== null);
  const rnd = makeRng(20260923);
  const ctrlNet: number[] = [];
  const ctrlDD: number[] = [];
  for (let d = 0; d < CONTROL_DRAWS; d++) {
    const picked: Entry[] = [];
    const used = new Set<number>();
    while (picked.length < wm.n && used.size < pool.length) {
      const idx = Math.floor(rnd() * pool.length);
      if (used.has(idx)) continue;
      used.add(idx);
      const e = pool[idx]!;
      const side = e.anchor!;
      picked.push({
        t: e.t,
        day: e.day,
        side,
        r: side === "LONG" ? e.long.r : e.short.r,
        reason: "",
        margin: 0,
      });
    }
    const cm = metrics(picked);
    ctrlNet.push(cm.net);
    ctrlDD.push(cm.netDD);
  }
  ctrlNet.sort((a, b) => a - b);
  ctrlDD.sort((a, b) => a - b);
  const p90Net = ctrlNet[Math.floor(0.9 * (ctrlNet.length - 1))]!;
  const p90DD = ctrlDD[Math.floor(0.9 * (ctrlDD.length - 1))]!;
  const beatNet = ctrlNet.filter((x) => x >= wm.net).length / ctrlNet.length;
  const beatDD = ctrlDD.filter((x) => x >= wm.netDD).length / ctrlDD.length;
  w(`CONTROL — ${CONTROL_DRAWS} random books, same n = ${wm.n}, side = EMA8/21 trend anchor:`);
  w(`  netR   median ${f2(ctrlNet[Math.floor(0.5 * (ctrlNet.length - 1))]!)} · p90 ${f2(p90Net)} · share >= winner: ${f2(beatNet)}`);
  w(`  R/trade median ${f3(ctrlNet[Math.floor(0.5 * (ctrlNet.length - 1))]! / wm.n)} · p90 ${f3(p90Net / wm.n)} · winner ${f3(wm.rPerTrade)}`);
  w(`  net/DD median ${f2(ctrlDD[Math.floor(0.5 * (ctrlDD.length - 1))]!)} · p90 ${f2(p90DD)} · share >= winner: ${f2(beatDD)}  (SECONDARY: a ~50/50 two-sided book`);
  w(`    nets opposing sides against each other, shrinking measured DD — net/DD is not comparable across different side mixes)`);
  // (a) is decided on netR at MATCHED n: same pool, same trade count, so the
  // raw sum is the fair comparison. net/DD cannot be, for the reason printed
  // above — a two-sided book's equity curve cancels itself flat.
  const passesControl = Number.isFinite(wm.net) && wm.net > p90Net;
  w(`  (a) beats control p90 on netR at matched n: ${passesControl ? "YES" : "NO"}`);
  w();

  const mid = elig[Math.floor(elig.length / 2)]!.t;
  const isE = winEntries.filter((e) => e.t < mid);
  const oosE = winEntries.filter((e) => e.t >= mid);
  const isM = metrics(isE);
  const oosM = metrics(oosE);
  const sameSign = Number.isFinite(isM.rPerTrade) && Number.isFinite(oosM.rPerTrade) && Math.sign(isM.rPerTrade) === Math.sign(oosM.rPerTrade) && isM.rPerTrade !== 0;
  w(`IS/OOS split at ${iso(mid)} UTC:`);
  w(`  IS  n ${isM.n} · R/trade ${f3(isM.rPerTrade)} · net ${f2(isM.net)}R`);
  w(`  OOS n ${oosM.n} · R/trade ${f3(oosM.rPerTrade)} · net ${f2(oosM.net)}R`);
  w(`  (b) same-sign R/trade in both halves: ${sameSign ? "YES" : "NO"}`);
  w();

  const dp = dayPairedT(winEntries);
  const passesT = Number.isFinite(dp.t) && Math.abs(dp.t) > 2.0;
  w(`  (c) day-paired t on winner's own-margin Q5−Q1: t ${f2(dp.t)} over ${dp.blocks} days — ${passesT ? "PASSES" : "FAILS"} (|t| > 2.0, noise threshold over k=${k} is ${f2(noiseT)})`);
  w();

  const verdict = passesControl && sameSign && passesT ? "PROMOTES" : "NULL";
  w(`VERDICT: ${verdict} — (a) ${passesControl ? "✓" : "✗"} control · (b) ${sameSign ? "✓" : "✗"} IS/OOS · (c) ${passesT ? "✓" : "✗"} day-paired t`);
  w();

  // ── Persist ───────────────────────────────────────────────────────────────
  fs.mkdirSync(LAB_DIR, { recursive: true });
  fs.writeFileSync(
    OUT_JSON,
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        window: { from: elig[0]!.t, to: elig[elig.length - 1]!.t, eligible: elig.length, pairs: new Set(elig.map((e) => e.pair)).size },
        exit: { stopLossPct: cfg.stopLossPct, lock: [cfg.trailLockStartR, cfg.trailLockStepR, cfg.trailLockMaxR] },
        shipped: shippedM,
        asWritten,
        allOn,
        k,
        noiseT,
        winner: { structure: winner.structure, minScore: winner.minScore, edge: winner.edge, m: wm },
        control: { draws: CONTROL_DRAWS, p90Net, p90DD, shareNetGe: beatNet, shareDDGe: beatDD },
        isOos: { is: isM, oos: oosM },
        dayPairedT: dp,
        verdict,
        cells: cells.map((c) => ({ ...c, m: { ...c.m, pf: Number.isFinite(c.m.pf) ? c.m.pf : null } })),
      },
      null,
      2,
    ),
  );
  w(`results written to ${OUT_JSON}`);
}

function f3(x: number): string {
  return Number.isFinite(x) ? x.toFixed(3) : "   -   ";
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
