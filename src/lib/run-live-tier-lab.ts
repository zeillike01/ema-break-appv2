#!/usr/bin/env bun
/**
 * LIVE BOOK . MINE EVERYTHING, THEN FIND OUT IF ANY OF IT SEPARATES  (`bun run lab:livetier`)
 *
 * THE DATA. 588 live trades exported from Convex (mining:exportTrades), 581
 * closed, 12.0 days, 2026-09-13 -> 09-25, 32 coins. Books: layer2 433, proxy 40,
 * live 115. Outcome: +0.304R/trade, 48.2% win, PF 1.575, +176.9R net.
 *
 * WHAT IS MINED. The ledger's decision-time fields -- churn, book imbalance, OI,
 * spread, slippage, pair-vs-BTC, and the 4H EMA LEVELS the bot itself recorded
 * (htfEma20_4h / htfEma50_4h, 580/588 coverage) -- plus everything computable
 * from the klines that were CLOSED at the signal: distance to eight EMAs across
 * 15m/1h/4h, four slopes, and 15m-vs-1h / 15m-vs-4h slope AGREEMENT. Distance
 * to an EMA says where price is; slope agreement says whether the timeframes
 * are leaning together. Different questions, and only the second one tells you
 * whether a LONG is into the grain.
 *
 * THE ORDER OF OPERATIONS is the whole point, and it is stricter than the last
 * version of this lab:
 *
 *   1. READ AT signalTime, not signalTime + 1 bar. The earlier draft added
 *      900_000 to the signal time, which selects the 15m bar that closes a
 *      quarter-hour AFTER the bot decided. That is a bar nobody had seen. Removed.
 *   2. SCREEN ON TRAIN ONLY. Feature selection is a fitted step too. A screen run
 *      over all 581 records and then split leaks the test half into the feature
 *      set, and no amount of chronological splitting undoes that.
 *   3. FIT ON TRAIN, GRADE THE TEST HALF. The model sees the train fold; the A+
 *      tier is read off trades it has never touched.
 *   4. NULL = random subsets of the SAME SIZE from the SAME test half. A tier is
 *      a trade-count reduction, and trading less flatters itself mechanically.
 *   5. WALK-FORWARD repeats the entire pipeline, screen included, inside each fold.
 *
 * THE BAR. k features are screened, so a feature only counts if |r| on a Fisher z
 * clears sqrt(2*ln k) over the k that were screened.
 */

import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { getCachedKlines, type CachedKline } from "./kline-cache";
import { chronologicalSplit, rollingWalkForwardSplits, type TradeRecord } from "./analytics/01-types-and-split";
import { applyStandardizer, computeStandardizer, predictProba, trainLogisticRegression } from "./analytics/02-standardize-and-scoring";
import {
  ALL_CAUSAL_FEATURES,
  buildSeries,
  liveCausalFeatures,
  type LiveTrade,
  type MinedSources,
} from "./live-setup-features";
import type { Kline } from "./types";

const IN_PATH = path.join(process.cwd(), "data", "lab", "mining", "live-trades.json");
const OUT_PATH = path.join(process.cwd(), "data", "lab", "live-tier-lab.json");
const NULL_ARMS = 400;
const TRAIN_FRACTION = 0.7;
/** Pre-specified round-number grid for the stretch veto. Fixed BEFORE looking. */
const STRETCH_GRID = [-1.5, -1.25, -1, -0.75, -0.5];

type Stats = { n: number; wr: number; net: number; rPerT: number; pf: number; maxDD: number };
const stats = (rows: readonly { r: number; t: number }[]): Stats => {
  const n = rows.length;
  if (!n) return { n: 0, wr: NaN, net: 0, rPerT: NaN, pf: NaN, maxDD: 0 };
  const s = [...rows].sort((a, b) => a.t - b.t);
  let cum = 0, peak = 0, dd = 0, gp = 0, gl = 0, w = 0;
  for (const x of s) {
    cum += x.r;
    if (cum > peak) peak = cum;
    if (peak - cum > dd) dd = peak - cum;
    if (x.r > 0) { w++; gp += x.r; } else if (x.r < 0) gl -= x.r;
  }
  const net = s.reduce((a, x) => a + x.r, 0);
  return { n, wr: (w / n) * 100, net, rPerT: net / n, pf: gl > 0 ? gp / gl : NaN, maxDD: dd };
};

