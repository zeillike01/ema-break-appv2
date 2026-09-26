/**
 * SR SCORE BACKTEST — does the A+ signal pay, under the spec's own exit rules?
 *
 * This is the first measurement in this series that prices anything. Everything
 * before it (the score lab) measured whether the scorer is a valid, selective
 * instrument; this measures outcomes. It therefore carries the discipline this
 * repo applies to every selection result:
 *
 *   · ONE ENTRY RULE, exactly the spec's (Step 9): enter at the next candle's
 *     open after an A+ close, stop beyond the far zone edge + 0.3 ATR, target
 *     the next opposing zone, and REQUIRE the planned 2R minimum — signals whose
 *     next zone is closer than 2R are refused, not re-targeted.
 *   · PESSIMISTIC WITHIN-BAR RESOLUTION: if a bar touches both stop and target,
 *     the stop is assumed first.
 *   · ONE POSITION PER SYMBOL: a signal arriving while that symbol is in a trade
 *     is skipped, not queued. This is the arm, and the null is built the same way.
 *   · A SIZE-MATCHED PERMUTATION NULL: for each real trade, a random entry time
 *     on the same symbol, with the SAME direction and the SAME stop distance and
 *     target distance. Only the timing changes, so the null prices the score's
 *     selection, not the bracket.
 *   · BOTH HALVES REPORTED, each against its own null, because a full-sample
 *     number has never been the test here.
 *
 * WHAT THIS CANNOT TELL YOU: whether the bracket itself (zone stop, zone target)
 * is any good — the null shares it by construction. That is a different question
 * with a different lab.
 *
 *   bun run lab:srbacktest                        # 5 symbols, 120 days
 *   bun run lab:srbacktest -- --days=90 --perms=500
 */
import * as fs from "node:fs";
import * as path from "node:path";

import { loadAll, scanLoaded, type Loaded, type Row } from "./sr-scan";
import { SR_PARAMS, SR_WEIGHTS, type Side, type SrParams, type Tier } from "./sr-imbalance";
import type { Kline } from "./types";

const DEFAULT_PAIRS = ["BTC", "ETH", "SOL", "XRP", "DOGE"];
/** The deepest window the kline cache was seeded for (CACHE_START_MS ≈ 134d back). */
const DEFAULT_DAYS = 120;
const DEFAULT_PERMS = 500;
/** Step 9's time stop: exit at market if nothing has happened in 12 candles. */
const TIME_STOP_BARS = 12;
/** Step 9's minimum reward:risk for the next opposing zone to count as a target. */
const MIN_RR = 2;
const DAY_MS = 86_400_000;
const OUT_PATH = path.join(process.cwd(), "data", "lab", "sr-backtest.json");

function parseArgs() {
  const argv = process.argv.slice(2);
  const get = (name: string) => argv.find((a) => a.startsWith(`--${name}=`))?.split("=")[1]?.trim();
  const pairs = (get("pairs") ?? DEFAULT_PAIRS.join(","))
    .split(",")
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);
  const days = Number(get("days") ?? DEFAULT_DAYS);
  const perms = Number(get("perms") ?? DEFAULT_PERMS);
  return {
    pairs,
    days: Number.isFinite(days) && days > 0 ? days : DEFAULT_DAYS,
    perms: Number.isFinite(perms) && perms > 0 ? Math.floor(perms) : DEFAULT_PERMS,
  };
}

/** Deterministic PRNG so a null can be reproduced exactly (mulberry32). */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export type Trade = {
  pair: string;
  direction: Side;
  barIndex: number;
  entryTime: number;
  exitTime: number;
  exitIndex: number;
  entry: number;
  stop: number;
  target: number;
  plannedRr: number;
  reason: "stop" | "target" | "time";
  r: number;
  bars: number;
};

type Geometry = { direction: Side; stopDistance: number; targetDistance: number; plannedRr: number };

