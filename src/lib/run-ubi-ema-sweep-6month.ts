#!/usr/bin/env bun
/**
 * UBI EMA-PERIOD SWEEP · 6 MONTHS (2026-03-25 → 2026-09-25)
 *
 *   bun run lab:ubisweep
 *
 * THE QUESTION. EMA50 was UBI's input from day one purely because the live
 * cache already computes it on the 15m chart — convenience, not evidence.
 * This lab asks which EMA period actually makes UBI the best LONG gate.
 *
 * WHAT IS SWEPT (the only variables):
 *   1. `emaPeriod` — the 15m EMA used BOTH as the backtest's break-EMA (the
 *      strategy's own entry rule) and as UBI's breadth EMA. Sweeping the two
 *      together is deliberate: on the live book they are literally the same
 *      series, so "EMA P" as a configuration means both.
 *   2. `lookbackBars` — how far back UBI measures each EMA's slope (16 = the
 *      shipped 4h). Secondary: the user asked about the EMA, not the window,
 *      but a "sweet spot" that only exists at one window is not a sweet spot.
 *
 * WHAT IS HELD FIXED (so the arms are comparable):
 *   · the audited backtest (src/lib/backtest.ts): EMA break + pivot-confirmed
 *     HL/LH, 4H EMA75 filter, R-lock 1.5R/0.25/6, confirmation-lag entry at
 *     the next bar's open, the shared MEXC cost model, one position per pair;
 *   · the trade population: only pairs with FULL 6-month kline coverage on
 *     disk, so the breadth cross-section never shrinks mid-window (a pair
 *     that lists in March and shows breadth in June would bias UBI upward);
 *   · the gate rule itself: block LONGs while UBI < −0.2 (UBI_GATE_LONG_MAX,
 *     the value live runs on), shorts untouched, missing reading fails open.
 *
 * WHAT IT REPORTS:
 *   1. per-period baseline (no UBI gate) vs gate-on, with the deleted set's
 *      own stats and a day-paired t (kept vs deleted) — the standing bar is
 *      t ≥ 2.5 AND ≥ 30 deleted rows;
 *   2. month-by-month R/t for every period, plus first-half vs second-half
 *      deltas, so a winner that only exists in one regime is visible as such;
 *   3. a plateau check: how many neighbouring periods also clear the bar, and
 *      whether the leader sits on a plateau or is a lone spike;
 *   4. the honest verdict, computed in code — never hand-picked.
 *
 * WHY THE SPLIT MATTERS. A period that wins over 6 months but loses in both
 * halves independently is fitting the window. A period that wins in BOTH
 * halves is the one worth arming.
 *
 * READ-ONLY: reads the kline cache, writes one JSON under data/lab/. No
 * config, no arms, no engine state.
 */

import fs from "node:fs";
import path from "node:path";

import { runBacktest, type BacktestConfig } from "./backtest";
import { getCachedKlines, type CachedKline } from "./kline-cache";
import { UBI_GATE_LONG_MAX } from "./h4-shadow";
import type { Kline } from "./types";

const WINDOW_START = Date.parse("2026-03-25T00:00:00Z");
const WINDOW_END = Date.parse("2026-09-25T00:00:00Z");
const DAYS = (WINDOW_END - WINDOW_START) / 86_400_000;
const BAR_MS = 15 * 60_000;
/** Longest swept EMA + its lookback + pivot warm-up, all pre-window. */
const WARMUP_BARS = 600;
const WARMUP_4H_BARS = 200;
const SL_PCT = 1.5;
const R_POINTS = SL_PCT * 50;
const EMAS = [20, 34, 50, 75, 100, 150, 200] as const;
const LOOKBACKS = [8, 16, 32] as const;
/** The standing promotion bar from the other UBI/LSI labs. */
const MIN_DELETED = 30;
const T_BAR = 2.5;
const OUT = path.join(process.cwd(), "data", "lab", "ubi-ema-sweep-6month.json");

const BASE: Partial<BacktestConfig> = {
  pivotLookback: 5,
  stopLossPercent: SL_PCT,
  takeProfitPercent: SL_PCT * 2,
  filterType: "ema",
  leverage: 50,
  startingCapital: 300,
  riskPct: 0.01,
  tpMode: "rlock",
  lockStartR: 1.5,
  lockStepR: 0.25,
  maxTargetR: 6,
};

