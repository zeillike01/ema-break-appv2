#!/usr/bin/env bun
/**
 * NVCT ADVISOR SWEEP · 6 MONTHS (2026-03-25 → 2026-09-25)
 *
 * Read-only. The gate sweep measures NVCT as a veto on 15m entries and as a
 * 4h advisor. 1h remains signal-coverage-only because its cache tail is stale.
 * MEXC klines contain OHLCV,
 * not buy/sell delta, so D is the specification's volume × CLV proxy.
 *
 * The grid is finite by design: "all possible settings" would be an infinite
 * search. It covers the gate-relevant settings across two common normalization
 * periods, two ATR periods, six absorption thresholds, three smoothing modes,
 * and both body-agreement modes on the 15m and 4H advisors. The 1H cache is
 * included in signal coverage, but not used as a six-month gate because its
 * row is 2026-09-20, not the 2026-09-25 window end. Impulse thresholds are
 * included in a signal-only coverage table, but they do not change the measured
 * veto rule: nvctBlocksSide deliberately treats impulses as neutral.
 */

import fs from "node:fs";
import path from "node:path";

import { runBacktest, type BacktestConfig } from "./backtest";
import { getCachedKlines, type CachedKline } from "./kline-cache";
import {
  NVCT_DEFAULTS,
  computeNvctSeries,
  nvctAt,
  nvctBlocksSide,
  type NvctCandle,
  type NvctConfig,
  type NvctPoint,
} from "./nvct";
import type { Kline, Trade } from "./types";

const WINDOW_START = Date.parse("2026-03-25T00:00:00Z");
const WINDOW_END = Date.parse("2026-09-25T00:00:00Z");
const DAYS = (WINDOW_END - WINDOW_START) / 86_400_000;
const BAR_15M = 15 * 60_000;
const R_POINTS = 1.5 * 50;
const MIN_DELETED = 30;
const T_BAR = 2.5;
const OUT = path.join(process.cwd(), "data", "lab", "nvct-sweep-6month.json");

const BASE: Partial<BacktestConfig> = {
  pivotLookback: 5,
  stopLossPercent: 1.5,
  takeProfitPercent: 3,
  filterType: "ema",
  ema15m: 50,
  leverage: 50,
  startingCapital: 300,
  riskPct: 0.01,
  tpMode: "rlock",
  lockStartR: 1.5,
  lockStepR: 0.25,
  maxTargetR: 6,
};

// The 15m and 4H caches have full six-month coverage. The 1H cache is
// reported in signalCoverage, but its tail ends five days early, so it is not
// promoted to a six-month gate comparison.
const GATE_TIMEFRAMES = ["15m", "4h"] as const;
const SIGNAL_TIMEFRAMES = ["15m", "1h", "4h"] as const;
const NORM_PERIODS = [20, 50] as const;
const ATR_PERIODS = [14, 20] as const;
const ABS_THRESHOLDS = [0.1, 0.25, 0.5, 0.75, 1, 1.5] as const;
const IMP_THRESHOLDS = [0.25, 0.5, 1, 1.5] as const;
const SMOOTH_SPANS = [null, 3, 5] as const;
const AGREEMENTS = [true, false] as const;
type GateTimeframe = (typeof GATE_TIMEFRAMES)[number];
type SignalTimeframe = (typeof SIGNAL_TIMEFRAMES)[number];
type Side = "LONG" | "SHORT";
type Row = { pair: string; side: Side; signalTime: number; entryTime: number; exitTime: number; r: number };
type Stats = { n: number; wr: number; net: number; netPerT: number; maxDD: number; pf: number; long: number; short: number };
type PairData = {
  pair: string;
  k15: Kline[];
  k4h: Kline[];
  bars: Record<SignalTimeframe, Kline[]>;
};
type Arm = {
  id: string;
  timeframe: GateTimeframe;
  config: NvctConfig;
  baseline: Stats;
  kept: Stats;
  deleted: Stats;
  deletedN: number;
  t: number;
  pairedDays: number;
  deltaRPerT: number;
  deltaH1: number;
  deltaH2: number;
  advisorReadings: number;
  advisorSignals: number;
  blockedCandidates: number;
  signalCounts: Record<string, number>;
  months: Record<string, { baselineRPerT: number; keptRPerT: number; deletedN: number }>;
  clearsBar: boolean;
  passes: boolean;
};