function pearson(a: readonly number[], b: readonly number[]): number {
  const n = Math.min(a.length, b.length);
  if (n < 10) return NaN;
  const ma = a.reduce((s, x) => s + x, 0) / n, mb = b.reduce((s, x) => s + x, 0) / n;
  let sab = 0, saa = 0, sbb = 0;
  for (let i = 0; i < n; i++) { const x = a[i]! - ma, y = b[i]! - mb; sab += x * y; saa += x * x; sbb += y * y; }
  return saa > 0 && sbb > 0 ? sab / Math.sqrt(saa * sbb) : NaN;
}
/** Fisher z so a correlation can be held to the same multiplicity bar as a t. */
const fisherZ = (r: number, n: number) => (n > 3 && Math.abs(r) < 1) ? 0.5 * Math.log((1 + r) / (1 - r)) * Math.sqrt(n - 3) : NaN;

const f2 = (v: number) => (Number.isFinite(v) ? v.toFixed(2) : "-");
const f3 = (v: number) => (Number.isFinite(v) ? v.toFixed(3) : "-");
function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type ScreenRow = { feature: string; r: number; z: number; n: number };

/** Univariate correlation of each feature with realized R, on `rows` only. */
function screen(rows: readonly TradeRecord[]): ScreenRow[] {
  const out: ScreenRow[] = [];
  for (const f of ALL_CAUSAL_FEATURES) {
    const pairs = rows.filter((r) => Number.isFinite(r.features[f]));
    if (pairs.length < 60) continue;
    const r = pearson(pairs.map((x) => x.features[f]!), pairs.map((x) => x.forwardR));
    if (!Number.isFinite(r) || Math.abs(r) < 1e-9) continue;
    out.push({ feature: f, r: Number(r.toFixed(3)), z: Number(fisherZ(r, pairs.length).toFixed(2)), n: pairs.length });
  }
  out.sort((a, b) => Math.abs(b.z) - Math.abs(a.z));
  return out;
}

/** Fit on `tr`, grade `te` into quintiles, price the top tier against a null. */
function evaluate(names: readonly string[], tr: TradeRecord[], te: TradeRecord[], seed: number) {
  const std = computeStandardizer(tr, [...names]);
  const model = trainLogisticRegression(
    tr.map((r) => applyStandardizer(r, std)), tr.map((r) => (r.forwardR > 0 ? 1 : 0)),
    [...names], { epochs: 400, learningRate: 0.1, l2: 0.25 },
  );
  const scored = te
    .map((r) => ({ r: r.forwardR, t: r.timestamp, p: predictProba(model, applyStandardizer(r, std)) }))
    .sort((a, b) => b.p - a.p);
  const per = Math.max(1, Math.floor(scored.length / 5));
  const top = stats(scored.slice(0, per));
  const arms: number[] = [];
  for (let a = 0; a < NULL_ARMS; a++) {
    const rnd = mulberry32(seed + a * 4093);
    arms.push(stats(Array.from({ length: per }, () => scored[Math.floor(rnd() * scored.length)]!)).rPerT);
  }
  arms.sort((a, b) => a - b);
  const q = (p: number) => arms[Math.min(arms.length - 1, Math.floor(p * arms.length))]!;
  const labels = ["A+ (top 20%)", "A (20-40%)", "B (40-60%)", "C (60-80%)", "D (bottom 20%)"];
  return {
    quintiles: Array.from({ length: 5 }, (_, i) => ({ tier: labels[i]!, ...stats(scored.slice(i * per, i === 4 ? scored.length : (i + 1) * per)) })),
    top, all: stats(scored),
    nullP50: q(0.5), nullP95: q(0.95), nullMax: arms[arms.length - 1]!,
    percentile: Number(((arms.filter((x) => x <= top.rPerT).length / arms.length) * 100).toFixed(1)),
    beats: top.rPerT > q(0.95),
    cutPct: Number(((1 - per / scored.length) * 100).toFixed(1)),
  };
}

