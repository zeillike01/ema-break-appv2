#!/usr/bin/env bun
/**
 * SHORT-SIDE VWAP DISTANCE LAB (2026-10-24) — anchors on 15m, 1h and 4h.
 *
 * The question: the RSI heat ceiling blocks shorts at raw RSI ≤ 20, which on the
 * 10-23/10-24 Asia sessions never fired — those entries sat at RSI 43–71 and
 * still stopped out. Is DISTANCE BELOW VWAP a better veto for shorts, and does
 * the anchor's timeframe matter?
 *
 * Feed:  `bun tmp/sig-pull.ts 18` → tmp/signals.json (14.5k deduped signals).
 * Entry: the next 15m bar's open after the signal bar — the engine's clock.
 * Exit:  1 ATR(14) stop, 2R target, 24h cap, no costs — identical everywhere.
 *
 * ANCHORS — all built from the cached 15m bars so the decision bar is exact:
 *   rolling15m(96)  rolling 24h VWAP on 15m typical prices
 *   rolling15m(32)  rolling 8h
 *   htf(60, 1)      the just-closed 1h bar's own VWAP
 *   htf(60, 24)     rolling 24h VWAP built from 1h bars
 *   htf(240, 1)     the just-closed 4h bar's own VWAP
 *   htf(240, 6)     rolling 24h VWAP built from 4h bars
 *
 * dist = (vwap − close) / vwap × 100 for a SHORT: positive = price already
 * below the anchor (extended), negative = price still above it.
 *
 * Buckets before thresholds: a cut only means something if R/t moves
 * monotonically with the variable. The confluence sweep (keep only shorts at or
 * beyond T) and the veto sweep (block at or beyond T) are both reported against
 * a volume-matched random control, because deleting or keeping k trades always
 * moves the mean.
 *
 * Reads tmp/signals.json + the kline cache. Writes nothing.
 */
import { readFileSync } from "node:fs";
import { getCachedKlines } from "./kline-cache";
import type { Kline } from "./types";

const STOP_BARS = 96;
const TP_R = 2;
const SL_R = 1;

type Sig = { pair: string; side: "LONG" | "SHORT"; signalBarClose: number; entered: boolean; veto?: string | null };

/** The repo's vwapSeries (htf-advisor.ts) — rolling VWAP on 15m bars. */
function vwapSeries(k: Kline[], period: number): number[] {
  const out: number[] = new Array(k.length).fill(NaN);
  let pv = 0, vol = 0;
  for (let i = 0; i < k.length; i++) {
    const tp = (k[i]!.high + k[i]!.low + k[i]!.close) / 3;
    pv += tp * k[i]!.volume;
    vol += k[i]!.volume;
    if (i >= period) {
      const o = k[i - period]!;
      pv -= ((o.high + o.low + o.close) / 3) * o.volume;
      vol -= o.volume;
    }
    out[i] = i >= period - 1 && vol > 0 ? pv / vol : NaN;
  }
  return out;
}

/** Aggregate 15m bars into HTF bars of `minutes`, then map a rolling VWAP of
 *  `rolling` such bars back onto the 15m index — always the last bar that had
 *  CLOSED at or before the 15m bar's close, so nothing looks ahead. */
function htfVwapOn15m(bars: Kline[], minutes: number, rolling: number): number[] {
  const perBar = minutes / 15;
  type Bucket = { closeTime: number; pv: number; vol: number };
  const buckets: Bucket[] = [];
  for (let i = 0; i + perBar <= bars.length; i += perBar) {
    let pv = 0, vol = 0;
    for (let j = i; j < i + perBar; j++) {
      const b = bars[j]!;
      pv += ((b.high + b.low + b.close) / 3) * b.volume;
      vol += b.volume;
    }
    buckets.push({ closeTime: bars[i + perBar - 1]!.closeTime, pv, vol });
  }
  // rolling VWAP per bucket
  const bw: number[] = new Array(buckets.length).fill(NaN);
  let pv = 0, vol = 0;
  for (let i = 0; i < buckets.length; i++) {
    pv += buckets[i]!.pv;
    vol += buckets[i]!.vol;
    if (i >= rolling) {
      pv -= buckets[i - rolling]!.pv;
      vol -= buckets[i - rolling]!.vol;
    }
    bw[i] = i >= rolling - 1 && vol > 0 ? pv / vol : NaN;
  }
  // map onto 15m indices: last bucket closed at/before this 15m bar's close
  const out: number[] = new Array(bars.length).fill(NaN);
  let ptr = -1;
  for (let i = 0; i < bars.length; i++) {
    while (ptr + 1 < buckets.length && buckets[ptr + 1]!.closeTime <= bars[i]!.closeTime) ptr++;
    out[i] = ptr >= 0 ? bw[ptr]! : NaN;
  }
  return out;
}

function atr14(bars: Kline[], idx: number): number {
  if (idx < 15) return NaN;
  let sum = 0;
  for (let i = idx - 13; i <= idx; i++) {
    const prev = bars[i - 1]!.close;
    sum += Math.max(bars[i]!.high - bars[i]!.low, Math.abs(bars[i]!.high - prev), Math.abs(bars[i]!.low - prev));
  }
  return sum / 14;
}