const stepMs = (tf: SignalTimeframe): number => tf === "15m" ? BAR_15M : tf === "1h" ? 3_600_000 : 14_400_000;
const dayOf = (t: number): number => Math.floor(t / 86_400_000);
const monthOf = (t: number): string => new Date(t).toISOString().slice(0, 7);
const fmt = (v: number, digits = 3): string => Number.isFinite(v) ? v.toFixed(digits) : "—";

function toKline(bars: CachedKline[]): Kline[] {
  return bars.map((bar) => ({ ...bar, quoteVolume: bar.volume, trades: 0, isClosed: true }));
}

function toNvct(k: Kline): NvctCandle {
  return { open: k.open, high: k.high, low: k.low, close: k.close, volume: k.volume };
}

function pointsFor(bars: Kline[], cfg: NvctConfig): NvctPoint[] {
  return computeNvctSeries(bars.map(toNvct), cfg).map((point, index) => ({
    ...point,
    index,
    closeTime: bars[index]!.closeTime,
  }));
}

function stats(rows: Row[]): Stats {
  if (!rows.length) return { n: 0, wr: NaN, net: 0, netPerT: NaN, maxDD: 0, pf: NaN, long: 0, short: 0 };
  let net = 0;
  let grossProfit = 0;
  let grossLoss = 0;
  let wins = 0;
  let cumulative = 0;
  let peak = 0;
  let maxDD = 0;
  for (const row of [...rows].sort((a, b) => a.exitTime - b.exitTime)) {
    net += row.r;
    if (row.r > 0) { wins++; grossProfit += row.r; }
    else if (row.r < 0) grossLoss -= row.r;
    cumulative += row.r;
    peak = Math.max(peak, cumulative);
    maxDD = Math.max(maxDD, peak - cumulative);
  }
  return {
    n: rows.length,
    wr: (wins / rows.length) * 100,
    net,
    netPerT: net / rows.length,
    maxDD,
    pf: grossLoss > 0 ? grossProfit / grossLoss : NaN,
    long: rows.filter((row) => row.side === "LONG").length,
    short: rows.filter((row) => row.side === "SHORT").length,
  };
}

function dayPairedT(kept: Row[], deleted: Row[]): { t: number; days: number } {
  const byDay = (rows: Row[]) => {
    const map = new Map<number, { n: number; sum: number }>();
    for (const row of rows) {
      const value = map.get(dayOf(row.entryTime)) ?? { n: 0, sum: 0 };
      value.n++;
      value.sum += row.r;
      map.set(dayOf(row.entryTime), value);
    }
    return map;
  };
  const keptByDay = byDay(kept);
  const deletedByDay = byDay(deleted);
  const differences: number[] = [];
  for (const [day, keptValue] of keptByDay) {
    const deletedValue = deletedByDay.get(day);
    if (deletedValue) differences.push(keptValue.sum / keptValue.n - deletedValue.sum / deletedValue.n);
  }
  if (differences.length < 2) return { t: NaN, days: differences.length };
  const mean = differences.reduce((sum, value) => sum + value, 0) / differences.length;
  const sd = Math.sqrt(differences.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (differences.length - 1));
  return { t: sd > 0 ? mean / (sd / Math.sqrt(differences.length)) : 0, days: differences.length };
}