/**
 * Walk forward from the entry candle with a fixed bracket. `stopDistance` and
 * `targetDistance` are price distances from the entry, so the same function
 * serves both the real arm (distances read off the zone levels) and the null
 * (distances copied from a real trade, applied at a random time).
 */
function simulateAt(
  m15: readonly Kline[],
  entryIndex: number,
  g: Geometry,
): { exitIndex: number; exitPrice: number; reason: Trade["reason"]; r: number } | null {
  const entryBar = m15[entryIndex];
  if (!entryBar) return null;
  const entry = entryBar.open;
  const long = g.direction === "long";
  if (!(g.stopDistance > 0) || !(g.targetDistance > 0)) return null;

  const stop = long ? entry - g.stopDistance : entry + g.stopDistance;
  const target = long ? entry + g.targetDistance : entry - g.targetDistance;
  const lastIndex = Math.min(m15.length - 1, entryIndex + TIME_STOP_BARS - 1);

  for (let j = entryIndex; j <= lastIndex; j++) {
    const b = m15[j]!;
    // Pessimistic: both levels touched in one bar counts as the stop.
    if (long ? b.low <= stop : b.high >= stop) {
      return { exitIndex: j, exitPrice: stop, reason: "stop", r: -1 };
    }
    if (long ? b.high >= target : b.low <= target) {
      return { exitIndex: j, exitPrice: target, reason: "target", r: g.targetDistance / g.stopDistance };
    }
  }
  const b = m15[lastIndex]!;
  const r = (long ? b.close - entry : entry - b.close) / g.stopDistance;
  return { exitIndex: lastIndex, exitPrice: b.close, reason: "time", r };
}

type Arm = {
  trades: Trade[];
  signals: number;
  refusedNoTarget: number;
  refusedUnder2R: number;
  skippedInPosition: number;
  skippedGap: number;
};

/** Run one tier's arm across all symbols, in time order, one position per symbol. */
function runArm(rows: readonly Row[], bars: Map<string, Kline[]>, tier: Tier): Arm {
  const bySymbol = new Map<string, Row[]>();
  for (const r of rows) {
    if (r.row.tier !== tier) continue;
    const list = bySymbol.get(r.pair);
    if (list) list.push(r);
    else bySymbol.set(r.pair, [r]);
  }

  const trades: Trade[] = [];
  let signals = 0;
  let refusedNoTarget = 0;
  let refusedUnder2R = 0;
  let skippedInPosition = 0;
  let skippedGap = 0;

  for (const [pair, list] of bySymbol) {
    const m15 = bars.get(pair)!;
    let openUntilIndex = -1;
    for (const r of list) {
      signals++;
      const { direction, stopPrice, targetPrice, rr } = r.row;
      if (direction === "none" || stopPrice == null || targetPrice == null) {
        refusedNoTarget++;
        continue;
      }
      if (rr == null || rr < MIN_RR) {
        refusedUnder2R++;
        continue;
      }
      if (r.barIndex <= openUntilIndex) {
        skippedInPosition++;
        continue;
      }
      const entryBar = m15[r.barIndex + 1];
      if (!entryBar) {
        skippedGap++;
        continue;
      }
      // Entry at the NEXT candle's open: the signal is only known once the A+
      // candle has closed, so entering at that close would be free hindsight.
      const entry = entryBar.open;
      const long = direction === "long";
      // A gap past either level at the open means the setup the score priced is
      // already gone; the arm does not chase it.
      if (long ? entry >= targetPrice || entry <= stopPrice : entry <= targetPrice || entry >= stopPrice) {
        skippedGap++;
        continue;
      }
      const g: Geometry = {
        direction,
        stopDistance: Math.abs(entry - stopPrice),
        targetDistance: Math.abs(targetPrice - entry),
        plannedRr: rr,
      };
      const out = simulateAt(m15, r.barIndex + 1, g);
      if (!out) {
        skippedGap++;
        continue;
      }
      trades.push({
        pair,
        direction,
        barIndex: r.barIndex,
        entryTime: entryBar.openTime,
        exitTime: m15[out.exitIndex]!.openTime,
        exitIndex: out.exitIndex,
        entry,
        stop: long ? entry - g.stopDistance : entry + g.stopDistance,
        target: long ? entry + g.targetDistance : entry - g.targetDistance,
        plannedRr: rr,
        reason: out.reason,
        r: out.r,
        bars: out.exitIndex - r.barIndex,
      });
      openUntilIndex = out.exitIndex;
    }
  }
  trades.sort((a, b) => a.entryTime - b.entryTime);
  return { trades, signals, refusedNoTarget, refusedUnder2R, skippedInPosition, skippedGap };
}

