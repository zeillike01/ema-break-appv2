#!/usr/bin/env bun
/**
 * 1H FAILED-BREAKOUT REJECTION LAB — three months.
 * Lab-only: no live or paper engine wiring.
 */

import fs from "node:fs";
import path from "node:path";
import { runBacktest, type BacktestConfig } from "./backtest";
import { getCachedKlines, type CachedKline } from "./kline-cache";
import { oneHourRejectionAt, type OneHourRejection, type RejectionSide } from "./one-hour-rejection";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import type { Kline } from "./types";

const START = Date.parse("2026-06-19T00:00:00Z");
const END = Date.parse("2026-09-19T00:00:00Z");
const M15 = 15 * 60_000;
const HOUR = 60 * 60_000;
const R_POINTS = 1.5 * 50;
const WARMUP_15M = 300;
const WARMUP_1H = 120;
const OUT = path.join(process.cwd(), "data", "lab", "one-hour-rejection-3month.json");
const CELLS = [
  { rangeBars: 2, maxAgeBars: 1 },
  { rangeBars: 2, maxAgeBars: 2 },
  { rangeBars: 3, maxAgeBars: 1 },
  { rangeBars: 3, maxAgeBars: 2 },
  { rangeBars: 4, maxAgeBars: 1 },
  { rangeBars: 4, maxAgeBars: 2 },
] as const;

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

type Side = "LONG" | "SHORT";
type Row = { pair: string; side: Side; entryTime: number; exitTime: number; r: number; day: number; decisionTime: number };
type Stats = { n: number; wr: number; net: number; netPerT: number; maxDD: number; pf: number };
type PairData = { k15: Kline[]; k4h: Kline[]; k1h: Kline[] };

function toK(bars: CachedKline[]): Kline[] {
  return bars.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true }) as Kline);
}

function stats(rows: Row[]): Stats {
  if (!rows.length) return { n: 0, wr: NaN, net: 0, netPerT: NaN, maxDD: 0, pf: NaN };
  let net = 0, gp = 0, gl = 0, wins = 0, cum = 0, peak = 0, maxDD = 0;
  for (const r of [...rows].sort((a, b) => a.exitTime - b.exitTime)) {
    net += r.r;
    if (r.r > 0) { wins++; gp += r.r; } else if (r.r < 0) gl -= r.r;
    cum += r.r;
    peak = Math.max(peak, cum);
    maxDD = Math.max(maxDD, peak - cum);
  }
  return { n: rows.length, wr: wins / rows.length * 100, net, netPerT: net / rows.length, maxDD, pf: gl ? gp / gl : NaN };
}

function dayMean(rows: Row[]): Map<number, number> {
  const acc = new Map<number, { n: number; sum: number }>();
  for (const r of rows) {
    const x = acc.get(r.day) ?? { n: 0, sum: 0 };
    x.n++; x.sum += r.r; acc.set(r.day, x);
  }
  return new Map([...acc].map(([d, x]) => [d, x.sum / x.n]));
}

function sameDayT(blocked: Row[], kept: Row[]): { days: number; diff: number; t: number } {
  const a = dayMean(blocked), b = dayMean(kept), diffs: number[] = [];
  for (const [d, av] of a) if (b.has(d)) diffs.push(av - b.get(d)!);
  if (!diffs.length) return { days: 0, diff: NaN, t: 0 };
  const mu = diffs.reduce((s, x) => s + x, 0) / diffs.length;
  const sd = Math.sqrt(diffs.reduce((s, x) => s + (x - mu) ** 2, 0) / Math.max(1, diffs.length - 1));
  return { days: diffs.length, diff: mu, t: sd ? mu / (sd / Math.sqrt(diffs.length)) : 0 };
}

function r3(v: number): string { return Number.isFinite(v) ? `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(3)}` : "—"; }
function n(v: number, d = 2): string { return Number.isFinite(v) ? v.toFixed(d) : "—"; }
function rejectionFor(data: PairData, row: Row, cell: typeof CELLS[number]): OneHourRejection | null {
  return oneHourRejectionAt(data.k1h, row.decisionTime, cell.rangeBars, cell.maxAgeBars, row.side);
}