function rowFromTrade(pair: string, trade: Trade): Row | null {
  if (trade.entryTime < WINDOW_START || trade.entryTime >= WINDOW_END) return null;
  return {
    pair,
    side: trade.entrySignal.type,
    signalTime: trade.entrySignal.time,
    entryTime: trade.entryTime,
    exitTime: trade.exitTime ?? trade.entryTime,
    r: (trade.pnlPercent ?? 0) / R_POINTS,
  };
}

function hasFullCoverage(file: string, tf: SignalTimeframe): boolean {
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8")) as { time?: number[] };
    if (!data.time?.length || data.time[0]! >= WINDOW_START) return false;
    const expected = ((WINDOW_END - WINDOW_START) / stepMs(tf)) * 0.98;
    return data.time.filter((time) => time >= WINDOW_START && time < WINDOW_END).length > expected;
  } catch {
    return false;
  }
}

async function loadPairs(): Promise<PairData[]> {
  const dir = path.join(process.cwd(), "data", "klines");
  const candidates = fs.existsSync(dir)
    ? fs.readdirSync(dir).filter((file) => file.endsWith("-15m.json")).map((file) => file.replace("-15m.json", ""))
    : [];
  const pairs = candidates.filter((pair) => hasFullCoverage(path.join(dir, `${pair}-15m.json`), "15m") && hasFullCoverage(path.join(dir, `${pair}-4h.json`), "4h"));
  console.log(`full 15m+4h coverage (1h is signal-only; tail is stale): ${pairs.length}/${candidates.length}`);
  const out: PairData[] = [];
  for (const pair of pairs) {
    try {
      const [b15, b1h, b4h] = await Promise.all([
        getCachedKlines(pair, "15m", { startMs: WINDOW_START - 900 * BAR_15M, endMs: WINDOW_END, localOnly: true, readOnly: true }),
        getCachedKlines(pair, "1h", { startMs: WINDOW_START - 300 * 3_600_000, endMs: WINDOW_END, localOnly: true, readOnly: true }),
        getCachedKlines(pair, "4h", { startMs: WINDOW_START - 200 * 14_400_000, endMs: WINDOW_END, localOnly: true, readOnly: true }),
      ]);
      if (b15.length < 900 || b1h.length < 1 || b4h.length < 200) continue;
      const bars = { "15m": toKline(b15), "1h": toKline(b1h), "4h": toKline(b4h) } as Record<SignalTimeframe, Kline[]>;
      out.push({ pair, k15: bars["15m"], k4h: bars["4h"], bars });
    } catch (error) {
      console.log(`  ${pair}: skipped (${error instanceof Error ? error.message : String(error)})`);
    }
  }
  return out;
}

type GateRun = {
  rows: Row[];
  kept: Row[];
  deleted: Row[];
  advisorReadings: number;
  advisorSignals: number;
  blockedCandidates: number;
  signalCounts: Record<string, number>;
};

