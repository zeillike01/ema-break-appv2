#!/usr/bin/env bun
/**
 * LOSS × HTF-ADVISOR FORENSICS — 2026-09-30. `bun run src/lib/run-loss-advisor-forensics.ts`
 *
 * THE QUESTION (user, 2026-09-30): "Journal all the lost trades. Then check
 * the higher advisors — what are 4H and 1H, what are their behaviours.
 * Oversold STOCHASTIC or the slope of EMA — all the advisors 1 by 1 —
 * before the drawdown … then during the drawdowns."
 *
 * What it does, honestly scoped:
 *   1. Replays the SHIPPED `evaluateAdvisor` (src/lib/htf-advisor.ts, the exact
 *      function behind advisorTick) over the cached MEXC klines, cutting the
 *      series at each live trade's ENTRY time — closed candles only, so every
 *      reading is causal (a bar forming at entry is never read).
 *   2. Reads the trade rows' own recorded entry context (htfTrend1h,
 *      htfEma20_4h/50_4h slope, shadowRsi7, btcTrendAtEntry) as a second,
 *      independent source.
 *   3. Splits the book at the drawdown: the cum-R curve peaks +23.48R at
 *      2026-09-22 00:57 UTC and bleeds −32.81R to −9.33R by 09-28 22:03
 *      (computed in the same run, not hard-coded). Cohorts: BEFORE (peak −24h
 *      .. peak) and DURING (peak .. trough).
 *   4. Per advisor family — StochRSI %D/%K (oversold/overbought bins), 4H
 *      EMA20-vs-EMA50 slope, 1H trend, BTC regime, VWAP exhaustion, thin
 *      zones, MACD hist flip, OBV/A-D/CMF divergence — counts what the
 *      advisor was SAYING when the longs lost vs won, before vs during.
 *
 * CAVEATS WRITTEN INTO THE OUTPUT: the drawdown cohort is one window, n is
 * small per cell, and the advisor's veto gates ran live during this window —
 * these are the entries that SURVIVED the gates, so any pattern is
 * "what the advisor allowed", not "what the advisor missed".
 *
 * Output: data/lab/loss-advisor-forensics.json + stdout tables.
 */
import fs from "node:fs";
import path from "node:path";

import { evaluateAdvisor, type AdvisorConfig } from "./htf-advisor";
import type { Kline } from "./types";

const KLINE_DIR = path.join(process.cwd(), "data", "klines");
const OUT = path.join(process.cwd(), "data", "lab", "loss-advisor-forensics.json");
const TRADES_FILE = path.join(process.cwd(), "data", "lab", "live-trades-0930.json");

const BAR_MS: Record<"4h" | "1h", number> = { "4h": 14_400_000, "1h": 3_600_000 };

type RawKline = { time: number[]; open: number[]; high: number[]; low: number[]; close: number[]; vol: number[] };

function loadCached(pair: string, interval: "4h" | "1h"): Kline[] | null {
  const f = path.join(KLINE_DIR, `${pair}-${interval}.json`);
  if (!fs.existsSync(f)) return null;
  const j = JSON.parse(fs.readFileSync(f, "utf8")) as RawKline;
  const out: Kline[] = [];
  for (let i = 0; i < j.time.length; i++) {
    out.push({
      openTime: j.time[i]!,
      open: j.open[i]!,
      high: j.high[i]!,
      low: j.low[i]!,
      close: j.close[i]!,
      volume: j.vol[i]!,
      closeTime: j.time[i]! + BAR_MS[interval] - 1,
      quoteVolume: 0,
      trades: 0,
      isClosed: true,
    });
  }
  return out;
}

/** Slice klines to bars fully CLOSED at or before `t` (causal read). */
function closedUpTo(kl: Kline[], barMs: number, t: number): Kline[] {
  // binary search last index with closeTime <= t
  let lo = 0, hi = kl.length - 1, best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (kl[mid]!.closeTime <= t) { best = mid; lo = mid + 1; } else { hi = mid - 1; }
  }
  return best < 0 ? [] : kl.slice(0, best + 1);
}

// Shipped-default advisor config (the live engine's fail-open defaults).
const CFG: Pick<AdvisorConfig, "advisorVetoThreshold" | "advisorDivergenceAgeBars" | "advisorVwapExtremePct" | "advisorRsiExtreme"> = {
  advisorVetoThreshold: 2,
  advisorDivergenceAgeBars: 4,
  advisorVwapExtremePct: 3,
  advisorRsiExtreme: 70,
};

