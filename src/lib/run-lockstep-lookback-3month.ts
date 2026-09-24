#!/usr/bin/env bun
/**
 * LSI LOOKBACK SWEEP · 3 MONTHS (2026-06-19 → 2026-09-19)
 *
 * Lab-only. Uses the audited kline backtest, the shipped EMA50 break +
 * market-structure entry, 4H EMA75 filter, and shipped R-lock exit. The only
 * variable is the LSI window: 8, 12, 16, 24, 32, or 48 closed 15m bars.
 * LSI remains a shadow read; this script cannot gate a book.
 */

import fs from "node:fs";
import path from "node:path";

import { runBacktest, type BacktestConfig } from "./backtest";
import { getCachedKlines, type CachedKline } from "./kline-cache";
import { computeLockstep, LSI_LOCKSTEP_MIN } from "./lockstep";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import type { Kline } from "./types";

const WINDOW_START = Date.parse("2026-06-19T00:00:00Z");
const WINDOW_END = Date.parse("2026-09-19T00:00:00Z");
const BAR_MS = 15 * 60_000;
const BUCKET_MS = 30 * 60_000;
const WARMUP_15M_BARS = 300;
const WARMUP_4H_BARS = 300;
const LEVERAGE = 50;
const SL_PCT = 1.5;
const R_POINTS = SL_PCT * LEVERAGE;
const LOOKBACKS = [8, 12, 16, 24, 32, 48] as const;
const OUT = path.join(process.cwd(), "data", "lab", "lockstep-lookback-3month.json");

const BASE: Partial<BacktestConfig> = {
  pivotLookback: 5,
  stopLossPercent: SL_PCT,
  takeProfitPercent: SL_PCT * 2,
  filterType: "ema",
  ema15m: 50,
  leverage: LEVERAGE,
  startingCapital: 300,
  riskPct: 0.01,
  tpMode: "rlock",
  lockStartR: 1.5,
  lockStepR: 0.25,
  maxTargetR: 6,
};

type Side = "LONG" | "SHORT";
type Row = { side: Side; entryTime: number; exitTime: number; r: number; day: number };
type Series = { closeTimes: number[]; closes: number[] };
type Stats = { n: number; wr: number; net: number; netPerT: number; maxDD: number; pf: number };

function toKline(bars: CachedKline[]): Kline[] {
  return bars.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true }) as Kline);
}

function stats(rows: Row[]): Stats {
  if (!rows.length) return { n: 0, wr: NaN, net: 0, netPerT: NaN, maxDD: 0, pf: NaN };
  let net = 0, gp = 0, gl = 0, wins = 0, cum = 0, peak = 0, maxDD = 0;
  for (const row of [...rows].sort((a, b) => a.exitTime - b.exitTime)) {
    net += row.r;
    if (row.r > 0) { wins++; gp += row.r; } else if (row.r < 0) gl -= row.r;
    cum += row.r;
    if (cum > peak) peak = cum;
    if (peak - cum > maxDD) maxDD = peak - cum;
  }
  return { n: rows.length, wr: wins / rows.length * 100, net, netPerT: net / rows.length, maxDD, pf: gl > 0 ? gp / gl : NaN };
}

function fmt(v: number, digits = 2): string {
  return Number.isFinite(v) ? (v >= 0 ? "+" : "−") + Math.abs(v).toFixed(digits) : "—";
}

function meanRPerDay(rows: Row[]): Map<number, number> {
  const sums = new Map<number, { n: number; sum: number }>();
  for (const row of rows) {
    const x = sums.get(row.day) ?? { n: 0, sum: 0 };
    x.n++; x.sum += row.r; sums.set(row.day, x);
  }
  return new Map([...sums.entries()].map(([day, x]) => [day, x.sum / x.n]));
}

/** Mean lockstep-minus-calm R/t across days having both populations. */
function sameDayT(lockstep: Row[], calm: Row[]): { days: number; diff: number; t: number } {
  const a = meanRPerDay(lockstep), b = meanRPerDay(calm);
  const diffs: number[] = [];
  for (const [day, av] of a) if (b.has(day)) diffs.push(av - b.get(day)!);
  if (!diffs.length) return { days: 0, diff: NaN, t: 0 };
  const mu = diffs.reduce((s, x) => s + x, 0) / diffs.length;
  const sd = Math.sqrt(diffs.reduce((s, x) => s + (x - mu) ** 2, 0) / Math.max(1, diffs.length - 1));
  return { days: diffs.length, diff: mu, t: sd > 0 ? mu / (sd / Math.sqrt(diffs.length)) : 0 };
}

function buildTimeline(series: Map<string, Series>, winBars: number): { at: (t: number) => number | null; buckets: number } {
  const values = new Map<number, number>();
  const all = [...series.values()];
  for (let t = Math.floor(WINDOW_START / BUCKET_MS) * BUCKET_MS; t <= WINDOW_END; t += BUCKET_MS) {
    const lsi = computeLockstep(all, t, winBars);
    if (lsi) values.set(t, lsi.value);
  }
  const keys = [...values.keys()].sort((a, b) => a - b);
  return {
    buckets: keys.length,
    at: (t: number) => {
      let lo = 0, hi = keys.length - 1, found = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (keys[mid]! <= t) { found = mid; lo = mid + 1; } else hi = mid - 1;
      }
      return found >= 0 ? values.get(keys[found]!)! : null;
    },
  };
}