function runGateArm(pairData: PairData[], timeframe: GateTimeframe, cfg: NvctConfig, baseline: Row[]): GateRun {
  const pointCache = new Map<string, NvctPoint[]>();
  for (const pair of pairData) {
    const key = `${pair.pair}|${timeframe}|${cfg.normPeriod}|${cfg.atrPeriod}|${cfg.smoothSpan ?? "none"}|${cfg.requireBodyAgreement}`;
    pointCache.set(key, pointsFor(pair.bars[timeframe], cfg));
  }
  const rows: Row[] = [];
  const deleted: Row[] = [];
  let advisorReadings = 0;
  let advisorSignals = 0;
  let blockedCandidates = 0;
  const signalCounts: Record<string, number> = {};
  for (const pair of pairData) {
    const points = pointCache.get(`${pair.pair}|${timeframe}|${cfg.normPeriod}|${cfg.atrPeriod}|${cfg.smoothSpan ?? "none"}|${cfg.requireBodyAgreement}`)!;
    const result = runBacktest(pair.k15, pair.k4h, {
      ...BASE,
      entryVeto: ({ side, signalTime }) => {
        const point = nvctAt(points, signalTime);
        if (!point) return false;
        advisorReadings++;
        if (point.signal) {
          advisorSignals++;
          signalCounts[point.signal] = (signalCounts[point.signal] ?? 0) + 1;
        }
        const blocks = nvctBlocksSide(point, side);
        if (blocks) blockedCandidates++;
        return blocks;
      },
    });
    for (const trade of result.trades) {
      const row = rowFromTrade(pair.pair, trade);
      if (row) rows.push(row);
    }
    // The deleted cohort is measured from the ORIGINAL baseline signal, not
    // from the gated result. A veto can free a slot and admit a later trade;
    // looking only at the gated trades would incorrectly report zero deleted
    // rows and make every paired test meaningless.
    for (const baselineRow of baseline.filter((row) => row.pair === pair.pair)) {
      const point = nvctAt(points, baselineRow.signalTime);
      if (nvctBlocksSide(point, baselineRow.side)) deleted.push(baselineRow);
    }
  }
  // `rows` is the re-simulated gate-on book. It may contain replacement trades
  // admitted into slots freed by NVCT vetoes; `deleted` remains the baseline
  // cohort whose original signal was vetoed.
  const kept = rows;
  return { rows, kept, deleted, advisorReadings, advisorSignals, blockedCandidates, signalCounts };
}

function gateConfigs(): NvctConfig[] {
  const configs: NvctConfig[] = [];
  for (const normPeriod of NORM_PERIODS) {
    for (const atrPeriod of ATR_PERIODS) {
      for (const absThresh of ABS_THRESHOLDS) {
        for (const smoothSpan of SMOOTH_SPANS) {
          for (const requireBodyAgreement of AGREEMENTS) {
            configs.push({ normPeriod, atrPeriod, absThresh, impThresh: NVCT_DEFAULTS.impThresh, smoothSpan, requireBodyAgreement });
          }
        }
      }
    }
  }
  return configs;
}

function signalCoverage(pairData: PairData[]): Array<{ timeframe: SignalTimeframe; config: NvctConfig; readings: number; signals: number; counts: Record<string, number> }> {
  const out: Array<{ timeframe: SignalTimeframe; config: NvctConfig; readings: number; signals: number; counts: Record<string, number> }> = [];
  for (const timeframe of SIGNAL_TIMEFRAMES) {
    for (const impThresh of IMP_THRESHOLDS) {
      const cfg: NvctConfig = { ...NVCT_DEFAULTS, normPeriod: 50, impThresh };
      let readings = 0;
      let signals = 0;
      const counts: Record<string, number> = {};
      for (const pair of pairData) {
        for (const point of pointsFor(pair.bars[timeframe], cfg)) {
          if (point.index < 0) continue;
          readings++;
          if (point.signal) { signals++; counts[point.signal] = (counts[point.signal] ?? 0) + 1; }
        }
      }
      out.push({ timeframe, config: cfg, readings, signals, counts });
    }
  }
  return out;
}