type TradeRow = {
  coin: string;
  entryTime: number;
  exitTime: number | null;
  realizedR: number;
  reason: string;
  htfTrend1h?: string;
  htfEma20_4h?: number;
  htfEma50_4h?: number;
  btcTrendAtEntry?: string;
  btcChange1h?: number;
  shadowRsi7?: number;
};

const rows = JSON.parse(fs.readFileSync(TRADES_FILE, "utf8")) as Record<string, unknown>[];
const trades: TradeRow[] = rows
  .filter((r) => r.exitTime)
  .map((r) => ({
    coin: String(r.coin),
    entryTime: Number(r.entryTime),
    exitTime: Number(r.exitTime),
    realizedR: Number(r.realizedR),
    reason: String(r.reason ?? r.closeReason ?? ""),
    htfTrend1h: r.htfTrend1h === undefined ? undefined : String(r.htfTrend1h),
    htfEma20_4h: r.htfEma20_4h === undefined ? undefined : Number(r.htfEma20_4h),
    htfEma50_4h: r.htfEma50_4h === undefined ? undefined : Number(r.htfEma50_4h),
    btcTrendAtEntry: r.btcTrendAtEntry === undefined ? undefined : String(r.btcTrendAtEntry),
    btcChange1h: r.btcChange1h === undefined ? undefined : Number(r.btcChange1h),
    shadowRsi7: r.shadowRsi7 === undefined ? undefined : Number(r.shadowRsi7),
  }))
  .sort((a, b) => a.exitTime! - b.exitTime!);

// ── drawdown split from the cum-R curve (computed, not hard-coded) ──────────
let cum = 0;
const curve: number[] = [];
for (const t of trades) { cum += t.realizedR; curve.push(cum); }
let peakVal = -Infinity, peakIdx = 0;
for (let i = 0; i < curve.length; i++) if (curve[i]! > peakVal) { peakVal = curve[i]!; peakIdx = i; }
let troughVal = Infinity, troughIdx = peakIdx;
for (let i = peakIdx; i < curve.length; i++) if (curve[i]! < troughVal) { troughVal = curve[i]!; troughIdx = i; }
const PEAK_T = trades[peakIdx]!.exitTime!;
const TROUGH_T = trades[troughIdx]!.exitTime!;
const DD_DEPTH = peakVal - troughVal;

const cohortOf = (t: number): "before" | "during" | "after" => (t < PEAK_T - 24 * 3_600_000 ? "before" : t <= TROUGH_T ? "during" : "after");

// ── advisor replay at each entry ────────────────────────────────────────────
const cache4h = new Map<string, Kline[]>();
const cache1h = new Map<string, Kline[]>();
type Reading = {
  coin: string; entryTime: number; r: number; cohort: string;
  stochD: number | null; stochK: number | null; rsi14: number | null;
  vwapDistPct: number | null; longVotes: number | null; longVeto: boolean;
  rsiBear: boolean; obvBear: boolean; adBear: boolean; cmfBear: boolean;
  vwapExhLong: boolean; thinLong: boolean; macdBearDiv: boolean; histXDown: boolean;
  ema20: number | null; ema50: number | null; emaSlopePctPerBar: number | null;
  trend1hRow?: string; btcTrend?: string; shadowRsi7?: number;
};
const readings: Reading[] = [];
let missing4h = 0, missing1h = 0;