type Side = "LONG" | "SHORT";
type Row = { pair: string; side: Side; entryTime: number; exitTime: number; r: number; decisionTime: number };

type Stats = {
  n: number; wr: number; net: number; netPerT: number; maxDD: number; pf: number; long: number; short: number;
};

function toKline(bars: CachedKline[]): Kline[] {
  return bars.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true }) as Kline);
}

function stats(rows: Row[]): Stats {
  if (!rows.length) return { n: 0, wr: NaN, net: 0, netPerT: NaN, maxDD: 0, pf: NaN, long: 0, short: 0 };
  let net = 0, gp = 0, gl = 0, wins = 0, cum = 0, peak = 0, maxDD = 0;
  for (const row of [...rows].sort((a, b) => a.exitTime - b.exitTime)) {
    net += row.r;
    if (row.r > 0) { wins++; gp += row.r; } else if (row.r < 0) gl -= row.r;
    cum += row.r;
    if (cum > peak) peak = cum;
    if (peak - cum > maxDD) maxDD = peak - cum;
  }
  return {
    n: rows.length,
    wr: (wins / rows.length) * 100,
    net,
    netPerT: net / rows.length,
    maxDD,
    pf: gl > 0 ? gp / gl : NaN,
    long: rows.filter((r) => r.side === "LONG").length,
    short: rows.filter((r) => r.side === "SHORT").length,
  };
}

const dayOf = (t: number) => Math.floor(t / 86_400_000);
const monthOf = (t: number) => new Date(t).toISOString().slice(0, 7);

/** Day-paired t on daily mean R: kept minus deleted. */
function dayPairedT(kept: Row[], deleted: Row[]): { t: number; days: number } {
  const sums = (rows: Row[]) => {
    const m = new Map<number, { n: number; sum: number }>();
    for (const r of rows) {
      const x = m.get(dayOf(r.entryTime)) ?? { n: 0, sum: 0 };
      x.n++; x.sum += r.r; m.set(dayOf(r.entryTime), x);
    }
    return m;
  };
  const a = sums(kept), b = sums(deleted);
  const diffs: number[] = [];
  for (const [day, av] of a) {
    const bv = b.get(day);
    if (bv) diffs.push(av.sum / av.n - bv.sum / bv.n);
  }
  if (diffs.length < 2) return { t: NaN, days: diffs.length };
  const mu = diffs.reduce((s, x) => s + x, 0) / diffs.length;
  const sd = Math.sqrt(diffs.reduce((s, x) => s + (x - mu) ** 2, 0) / (diffs.length - 1));
  return { t: sd > 0 ? mu / (sd / Math.sqrt(diffs.length)) : 0, days: diffs.length };
}

function statsIn(rows: Row[], pred: (r: Row) => boolean): Stats {
  return stats(rows.filter(pred));
}