function summarizeArm(
  pairData: PairData[],
  timeframe: GateTimeframe,
  cfg: NvctConfig,
  baselineRows: Row[],
): Arm {
  const run = runGateArm(pairData, timeframe, cfg, baselineRows);
  const baseline = stats(baselineRows);
  const kept = stats(run.kept);
  const deleted = stats(run.deleted);
  const paired = dayPairedT(run.kept, run.deleted);
  const midpoint = WINDOW_START + (WINDOW_END - WINDOW_START) / 2;
  const baselineH1 = stats(baselineRows.filter((row) => row.entryTime < midpoint));
  const baselineH2 = stats(baselineRows.filter((row) => row.entryTime >= midpoint));
  const keptH1 = stats(run.kept.filter((row) => row.entryTime < midpoint));
  const keptH2 = stats(run.kept.filter((row) => row.entryTime >= midpoint));
  const deletedIds = new Set(run.deleted.map((row) => `${row.pair}|${row.entryTime}`));
  const months: Arm["months"] = {};
  for (const row of run.rows) {
    const month = monthOf(row.entryTime);
    months[month] ??= { baselineRPerT: NaN, keptRPerT: NaN, deletedN: 0 };
    if (deletedIds.has(`${row.pair}|${row.entryTime}`)) months[month]!.deletedN++;
  }
  for (const month of Object.keys(months)) {
    months[month]!.baselineRPerT = stats(baselineRows.filter((row) => monthOf(row.entryTime) === month)).netPerT;
    months[month]!.keptRPerT = stats(run.kept.filter((row) => monthOf(row.entryTime) === month)).netPerT;
  }
  const clearsBar = run.deleted.length >= MIN_DELETED && paired.t >= T_BAR;
  return {
    id: `${timeframe}-n${cfg.normPeriod}-a${cfg.atrPeriod}-abs${cfg.absThresh}-s${cfg.smoothSpan ?? "none"}-agree${cfg.requireBodyAgreement ? 1 : 0}`,
    timeframe,
    config: cfg,
    baseline,
    kept,
    deleted,
    deletedN: run.deleted.length,
    t: paired.t,
    pairedDays: paired.days,
    deltaRPerT: kept.netPerT - baseline.netPerT,
    deltaH1: keptH1.netPerT - baselineH1.netPerT,
    deltaH2: keptH2.netPerT - baselineH2.netPerT,
    advisorReadings: run.advisorReadings,
    advisorSignals: run.advisorSignals,
    blockedCandidates: run.blockedCandidates,
    signalCounts: run.signalCounts,
    months,
    clearsBar,
    passes: clearsBar && keptH1.netPerT > baselineH1.netPerT && keptH2.netPerT > baselineH2.netPerT,
  };
}

