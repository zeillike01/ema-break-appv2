/**
 * MECH-4 LAB — fitted anti-chase score, round 2 (2026-10-03).
 *
 * Context: score→win AUC is 0.543 (no discrimination); book/flow ±22 swamp the
 * EMA +16 trend term; the ARM_SCORE fitted score failed OOS (day-paired t -1.76).
 * The chase profile is consistent across audits: losers = long streaks, hot RSI,
 * extended price, volume spikes, no headroom; winners buy the range base.
 *
 * Anti-overfit design: NO fitted weights. THREE pre-committed single-rule veto
 * arms, each motivated by one ARM-train lift (declared below BEFORE the run),
 * each tested ALONE against the shipped base on the same 20-day L1 window with
 * identical outcomes. Every veto is a pure function of CLOSED bars ≤ signal bar
 * (no L1, no future, no peeking). FRESH dedup tracked per arm; exits simulated
 * once per union setup with shipped r-lock semantics (verbatim Mech-1 code).
 *
 * Pre-committed arms (thresholds from ARM_SCORE_JOURNAL train lifts, frozen):
 *   S1 STREAK4: block LONG when the signal bar extends an up-streak ≥4
 *      consecutive higher closes (ARM train: -15.4pts arming, n=212);
 *      mirror: block SHORT on down-streak ≥4.
 *   S2 VOLSPIKE: block either side when signal-bar volume ≥2.5× the prior
 *      20-bar mean (ARM train: -5.6pts, n=240).
 *   S3 RANGEPOS: block LONG when 21-bar range position ≥0.75 (buying the top
 *      quartile); block SHORT when ≤0.25 (selling the bottom quartile) —
 *      winners-buy-the-base read.
 * Promotion bar (same as every lab): day-paired |t| > 2.0 AND same sign in both
 * time halves. Anything less = descriptive, not shippable.
 *
 * Usage: bun mech4-anti-chase.ts
 * Output: data/lab/mech4-anti-chase.json + console verdict.
 */
import path from "node:path";
import fs from "node:fs";
import { L1_DIR, l1PageFile, type L1Page, type L1PairRow, type L1Tick } from "./src/lib/l1-archive";
import { getCachedKlines, type CachedKline } from "./src/lib/kline-cache";
import { computeAtrPct } from "./src/lib/mexc/indicators";
import {
  computeLayer2Signal,
  resolvePaperConfig,
  resolveFundingRate,
} from "./src/lib/layer2-signal";

const LAB_DIR = path.join(process.cwd(), "data", "lab");
const CONFIG_JSON = path.join(LAB_DIR, "2sided-config.json");
const OUT_JSON = process.env.MECH_OUT ?? path.join(LAB_DIR, "mech4-anti-chase.json");
const STREAK_N = Number(process.env.STREAK_N ?? "4");

const EMA_KLINE_BARS = 400;
const MIN_BARS = 60;
const L1_MAX_STALE_MS = 20 * 60_000;
const FWD_BARS = 192;

type PairSeries = { ts: number[]; rows: L1PairRow[] };
function buildSeries(ticks: L1Tick[]): Map<string, PairSeries> {
  const byPair = new Map<string, PairSeries>();
  for (const [ts, pairs] of ticks) {
    for (const row of pairs) {
      let s = byPair.get(row[0]);
      if (!s) { s = { ts: [], rows: [] }; byPair.set(row[0], s); }
      s.ts.push(ts);
      s.rows.push(row);
    }
  }
  return byPair;
}
function l1At(s: PairSeries, t: number): L1PairRow | null {
  let lo = 0, hi = s.ts.length - 1, best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (s.ts[mid]! <= t) { best = mid; lo = mid + 1; } else hi = mid - 1;
  }
  if (best < 0) return null;
  if (t - s.ts[best]! > L1_MAX_STALE_MS) return null;
  return s.rows[best]!;
}