/** Descriptive only: R by quintile of a single feature, over every usable row. */
function featureQuintiles(rows: readonly TradeRecord[], f: string) {
  const v = rows.filter((r) => Number.isFinite(r.features[f]))
    .map((r) => ({ x: r.features[f]!, r: r.forwardR, t: r.timestamp }))
    .sort((a, b) => a.x - b.x);
  if (v.length < 100) return null;
  const per = Math.floor(v.length / 5);
  return Array.from({ length: 5 }, (_, i) => {
    const slice = v.slice(i * per, i === 4 ? v.length : (i + 1) * per);
    const s = stats(slice);
    return { q: i + 1, xLo: slice[0]!.x, xHi: slice[slice.length - 1]!.x, ...s };
  });
}

const toKline = (b: CachedKline): Kline => ({ ...b, quoteVolume: 0, trades: 0, isClosed: true });

async function main(): Promise<void> {
  const t0 = Date.now();
  const payload = JSON.parse(readFileSync(IN_PATH, "utf8")) as { trades?: LiveTrade[] };
  const raw = payload.trades ?? [];
  const closed = raw
    .filter((t) => t.status === "closed" && Number.isFinite(t.realizedR) && Number.isFinite(t.entryTime))
    .sort((a, b) => a.entryTime! - b.entryTime!);
  const spanDays = (closed[closed.length - 1]!.entryTime! - closed[0]!.entryTime!) / 86_400_000;
  const bookCount = closed.reduce<Record<string, number>>((m, t) => ({ ...m, [t.book ?? "?"]: (m[t.book ?? "?"] ?? 0) + 1 }), {});
  console.log(`=== LIVE BOOK TIER . ${raw.length} exported, ${closed.length} closed, ${spanDays.toFixed(1)} days, ${new Set(closed.map((t) => t.coin)).size} coins ===`);
  console.log(`books: ${Object.entries(bookCount).map(([k, v]) => `${k} ${v}`).join("  ")}`);

  const coins = [...new Set(closed.map((t) => t.coin!))];
  const bars = new Map<string, { k15: Kline[]; h1: Kline[]; h4: Kline[] }>();
  const src = new Map<string, MinedSources>();
  let thinCoins = 0;
  for (const coin of coins) {
    try {
      const [k15, h1, k4] = await Promise.all([
        getCachedKlines(coin, "15m", { localOnly: true, readOnly: true }),
        getCachedKlines(coin, "1h", { localOnly: true, readOnly: true }),
        getCachedKlines(coin, "4h", { localOnly: true, readOnly: true }),
      ]);
      if (k15.length < 400 || h1.length < 200 || k4.length < 200) { thinCoins++; continue; }
      const a = k15.map(toKline), b = h1.map(toKline), c = k4.map(toKline);
      bars.set(coin, { k15: a, h1: b, h4: c });
      src.set(coin, { k15: buildSeries(a), h1: buildSeries(b), h4: buildSeries(c) });
    } catch { thinCoins++; }
  }
  console.log(`klines usable for ${bars.size}/${coins.length} coins (${thinCoins} too thin on 15m/1h/4h) . ${((Date.now() - t0) / 1000).toFixed(1)}s`);

  // Read at signalTime: the last 15m bar that had CLOSED when the bot decided.
  // No +1 bar. Using the wall-clock entry instead would let ~3 minutes of
  // post-signal movement leak into features that describe the decision.
  const records: TradeRecord[] = [];
  const droppedByCoin: Record<string, number> = {};
  const bookOf = new Map<string, string>();
  for (const [i, t] of closed.entries()) {
    const coin = t.coin!;
    const b = bars.get(coin), s = src.get(coin);
    if (!b || !s) { droppedByCoin[coin] = (droppedByCoin[coin] ?? 0) + 1; continue; }
    const f = liveCausalFeatures(t, b, s, t.signalTime ?? t.entryTime!);
    if (!f) { droppedByCoin[coin] = (droppedByCoin[coin] ?? 0) + 1; continue; }
    const id = String(i);
    bookOf.set(id, t.book ?? "?");
    records.push({ id, timestamp: t.entryTime!, features: f, forwardR: t.realizedR! });
  }
  const allStats = stats(records.map((r) => ({ r: r.forwardR, t: r.timestamp })));
  console.log(`usable records ${records.length}/${closed.length}  .  dropped: ${JSON.stringify(droppedByCoin)}`);
  console.log(`book: R/t ${f3(allStats.rPerT)}  PF ${f3(allStats.pf)}  WR ${f2(allStats.wr)}%  net ${f2(allStats.net)}R  maxDD ${f2(allStats.maxDD)}R\n`);

  for (const bk of Object.keys(bookCount)) {
    const rows = records.filter((r) => bookOf.get(r.id) === bk);
    if (rows.length < 20) continue;
    const s = stats(rows.map((r) => ({ r: r.forwardR, t: r.timestamp })));
    console.log(`  ${bk.padEnd(8)} n ${String(s.n).padStart(3)}  R/t ${f3(s.rPerT)}  PF ${f3(s.pf)}  WR ${f2(s.wr)}%  net ${f2(s.net)}R`);
  }
  console.log("");

  // ── 1. Univariate screen, TRAIN ONLY ───────────────────────────────────────
  const { train, test } = chronologicalSplit(records, TRAIN_FRACTION);
  const mid = Math.floor(records.length / 2);
  const halfZ = (f: string, rows: readonly TradeRecord[]) => {
    const p = rows.filter((r) => Number.isFinite(r.features[f]));
    if (p.length < 40) return NaN;
    return fisherZ(pearson(p.map((x) => x.features[f]!), p.map((x) => x.forwardR))!, p.length);
  };
  const trainScreen = screen(train);
  const barZ = Math.sqrt(2 * Math.log(Math.max(2, trainScreen.length)));
  const survivors = trainScreen.filter((x) => Math.abs(x.z) > barZ).map((x) => x.feature);
  console.log(`--- 1. UNIVARIATE SCREEN, train half only (n=${train.length}, ${((train.length / closed.length) * 100).toFixed(0)}% of book) ---`);
  console.log(`    k=${trainScreen.length} screened, bar |Fisher z| > sqrt(2*ln k) = ${f2(barZ)}\n`);
  console.log(`    ${"feature".padEnd(21)} ${"r".padStart(7)} ${"z".padStart(7)} ${"n".padStart(5)}`);
  for (const s of trainScreen.slice(0, 18)) {
    console.log(`    ${s.feature.padEnd(21)} ${f2(s.r).padStart(7)} ${f2(s.z).padStart(7)} ${String(s.n).padStart(5)}  ${Math.abs(s.z) > barZ ? "CLEARS" : ""}`);
  }
  if (trainScreen.length > 18) console.log(`    ... ${trainScreen.length - 18} more below the top 18 (all in the JSON)`);
  console.log(`\n    survivors: ${survivors.length} -> ${survivors.join(", ") || "(none)"}`);

  // The screen above is train-only, so whatever it clears is then RE-TESTED on
  // the untouched half AND on a full-book two-halves split. A feature that lives
  // in one half of a 12-day book is not a feature.
  const fullScreen = screen(records);
  const fullBar = Math.sqrt(2 * Math.log(Math.max(2, fullScreen.length)));
  const consistency = fullScreen.map((s) => {
    const z1 = halfZ(s.feature, records.slice(0, mid)), z2 = halfZ(s.feature, records.slice(mid));
    return { feature: s.feature, zFull: s.z, zHalf1: Number(z1.toFixed(2)), zHalf2: Number(z2.toFixed(2)), sameSign: z1 * z2 > 0 };
  });
  const clearedFull = consistency.filter((c) => Math.abs(c.zFull) > fullBar);
  const solid = clearedFull.filter((c) => c.sameSign && Math.abs(c.zHalf1) > 1 && Math.abs(c.zHalf2) > 1);
  console.log(`\n    re-test on the full book (k=${fullScreen.length}, bar ${f2(fullBar)}), then on both chronological halves separately:`);
  console.log(`      ${"feature".padEnd(21)} ${"z(ALL)".padStart(8)} ${"z(H1)".padStart(8)} ${"z(H2)".padStart(8)}  verdict`);
  for (const c of clearedFull) {
    const v = !c.sameSign ? "sign flips across halves . REJECTED"
      : Math.abs(c.zHalf1) < 1 || Math.abs(c.zHalf2) < 1 ? "whole effect in ONE half . REJECTED"
      : "both halves carry it";
    console.log(`      ${c.feature.padEnd(21)} ${f2(c.zFull).padStart(8)} ${f2(c.zHalf1).padStart(8)} ${f2(c.zHalf2).padStart(8)}  ${v}`);
  }
  if (!clearedFull.length) console.log(`      (nothing clears the bar on the full book)`);
  console.log(`      -> ${clearedFull.length} clear on the full book, ${solid.length} carry it in BOTH halves`);

  // A feature that is only present on part of the book cannot enter a fit that
  // has to score every row, so the usable set is the survivors minus the sparse.
  const usable = survivors.filter((f) => train.every((r) => Number.isFinite(r.features[f])) && test.every((r) => Number.isFinite(r.features[f])));
  const droppedSparse = survivors.filter((f) => !usable.includes(f));
  if (droppedSparse.length) console.log(`    dropped as too sparse to fit: ${droppedSparse.join(", ")}`);

  // ── 2. Structure of the strongest features, descriptive ────────────────────
  const shapeFor = trainScreen.slice(0, 5).map((s) => s.feature);
  const shapes = shapeFor.map((f) => ({ feature: f, bins: featureQuintiles(records, f) })).filter((x) => x.bins);
  if (shapes.length) {
    console.log(`\n--- 2. SHAPE OF THE STRONGEST FEATURES (all ${records.length} records, DESCRIPTIVE . not a claim) ---`);
    for (const s of shapes) {
      console.log(`\n    ${s.feature}   R by quintile of the feature`);
      for (const b of s.bins!) {
        console.log(`      Q${b.q}  [${f3(b.xLo).padStart(9)} .. ${f3(b.xHi).padStart(9)}]  n ${String(b.n).padStart(3)}  R/t ${f3(b.rPerT).padStart(7)}  PF ${f3(b.pf).padStart(6)}  WR ${f2(b.wr)}%`);
      }
    }
  }

  // ── 3. A+ tier, fit on train, read on the untouched test half ──────────────
  let single: ReturnType<typeof evaluate> | null = null;
  console.log(`\n--- 3. A+ TIER, model fit on train, priced on the test half it never saw ---`);
  if (usable.length < 2) {
    console.log(`  only ${usable.length} feature(s) usable. A tier from ${records.length} trades on ${survivors.length} survivor(s) would be fitting noise. Stopping here.`);
  } else {
    console.log(`  features: ${usable.join(", ")}`);
    single = evaluate(usable, train, test, 0x1234);
    console.log(`\n  ${"tier".padEnd(16)} ${"n".padStart(4)} ${"R/t".padStart(8)} ${"PF".padStart(7)} ${"WR".padStart(7)} ${"net".padStart(8)}`);
    for (const q of single.quintiles) {
      console.log(`  ${q.tier.padEnd(16)} ${String(q.n).padStart(4)} ${f3(q.rPerT).padStart(8)} ${f3(q.pf).padStart(7)} ${(f2(q.wr) + "%").padStart(7)} ${(f2(q.net) + "R").padStart(8)}`);
    }
    console.log(`\n  test half all:  R/t ${f3(single.all.rPerT)}  PF ${f3(single.all.pf)}  net ${f2(single.all.net)}R  maxDD ${f2(single.all.maxDD)}R  (n=${single.all.n})`);
    console.log(`  A+ cuts ${single.cutPct}% of trades and returns ${f3(single.top.rPerT)} R/t vs ${f3(single.all.rPerT)} for the whole half`);
    console.log(`  its own size-matched null: p50 ${f3(single.nullP50)}  p95 ${f3(single.nullP95)}  max ${f3(single.nullMax)}`);
    console.log(`  -> ${f2(single.percentile)}th pctile . ${single.beats ? "CLEARS p95" : "does NOT clear p95"}`);
  }

  // ── 4. Walk-forward: the whole pipeline, screen included, inside each fold ─
  console.log(`\n--- 4. WALK-FORWARD, 5 rolling folds, re-screened and re-fit per fold ---`);
  const wf: Array<Record<string, unknown>> = [];
  let beat = 0;
  if (usable.length >= 2) {
    console.log(`  ${"fold".padEnd(5)} ${"trN".padStart(4)} ${"teN".padStart(4)} ${"k".padStart(3)}  ${"all R/t".padStart(8)} ${"A+ R/t".padStart(8)} ${"nullP95".padStart(9)} ${"pctile".padStart(7)}  features`);
    for (const [fi, fold] of rollingWalkForwardSplits(records, 5, TRAIN_FRACTION).entries()) {
      if (fold.train.length < 60 || fold.test.length < 25) { console.log(`  ${fi + 1}     -- skipped: ${fold.train.length}/${fold.test.length} train/test, too small to fit or grade`); continue; }
      const fScreen = screen(fold.train);
      const fBar = Math.sqrt(2 * Math.log(Math.max(2, fScreen.length)));
      const fNames = fScreen.filter((x) => Math.abs(x.z) > fBar).map((x) => x.feature)
        .filter((f) => fold.train.every((r) => Number.isFinite(r.features[f])) && fold.test.every((r) => Number.isFinite(r.features[f])));
      if (fNames.length < 2) { console.log(`  ${fi + 1}     -- ${fNames.length} survivor(s) on ${fold.train.length} train rows: too few to fit`); continue; }
      const res = evaluate(fNames, fold.train, fold.test, 0x9000 + fi * 331);
      wf.push({ fold: fi + 1, trainN: fold.train.length, testN: fold.test.length, features: fNames, k: fNames.length, barZ: Number(fBar.toFixed(2)), testAll: res.all, aPlus: res.top, quintiles: res.quintiles, percentile: res.percentile, beats: res.beats });
      console.log(`  ${String(fi + 1).padEnd(5)} ${String(fold.train.length).padStart(4)} ${String(res.all.n).padStart(4)} ${String(fNames.length).padStart(3)}  ${f3(res.all.rPerT).padStart(8)} ${f3(res.top.rPerT).padStart(8)} ${f3(res.nullP95).padStart(9)} ${(f2(res.percentile) + "th").padStart(7)}  ${res.beats ? "CLEARS" : "-"}  ${fNames.slice(0, 4).join(",")}${fNames.length > 4 ? ",..." : ""}`);
    }
    const ran = wf.length;
    beat = wf.filter((x) => x.beats === true).length;
    console.log(`\n  A+ beat its own null p95 in ${beat}/${ran} folds. A 5-fold coin flip is 1 or 2.`);
  } else {
    console.log(`  skipped: fewer than 2 usable features.`);
  }

  // ── 5. The one axis that holds up, priced as an actual veto ────────────────
  console.log(`\n--- 5. THE STRETCH AXIS, as a pre-specified veto priced against a size-matched null ---`);
  const STRETCH = "d1hEma50";
  console.log(`  Feature: ${STRETCH} = % distance from price to its 1H EMA50 at the closed bar. Negative = price is BELOW the 1H EMA50.`);
  console.log(`  Family: skip the trade when ${STRETCH} < T, T over a fixed round-number grid. k=${STRETCH_GRID.length} arms, bar |z| > ${Math.sqrt(2 * Math.log(STRETCH_GRID.length)).toFixed(2)}\n`);
  const mid2 = mid;
  const arms: Array<Record<string, unknown>> = [];
  for (const T of STRETCH_GRID) {
    const kept = records.filter((r) => r.features[STRETCH]! >= T);
    const cut = records.length - kept.length;
    const s = stats(kept.map((r) => ({ r: r.forwardR, t: r.timestamp })));
    const nullArms: number[] = [];
    for (let a = 0; a < NULL_ARMS; a++) {
      const rnd = mulberry32(0x77 + Math.round(T * 100) * 131 + a * 4093);
      const pick = Array.from({ length: kept.length }, () => records[Math.floor(rnd() * records.length)]!);
      nullArms.push(stats(pick.map((r) => ({ r: r.forwardR, t: r.timestamp }))).rPerT);
    }
    nullArms.sort((a, b) => a - b);
    const q = (p: number) => nullArms[Math.min(nullArms.length - 1, Math.floor(p * nullArms.length))]!;
    const pctile = Number(((nullArms.filter((x) => x <= s.rPerT).length / nullArms.length) * 100).toFixed(1));
    const half = (rows: TradeRecord[]) => { const k2 = kept.filter((r) => rows.includes(r)); return k2.length >= 20 ? stats(k2.map((r) => ({ r: r.forwardR, t: r.timestamp }))).rPerT : NaN; };
    const r1 = half(records.slice(0, mid2)), r2 = half(records.slice(mid2));
    arms.push({ threshold: T, cut, kept: s.n, ...s, nullP50: q(0.5), nullP95: q(0.95), percentile: pctile, beats: s.rPerT > q(0.95), half1RPerT: Number(r1.toFixed(3)), half2RPerT: Number(r2.toFixed(3)), halvesAgree: isFinite(r1) && isFinite(r2) && r1 > allStats.rPerT && r2 > allStats.rPerT });
    console.log(`  T ${f2(T).padStart(6)}  cut ${String(cut).padStart(3)} (${f2((cut / records.length) * 100).padStart(5)}%)  R/t ${f3(s.rPerT).padStart(6)}  PF ${f3(s.pf).padStart(6)}  net ${f2(s.net).padStart(7)}R  maxDD ${f2(s.maxDD).padStart(6)}R  | null p50 ${f3(q(0.5))} p95 ${f3(q(0.95))}  ${(f2(pctile) + "th").padStart(6)}  halves ${f3(r1)}/${f3(r2)}`);
  }
  console.log(`  (whole book for reference: R/t ${f3(allStats.rPerT)}  PF ${f3(allStats.pf)}  net ${f2(allStats.net)}R  maxDD ${f2(allStats.maxDD)}R)`);
  const best = arms.reduce((a, b) => ((b as { percentile: number }).percentile > (a as { percentile: number }).percentile ? b : a));
  console.log(`  best arm by percentile: T ${(best as { threshold: number }).threshold} at ${(best as { percentile: number }).percentile}th pctile, halves ${(best as { half1RPerT: number }).half1RPerT}/${(best as { half2RPerT: number }).half2RPerT}`);

  // ── 6. Power ───────────────────────────────────────────────────────────────
  const k = usable.length;
  const perDay = records.length / spanDays;
  const power = {
    closedTrades: closed.length, usableRecords: records.length, days: Number(spanDays.toFixed(1)),
    featuresEnteringFit: k, observationsPerFeature: k ? Number((records.length / k).toFixed(1)) : null,
    tradesPerDay: Number(perDay.toFixed(1)),
    rowsForStableQuintile: 250, daysToStableQuintile: Math.ceil(Math.max(0, 250 - records.length) / perDay),
    rowsForThirtyObsPerFeature: k * 30, daysToThat: Math.ceil(Math.max(0, k * 30 - records.length) / perDay),
  };
  console.log(`\n--- 6. POWER ---`);
  console.log(`  ${power.usableRecords} usable records over ${power.days}d = ${power.tradesPerDay}/day`);
  console.log(`  ${k} features in the fit -> ${k ? `${power.observationsPerFeature} obs/feature` : "no feature cleared the bar, so no fit was built"}. The paper book's 138 rows needed ~250 for a stable quintile.`);
  console.log(`  at ${power.tradesPerDay}/day: ~${power.daysToStableQuintile}d more for a stable quintile, ~${power.daysToThat}d for 30 obs/feature`);

  writeFileSync(OUT_PATH, JSON.stringify({
    generatedAt: new Date().toISOString(),
    source: "data/lab/mining/live-trades.json (mining:exportTrades)",
    population: {
      exported: raw.length, closed: closed.length, usable: records.length, books: bookCount,
      from: new Date(closed[0]!.entryTime!).toISOString(), to: new Date(closed[closed.length - 1]!.entryTime!).toISOString(),
      days: Number(spanDays.toFixed(1)), droppedForThinHistory: droppedByCoin, bookStats: allStats,
    },
    method: {
      mined: "Ledger decision-time fields (churn, imbalance, OI, spread, slippage, pair-vs-BTC, and the bot's own htfEma20_4h/htfEma50_4h levels) plus kline-mined distance to 8 EMAs across 15m/1h/4h, 4 slopes, and 15m-vs-1h / 15m-vs-4h slope agreement.",
      readAt: "signalTime exactly. The last 15m bar CLOSED when the bot decided. An earlier draft added 900_000ms, which selects the bar closing a quarter-hour AFTER the decision; that has been removed.",
      excluded: "mfeR, maeR, mfeCaptureRatio, timeToMfe, timeToMae, trailPeakR, btcMoveDuringTrade, churn*AtExit, volDelta, shadowR, realizedR, reason. Blocked at import by assertCausalFeatureList().",
      screening: `Train half only, |Fisher z| > sqrt(2*ln k) = ${barZ.toFixed(2)} over k=${trainScreen.length} screened. Feature selection is a fitted step, so running it on the full book would leak the test half into the feature set.`,
      fit: "Model is fit on the train half and grades only the test half. No test record influences a weight or a feature choice.",
      null: `A tier is a trade-count reduction, so it is priced against ${NULL_ARMS} random subsets of identical size from the SAME test half.`,
      integrity: "emaCrossCheckMaxAbsDiff records |mined 4H EMA distance - logged 4H EMA distance| per trade. Two independent measurements of the same quantity; a large gap would be a data fault, not a signal.",
    },
    screen: { barZ: Number(barZ.toFixed(2)), kScreened: trainScreen.length, all: trainScreen, survivors, usable, droppedSparse },
    fullBookRetest: { barZ: Number(fullBar.toFixed(2)), kScreened: fullScreen.length, clearedOnFullBook: clearedFull, survivingBothHalves: solid, all: consistency },
    shapes,
    stretchVeto: {
      feature: STRETCH, grid: STRETCH_GRID, bookBaseline: allStats, arms,
      note: "A veto is a trade-count reduction, so each arm is priced against random subsets of the SAME size from the same book. halvesAgree requires BOTH chronological halves to beat the whole-book R/t.",
    },
    singleSplit: single,
    walkForward: { folds: wf, beats: beat, foldsRun: wf.length },
    power,
  }, null, 2));
  console.log(`\nwrote ${OUT_PATH} . ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