async function main(): Promise<void> {
  const started = Date.now();
  console.log("═══ 1H FAILED-BREAKOUT REJECTION · 3 MONTHS · 2026-06-19 → 2026-09-19 ═══");
  console.log("This is a local 1H structure veto, separate from the 4H divergence/exhaustion advisor.");
  console.log("LONG: failed upside breakout. SHORT: failed downside breakout. Closed candles only.\n");

  const data = new Map<string, PairData>();
  let skipped = 0;
  for (const pair of SEP11_25_SNAPSHOT) {
    try {
      const [b15, b4h, b1h] = await Promise.all([
        getCachedKlines(pair, "15m", { startMs: START - WARMUP_15M * M15, endMs: END, localOnly: true }),
        getCachedKlines(pair, "4h", { startMs: START - WARMUP_1H * 4 * HOUR, endMs: END, localOnly: true }),
        getCachedKlines(pair, "1h", { startMs: START - WARMUP_1H * HOUR, endMs: END, localOnly: true }),
      ]);
      const k15 = toK(b15), k4h = toK(b4h), k1h = toK(b1h);
      if (k15.length < 200 || k4h.length < 90 || k1h.length < 80) { skipped++; continue; }
      data.set(pair, { k15, k4h, k1h });
    } catch { skipped++; }
  }
  console.log(`loaded ${data.size}/${SEP11_25_SNAPSHOT.length} pairs (${skipped} skipped)\n`);

  const rows: Row[] = [];
  for (const [pair, d] of data) {
    const result = runBacktest(d.k15, d.k4h, BASE);
    for (const t of result.trades) {
      if (t.entryTime < START || t.entryTime >= END) continue;
      rows.push({
        pair,
        side: t.entrySignal.type,
        entryTime: t.entryTime,
        exitTime: t.exitTime ?? t.entryTime,
        r: (t.pnlPercent ?? 0) / R_POINTS,
        day: Math.floor(t.entryTime / 86_400_000),
        decisionTime: Math.floor(t.entryTime / M15) * M15 + M15,
      });
    }
  }
  rows.sort((a, b) => a.entryTime - b.entryTime);
  const base = stats(rows);
  console.log(`baseline: n=${base.n} net ${r3(base.net)}R R/t ${r3(base.netPerT)} WR ${n(base.wr, 1)}% PF ${n(base.pf, 2)} maxDD ${n(base.maxDD, 1)}R\n`);

  const out: Record<string, unknown>[] = [];
  for (const cell of CELLS) {
    const tagged: (Row & { rejection: OneHourRejection })[] = [];
    for (const row of rows) {
      const rejection = rejectionFor(data.get(row.pair)!, row, cell);
      if (rejection) tagged.push({ ...row, rejection });
    }
    const blocked = tagged.map(({ rejection: _rejection, ...row }) => row);
    const kept = rows.filter((row) => !blocked.includes(row));
    const same = sameDayT(blocked, kept);
    const longBlocked = blocked.filter((r) => r.side === "LONG");
    const shortBlocked = blocked.filter((r) => r.side === "SHORT");
    const result = {
      cell,
      tagged: tagged.length,
      blocked: stats(blocked),
      longBlocked: stats(longBlocked),
      shortBlocked: stats(shortBlocked),
      kept: stats(kept),
      sameDay: same,
      reasons: tagged.reduce<Record<string, number>>((acc, x) => {
        const key = x.rejection.direction; acc[key] = (acc[key] ?? 0) + 1; return acc;
      }, {}),
    };
    out.push(result);
    console.log(`range ${cell.rangeBars} bars · age ${cell.maxAgeBars} · blocked ${blocked.length} (L ${longBlocked.length} / S ${shortBlocked.length}) · blocked R/t ${r3(result.blocked.netPerT)} · kept R/t ${r3(result.kept.netPerT)} · DD ${n(result.kept.maxDD, 1)}R · same-day ${r3(same.diff)} t ${n(same.t, 2)} (${same.days}d)`);
  }

  const payload = { window: { start: new Date(START).toISOString(), end: new Date(END).toISOString(), days: 92 }, pairs: data.size, skipped, baseline: base, cells: out };
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(payload, null, 2));
  console.log(`\nwrote ${path.relative(process.cwd(), OUT)} · total ${((Date.now() - started) / 1000).toFixed(1)}s`);
}

main().catch((e) => { console.error(e); process.exit(1); });
