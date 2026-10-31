#!/usr/bin/env bun
/**
 * HOUR-OF-DAY ENTRY LAB (2026-10-24).
 *
 * The question: inside the session that actually pays, which UTC hour is the
 * best one to enter on? Same feed and pricing as the other 2026-10-24 labs:
 *
 *   feed   `bun tmp/sig-pull.ts 18` → tmp/signals.json (the paged decision log)
 *   entry  next 15m bar's open after the signal bar
 *   exit   1 ATR(14) stop, 2R target, 24h cap, no costs — identical everywhere
 *   bars   cached 15m klines (fetch with `bun run cache:seed` if a pair is missing)
 *
 * WHY A PERMUTATION TEST — 24 hourly buckets on 18 days will always produce a
 * "best hour". Picking the winner and quoting its mean is how a noise bucket
 * becomes a config change. So the observed best is compared against the
 * distribution of best-bucket means under shuffled hour labels (2,000 draws,
 * bucket sizes preserved). If the real max does not clear that distribution,
 * there is no best hour — there is only the luckiest one.
 *
 * Reads tmp/signals.json + the kline cache. Writes nothing.
 */
import { readFileSync } from "node:fs";
import { getCachedKlines } from "./kline-cache";
import type { Kline } from "./types";

const STOP_BARS = 96;
const TP_R = 2;
const SL_R = 1;
const MIN_N = 50;

type Sig = { pair: string; side: "LONG" | "SHORT"; signalBarClose: number; entered: boolean };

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

/** Engine session buckets (live-breaker.ts). */
function sessionOf(hour: number): string {
  if (hour < 7) return "asia";
  if (hour < 13) return "london";
  if (hour < 17) return "ldn-ny";
  if (hour < 22) return "ny";
  return "late";
}

const signals: Sig[] = JSON.parse(readFileSync("tmp/signals.json", "utf8"));
const byPair = new Map<string, Sig[]>();
for (const s of signals) byPair.set(s.pair, [...(byPair.get(s.pair) ?? []), s]);

type Row = { r: number; hour: number; session: string; side: "LONG" | "SHORT"; day: string };
const rows: Row[] = [];

for (const [pair, list] of byPair) {
  let bars: Kline[];
  try {
    bars = (await getCachedKlines(pair, "15m")) as unknown as Kline[];
  } catch {
    continue;
  }
  if (!bars?.length) continue;
  const closeTimes = bars.map((b) => b.closeTime);
  for (const s of list) {
    let i = closeTimes.length - 1;
    while (i >= 0 && closeTimes[i]! > s.signalBarClose) i--;
    if (i < 0 || i + 1 >= bars.length - 1) continue;
    const risk = atr14(bars, i);
    const entryBar = bars[i + 1]!;
    const r = simulateExit(bars, i + 1, s.side, entryBar.open, risk);
    const t = new Date(entryBar.openTime);
    rows.push({ r, hour: t.getUTCHours(), session: sessionOf(t.getUTCHours()), side: s.side, day: t.toISOString().slice(0, 10) });
  }
}

const mean = (xs: number[]): number => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
const f2 = (x: number): string => (Number.isFinite(x) ? (x >= 0 ? "+" : "") + x.toFixed(2) : "  -  ");
const sd = (xs: number[]): number => {
  if (xs.length < 2) return NaN;
  const m = mean(xs);
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1));
};

const days = new Set(rows.map((r) => r.day)).size;
console.log(`HOUR-OF-DAY ENTRY LAB — ${rows.length} signals over ${days} days`);
console.log(`overall R/t ${f2(mean(rows.map((r) => r.r)))} · exit model 1 ATR / 2R / 24h, no costs\n`);

function table(label: string, subset: Row[], key: (r: Row) => string, order: string[]): { key: string; n: number; r: number }[] {
  console.log(`── ${label} (n=${subset.length}, R/t ${f2(mean(subset.map((r) => r.r)))})`);
  console.log("   bucket   n     R/t    WR     ΣR");
  const out: { key: string; n: number; r: number }[] = [];
  for (const k of order) {
    const sel = subset.filter((x) => key(x) === k);
    if (!sel.length) continue;
    const m = mean(sel.map((x) => x.r));
    out.push({ key: k, n: sel.length, r: m });
    console.log(
      `   ${k.padEnd(7)} ${String(sel.length).padStart(4)}  ${f2(m).padStart(6)}  ` +
        `${((sel.filter((x) => x.r > 0).length / sel.length) * 100).toFixed(0).padStart(3)}%  ${f2(sel.reduce((a, x) => a + x.r, 0)).padStart(7)}`,
    );
  }
  return out;
}