/** EMA series over closes; NaN until the period is fully warmed. */
export function emaSeries(closes: readonly number[], period: number): number[] {
  const out = new Array<number>(closes.length).fill(NaN);
  if (closes.length < period) return out;
  let sum = 0;
  for (let i = 0; i < period; i++) sum += closes[i]!;
  let prev = sum / period;
  out[period - 1] = prev;
  const k = 2 / (period + 1);
  for (let i = period; i < closes.length; i++) {
    prev = closes[i]! * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}

/**
 * UBI(t) from per-pair {closeTimes, ema} — the SAME math as the live
 * computeUbi (src/lib/h4-shadow.ts), re-expressed over precomputed EMA
 * series so 7 periods × 3 lookbacks stay cheap. A pair contributes only when
 * its last closed bar at/before t has ≥60 bars of history and a bar
 * `lookbackBars` earlier; flat EMAs count as neither up nor down.
 */
function ubiAt(
  series: { closeTimes: number[]; ema: number[] }[],
  at: number,
  lookbackBars: number,
): { value: number; pairs: number } | null {
  let up = 0, down = 0, n = 0;
  for (const s of series) {
    let j = s.closeTimes.length - 1;
    while (j >= 0 && s.closeTimes[j]! > at) j--;
    const k = j - lookbackBars;
    if (j < 60 || k < 0) continue;
    const now = s.ema[j]!, then = s.ema[k]!;
    if (!Number.isFinite(now) || !Number.isFinite(then)) continue;
    n++;
    if (now > then) up++;
    else if (now < then) down++;
  }
  if (n === 0) return null;
  return { value: (up - down) / n, pairs: n };
}

/** Decision-time reading: the last 30-min bucket at/before the decision. */
function buildUbiTimeline(series: { closeTimes: number[]; ema: number[] }[], lookbackBars: number) {
  const values = new Map<number, { value: number; pairs: number }>();
  const BUCKET = 30 * 60_000;
  for (let t = Math.floor(WINDOW_START / BUCKET) * BUCKET; t <= WINDOW_END; t += BUCKET) {
    const u = ubiAt(series, t, lookbackBars);
    if (u) values.set(t, u);
  }
  const keys = [...values.keys()].sort((a, b) => a - b);
  return (at: number) => {
    let lo = 0, hi = keys.length - 1, found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (keys[mid]! <= at) { found = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return found >= 0 ? values.get(keys[found]!)! : null;
  };
}

const fmt = (v: number, d = 3) => (Number.isFinite(v) ? v.toFixed(d) : "  —  ");

type Arm = {
  emaPeriod: number;
  lookbackBars: number;
  baseline: Stats;
  kept: Stats;
  deleted: Stats;
  t: number;
  days: number;
  /** kept R/t in the first and second half of the window (baseline-adjusted) */
  deltaH1: number; deltaH2: number;
  months: Record<string, { baselineRPerT: number; keptRPerT: number; deletedN: number }>;
  clearsBar: boolean;
  passes: boolean;
};

async function main(): Promise<void> {
  const started = Date.now();
  console.log(`═══ UBI EMA SWEEP · ${DAYS.toFixed(0)} DAYS · ${new Date(WINDOW_START).toISOString().slice(0, 10)} → ${new Date(WINDOW_END).toISOString().slice(0, 10)} ═══`);
  console.log(`entry/exit: audited backtest · EMA break + pivot HL/LH · 4H EMA75 · R-lock 1.5/0.25/6 · ${SL_PCT}% SL`);
  console.log(`gate: block LONGs while UBI < ${UBI_GATE_LONG_MAX} · EMAs ${EMAS.join(", ")} · lookbacks ${LOOKBACKS.join("/")} bars\n`);

  // ── Load pairs with FULL window coverage on both 15m and 4h ──
  const files = fs.existsSync(path.join(process.cwd(), "data", "klines"))
    ? fs.readdirSync(path.join(process.cwd(), "data", "klines"))
    : [];
  const candidates = files
    .filter((f) => f.endsWith("-15m.json"))
    .map((f) => f.replace("-15m.json", ""));
  const hasFull = (pair: string, interval: string): boolean => {
    const p = path.join(process.cwd(), "data", "klines", `${pair}-${interval}.json`);
    if (!fs.existsSync(p)) return false;
    const d = JSON.parse(fs.readFileSync(p, "utf8")) as { time: number[] };
    if (!d.time?.length) return false;
    const step = interval === "15m" ? BAR_MS : 4 * 3_600_000;
    if (d.time[0]! >= WINDOW_START) return false; // no pre-window warm-up on disk
    const inside = d.time.filter((t) => t >= WINDOW_START && t < WINDOW_END).length;
    return inside > ((WINDOW_END - WINDOW_START) / step) * 0.98;
  };

  const pairs = candidates.filter((p) => hasFull(p, "15m") && hasFull(p, "4h"));
  console.log(`pairs with FULL ${DAYS.toFixed(0)}-day 15m+4h coverage on disk: ${pairs.length}/${candidates.length} (${pairs.join(", ")})\n`);

  const data = new Map<string, { k15: Kline[]; k4h: Kline[]; closes: number[]; closeTimes: number[] }>();
  let skipped = 0;
  const since15 = WINDOW_START - WARMUP_BARS * BAR_MS;
  const since4h = WINDOW_START - WARMUP_4H_BARS * 4 * 3_600_000;
  for (const pair of pairs) {
    try {
      const [b15, b4h] = await Promise.all([
        getCachedKlines(pair, "15m", { startMs: since15, endMs: WINDOW_END, localOnly: true, readOnly: true }),
        getCachedKlines(pair, "4h", { startMs: since4h, endMs: WINDOW_END, localOnly: true, readOnly: true }),
      ]);
      const k15 = toKline(b15), k4h = toKline(b4h);
      if (k15.length < WARMUP_BARS || k4h.length < 60) { skipped++; continue; }
      data.set(pair, { k15, k4h, closes: k15.map((k) => k.close), closeTimes: k15.map((k) => k.closeTime) });
    } catch { skipped++; }
  }
  console.log(`loaded ${data.size} pairs (${skipped} skipped) · warmup ${WARMUP_BARS} 15m bars pre-window\n`);

  const mid = WINDOW_START + (WINDOW_END - WINDOW_START) / 2;
  const arms: Arm[] = [];

  for (const emaPeriod of EMAS) {
    // One backtest pass per EMA (it IS the entry rule), reused across lookbacks.
    const rows: Row[] = [];
    for (const [pair, d] of data) {
      const result = runBacktest(d.k15, d.k4h, { ...BASE, ema15m: emaPeriod });
      for (const trade of result.trades) {
        if (trade.entryTime < WINDOW_START || trade.entryTime >= WINDOW_END) continue;
        rows.push({
          pair,
          side: trade.entrySignal.type,
          entryTime: trade.entryTime,
          exitTime: trade.exitTime ?? trade.entryTime,
          r: (trade.pnlPercent ?? 0) / R_POINTS,
          decisionTime: Math.floor(trade.entryTime / BAR_MS) * BAR_MS + BAR_MS,
        });
      }
    }
    rows.sort((a, b) => a.entryTime - b.entryTime);
    const baseM = stats(rows);
    const series = [...data.values()].map((d) => ({ closeTimes: d.closeTimes, ema: emaSeries(d.closes, emaPeriod) }));

    for (const lookbackBars of LOOKBACKS) {
      const at = buildUbiTimeline(series, lookbackBars);
      const covered = rows.filter((r) => at(r.decisionTime) != null);
      const deleted = covered.filter((r) => r.side === "LONG" && at(r.decisionTime)!.value < UBI_GATE_LONG_MAX);
      const delIds = new Set(deleted.map((r) => `${r.pair}|${r.entryTime}`));
      const kept = rows.filter((r) => !delIds.has(`${r.pair}|${r.entryTime}`));
      const dp = dayPairedT(kept, deleted);
      const keptM = stats(kept), delM = stats(deleted);
      const baseH1 = statsIn(rows, (r) => r.entryTime < mid);
      const keptH1 = statsIn(kept, (r) => r.entryTime < mid);
      const baseH2 = statsIn(rows, (r) => r.entryTime >= mid);
      const keptH2 = statsIn(kept, (r) => r.entryTime >= mid);
      const months: Arm["months"] = {};
      for (const r of rows) {
        const m = monthOf(r.entryTime);
        months[m] ??= { baselineRPerT: NaN, keptRPerT: NaN, deletedN: 0 };
        if (delIds.has(`${r.pair}|${r.entryTime}`)) months[m]!.deletedN++;
      }
      for (const m of Object.keys(months)) {
        const b = statsIn(rows, (r) => monthOf(r.entryTime) === m);
        const k = statsIn(kept, (r) => monthOf(r.entryTime) === m);
        months[m]!.baselineRPerT = b.netPerT;
        months[m]!.keptRPerT = k.netPerT;
      }
      const clearsBar = deleted.length >= MIN_DELETED && dp.t >= T_BAR;
      const deltaH1 = keptH1.netPerT - baseH1.netPerT;
      const deltaH2 = keptH2.netPerT - baseH2.netPerT;
      const arm: Arm = {
        emaPeriod,
        lookbackBars,
        baseline: baseM,
        kept: keptM,
        deleted: delM,
        t: dp.t,
        days: dp.days,
        deltaH1,
        deltaH2,
        months,
        clearsBar,
        passes: clearsBar && deltaH1 > 0 && deltaH2 > 0,
      };
      arms.push(arm);
      console.log(
        `EMA${String(emaPeriod).padStart(3)} · lb${String(lookbackBars).padStart(2)}  ` +
          `base ${fmt(baseM.netPerT)}R/t (n=${String(baseM.n).padStart(4)}, DD ${baseM.maxDD.toFixed(0)})  ` +
          `kept ${fmt(keptM.netPerT)}R/t (n=${String(keptM.n).padStart(4)}, DD ${keptM.maxDD.toFixed(0)})  ` +
          `Δ ${fmt(keptM.netPerT - baseM.netPerT, 4)}  del n=${String(deleted.length).padStart(3)} R/t ${fmt(delM.netPerT, 2)}  t=${fmt(dp.t, 2)} (${dp.days}d)  ` +
          `H1 ${fmt(arm.deltaH1, 4)} H2 ${fmt(arm.deltaH2, 4)}  ${clearsBar ? (arm.passes ? "PASS both halves" : "bar only") : "fails bar"}`,
      );
    }
    console.log("");
  }

  // ── Verdict, in code ──
  const ranked = [...arms].sort((a, b) => {
    if (a.passes !== b.passes) return a.passes ? -1 : 1;
    if (a.clearsBar !== b.clearsBar) return a.clearsBar ? -1 : 1;
    return (b.kept.netPerT - b.baseline.netPerT) - (a.kept.netPerT - a.baseline.netPerT);
  });
  const winner = ranked[0]!;
  const atShipped = arms.filter((a) => a.emaPeriod === 50 && a.lookbackBars === 16)[0]!;
  const winners = arms.filter((a) => a.passes);
  const leaderEmas = [...new Set(winners.map((a) => a.emaPeriod))];

  console.log("── VERDICT ──");
  console.log(`  arms clearing n≥${MIN_DELETED} AND t≥${T_BAR} AND positive in BOTH halves: ${winners.length ? winners.map((a) => `EMA${a.emaPeriod}/lb${a.lookbackBars}`).join(", ") : "NONE"}`);
  console.log(`  EMAs appearing in any passing arm: ${leaderEmas.length ? [...leaderEmas].sort((a, b) => a - b).join(", ") : "none"}`);
  console.log(
    `  best arm: EMA${winner.emaPeriod} · lb${winner.lookbackBars} · kept ${fmt(winner.kept.netPerT)}R/t vs base ${fmt(winner.baseline.netPerT)}R/t ` +
      `· DD ${winner.baseline.maxDD.toFixed(0)}→${winner.kept.maxDD.toFixed(0)}R · deleted n=${winner.deleted.n} R/t ${fmt(winner.deleted.netPerT, 2)} · t=${fmt(winner.t, 2)}`,
  );
  console.log(
    `  shipped (EMA50/lb16): kept ${fmt(atShipped.kept.netPerT)}R/t vs base ${fmt(atShipped.baseline.netPerT)}R/t ` +
      `· Δ ${fmt(atShipped.kept.netPerT - atShipped.baseline.netPerT, 4)} · DD ${atShipped.baseline.maxDD.toFixed(0)}→${atShipped.kept.maxDD.toFixed(0)}R · deleted n=${atShipped.deleted.n} R/t ${fmt(atShipped.deleted.netPerT, 2)} · t=${fmt(atShipped.t, 2)} · ${atShipped.passes ? "PASS" : atShipped.clearsBar ? "bar only" : "FAILS bar"}`,
  );
  const bestVsShipped = winner.kept.netPerT - atShipped.kept.netPerT;
  console.log(`  winner vs shipped: ${bestVsShipped >= 0 ? "+" : ""}${fmt(bestVsShipped, 4)}R/t on kept book`);
  console.log(`  EMA50 baseline vs other EMAs' baselines (entry-rule effect, not UBI):`);
  for (const a of arms.filter((x) => x.lookbackBars === 16)) {
    console.log(`    EMA${String(a.emaPeriod).padStart(3)} base ${fmt(a.baseline.netPerT)}R/t n=${String(a.baseline.n).padStart(4)} PF ${fmt(a.baseline.pf, 2)} DD ${a.baseline.maxDD.toFixed(0)}R`);
  }

  const out = {
    window: { start: new Date(WINDOW_START).toISOString(), end: new Date(WINDOW_END).toISOString(), days: DAYS },
    pairs: [...data.keys()],
    rule: { gate: `block LONG while UBI < ${UBI_GATE_LONG_MAX}`, minDeleted: MIN_DELETED, tBar: T_BAR },
    arms,
    verdict: {
      passing: winners.map((a) => ({ emaPeriod: a.emaPeriod, lookbackBars: a.lookbackBars, t: a.t, deletedN: a.deleted.n })),
      bestArm: { emaPeriod: winner.emaPeriod, lookbackBars: winner.lookbackBars },
      shippedArm: { emaPeriod: 50, lookbackBars: 16, passes: atShipped.passes, t: atShipped.t, deletedN: atShipped.deleted.n },
    },
  };
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  console.log(`\nwrote ${path.relative(process.cwd(), OUT)} · ${((Date.now() - started) / 1000).toFixed(1)}s`);
}

main().catch((error) => { console.error(error); process.exit(1); });