function median(nums: number[]): number {
  if (nums.length === 0) return NaN;
  const s = nums.slice().sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
}

function metrics(trades: readonly Trade[]) {
  const n = trades.length;
  const netR = trades.reduce((a, t) => a + t.r, 0);
  const wins = trades.filter((t) => t.r > 0);
  const gross = wins.reduce((a, t) => a + t.r, 0);
  const bad = Math.abs(trades.filter((t) => t.r <= 0).reduce((a, t) => a + t.r, 0));
  let equity = 0;
  let peak = 0;
  let maxDD = 0;
  for (const t of trades) {
    equity += t.r;
    peak = Math.max(peak, equity);
    maxDD = Math.max(maxDD, peak - equity);
  }
  return {
    n,
    netR,
    rPerTrade: n ? netR / n : 0,
    winRate: n ? wins.length / n : 0,
    profitFactor: bad > 0 ? gross / bad : null,
    maxDrawdownR: maxDD,
    medianBars: median(trades.map((t) => t.bars)),
    stops: trades.filter((t) => t.reason === "stop").length,
    targets: trades.filter((t) => t.reason === "target").length,
    timeStops: trades.filter((t) => t.reason === "time").length,
    medianRrPlanned: median(trades.map((t) => t.plannedRr)),
  };
}

type SymbolNullInput = {
  pair: string;
  m15: Kline[];
  pool: number[];
  geometry: Geometry[];
};

/**
 * One permutation of the arm: every real trade's bracket, moved to a random
 * entry time on the same symbol, then run through the same one-position rule.
 */
function permutationNetR(inputs: readonly SymbolNullInput[], rand: () => number, window: (t: number) => boolean): number {
  let net = 0;
  for (const s of inputs) {
    const k = s.geometry.length;
    if (k === 0 || s.pool.length === 0) continue;
    const picks: number[] = [];
    for (let i = 0; i < k; i++) picks.push(s.pool[Math.floor(rand() * s.pool.length)]!);
    picks.sort((a, b) => a - b);
    let openUntil = -1;
    for (let i = 0; i < k; i++) {
      const barIndex = picks[i]!;
      const g = s.geometry[i]!;
      if (barIndex <= openUntil) continue;
      const bar = s.m15[barIndex];
      if (!bar || !window(bar.openTime)) continue;
      const out = simulateAt(s.m15, barIndex + 1, g);
      if (!out) continue;
      const exitBar = s.m15[out.exitIndex]!;
      if (!window(exitBar.openTime)) continue;
      net += out.r;
      openUntil = out.exitIndex;
    }
  }
  return net;
}

function sum(values: readonly number[]): number {
  return values.reduce((a, b) => a + b, 0);
}

function describeNull(netR: readonly number[], realNet: number) {
  const mean = sum(netR) / netR.length;
  const variance = sum(netR.map((v) => (v - mean) ** 2)) / Math.max(1, netR.length - 1);
  const sd = Math.sqrt(variance);
  const sorted = netR.slice().sort((a, b) => a - b);
  const pct = (p: number) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]!;
  return {
    mean,
    sd,
    degenerateSd: sd < 1e-9,
    p05: pct(0.05),
    p50: pct(0.5),
    p95: pct(0.95),
    /** Fraction of null draws at or below the real result. */
    realPercentile: netR.filter((v) => v <= realNet).length / netR.length,
    z: sd < 1e-9 ? null : (realNet - mean) / sd,
  };
}