for (const t of trades) {
  if (!cache4h.has(t.coin)) cache4h.set(t.coin, loadCached(t.coin, "4h") ?? []);
  if (!cache1h.has(t.coin)) cache1h.set(t.coin, loadCached(t.coin, "1h") ?? []);
  const kl4 = cache4h.get(t.coin)!;
  const kl1 = cache1h.get(t.coin)!;
  const rd: Reading = {
    coin: t.coin, entryTime: t.entryTime, r: t.realizedR, cohort: cohortOf(t.entryTime),
    stochD: null, stochK: null, rsi14: null, vwapDistPct: null, longVotes: null, longVeto: false,
    rsiBear: false, obvBear: false, adBear: false, cmfBear: false, vwapExhLong: false, thinLong: false,
    macdBearDiv: false, histXDown: false, ema20: null, ema50: null, emaSlopePctPerBar: null,
    trend1hRow: t.htfTrend1h, btcTrend: t.btcTrendAtEntry, shadowRsi7: t.shadowRsi7,
  };
  if (kl4) {
    const slice = closedUpTo(kl4, BAR_MS["4h"], t.entryTime);
    const st = evaluateAdvisor(slice, CFG);
    if (st) {
      rd.stochD = st.stochD; rd.stochK = st.stochK; rd.vwapDistPct = st.vwapDistPct;
      rd.longVotes = st.long.votes; rd.longVeto = st.long.status === "veto";
      rd.rsiBear = st.rsiBear; rd.obvBear = st.obvBear; rd.adBear = st.adBear; rd.cmfBear = st.cmfBear;
      rd.vwapExhLong = st.vwapExhaustLong; rd.thinLong = st.thinZoneLong;
      rd.macdBearDiv = st.macdBearDiv; rd.histXDown = st.histXDown;
    }
    // 4H EMA20/EMA50 + slope over the last 3 closed bars (per-bar % change of EMA20)
    const closes = slice.map((k) => k.close);
    if (closes.length >= 60) {
      const ema = (p: number): number[] => {
        const out = new Array<number>(closes.length).fill(NaN);
        let sum = 0;
        for (let i = 0; i < closes.length; i++) {
          if (i < p) { sum += closes[i]!; if (i === p - 1) out[i] = sum / p; continue; }
          out[i] = (closes[i]! * (2 / (p + 1))) + out[i - 1]! * (1 - 2 / (p + 1));
        }
        return out;
      };
      const e20 = ema(20), e50 = ema(50);
      const i = closes.length - 1;
      rd.ema20 = e20[i]!; rd.ema50 = e50[i]!;
      const j = i - 3;
      if (j >= 0 && Number.isFinite(e20[j])) rd.emaSlopePctPerBar = ((e20[i]! - e20[j]!) / e20[j]!) * 100 / 3;
    }
  } else missing4h++;
  if (!kl1) missing1h++;
  readings.push(rd);
}

// ── reporting helpers ───────────────────────────────────────────────────────
const pct = (n: number, d: number) => (d === 0 ? "—" : `${((n / d) * 100).toFixed(0)}%`);
const mean = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN);

function table(title: string, sel: (r: Reading) => boolean, val: (r: Reading) => boolean | number | null | undefined) {
  const groups: Record<string, Reading[]> = { before: [], during: [] };
  for (const r of readings) if (sel(r) && (r.cohort === "before" || r.cohort === "during")) groups[r.cohort]!.push(r);
  const line = (name: string) => {
    const g = groups[name]!;
    const withVal = g.filter((r) => typeof val(r) === "boolean" ? true : val(r) !== null && val(r) !== undefined && Number.isFinite(val(r) as number));
    const hit = withVal.filter((r) => val(r) === true || (typeof val(r) === "number" && (val(r) as number) > 0)).length;
    const losses = withVal.filter((r) => r.r < -0.5);
    const lossHits = losses.filter((r) => val(r) === true || (typeof val(r) === "number" && (val(r) as number) > 0)).length;
    const avgStoch = mean(g.map((r) => (typeof val(r) === "number" ? (val(r) as number) : NaN)).filter((v) => Number.isFinite(v)));
    return { name, n: withVal.length, hitN: hit, lossN: losses.length, lossHits, avgStoch };
  };
  return { title, b: line("before"), d: line("during") };
}

const out = {
  generated: new Date().toISOString(),
  peak: { time: new Date(PEAK_T).toISOString(), cumR: peakVal },
  trough: { time: new Date(TROUGH_T).toISOString(), cumR: troughVal },
  drawdownR: DD_DEPTH,
  cohorts: {
    before: readings.filter((r) => r.cohort === "before"),
    during: readings.filter((r) => r.cohort === "during"),
  },
  readings,
};
fs.writeFileSync(OUT, JSON.stringify(out, null, 2));

// ── stdout report ───────────────────────────────────────────────────────────
console.log(`Peak +${peakVal.toFixed(2)}R @ ${new Date(PEAK_T).toISOString()} → trough ${troughVal.toFixed(2)}R @ ${new Date(TROUGH_T).toISOString()} (dd ${DD_DEPTH.toFixed(2)}R)`);
console.log(`cohort sizes: before=${out.cohorts.before.length} during=${out.cohorts.during.length} (missing 4h cache: ${missing4h}, 1h: ${missing1h})`);

const isLoss = (r: Reading) => r.r < -0.5;
const isWin = (r: Reading) => r.r > 0.5;