async function main(): Promise<void> {
  const started = Date.now();
  console.log("═══ LSI LOOKBACK SWEEP · 3 MONTHS · 2026-06-19 → 2026-09-19 ═══");
  console.log("entry/exit: audited backtest · EMA50 break + HL/LH · 4H EMA75 · R-lock 1.5R/0.25/6");
  console.log(`LSI threshold: ${LSI_LOCKSTEP_MIN} · windows: ${LOOKBACKS.map((x) => `${x} bars/${x * 15 / 60}h`).join(", ")}\n`);

  const data = new Map<string, { k15: Kline[]; k4h: Kline[]; series: Series }>();
  let skipped = 0;
  const since15 = WINDOW_START - WARMUP_15M_BARS * BAR_MS;
  const since4h = WINDOW_START - WARMUP_4H_BARS * 4 * 3_600_000;
  for (const pair of SEP11_25_SNAPSHOT) {
    try {
      const [b15, b4h] = await Promise.all([
        getCachedKlines(pair, "15m", { startMs: since15, endMs: WINDOW_END, localOnly: true }),
        getCachedKlines(pair, "4h", { startMs: since4h, endMs: WINDOW_END, localOnly: true }),
      ]);
      const k15 = toKline(b15), k4h = toKline(b4h);
      if (k15.length < 200 || k4h.length < 90) { skipped++; continue; }
      data.set(pair, { k15, k4h, series: { closeTimes: k15.map((k) => k.closeTime), closes: k15.map((k) => k.close) } });
    } catch { skipped++; }
  }
  console.log(`loaded ${data.size}/${SEP11_25_SNAPSHOT.length} pairs (${skipped} skipped)\n`);

  const rows: (Row & { pair: string; decisionTime: number })[] = [];
  for (const [pair, d] of data) {
    const result = runBacktest(d.k15, d.k4h, BASE);
    for (const trade of result.trades) {
      if (trade.entryTime < WINDOW_START || trade.entryTime >= WINDOW_END) continue;
      const decisionTime = Math.floor(trade.entryTime / BAR_MS) * BAR_MS + BAR_MS;
      rows.push({ pair, side: trade.entrySignal.type, entryTime: trade.entryTime, exitTime: trade.exitTime ?? trade.entryTime, r: (trade.pnlPercent ?? 0) / R_POINTS, day: Math.floor(trade.entryTime / 86_400_000), decisionTime });
    }
  }
  rows.sort((a, b) => a.entryTime - b.entryTime);
  const baseline = stats(rows);
  console.log(`baseline: n=${baseline.n} net ${fmt(baseline.net)}R R/t ${fmt(baseline.netPerT)} WR ${baseline.wr.toFixed(1)}% PF ${baseline.pf.toFixed(2)} maxDD ${baseline.maxDD.toFixed(1)}R\n`);

  const results: Record<string, unknown>[] = [];
  for (const winBars of LOOKBACKS) {
    const timeline = buildTimeline(new Map([...data.entries()].map(([pair, d]) => [pair, d.series])), winBars);
    const withLsi = rows.map((row) => ({ row, lsi: timeline.at(row.decisionTime) }));
    const covered = withLsi.filter((x) => x.lsi != null);
    const lock = covered.filter((x) => x.lsi! >= LSI_LOCKSTEP_MIN).map((x) => x.row);
    const calm = covered.filter((x) => x.lsi! < LSI_LOCKSTEP_MIN).map((x) => x.row);
    const longLock = lock.filter((x) => x.side === "LONG");
    const shortLock = lock.filter((x) => x.side === "SHORT");
    const longCalm = calm.filter((x) => x.side === "LONG");
    const keptAll = rows.filter((row) => !lock.includes(row));
    const keptLong = rows.filter((row) => !longLock.includes(row));
    const longSameDay = sameDayT(longLock, longCalm);
    const allSameDay = sameDayT(lock, calm);
    const result = {
      lookbackBars: winBars,
      lookbackHours: winBars * 15 / 60,
      buckets: timeline.buckets,
      coverage: covered.length,
      baseline,
      lockstep: { all: stats(lock), long: stats(longLock), short: stats(shortLock), calm: stats(calm) },
      deleteLong: { deleted: stats(longLock), kept: stats(keptLong), sameDay: longSameDay },
      deleteAll: { deleted: stats(lock), kept: stats(keptAll), sameDay: allSameDay },
    };
    results.push(result);
    console.log(`${String(winBars).padStart(2)} bars (${String(winBars * 15 / 60).padStart(2)}h) · LSI n=${String(lock.length).padStart(4)} · LONG ${fmt(stats(longLock).netPerT)}R/t · SHORT ${fmt(stats(shortLock).netPerT)}R/t · delete-LONG kept ${fmt(stats(keptLong).netPerT)}R/t DD ${stats(keptLong).maxDD.toFixed(1)}R · same-day L-S ${fmt(longSameDay.diff)}R/t t=${longSameDay.t.toFixed(2)} (${longSameDay.days}d)`);
  }

  const out = { window: { start: new Date(WINDOW_START).toISOString(), end: new Date(WINDOW_END).toISOString(), days: 92 }, pairs: data.size, skipped, baseline, lookbacks: results };
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  console.log(`\nwrote ${path.relative(process.cwd(), OUT)} · total ${((Date.now() - started) / 1000).toFixed(1)}s`);
}

main().catch((error) => { console.error(error); process.exit(1); });
