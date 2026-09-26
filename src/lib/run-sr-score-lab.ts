/**
 * SR SCORE LAB — Phase 2 and Phase 3 of the S/R + imbalance + RSI spec.
 *
 * Phase 2: score EVERY 15m candle over the requested window and log every row.
 * Phase 3: histogram those scores, so the A+ threshold is chosen FROM the
 * distribution instead of assumed.
 *
 * WHAT THIS LAB DELIBERATELY DOES NOT DO — it computes no P&L, simulates no
 * stop or target, prices no null, and writes nothing back into SR_PARAMS. Step
 * 14 of the spec is explicit that Phase 2 is logging and Phase 3 is threshold
 * selection, and this repo has already burned two fitted composites by picking
 * weights before pricing them (`arm-score-lab.json` went in-sample PF 1.49 →
 * walk-forward 1.326 vs 1.326; the composite A+ tier landed on the 82nd
 * percentile against a size-matched null where 95th was required). The fire
 * thresholds stay at the spec's defaults until a distribution says otherwise.
 *
 * CAUSALITY: at each 15m candle the scorer sees only bars that had already
 * closed. The 4H/1H windows advance on closeTime and the 15m window is
 * truncated at the candle being scored, so neither the FVG "filled" flag nor
 * the zone recency bonus can see the future. The windows below are bounded for
 * speed only — WINDOW_15M is 30 hours against a longest component lookback of
 * 50 bars of recency on the HTF side and 20 for volume.
 *
 * Reads cached klines LOCAL-ONLY: no fetching, no writing to the cache.
 *
 *   bun run lab:srscore                        # 5 symbols, 90 days (the spec's Phase 2)
 *   bun run lab:srscore -- --pairs=BTC,SOL --days=30
 */
import * as fs from "node:fs";
import * as path from "node:path";

import { getCachedKlines, type CachedKline } from "./kline-cache";
import { scoreLatestCandle, SR_PARAMS, SR_WEIGHTS, type ScoreRow, type SrParams } from "./sr-imbalance";
import type { Kline } from "./types";

const DEFAULT_PAIRS = ["BTC", "ETH", "SOL", "XRP", "DOGE"];
const DEFAULT_DAYS = 90;
/** 15m bars handed to the scorer: 30 hours, far longer than 20-bar volume SMA. */
const WINDOW_15M = 120;
/** HTF bars handed to the scorer: ~33 days of 4H, ~8 days of 1H. */
const WINDOW_HTF = 200;
const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;
const OUT_PATH = path.join(process.cwd(), "data", "lab", "sr-score-lab.json");

function parseArgs() {
  const argv = process.argv.slice(2);
  const get = (name: string) => argv.find((a) => a.startsWith(`--${name}=`))?.split("=")[1];
  const pairs = (get("pairs") ?? DEFAULT_PAIRS.join(","))
    .split(",")
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);
  const days = Number(get("days") ?? DEFAULT_DAYS);
  return {
    pairs,
    days: Number.isFinite(days) && days > 0 ? days : DEFAULT_DAYS,
    /** Path to a previous artifact, so a reweighting can be measured. */
    compare: argv.find((a) => a.startsWith("--compare="))?.split("=")[1],
  };
}

const asKlines = (bars: readonly CachedKline[]): Kline[] =>
  bars.map((b) => ({ ...b, quoteVolume: 0, trades: 0, isClosed: true }));

type Row = { pair: string; openTime: number; row: ScoreRow };
type PairStat = {
  pair: string;
  candles: number;
  aplus: number;
  b: number;
  skip: number;
  clampedHigh: number;
  cappedCounterTrend: number;
  nowhere: number;
  first: number;
  last: number;
};

function rawSum(row: ScoreRow): number {
  return Object.values(row.components).reduce((a, b) => a + b, 0);
}

function mean(nums: number[]): number | null {
  return nums.length === 0 ? null : nums.reduce((a, b) => a + b, 0) / nums.length;
}

function bar(value: number, max: number, width = 40): string {
  const n = max === 0 ? 0 : Math.max(value > 0 ? 1 : 0, Math.round((value / max) * width));
  return "█".repeat(n);
}

type Loaded = { pair: string; m15: Kline[]; h1: Kline[]; h4: Kline[] };
type ScanResult = { rows: Row[]; stats: PairStat[]; nullRows: number };