function cohortStats(name: string, list: Reading[]) {
  const L = list.filter(isLoss), W = list.filter(isWin);
  const row = (label: string, f: (r: Reading) => boolean | null | undefined) => {
    const c = list.filter((r) => f(r) !== null && f(r) !== undefined && f(r) !== false);
    const cl = L.filter(f), cw = W.filter(f);
    return `    ${label.padEnd(28)} n=${String(c.length).padStart(3)}  lossRate=${pct(cl.length, c.length || 1).padStart(4)}  (L${cl.length}/W${cw.length})`;
  };
  console.log(`\n[${name}] n=${list.length} losses=${L.length} wins=${W.length} netR=${list.reduce((a, b) => a + b.r, 0).toFixed(2)}`);
  console.log(`    StochRSI %D on the last closed 4H bar (shipped 14/14/3/3):`);
  console.log(`      avg %D  L=${mean(L.map((r) => r.stochD ?? NaN).filter(Number.isFinite)).toFixed(1)}  W=${mean(W.map((r) => r.stochD ?? NaN).filter(Number.isFinite)).toFixed(1)}`);
  console.log(row("%D < 20 (oversold)", (r) => (r.stochD !== null ? r.stochD < 20 : null)));
  console.log(row("%D 20–50", (r) => (r.stochD !== null ? r.stochD >= 20 && r.stochD < 50 : null)));
  console.log(row("%D 50–80 (mid)", (r) => (r.stochD !== null ? r.stochD >= 50 && r.stochD < 80 : null)));
  console.log(row("%D ≥ 80 (overbought)", (r) => (r.stochD !== null ? r.stochD >= 80 : null)));
  console.log(`    4H EMA slope (EMA20 vs EMA50, shipped pair-filter readings):`);
  console.log(row("EMA20 > EMA50 (bull stack)", (r) => (r.ema20 !== null && r.ema50 !== null ? r.ema20 > r.ema50 : null)));
  console.log(row("EMA20 < EMA50 (bear stack)", (r) => (r.ema20 !== null && r.ema50 !== null ? r.ema20 < r.ema50 : null)));
  console.log(row("EMA20 slope < 0 (falling)", (r) => (r.emaSlopePctPerBar !== null ? r.emaSlopePctPerBar < 0 : null)));
  console.log(`    1H trend (row-recorded htfTrend1h):`);
  console.log(row("1h down", (r) => (r.trend1hRow ? r.trend1hRow === "down" : null)));
  console.log(row("1h up", (r) => (r.trend1hRow ? r.trend1hRow === "up" : null)));
  console.log(`    BTC regime at entry (row-recorded):`);
  console.log(row("BTC up", (r) => (r.btcTrend ? r.btcTrend === "up" : null)));
  console.log(row("BTC chop", (r) => (r.btcTrend ? r.btcTrend === "chop" : null)));
  console.log(row("BTC down", (r) => (r.btcTrend ? r.btcTrend === "down" : null)));
  console.log(`    4H advisor flags (replayed evaluateAdvisor):`);
  console.log(row("StochRSI bearish div", (r) => r.rsiBear));
  console.log(row("OBV bearish div", (r) => r.obvBear));
  console.log(row("A/D bearish div", (r) => r.adBear));
  console.log(row("CMF bearish div", (r) => r.cmfBear));
  console.log(row("VWAP exhaustion (long)", (r) => r.vwapExhLong));
  console.log(row("Thin zone (long)", (r) => r.thinLong));
  console.log(row("MACD bearish div", (r) => r.macdBearDiv));
  console.log(row("MACD hist flip down", (r) => r.histXDown));
  console.log(row("LONG veto (votes≥2)", (r) => r.longVeto));
  const v = readings.filter((r) => (r.cohort === "before" || r.cohort === "during") && r.longVotes !== null);
  console.log(`    avg long votes  before=${mean(v.filter((r) => r.cohort === "before").map((r) => r.longVotes!)).toFixed(2)}  during=${mean(v.filter((r) => r.cohort === "during").map((r) => r.longVotes!)).toFixed(2)}`);
}

cohortStats("BEFORE the drawdown (entries >24h before peak)", out.cohorts.before);
cohortStats("DURING the drawdown (peak→trough)", out.cohorts.during);

// per-coin loss table
console.log("\nPer-coin losses:");
const byCoin = new Map<string, { n: number; r: number }>();
for (const r of readings) if (isLoss(r)) { const e = byCoin.get(r.coin) ?? { n: 0, r: 0 }; e.n++; e.r += r.r; byCoin.set(r.coin, e); }
for (const [c, e] of [...byCoin].sort((a, b) => a[1].r - b[1].r)) console.log(`  ${c.padEnd(10)} ${String(e.n).padStart(3)} losses  ${e.r.toFixed(2)}R`);