type Exit = { r: number; reason: string; bars: number; peakR: number };
function simulateExit(args: {
  side: "LONG" | "SHORT"; entry: number; sl: number; riskDist: number;
  fwd: CachedKline[]; lockStartR: number; lockStepR: number; lockMaxR: number;
}): Exit {
  const { side, entry, sl, riskDist, fwd, lockStartR, lockStepR, lockMaxR } = args;
  const long = side === "LONG";
  const sign = long ? 1 : -1;
  const maxPrice = entry + sign * riskDist * lockMaxR;
  const done = (price: number, reason: string, bars: number, peakR: number): Exit => ({
    r: ((price - entry) * sign) / riskDist, reason, bars, peakR,
  });
  let peakR = 0;
  let lockPrice = 0;
  const n = Math.min(fwd.length, FWD_BARS);
  for (let k = 0; k < n; k++) {
    const bar = fwd[k]!;
    if (long ? bar.low <= sl : bar.high >= sl) return done(sl, "Stop Loss", k + 1, peakR);
    if (lockPrice !== 0 && (long ? bar.low <= lockPrice : bar.high >= lockPrice))
      return done(lockPrice, "Trail Lock", k + 1, peakR);
    if (long ? bar.high >= maxPrice : bar.low <= maxPrice)
      return done(maxPrice, "Max Target", k + 1, peakR);
    const barPeakR = long ? (bar.high - entry) / riskDist : (entry - bar.low) / riskDist;
    if (barPeakR > peakR) peakR = barPeakR;
    if (peakR >= lockStartR) {
      const lockR = lockStartR + Math.floor((peakR - lockStartR) / lockStepR) * lockStepR;
      const newLock = entry + sign * riskDist * lockR;
      if (lockPrice === 0 || (long ? newLock > lockPrice : newLock < lockPrice)) lockPrice = newLock;
    }
  }
  const last = n > 0 ? fwd[n - 1]! : null;
  return done(last ? last.close : entry, "End of data", n, peakR);
}

// ── Chase vetoes: pure functions of closed bars ≤ signal bar ──
function streakDir(closes: number[]): { up: number; down: number } {
  let up = 0, down = 0;
  for (let k = closes.length - 1; k >= 1; k--) {
    if (closes[k]! > closes[k - 1]!) { if (down > 0) break; up++; }
    else if (closes[k]! < closes[k - 1]!) { if (up > 0) break; down++; }
    else break;
  }
  return { up, down };
}
function volSpike(bars: CachedKline[], i: number): boolean {
  if (i < 20) return false;
  let m = 0;
  for (let k = i - 20; k < i; k++) m += bars[k]!.volume;
  m /= 20;
  return m > 0 && bars[i]!.volume >= 2.5 * m;
}
function rangePos(closes: number[]): number {
  const w = closes.slice(-21);
  const hi = Math.max(...w), lo = Math.min(...w);
  if (!(hi > lo)) return 0.5;
  return (closes[closes.length - 1]! - lo) / (hi - lo);
}

type Setup = {
  pair: string; t: number; day: string; side: "LONG" | "SHORT";
  arms: string[]; r: number;
};
const ARMS = ["base", "s1-streak4", "s2-volspike", "s3-rangepos"] as const;

const mean = (xs: number[]): number => xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length;
function sd(xs: number[]): number {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) * (b - m), 0) / (xs.length - 1));
}
function maxDD(rs: number[]): number {
  let peak = 0, eq = 0, dd = 0;
  for (const r of rs) { eq += r; if (eq > peak) peak = eq; dd = Math.max(dd, peak - eq); }
  return dd;
}