/** Read every series once — the sweep re-scores the same bars under other rules. */
async function loadAll(pairs: string[]): Promise<Loaded[]> {
  const out: Loaded[] = [];
  for (const pair of pairs) {
    const [m15raw, h1raw, h4raw] = await Promise.all([
      getCachedKlines(pair, "15m", { localOnly: true, readOnly: true }),
      getCachedKlines(pair, "1h", { localOnly: true, readOnly: true }),
      getCachedKlines(pair, "4h", { localOnly: true, readOnly: true }),
    ]);
    if (m15raw.length === 0 || h1raw.length === 0 || h4raw.length === 0) {
      console.log(`  ${pair.padEnd(9)} no local cache for all three intervals — skipped`);
      continue;
    }
    out.push({ pair, m15: asKlines(m15raw), h1: asKlines(h1raw), h4: asKlines(h4raw) });
  }
  return out;
}

/** Score every 15m candle in the loaded set under ONE parameter set. */
function scanLoaded(loaded: Loaded[], since: number, params: SrParams): ScanResult {
  const rows: Row[] = [];
  const stats: PairStat[] = [];
  let nullRows = 0;

  for (const { pair, m15, h1, h4 } of loaded) {
    const firstScored = m15.findIndex((b) => b.closeTime > since);
    if (firstScored < 0) continue;
    const start = Math.max(firstScored, WINDOW_15M - 1);

    let p1 = 0;
    let p4 = 0;
    const stat: PairStat = {
      pair,
      candles: 0,
      aplus: 0,
      b: 0,
      skip: 0,
      clampedHigh: 0,
      cappedCounterTrend: 0,
      nowhere: 0,
      first: m15[start]!.openTime,
      last: m15[m15.length - 1]!.openTime,
    };

    for (let i = start; i < m15.length; i++) {
      const cut = m15[i]!.closeTime;
      while (p1 < h1.length && h1[p1]!.closeTime <= cut) p1++;
      while (p4 < h4.length && h4[p4]!.closeTime <= cut) p4++;
      const row = scoreLatestCandle({
        bars4h: h4.slice(Math.max(0, p4 - WINDOW_HTF), p4),
        bars1h: h1.slice(Math.max(0, p1 - WINDOW_HTF), p1),
        bars15: m15.slice(Math.max(0, i - WINDOW_15M + 1), i + 1),
        params,
      });
      if (!row) {
        nullRows++;
        continue;
      }
      stat.candles++;
      if (row.tier === "A+") stat.aplus++;
      else if (row.tier === "B") stat.b++;
      else stat.skip++;
      if (row.location === "NOWHERE") stat.nowhere++;
      if (rawSum(row) > 100 && row.score === 100) stat.clampedHigh++;
      if (row.htfAlignment === "counter_trend" && row.score === params.counterTrendCap && rawSum(row) > params.counterTrendCap) {
        stat.cappedCounterTrend++;
      }
      rows.push({ pair, openTime: m15[i]!.openTime, row });
    }
    stats.push(stat);
  }
  return { rows, stats, nullRows };
}

/**
 * The loosest threshold that holds a target rate, plus the floor rate no
 * threshold can beat (the score-100 bin alone). Both in A+ rows per week.
 */
function rateInfo(rows: Row[], weeks: number, target: number) {
  const counts = new Array<number>(101).fill(0);
  for (const r of rows) counts[Math.max(0, Math.min(100, Math.round(r.row.score)))]!++;
  const atLeast = new Array<number>(102).fill(0);
  for (let t = 100; t >= 0; t--) atLeast[t] = atLeast[t + 1]! + counts[t]!;
  let threshold: number | null = null;
  for (let i = 0; i <= 100; i++) {
    if (atLeast[i]! / weeks <= target) {
      threshold = i;
      break;
    }
  }
  return { minPerWeek: atLeast[100]! / weeks, threshold };
}

const momentumNetOf = (r: Row) =>
  (r.row.components.htfAlignment ?? 0) +
  (r.row.components.rsi ?? 0) +
  (r.row.components.volume ?? 0) +
  (r.row.components.candle ?? 0);