async function main() {
  const { pairs, days, perms } = parseArgs();
  const since = Date.now() - days * DAY_MS;

  const configs: { label: string; params: SrParams }[] = [
    { label: "spec defaults", params: SR_PARAMS },
    {
      label: "thinned (width 0.15 + 4H lookback 5)",
      params: { ...SR_PARAMS, zoneWidthATRMult: 0.15, swingLookback4H: 5 },
    },
  ];
  // Two configurations compared on one dataset: the screening bar that applies
  // is |z| > sqrt(2 ln k) for k = 2.
  const multiplicityBar = Math.sqrt(2 * Math.log(configs.length));

  console.log(`\nSR SCORE BACKTEST — the spec's Step 9 exit rules, priced`);
  console.log(`symbols  : ${pairs.join(" ")}`);
  console.log(`window   : last ${days} days of 15m candles (cache-only) | seeds per null: ${perms}`);
  console.log(`rules    : A+ trigger, entry next open, stop = zone far edge + 0.3 ATR, target = next opposing zone`);
  console.log(`           refusing anything under ${MIN_RR}R, ${TIME_STOP_BARS}-candle time stop, one position per symbol`);
  console.log(`null     : size-matched permutation — same bracket distances, entry times drawn at`);
  console.log(`           random from candles the score REJECTED, so the arm faces its own non-picks`);
  console.log(`screen   : |z| > ${multiplicityBar.toFixed(2)} for ${configs.length} configs on one dataset\n`);

  const loaded = await loadAll(pairs);
  if (loaded.length === 0) {
    console.log("No cached klines — nothing to test.\n");
    return;
  }
  const bars = new Map<string, Kline[]>(loaded.map((l) => [l.pair, l.m15]));

  const report: unknown[] = [];

  for (const config of configs) {
    const scan = scanLoaded(loaded, since, config.params);
    const allTimes = scan.rows.map((r) => r.openTime);
    const mid = median(allTimes);
    const weeks = Math.max(1, (Math.max(...allTimes) - Math.min(...allTimes)) / (7 * DAY_MS));

    console.log(`\n════════════════════════════════════════════════════════════`);
    console.log(`  ${config.label}`);
    console.log(`════════════════════════════════════════════════════════════`);

    for (const tier of ["A+", "B"] as const) {
      const arm = runArm(scan.rows, bars, tier);
      const m = metrics(arm.trades);
      const refused = arm.refusedNoTarget + arm.refusedUnder2R + arm.skippedInPosition + arm.skippedGap;

      console.log(`\n  ${tier} — ${arm.signals} signals → ${refused} not taken (${arm.refusedUnder2R} under 2R, ${arm.skippedInPosition} already in a position, ${arm.refusedNoTarget} no zone target, ${arm.skippedGap} gapped past a level)`);
      console.log(
        `    trades ${String(m.n).padStart(4)}  (${(m.n / weeks).toFixed(1)}/week)   WR ${(m.winRate * 100).toFixed(1)}%   R/trade ${m.rPerTrade.toFixed(3)}   ` +
          `PF ${m.profitFactor == null ? "n/a" : m.profitFactor.toFixed(2)}   net ${m.netR.toFixed(1)}R   maxDD ${m.maxDrawdownR.toFixed(1)}R`,
      );
      console.log(
        `    exits: ${m.stops} stops / ${m.targets} targets / ${m.timeStops} time stops   median hold ${m.medianBars} bars   median planned rr ${m.medianRrPlanned.toFixed(2)}`,
      );

      if (tier === "A+" && m.n === 0) {
        console.log(`    No trades taken at all — that is the 2R minimum binding, and it is a result.`);
        report.push({ config: config.label, tier, arm: m, refused: arm });
        continue;
      }

      // ── The null, full sample and both halves ────────────────────────────
      const inputs: SymbolNullInput[] = [];
      for (const [pair, m15] of bars) {
        const realTrades = arm.trades.filter((t) => t.pair === pair);
        // Control pool: candles the score REJECTED (tier "skip"). Drawing from
        // every candle would put a flagged candle under ~a third of the null's
        // entries, comparing the arm against a diluted copy of itself instead of
        // against what the score turns down.
        const pool = scan.rows.filter((r) => r.pair === pair && r.row.tier === "skip").map((r) => r.barIndex);
        // Distances per real trade, in the order the permutation will assign them.
        inputs.push({
          pair,
          m15,
          pool,
          geometry: realTrades
            .slice()
            .sort((a, b) => a.entryTime - b.entryTime)
            .map((t) => ({
              direction: t.direction,
              stopDistance: Math.abs(t.entry - t.stop),
              targetDistance: Math.abs(t.target - t.entry),
              plannedRr: t.plannedRr,
            })),
        });
      }

      const first = Math.min(...allTimes);
      const windows: { label: string; pass: (t: number) => boolean }[] = [
        { label: "full", pass: () => true },
        { label: "first half", pass: (t) => t < mid },
        { label: "second half", pass: (t) => t >= mid },
      ];

      const rand = rng(20260926);
      const nulls = windows.map(() => [] as number[]);
      for (let p = 0; p < perms; p++) {
        for (let w = 0; w < windows.length; w++) {
          nulls[w]!.push(permutationNetR(inputs, rand, windows[w]!.pass));
        }
      }

      const halfResults: Record<string, unknown> = {};
      for (let w = 0; w < windows.length; w++) {
        const win = windows[w]!;
        const realTrades = arm.trades.filter((t) => win.pass(t.entryTime) && win.pass(t.exitTime));
        const realNet = sum(realTrades.map((t) => t.r));
        const d = describeNull(nulls[w]!, realNet);
        halfResults[win.label] = { realNetR: realNet, trades: realTrades.length, ...d };
        console.log(
          `    ${win.label.padEnd(11)} real ${realNet.toFixed(1).padStart(7)}R (n=${String(realTrades.length).padStart(4)})   ` +
            `null mean ${d.mean.toFixed(1).padStart(7)}R  sd ${d.sd.toFixed(1).padStart(6)}   ` +
            `p95 ${d.p95.toFixed(1).padStart(7)}R   real percentile ${(d.realPercentile * 100).toFixed(1)}%   ` +
            `z ${d.z == null ? "degenerate sd" : d.z.toFixed(2)}${d.z != null && Math.abs(d.z) > multiplicityBar ? "  clears the screen" : ""}`,
        );
      }

      report.push({
        config: config.label,
        tier,
        weeks,
        arm: m,
        counts: {
          signals: arm.signals,
          refusedUnder2R: arm.refusedUnder2R,
          skippedInPosition: arm.skippedInPosition,
          refusedNoTarget: arm.refusedNoTarget,
          skippedGap: arm.skippedGap,
        },
        halves: halfResults,
        firstSignal: first,
      });
    }
  }

  console.log(
    `\n  Read the halves as the test, not the full sample: a full-sample number has never been\n` +
      `  the bar here, and the screen above is ${configs.length} configuration${configs.length === 1 ? "" : "s"} measured on one dataset.`,
  );
  console.log(
    `  The null shares the bracket, so what is being tested is whether the SCORE picked better\n` +
      `  moments than random ones with the same stops and targets — not whether the bracket works.`,
  );

  const out = {
    generatedAt: new Date().toISOString(),
    params: SR_PARAMS,
    weights: SR_WEIGHTS,
    request: { pairs, days, since: new Date(since).toISOString(), perms, minRr: MIN_RR, timeStopBars: TIME_STOP_BARS },
    multiplicityBar,
    results: report,
  };
  fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
  fs.writeFileSync(OUT_PATH, JSON.stringify(out, null, 2));
  console.log(`\nWrote ${path.relative(process.cwd(), OUT_PATH)}\n`);
}

main().catch((err) => {
  console.error("\nSR score backtest failed:", err);
  process.exit(1);
});