async function main(): Promise<void> {
  const t00 = Date.now();
  const raw = JSON.parse(fs.readFileSync(CONFIG_JSON, "utf8"));
  const cfg = resolvePaperConfig(raw); // shipped baseline, unmodified
  console.log(`config: shipped baseline minScore ${cfg.minScore} gates L=${cfg.longTrendGate} S=${cfg.shortTrendGate}`);

  // Disk-only L1 load: the Convex tail re-fetch hung twice today, and the
  // on-disk cache already holds today's refreshed tail (p009 rewritten by the
  // successful Mech-1/3 runs). Same merge/sort/dedupe as loadL1Ticks.
  const ticks: L1Tick[] = [];
  for (let page = 0; ; page++) {
    const f = l1PageFile(L1_DIR, page);
    if (!fs.existsSync(f)) break;
    const p = JSON.parse(fs.readFileSync(f, "utf8")) as L1Page;
    for (const row of p.rows) ticks.push(row);
    if (p.nextStart == null) break;
  }
  ticks.sort((a, b) => a[0] - b[0]);
  const unique = ticks.filter((row, i) => i === 0 || row[0] !== ticks[i - 1]![0]);
  console.log(`L1 disk-only: ${unique.length} ticks (mech1 runs used 5184 — must match)`);
  if (unique.length !== 5184) throw new Error(`L1 dataset drift: ${unique.length} != 5184`);
  const t0 = unique[0]![0], t1 = unique[unique.length - 1]![0];
  const series = buildSeries(unique);
  const allBars = new Map<string, CachedKline[]>();
  for (const pair of series.keys()) allBars.set(pair, await getCachedKlines(pair, "15m", { localOnly: true }));
  const fwdMs = FWD_BARS * 15 * 60_000;
  const nn = (x: unknown): number => (typeof x === "number" && Number.isFinite(x) ? x : NaN);

  const setups: Setup[] = [];
  let cells = 0;
  const vetoHits: Record<string, number> = {};
  for (const [pair, s] of series) {
    const bars = allBars.get(pair) ?? [];
    if (bars.length < MIN_BARS) continue;
    const winEnd = Math.min(t1, bars[bars.length - 1]!.closeTime - fwdMs);
    const prev: Record<string, boolean> = { base: false, "s1-streak4": false, "s2-volspike": false, "s3-rangepos": false };
    for (let i = 0; i < bars.length; i++) {
      const bar = bars[i]!;
      if (bar.closeTime < t0 || bar.closeTime > winEnd) continue;
      const m = l1At(s, bar.closeTime);
      if (!m) { for (const a of ARMS) prev[a] = false; continue; }
      const from = Math.max(0, i + 1 - EMA_KLINE_BARS);
      const closes = bars.slice(from, i + 1).map((b) => b.close);
      if (closes.length < MIN_BARS) continue;
      const imb = nn(m[1]), flow = nn(m[2]), spread = nn(m[3]);
      const atr = nn(m[4]), range = nn(m[5]), vol = nn(m[6]);
      if (![imb, flow, spread, atr, range, vol].every(Number.isFinite)) { for (const a of ARMS) prev[a] = false; continue; }
      const sig = computeLayer2Signal(closes, imb, flow, resolveFundingRate(m[7], m[8] === 1),
        atr, computeAtrPct(bars.slice(from, i + 1), 14), range, spread, vol, cfg);
      cells++;
      if (sig.side === null) { for (const a of ARMS) prev[a] = false; continue; }
      const side = sig.side;
      // Vetoes (closed-bar only). Count hits for the report.
      const st = streakDir(closes);
      const hitS1 = (side === "LONG" && st.up >= STREAK_N) || (side === "SHORT" && st.down >= STREAK_N);
      const hitS2 = volSpike(bars, i);
      const rp = rangePos(closes);
      const hitS3 = (side === "LONG" && rp >= 0.75) || (side === "SHORT" && rp <= 0.25);
      if (hitS1) vetoHits.s1 = (vetoHits.s1 ?? 0) + 1;
      if (hitS2) vetoHits.s2 = (vetoHits.s2 ?? 0) + 1;
      if (hitS3) vetoHits.s3 = (vetoHits.s3 ?? 0) + 1;
      const gated: Record<string, boolean> = {
        base: true, "s1-streak4": !hitS1, "s2-volspike": !hitS2, "s3-rangepos": !hitS3,
      };
      const fresh = ARMS.filter((a) => gated[a]! && !prev[a]!);
      for (const a of ARMS) prev[a] = gated[a]!;
      if (fresh.length === 0) continue;
      const entry = bar.close;
      const riskDist = entry * (cfg.stopLossPct / 100);
      const exit = simulateExit({
        side, entry,
        sl: side === "LONG" ? entry - riskDist : entry + riskDist,
        riskDist, fwd: bars.slice(i + 1),
        lockStartR: cfg.trailLockStartR, lockStepR: cfg.trailLockStepR, lockMaxR: cfg.trailLockMaxR,
      });
      setups.push({ pair, t: bar.closeTime, day: new Date(bar.closeTime).toISOString().slice(0, 10), side, arms: [...fresh], r: exit.r });
    }
  }
  setups.sort((a, b) => a.t - b.t);
  console.log(`scored ${cells} cells -> ${setups.length} union setups in ${((Date.now() - t00) / 1000).toFixed(1)}s vetoHits=${JSON.stringify(vetoHits)}`);

  const inArm = (arm: string) => setups.filter((s) => s.arms.includes(arm));
  const summ = (name: string, xs: Setup[]) => {
    const rs = xs.map((o) => o.r);
    const net = rs.reduce((a, b) => a + b, 0);
    const mid = xs.length > 0 ? xs[Math.floor(xs.length / 2)]!.t : 0;
    const tr = xs.filter((o) => o.t < mid), te = xs.filter((o) => o.t >= mid);
    return {
      name, n: xs.length, netR: net, rPerTrade: mean(rs),
      wr: xs.filter((o) => o.r > 0).length / Math.max(1, xs.length), maxDD: maxDD(rs),
      longs: xs.filter((o) => o.side === "LONG").length,
      shorts: xs.filter((o) => o.side === "SHORT").length,
      trainRpt: mean(tr.map((o) => o.r)), trainN: tr.length,
      testRpt: mean(te.map((o) => o.r)), testN: te.length,
    };
  };
  const base = inArm("base");
  const result: Record<string, unknown> = { base: summ("base (shipped)", base) };
  console.log(JSON.stringify(result, null, 1));
  for (const arm of ARMS.slice(1)) {
    const xs = inArm(arm);
    const S = summ(arm, xs);
    // Day-paired arm-minus-base contrast.
    const byDay = new Map<string, { a: number[]; b: number[] }>();
    for (const o of xs) {
      const e = byDay.get(o.day) ?? { a: [], b: [] };
      e.a.push(o.r); byDay.set(o.day, e);
    }
    for (const o of base) {
      const e = byDay.get(o.day) ?? { a: [], b: [] };
      e.b.push(o.r); byDay.set(o.day, e);
    }
    const diffs: number[] = [];
    for (const e of byDay.values()) if (e.a.length > 0 && e.b.length > 0) diffs.push(mean(e.a) - mean(e.b));
    const se = diffs.length > 1 ? sd(diffs) / Math.sqrt(diffs.length) : 0;
    const t = se === 0 ? 0 : mean(diffs) / se;
    // Sign consistency across time halves (arm R/t minus base R/t per half).
    const mid = setups.length > 0 ? setups[Math.floor(setups.length / 2)]!.t : 0;
    const half = (h: Setup[], before: boolean) => {
      const xs2 = h.filter((o) => (before ? o.t < mid : o.t >= mid));
      const xa = xs2.filter((o) => o.arms.includes(arm)).map((o) => o.r);
      const xb = xs2.filter((o) => o.arms.includes("base")).map((o) => o.r);
      return mean(xa) - mean(xb);
    };
    const dTr = half(setups, true), dTe = half(setups, false);
    (S as Record<string, unknown>).dayPaired = { blocks: diffs.length, meanDiff: mean(diffs), t };
    (S as Record<string, unknown>).halfDiffs = { train: dTr, test: dTe, sameSign: dTr !== 0 && dTe !== 0 && Math.sign(dTr) === Math.sign(dTe) };
    result[arm] = S;
    console.log(JSON.stringify({ [arm]: S }, null, 1));
  }
  fs.writeFileSync(OUT_JSON, JSON.stringify({
    generatedAt: new Date().toISOString(),
    arms: result,
    streakN: STREAK_N,
    l1: { ticks: unique.length, pairs: series.size, from: t0, to: t1 },
    cells, vetoHits,
    setups: setups.map((s) => ({ t: s.t, day: s.day, side: s.side, arms: s.arms, r: +s.r.toFixed(4) })),
  }, null, 2));
  console.log(`wrote ${OUT_JSON}`);
}
main().catch((e) => { console.error(e); process.exit(1); });