/** How often does "price is at a level" come back yes under one rule? */
function coverageOf(rows: Row[]) {
  const total = Math.max(1, rows.length);
  const zoned = rows.filter((r) => r.row.zone != null);
  const share = (n: number) => (n / total) * 100;
  const aplus = rows.filter((r) => r.row.tier === "A+");
  return {
    total: rows.length,
    zonedPct: share(zoned.length),
    fourHPct: share(zoned.filter((r) => r.row.zone!.tf === "4H").length),
    oneHOnlyPct: share(zoned.filter((r) => r.row.zone!.tf === "1H").length),
    strengthGe4Pct: share(zoned.filter((r) => r.row.zone!.strength >= 4).length),
    aplusPct: share(aplus.length),
    skipPct: share(rows.filter((r) => r.row.tier === "skip").length),
    geometryOnlyAplusPct: aplus.length ? (aplus.filter((r) => momentumNetOf(r) <= 0).length / aplus.length) * 100 : 0,
  };
}

async function main() {
  const { pairs, days, compare } = parseArgs();
  const since = Date.now() - days * DAY_MS;

  console.log(`\nSR SCORE LAB — Phase 2 (log every candle) + Phase 3 (histogram)`);
  console.log(`symbols : ${pairs.join(" ")}`);
  console.log(`window  : last ${days} days of 15m candles, closed bars only`);
  console.log(`windows : 15m ${WINDOW_15M} bars, 4H/1H ${WINDOW_HTF} bars per candle (speed only)`);
  console.log(`params  : A+ >= ${SR_PARAMS.fireThresholdAplus}, B >= ${SR_PARAMS.fireThresholdB}, counter-trend cap ${SR_PARAMS.counterTrendCap}`);
  console.log(`          (all at the spec's defaults — NOTHING here tunes them)\n`);

  const loaded = await loadAll(pairs);
  const missing = pairs.length - loaded.length;
  const { rows, stats, nullRows } = scanLoaded(loaded, since, SR_PARAMS);
  for (const s of stats) {
    console.log(
      `  ${s.pair.padEnd(9)} ${String(s.candles).padStart(6)} candles  A+ ${String(s.aplus).padStart(4)}  B ${String(s.b).padStart(4)}`,
    );
  }

  if (rows.length === 0) {
    console.log("\nNo rows scored — nothing to histogram.\n");
    return;
  }

  // ── Phase 3: the distribution ────────────────────────────────────────────
  const scoreHist = new Map<number, number>();
  const rawHist = new Map<number, number>();
  for (const { row } of rows) {
    const s = row.score >= 100 ? 100 : Math.floor(row.score / 5) * 5;
    const r = Math.floor(rawSum(row) / 5) * 5;
    scoreHist.set(s, (scoreHist.get(s) ?? 0) + 1);
    rawHist.set(r, (rawHist.get(r) ?? 0) + 1);
  }

  const tierOf = (t: "A+" | "B" | "skip") => rows.filter((r) => r.row.tier === t);
  const aplus = tierOf("A+");
  const bRows = tierOf("B");
  const skipRows = tierOf("skip");

  console.log(`\n═══ TIERS ═══`);
  const total = rows.length;
  const pct = (n: number) => `${((n / total) * 100).toFixed(2)}%`;
  console.log(`  A+   ${String(aplus.length).padStart(6)}  ${pct(aplus.length)}`);
  console.log(`  B    ${String(bRows.length).padStart(6)}  ${pct(bRows.length)}`);
  console.log(`  skip ${String(skipRows.length).padStart(6)}  ${pct(skipRows.length)}`);
  console.log(`  (${nullRows} candles returned null — not enough history — and ${missing} symbols were skipped)`);

  const first = Math.min(...rows.map((r) => r.openTime));
  const last = Math.max(...rows.map((r) => r.openTime));
  const weeks = Math.max(1, (last - first) / WEEK_MS);
  console.log(`\n  span: ${new Date(first).toISOString().slice(0, 10)} → ${new Date(last).toISOString().slice(0, 10)}  (${weeks.toFixed(1)} weeks)`);
  console.log(`  A+ frequency: ${(aplus.length / weeks).toFixed(2)} / week  across ${stats.length} symbols`);
  console.log(`  B  frequency: ${(bRows.length / weeks).toFixed(2)} / week`);
  console.log(`  the spec's Step 10 expectation: A+ 2-5/week and B 10-20/week across 5 symbols; 95%+ skip`);

  console.log(`\n  per symbol, A+ per week:`);
  for (const s of stats) {
    const w = Math.max(1, (s.last - s.first) / WEEK_MS);
    console.log(
      `    ${s.pair.padEnd(9)} ${(s.aplus / w).toFixed(2).padStart(6)} A+/wk   ${(s.b / w).toFixed(2).padStart(6)} B/wk   ` +
        `nowhere ${((s.nowhere / Math.max(1, s.candles)) * 100).toFixed(0)}%   capped ${s.cappedCounterTrend}   clamped100 ${s.clampedHigh}`,
    );
  }

  console.log(`\n═══ SCORE DISTRIBUTION (clamped 0-100, 5-point bins) ═══`);
  const maxBin = Math.max(...scoreHist.values());
  for (let bin = 100; bin >= 0; bin -= 5) {
    const n = scoreHist.get(bin) ?? 0;
    const flag = bin === 100 ? "  ← the clamp" : bin === 50 ? "  ← the counter-trend cap" : bin === 0 ? "  ← the NOWHERE gate" : "";
    console.log(`  ${String(bin).padStart(3)}-${String(bin + 4).padStart(3)} ${String(n).padStart(6)} ${bar(n, maxBin)}${n > 0 ? flag : ""}`);
  }

  console.log(`\n═══ RAW COMPONENT SUM (before the two hard gates clamp anything) ═══`);
  const maxRaw = Math.max(...rawHist.values());
  for (let bin = Math.max(...rawHist.keys()); bin >= Math.min(...rawHist.keys()); bin -= 5) {
    const n = rawHist.get(bin) ?? 0;
    if (n === 0) continue;
    console.log(`  ${String(bin).padStart(3)}-${String(bin + 4).padStart(3)} ${String(n).padStart(6)} ${bar(n, maxRaw)}`);
  }
  const rawSums = rows.map((r) => rawSum(r.row));
  console.log(
    `  raw mean ${mean(rawSums)!.toFixed(1)}  median ${rawSums.slice().sort((a, b) => a - b)[Math.floor(rawSums.length / 2)]}  ` +
      `p90 ${rawSums.slice().sort((a, b) => a - b)[Math.floor(rawSums.length * 0.9)]}  max ${Math.max(...rawSums)}`,
  );

  // ── Why the fire rate is not a threshold problem ────────────────────────
  const momentumNet = (r: Row) =>
    (r.row.components.htfAlignment ?? 0) +
    (r.row.components.rsi ?? 0) +
    (r.row.components.volume ?? 0) +
    (r.row.components.candle ?? 0);
  const floor = SR_WEIGHTS.base + SR_WEIGHTS.location.dualTf + SR_WEIGHTS.zoneStrength.ge4;
  const geometryOnly = aplus.filter((r) => momentumNet(r) <= 0).length;
  const exactlyAtThreshold = rows.filter((r) => r.row.score === SR_PARAMS.fireThresholdAplus).length;

  console.log(`\n═══ THE GEOMETRY FLOOR ═══`);
  console.log(
    `  base ${SR_WEIGHTS.base} + dual-TF AT_ZONE ${SR_WEIGHTS.location.dualTf} + strength >= 4 ${SR_WEIGHTS.zoneStrength.ge4} = ${floor},` +
      ` and the A+ threshold is ${SR_PARAMS.fireThresholdAplus}.`,
  );
  console.log(
    `  So a candle in a 4H zone that a 1H zone also holds, with strength >= 4, is A+ BEFORE RSI, volume,\n` +
      `  candle shape or HTF alignment contribute ANYTHING.`,
  );
  console.log(
    `  ${geometryOnly} of ${aplus.length} A+ rows (${((geometryOnly / Math.max(1, aplus.length)) * 100).toFixed(1)}%) had those four momentum terms net to zero or less;\n` +
      `  ${exactlyAtThreshold} candles scored exactly ${SR_PARAMS.fireThresholdAplus}. That is why the rate cannot be\n` +
      `  tuned down by the threshold alone — the mass at the floor is structural.`,
  );

  // ── How selective is the primary term, really? ──────────────────────────
  // Every weight table above is built on top of "is price at a level". If that
  // question is true almost always, the weights are decorating a constant.
  const zoneRows = rows.filter((r) => r.row.zone != null);
  const pctOf = (n: number) => ((n / total) * 100).toFixed(1) + "%";
  const zTf = (tf: string) => zoneRows.filter((r) => r.row.zone!.tf === tf).length;
  const zStrength = (pred: (s: number) => boolean) => zoneRows.filter((r) => pred(r.row.zone!.strength)).length;
  const zTouch = (pred: (t: number) => boolean) => zoneRows.filter((r) => pred(r.row.zone!.touchCount)).length;
  const locationSelectivity = {
    matchedAZone: zoneRows.length,
    matched4h: zTf("4H"),
    matched1hOnly: zTf("1H"),
    strengthGe4: zStrength((s) => s >= 4),
    strengthEq3: zStrength((s) => s === 3),
    strengthLe2: zStrength((s) => s <= 2),
    touchedTwiceOrMore: zTouch((t) => t >= 2),
    touchedOnce: zTouch((t) => t === 1),
  };

  console.log(`\n═══ HOW SELECTIVE IS "LOCATION"? ═══`);
  console.log(`  ${zoneRows.length} of ${total} candles (${pctOf(zoneRows.length)}) matched a zone at all.`);
  console.log(`    matched on 4H ${String(zTf("4H")).padStart(6)} (${pctOf(zTf("4H"))})   1H only ${String(zTf("1H")).padStart(6)} (${pctOf(zTf("1H"))})`);
  console.log(
    `    strength >= 4 ${String(zStrength((s) => s >= 4)).padStart(6)} (${pctOf(zStrength((s) => s >= 4))})   ` +
      `== 3 ${String(zStrength((s) => s === 3)).padStart(6)}   <= 2 ${String(zStrength((s) => s <= 2)).padStart(6)}`,
  );
  console.log(
    `    touched 2+ times ${String(zTouch((t) => t >= 2)).padStart(6)} (${pctOf(zTouch((t) => t >= 2))})   ` +
      `once only ${String(zTouch((t) => t === 1)).padStart(6)}`,
  );
  console.log(
    `  Read it as coverage, not skill: a rule demanding strength >= 4 would still have fired on\n` +
      `  ${pctOf(zStrength((s) => s >= 4))} of all candles, and demanding two touches on ${pctOf(zTouch((t) => t >= 2))}.`,
  );

  // ── The same question under alternative zone rules ───────────────────────
  const candidates: { label: string; params: SrParams }[] = [
    { label: "spec defaults", params: SR_PARAMS },
    { label: "width 0.5 -> 0.15 ATR", params: { ...SR_PARAMS, zoneWidthATRMult: 0.15 } },
    { label: "merge 0.25 -> 0.10 ATR", params: { ...SR_PARAMS, zoneMergeATRMult: 0.1 } },
    { label: "4H swing lookback 3 -> 5", params: { ...SR_PARAMS, swingLookback4H: 5 } },
    { label: "width 0.15 + lookback 5", params: { ...SR_PARAMS, zoneWidthATRMult: 0.15, swingLookback4H: 5 } },
    {
      label: "all three thinned",
      params: { ...SR_PARAMS, zoneWidthATRMult: 0.15, zoneMergeATRMult: 0.1, swingLookback4H: 5 },
    },
  ];
  const sweep: {
    rule: string;
    coverage: ReturnType<typeof coverageOf>;
    minAplusPerWeek: number;
    thresholdFor5PerWeek: number | null;
  }[] = [];
  console.log(`\n═══ ZONE-RULE COVERAGE — does the primary term filter anything? ═══`);
  console.log(
    `  rule                        at a zone    on 4H   1H only   str>=4    A+ %   skip %   geom-only A+ %   min A+/wk   T for <=5/wk`,
  );
  for (const c of candidates) {
    const res = c.label === "spec defaults" ? { rows, stats, nullRows } : scanLoaded(loaded, since, c.params);
    const cov = coverageOf(res.rows);
    const rate = rateInfo(res.rows, weeks, 5);
    sweep.push({ rule: c.label, coverage: cov, minAplusPerWeek: rate.minPerWeek, thresholdFor5PerWeek: rate.threshold });
    console.log(
      `  ${c.label.padEnd(26)} ${(cov.zonedPct.toFixed(1) + "%").padStart(9)} ${(cov.fourHPct.toFixed(1) + "%").padStart(7)} ` +
        `${(cov.oneHOnlyPct.toFixed(1) + "%").padStart(8)} ${(cov.strengthGe4Pct.toFixed(1) + "%").padStart(8)} ` +
        `${(cov.aplusPct.toFixed(1) + "%").padStart(7)} ${(cov.skipPct.toFixed(1) + "%").padStart(8)} ${cov.geometryOnlyAplusPct.toFixed(1).padStart(14)}% ` +
        `${rate.minPerWeek.toFixed(1).padStart(11)} ${(rate.threshold == null ? "none" : String(rate.threshold)).padStart(13)}`,
    );
  }
  console.log(
    `  Every row is measured on the SAME ${rows.length} candles. Coverage is a NECESSARY condition, not an\n` +
      `  edge: a rule that is true on ~94% of candles cannot filter. This table eliminates rules that cannot\n` +
      `  filter; it cannot tell you which one is profitable. Nothing above changed SR_PARAMS.`,
  );

  // ── Phase 3's actual question: where DOES the tail start? ────────────────
  // Invert the frequency curve: for each target A+ rate, the LOOSEST threshold
  // that still holds it. This answers the spec's question; it does not decide
  // anything, and the number it prints is an in-sample fit of this very data.
  const scoreCounts = new Array<number>(101).fill(0);
  for (const { row } of rows) scoreCounts[Math.max(0, Math.min(100, Math.round(row.score)))]++;
  const atLeast = new Array<number>(102).fill(0);
  for (let t = 100; t >= 0; t--) atLeast[t] = atLeast[t + 1]! + scoreCounts[t]!;
  const thresholdForRate = (targetPerWeek: number): number => {
    for (let t = 0; t <= 100; t++) if (atLeast[t]! / weeks <= targetPerWeek) return t;
    return 101;
  };

  console.log(`\n═══ WHERE THE TAIL ACTUALLY STARTS (Phase 3's question) ═══`);
  console.log(
    `  The spec's Step 10 asks for A+ at 2-5/week across 5 symbols and 95%+ skips.\n` +
      `  At the default threshold of ${SR_PARAMS.fireThresholdAplus} this book runs ${(atLeast[SR_PARAMS.fireThresholdAplus]! / weeks).toFixed(1)} A+/week ` +
      `and skips ${pct(skipRows.length)} of candles,\n  so the tail is nowhere near where the default assumes it is. Inverting the curve:`,
  );
  console.log(`  threshold   A+/week    % of candles   of those, share with rr >= 2`);
  const thresholdScan: { target: number; threshold: number; perWeek: number; pct: number; rr2Share: number | null }[] = [];
  for (const target of [1, 2, 3, 5, 10, 20, 50, 100, 200]) {
    const t = thresholdForRate(target);
    if (t > 100) {
      // Not "no score exists" — the top bin alone is already busier than this
      // target, so no threshold can pull the rate this low.
      console.log(
        `  ${String(100).padStart(9)}   unreachable: even the top bin (score 100, ${((atLeast[100]! / weeks)).toFixed(1)}/week) is above ${target}/week`,
      );
      continue;
    }
    const set = rows.filter((r) => r.row.score >= t);
    const withRr = set.filter((r) => r.row.rr != null);
    const twoR = withRr.filter((r) => (r.row.rr as number) >= 2).length;
    const share = withRr.length ? (twoR / withRr.length) * 100 : null;
    thresholdScan.push({ target, threshold: t, perWeek: set.length / weeks, pct: (set.length / total) * 100, rr2Share: share });
    console.log(
      `  ${String(t).padStart(9)}   ${(set.length / weeks).toFixed(2).padStart(7)}   ${(((set.length / total) * 100).toFixed(2) + "%").padStart(11)}   ` +
        `${share == null ? "n/a" : `${share.toFixed(1)}%`}  (n=${set.length})`,
    );
  }
  console.log(
    `  READ THIS BEFORE USING THE TABLE: every threshold in it was read off the same\n` +
      `  ${total} candles it would then be tested on. That is an in-sample fit — the exact\n` +
      `  mistake this repo already has one file named after (\`arm-score-lab.json\`). The table\n` +
      `  says where the distribution's tail IS, not where the edge is.`,
  );
  const rrAll = rows.filter((r) => r.row.rr != null).map((r) => r.row.rr as number);
  const median = (nums: number[]) => (nums.length ? nums.slice().sort((a, b) => a - b)[Math.floor(nums.length / 2)]! : NaN);
  console.log(
    `\n  Step 9 requires a minimum 2R, and the scorer measures rr but enforces nothing.\n` +
      `  Of the ${rrAll.length} rows with a target, ${((rrAll.filter((r) => r >= 2).length / rrAll.length) * 100).toFixed(1)}% clear 2R; ` +
      `median rr ${median(rrAll).toFixed(2)}.\n` +
      `  That is the level geometry, not the score: the target is the NEAR edge of the next\n` +
      `  zone, and with ATR-scaled zones the next zone is usually close.`,
  );

  const showed = (t: "A+" | "B" | "skip") => {
    const set = t === "A+" ? aplus : t === "B" ? bRows : skipRows;
    return { n: set.length, sums: set.map((r) => rawSum(r.row)), rrs: set.filter((r) => r.row.rr != null).map((r) => r.row.rr as number) };
  };
  console.log(`\n═══ WHERE THE POINTS COME FROM (mean component by tier) ═══`);
  const keys = Object.keys(rows[0]!.row.components);
  for (const t of ["A+", "B", "skip"] as const) {
    const set = t === "A+" ? aplus : t === "B" ? bRows : skipRows;
    if (set.length === 0) continue;
    const parts = keys.map((k) => `${k} ${(mean(set.map((r) => r.row.components[k] ?? 0)) ?? 0).toFixed(1)}`);
    const s = showed(t);
    console.log(`  ${t.padEnd(4)} n=${String(s.n).padStart(6)}  ${parts.join("  ")}`);
    console.log(`       mean rr ${s.rrs.length ? mean(s.rrs)!.toFixed(2) : "n/a"} (${s.rrs.length} with a target)`);
  }

  const locCount = (l: string) => rows.filter((r) => r.row.location === l).length;
  console.log(`\n═══ LOCATION / ALIGNMENT ═══`);
  for (const l of ["AT_ZONE", "NEAR_ZONE", "AT_FVG", "NOWHERE"]) {
    console.log(`  ${l.padEnd(10)} ${String(locCount(l)).padStart(6)}`);
  }
  for (const a of ["with_trend", "neutral", "counter_trend"]) {
    console.log(`  ${a.padEnd(13)} ${String(rows.filter((r) => r.row.htfAlignment === a).length).padStart(6)}`);
  }
  const fvgRows = rows.filter((r) => r.row.location === "AT_FVG");
  console.log(`  AT_FVG fired on ${fvgRows.length} candles (${pct(fvgRows.length)}) — the spec's mid-range fallback`);
  const directional = rows.filter((r) => r.row.direction !== "none");
  console.log(
    `  direction: ${directional.filter((r) => r.row.direction === "long").length} long / ` +
      `${directional.filter((r) => r.row.direction === "short").length} short`,
  );

  if (aplus.length > 0) {
    console.log(`\n═══ A+ SAMPLE (first 12 of ${aplus.length}) ═══`);
    for (const r of aplus.slice(0, 12)) {
      const z = r.row.zone;
      console.log(
        `  ${r.pair.padEnd(6)} ${new Date(r.openTime).toISOString().slice(0, 16)}  score ${String(r.row.score).padStart(3)}  ` +
          `${r.row.direction.padEnd(5)} ${r.row.location.padEnd(9)} ${r.row.htfAlignment.padEnd(13)} ` +
          `zone ${z ? `${z.tf} ${z.low.toFixed(4)}-${z.high.toFixed(4)} str${z.strength}` : "—"}  rr ${r.row.rr == null ? "n/a" : r.row.rr.toFixed(2)}`,
      );
      console.log(`         ${r.row.reasons.join(" | ")}`);
    }
  } else {
    console.log(`\n═══ A+ SAMPLE ═══`);
    console.log(`  none. That is a statement about the threshold, not about the market —`);
    console.log(`  Phase 3's question is where this distribution's upper tail actually starts.`);
  }

  // ── Optional: measure a reweighting instead of asserting it ────────────
  let delta: Record<string, { before: number; after: number }> | null = null;
  if (compare) {
    const prev = JSON.parse(fs.readFileSync(compare, "utf8")) as {
      totals: Record<string, number>;
      locations: Record<string, number>;
    };
    const share2R = rrAll.length ? (rrAll.filter((r) => r >= 2).length / rrAll.length) * 100 : 0;
    const comparisons: [string, number, number][] = [
      ["A+ per week", prev.totals.aplusPerWeek ?? NaN, aplus.length / weeks],
      ["B per week", prev.totals.bPerWeek ?? NaN, bRows.length / weeks],
      ["skip %", ((prev.totals.skip ?? NaN) / (prev.totals.candles ?? NaN)) * 100, (skipRows.length / total) * 100],
      ["AT_FVG candles", prev.locations.AT_FVG ?? 0, rows.filter((r) => r.row.location === "AT_FVG").length],
      ["mean raw sum", prev.totals.meanRawSum ?? NaN, mean(rawSums) ?? NaN],
      ["share clearing 2R %", prev.totals.shareClearing2R ?? NaN, share2R],
      ["median rr", prev.totals.medianRr ?? NaN, median(rrAll)],
    ];
    delta = {};
    console.log(`\n═══ DELTA vs the previous artifact ═══`);
    console.log(`  ${compare}`);
    for (const [label, before, after] of comparisons) {
      if (!Number.isFinite(before)) {
        console.log(`  ${label.padEnd(20)} ${after.toFixed(2).padStart(9)}   (not recorded in the previous run)`);
        continue;
      }
      delta[label] = { before, after };
      const change = after - before;
      console.log(
        `  ${label.padEnd(20)} ${before.toFixed(2).padStart(9)} → ${after.toFixed(2).padStart(9)}  (${change >= 0 ? "+" : ""}${change.toFixed(2)})`,
      );
    }
    const at = prev.locations.AT_ZONE ?? NaN;
    if (Number.isFinite(at)) {
      console.log(`  AT_ZONE candles     ${at.toFixed(0).padStart(9)} → ${String(locCount("AT_ZONE")).padStart(9)}`);
    }
  }

  const out = {
    generatedAt: new Date().toISOString(),
    params: SR_PARAMS,
    weights: SR_WEIGHTS,
    delta,
    windows: { WINDOW_15M, WINDOW_HTF },
    request: { pairs, days, since: new Date(since).toISOString() },
    totals: {
      candles: total,
      aplus: aplus.length,
      b: bRows.length,
      skip: skipRows.length,
      nullRows,
      missingSymbols: missing,
      weeks,
      aplusPerWeek: aplus.length / weeks,
      bPerWeek: bRows.length / weeks,
      /** So the next run can measure a reweighting rather than assume one. */
      shareClearing2R: rrAll.length ? (rrAll.filter((r) => r >= 2).length / rrAll.length) * 100 : null,
      meanRawSum: mean(rawSums),
      medianRr: median(rrAll),
      meanAplusRr: mean(aplus.filter((r) => r.row.rr != null).map((r) => r.row.rr as number)),
    },
    perPair: stats,
    thresholdScan,
    scoreHistogram: Object.fromEntries([...scoreHist.entries()].sort((a, b) => a[0] - b[0])),
    rawSumHistogram: Object.fromEntries([...rawHist.entries()].sort((a, b) => a[0] - b[0])),
    componentMeans: Object.fromEntries(
      (["A+", "B", "skip"] as const).map((t) => {
        const set = t === "A+" ? aplus : t === "B" ? bRows : skipRows;
        return [
          t,
          Object.fromEntries(keys.map((k) => [k, mean(set.map((r) => r.row.components[k] ?? 0))])),
        ];
      }),
    ),
    locations: Object.fromEntries(["AT_ZONE", "NEAR_ZONE", "AT_FVG", "NOWHERE"].map((l) => [l, locCount(l)])),
    locationSelectivity,
    zoneRuleSweep: sweep,
    geometryFloor: { floor, aplusRowsWithNoMomentumHelp: geometryOnly, candlesAtExactlyTheThreshold: exactlyAtThreshold },
    aplusSample: aplus.slice(0, 40).map((r) => ({ pair: r.pair, openTime: r.openTime, ...r.row })),
  };
  fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
  fs.writeFileSync(OUT_PATH, JSON.stringify(out, null, 2));
  console.log(`\nWrote ${path.relative(process.cwd(), OUT_PATH)}`);
  console.log(
    `\nNOTE: no P&L was computed and no parameter was changed. Per Step 14 this run's only\n` +
      `job is to say where this score distribution's tail sits — the threshold decision comes\n` +
      `after, and choosing it on this data would make it a fitted number, not a rule.\n`,
  );
}

main().catch((err) => {
  console.error("\nSR score lab failed:", err);
  process.exit(1);
});