async function main(): Promise<void> {
  const started = Date.now();
  console.log(`═══ NVCT SWEEP · ${DAYS.toFixed(0)} DAYS · 4h gate · 1h signal coverage · CLV proxy ═══`);
  const pairData = await loadPairs();
  if (!pairData.length) throw new Error("No full-coverage pairs loaded");
  const baselineRows: Row[] = [];
  for (const pair of pairData) {
    const result = runBacktest(pair.k15, pair.k4h, BASE);
    for (const trade of result.trades) {
      const row = rowFromTrade(pair.pair, trade);
      if (row) baselineRows.push(row);
    }
  }
  const baseline = stats(baselineRows);
  const configs = gateConfigs();
  console.log(`loaded ${pairData.length} pairs · baseline ${baseline.n} trades · ${fmt(baseline.netPerT)}R/t · ${configs.length * GATE_TIMEFRAMES.length} gate arms`);
  const arms: Arm[] = [];
  for (const timeframe of GATE_TIMEFRAMES) {
    for (const cfg of configs) {
      const arm = summarizeArm(pairData, timeframe, cfg, baselineRows);
      arms.push(arm);
      if (arm.advisorSignals > 0) {
        console.log(`${arm.id}  Δ ${fmt(arm.deltaRPerT, 4)}R/t  del ${arm.deletedN}  t ${fmt(arm.t, 2)}  fires ${arm.advisorSignals}  blocks ${arm.blockedCandidates}  ${arm.passes ? "PASS" : arm.clearsBar ? "bar only" : "fail"}`);
      }
    }
  }
  const coverage = signalCoverage(pairData);
  const ranked = [...arms].sort((a, b) => {
    if (a.passes !== b.passes) return a.passes ? -1 : 1;
    if (a.clearsBar !== b.clearsBar) return a.clearsBar ? -1 : 1;
    if (a.advisorSignals !== b.advisorSignals) return b.advisorSignals - a.advisorSignals;
    return b.deltaRPerT - a.deltaRPerT;
  });
  const passing = arms.filter((arm) => arm.passes);
  const barOnly = arms.filter((arm) => arm.clearsBar && !arm.passes);
  const fired = arms.filter((arm) => arm.advisorSignals > 0);
  const defaultConfig = NVCT_DEFAULTS;
  const defaultArms = arms.filter((arm) => arm.config.normPeriod === defaultConfig.normPeriod && arm.config.atrPeriod === defaultConfig.atrPeriod && arm.config.absThresh === defaultConfig.absThresh && arm.config.smoothSpan === defaultConfig.smoothSpan && arm.config.requireBodyAgreement === defaultConfig.requireBodyAgreement);
  console.log("\n── VERDICT ──");
  console.log(`baseline: ${baseline.n} trades · ${fmt(baseline.netPerT)}R/t · PF ${fmt(baseline.pf, 2)} · maxDD ${fmt(baseline.maxDD, 1)}R`);
  console.log(`arms: ${arms.length} · fired: ${fired.length} · zero-fire: ${arms.length - fired.length}`);
  console.log(`bar (n≥${MIN_DELETED} and day-paired t≥${T_BAR}): ${arms.filter((arm) => arm.clearsBar).length} · positive both halves: ${passing.length}`);
  if (ranked[0]) console.log(`best: ${ranked[0].id} · Δ ${fmt(ranked[0].deltaRPerT, 4)}R/t · deleted ${ranked[0].deletedN} · t ${fmt(ranked[0].t, 2)} · fires ${ranked[0].advisorSignals}`);
  for (const arm of defaultArms) console.log(`default: ${arm.id} · Δ ${fmt(arm.deltaRPerT, 4)}R/t · deleted ${arm.deletedN} · t ${fmt(arm.t, 2)} · fires ${arm.advisorSignals}`);
  if (!passing.length) console.log("No NVCT gate arm clears the pre-committed promotion bar; do not arm it as a blocking gate.");

  const out = {
    generatedAt: new Date().toISOString(),
    window: { start: new Date(WINDOW_START).toISOString(), end: new Date(WINDOW_END).toISOString(), days: DAYS },
    pairs: pairData.map((pair) => pair.pair),
    method: {
      data: "MEXC OHLCV cache; D = volume × CLV because true delta is unavailable",
      gateTimeframes: GATE_TIMEFRAMES,
      gateTimeframeReason: "15m measures a same-timeframe entry veto; 4h measures a higher-timeframe advisor gate. 1h remains coverage-only because its cache tail ends 2026-09-20.",
      signalTimeframes: SIGNAL_TIMEFRAMES,
      normPeriods: NORM_PERIODS,
      atrPeriods: ATR_PERIODS,
      absorptionThresholds: ABS_THRESHOLDS,
      impulseThresholdsForCoverage: IMP_THRESHOLDS,
      smoothingSpans: SMOOTH_SPANS,
      agreements: AGREEMENTS,
      base: BASE,
      minDeleted: MIN_DELETED,
      tBar: T_BAR,
      gateRule: "vacuum blocks; opposite-side absorption blocks; impulses and same-side absorption are neutral",
      note: "Impulse thresholds are swept in signal coverage but do not alter this veto rule.",
    },
    baseline,
    signalCoverage: coverage,
    arms,
    verdict: {
      totalArms: arms.length,
      firedArms: fired.length,
      zeroFireArms: arms.length - fired.length,
      clearsBarArms: arms.filter((arm) => arm.clearsBar).length,
      passingArms: passing.length,
      best: ranked[0] ? { id: ranked[0].id, deltaRPerT: ranked[0].deltaRPerT, deletedN: ranked[0].deletedN, t: ranked[0].t, fires: ranked[0].advisorSignals } : null,
      passing: passing.map((arm) => arm.id),
      barOnly: barOnly.map((arm) => arm.id),
    },
  };
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  console.log(`wrote ${path.relative(process.cwd(), OUT)} · ${((Date.now() - started) / 1000).toFixed(1)}s`);
}

main().catch((error) => { console.error(error); process.exit(1); });