const HOURS = Array.from({ length: 24 }, (_, h) => String(h).padStart(2, "0"));
const SESSIONS = ["asia", "london", "ldn-ny", "ny", "late"];

// Session view first: which session is actually the profitable one right now.
const sessAll = table("ALL sides · by SESSION", rows, (r) => r.session, SESSIONS);
console.log();

const shorts = rows.filter((r) => r.side === "SHORT");
const longs = rows.filter((r) => r.side === "LONG");
const sessShort = table("SHORT · by SESSION", shorts, (r) => r.session, SESSIONS);
console.log();

table("SHORT · by HOUR (UTC)", shorts, (r) => String(r.hour).padStart(2, "0"), HOURS);
console.log();
table("LONG · by HOUR (UTC)", longs, (r) => String(r.hour).padStart(2, "0"), HOURS);

// ── Is the best hour real? Shuffle labels, keep bucket sizes ──
function permutationMax(subset: Row[], keyOf: (r: Row) => string, guardP: (r: Row) => boolean): { obs: number; best: string; p: number; dist: number[] } {
  const bucketOf = subset.map(keyOf);
  const means = (labels: string[]): number => {
    const g = new Map<string, number[]>();
    labels.forEach((k, i) => {
      if (!guardP(subset[i]!)) return;
      g.set(k, [...(g.get(k) ?? []), subset[i]!.r]);
    });
    let best = -Infinity;
    for (const xs of g.values()) if (xs.length >= MIN_N) best = Math.max(best, mean(xs));
    return best;
  };
  const obs = means(bucketOf);
  const dist: number[] = [];
  const pool = [...bucketOf];
  for (let b = 0; b < 2000; b++) {
    for (let i = pool.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [pool[i], pool[j]] = [pool[j]!, pool[i]!];
    }
    dist.push(means(pool));
  }
  dist.sort((a, b) => a - b);
  const p = dist.filter((x) => x >= obs).length / dist.length;
  const g = new Map<string, number[]>();
  bucketOf.forEach((k, i) => g.set(k, [...(g.get(k) ?? []), subset[i]!.r]));
  let best = "-";
  let bestR = -Infinity;
  for (const [k, xs] of g) if (xs.length >= MIN_N && mean(xs) > bestR) { bestR = mean(xs); best = k; }
  return { obs, best, p, dist };
}

console.log("\n══ IS THE BEST BUCKET REAL? (shuffle hour labels ×2000, keep bucket sizes, min n=" + MIN_N + ")");
const perms: [string, Row[], (r: Row) => string, (r: Row) => boolean][] = [
  ["SHORT best SESSION", shorts, (r) => r.session, () => true],
  ["SHORT best HOUR", shorts, (r) => String(r.hour).padStart(2, "0"), () => true],
  ["LONG best HOUR", longs, (r) => String(r.hour).padStart(2, "0"), () => true],
];
for (const [label, subset, keyOf, guard] of perms) {
  const { obs, best, p, dist } = permutationMax(subset, keyOf, guard);
  const p95 = dist[Math.floor(0.95 * dist.length)]!;
  console.log(
    `  ${label.padEnd(20)} best=${String(best).padEnd(7)} R/t ${f2(obs).padStart(6)}  ` +
      `shuffled max p95 ${f2(p95).padStart(6)}  p=${p.toFixed(3)}  → ${p <= 0.05 ? "SIGNIFICANT" : "noise-consistent"}`,
  );
}

// ── The same question asked continuously: per-hour R by day, for the top hours ──
console.log("\n══ DAY-BY-DAY for the best short hour(s) — is it one day or every day?");
const hourStats = HOURS.map((h) => {
  const sel = shorts.filter((r) => String(r.hour).padStart(2, "0") === h);
  return { h, n: sel.length, r: mean(sel.map((x) => x.r)) };
}).filter((x) => x.n >= MIN_N).sort((a, b) => b.r - a.r);
for (const top of hourStats.slice(0, 3)) {
  const sel = shorts.filter((r) => String(r.hour).padStart(2, "0") === top.h);
  const byDay = new Map<string, number>();
  for (const x of sel) byDay.set(x.day, (byDay.get(x.day) ?? 0) + x.r);
  const positives = [...byDay.values()].filter((v) => v > 0).length;
  console.log(
    `  hour ${top.h}Z: n=${top.n} R/t ${f2(top.r)} · positive on ${positives}/${byDay.size} days · ` +
      `day spread ${f2(Math.min(...byDay.values()))} … ${f2(Math.max(...byDay.values()))}`,
  );
}
console.log("\n(day spread is the honest error bar: a bucket that swings ±10R inside a day is a coin flip with volume)");