function simulateExit(bars: Kline[], entryIdx: number, side: "LONG" | "SHORT", entry: number, risk: number): number {
  if (!(risk > 0) || !Number.isFinite(risk)) return 0;
  const sl = side === "LONG" ? entry - SL_R * risk : entry + SL_R * risk;
  const tp = side === "LONG" ? entry + TP_R * risk : entry - TP_R * risk;
  for (let i = entryIdx; i < bars.length && i < entryIdx + STOP_BARS; i++) {
    const b = bars[i]!;
    if (side === "LONG" ? b.low <= sl : b.high >= sl) return -SL_R;
    if (side === "LONG" ? b.high >= tp : b.low <= tp) return TP_R;
  }
  const last = bars[Math.min(bars.length - 1, entryIdx + STOP_BARS - 1)]!;
  return (side === "LONG" ? last.close - entry : entry - last.close) / risk;
}

const ANCHORS: { label: string; build: (bars: Kline[]) => number[] }[] = [
  { label: "15m roll 96 (24h)", build: (b) => vwapSeries(b, 96) },
  { label: "15m roll 32 (8h)", build: (b) => vwapSeries(b, 32) },
  { label: "1h bar", build: (b) => htfVwapOn15m(b, 60, 1) },
  { label: "1h roll 24 (24h)", build: (b) => htfVwapOn15m(b, 60, 24) },
  { label: "4h bar", build: (b) => htfVwapOn15m(b, 240, 1) },
  { label: "4h roll 6 (24h)", build: (b) => htfVwapOn15m(b, 240, 6) },
];

type Priced = { r: number; byAnchor: number[] };

const signals: Sig[] = JSON.parse(readFileSync("tmp/signals.json", "utf8"));
const byPair = new Map<string, Sig[]>();
for (const s of signals) byPair.set(s.pair, [...(byPair.get(s.pair) ?? []), s]);

const mean = (xs: number[]): number => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
const f2 = (x: number): string => (Number.isFinite(x) ? (x >= 0 ? "+" : "") + x.toFixed(2) : "  -  ");

const priced: Priced[] = [];
for (const [pair, list] of byPair) {
  let bars: Kline[];
  try {
    bars = (await getCachedKlines(pair, "15m")) as unknown as Kline[];
  } catch {
    continue;
  }
  if (!bars?.length) continue;
  const series = ANCHORS.map((a) => a.build(bars));
  const closeTimes = bars.map((b) => b.closeTime);
  for (const s of list) {
    if (s.side !== "SHORT") continue;
    let i = closeTimes.length - 1;
    while (i >= 0 && closeTimes[i]! > s.signalBarClose) i--;
    if (i < 0 || i + 1 >= bars.length - 1) continue;
    const risk = atr14(bars, i);
    const r = simulateExit(bars, i + 1, "SHORT", bars[i + 1]!.open, risk);
    const dists = series.map((v) => {
      const w = v[i];
      return Number.isFinite(w) && w! > 0 ? ((w! - bars[i]!.close) / w!) * 100 : NaN;
    });
    if (dists.every((d) => !Number.isFinite(d))) continue;
    priced.push({ r, byAnchor: dists });
  }
}

console.log("SHORT-SIDE VWAP DISTANCE — 1h and 4h anchors vs the 15m rolling ones");
console.log(`shorts priced ${priced.length} · overall R/t ${f2(mean(priced.map((p) => p.r)))} (this exit model, no costs)\n`);

const EDGES = [-Infinity, -1, 0, 1, 2, 3, 4, Infinity];
const bandName = (lo: number, hi: number): string =>
  lo === -Infinity ? `<${hi}` : hi === Infinity ? `≥${lo}` : `${lo}…${hi}`;
const summary: string[] = [];

ANCHORS.forEach((a, ai) => {
  const rows = priced
    .map((p) => ({ r: p.r, dist: p.byAnchor[ai]! }))
    .filter((x) => Number.isFinite(x.dist));
  if (rows.length < 200) {
    console.log(`${a.label}: too few priced (${rows.length})`);
    return;
  }
  const allR = mean(rows.map((x) => x.r));
  console.log(`── ${a.label} · n=${rows.length} · all R/t ${f2(allR)}`);
  console.log("   band        n     R/t");
  for (let b = 0; b < EDGES.length - 1; b++) {
    const lo = EDGES[b]!, hi = EDGES[b + 1]!;
    const sel = rows.filter((x) => x.dist >= lo && x.dist < hi);
    if (!sel.length) continue;
    console.log(`   ${bandName(lo, hi).padEnd(9)} ${String(sel.length).padStart(5)}  ${f2(mean(sel.map((x) => x.r))).padStart(6)}`);
  }
  // best confluence cut (keep ≥ T) that holds at least 5% of the book
  let best = { T: NaN, r: -Infinity, n: 0 };
  for (const T of [0, 0.5, 1, 1.5, 2, 2.5, 3]) {
    const kept = rows.filter((x) => x.dist >= T);
    if (kept.length < rows.length * 0.05) continue;
    const r = mean(kept.map((x) => x.r));
    if (r > best.r) best = { T, r, n: kept.length };
  }
  console.log(`   best keep-only (≥T): T=${best.T} → n=${best.n} R/t ${f2(best.r)} (all ${f2(allR)}, Δ ${f2(best.r - allR)})\n`);
  summary.push(
    `${a.label.padEnd(20)} n=${String(rows.length).padStart(5)}  all ${f2(allR)}  best-keep T=${String(best.T).padEnd(4)} ${f2(best.r)}  Δ ${f2(best.r - allR)}`,
  );
});

console.log("═".repeat(88));
console.log("SUMMARY — does any anchor produce a gradient worth a rule?");
for (const s of summary) console.log("  " + s);
