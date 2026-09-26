#!/usr/bin/env bun
/**
 * PAPER BOOK . FEWER SIGNALS, BETTER ONES  (`bun run lab:paperquality`)
 *
 * THE ASK is a filter, not a model: cut the number of entries and keep the
 * quality. That is a DELETION problem, and deletion problems flatter themselves
 * mechanically — trade less and variance alone will hand you a better R/t. So
 * every arm here is priced against random subsets of the SAME SIZE from the
 * SAME book. An arm that beats its own null's p95 is a finding. An arm that
 * merely improves R/t is not.
 *
 * THE DATA. 468 closed paper trades over 12.0 days, 2026-09-13 -> 09-25,
 * +176.27R, R/t 0.377, WR 51.1%, PF 1.753. 422 LONG / 46 SHORT, 31 coins.
 * The paper ledger is the richest of the three books: it carries the decision
 * vector AND the excursion profile (mfeR / maeR / mfeCaptureRatio / timeToMfe).
 *
 * WHAT IS ALLOWED AS A PREDICTOR. Decision-time fields only, guarded at import
 * by assertCausalFeatureList(). mfeR, maeR, mfeCaptureRatio, timeToMfe,
 * timeToMae, trailPeakR, barsHeld, durationBucket, exitPrice, exitTime, reason,
 * realizedR, pnlPercent, pnlUsd, volAtExit, volDelta, churn*AtExit,
 * btcMoveDuringTrade, ethMoveDuringTrade, entrySlippageBps, shadowR and the
 * trail* fields are post-hoc and are excluded. A filter that used mfeR would
 * be perfect and worthless.
 *
 * THE ORDER. Univariate screen FIRST, on the train half only, because feature
 * selection is a fitted step and running it on the whole book leaks the test
 * half into the feature set. Then each surviving field is turned into a simple
 * one-sided cutoff at pre-specified quantiles, and the whole cutoff curve is
 * reported so the trade-count/quality tradeoff is visible rather than asserted.
 *
 * THE BAR. k fields are screened, so a field counts only if |Fisher z| clears
 * sqrt(2*ln k). Arms must clear their null AND hold in BOTH chronological
 * halves. 468 trades is still thin for this; section 4 says exactly how thin.
 */

import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { assertCausalFeatureList } from "./paper-feature-contract";

const IN_PATH = path.join(process.cwd(), "data", "lab", "mining", "paper-trades.jsonl");
const OUT_PATH = path.join(process.cwd(), "data", "lab", "paper-quality-lab.json");
const NULL_ARMS = 400;
const TRAIN_FRACTION = 0.7;
/** Pre-specified cutoff grid, as the fraction of trades kept. */
const KEEP_FRAC = [0.5, 0.4, 0.3, 0.25, 0.2, 0.15];

// ── the only fields a filter may read ───────────────────────────────────────
const CAUSAL: Record<string, string[]> = {
  volatility: ["atrPctAtEntry", "volPct"],
  micro: ["bidAskImbalance", "spreadPct", "oiAtEntry", "fundingRate"],
  flow: ["churnPctAtEntry", "churnRatioAtEntry", "churnTradedUsdAtEntry"],
  btc: ["btcChange1h", "pairVsBtc1h"],
  levels: ["distToSwingSr"],
  scores: ["longScore", "shortScore"],
  htf: ["htfEma20_4h", "htfEma50_4h", "htfVol4h", "htfVol4hAvg"],
  breadth: ["lockstepAtDecision", "lockstep3hAtDecision", "ubiAtDecision"],
  shadow4h: ["shadowH4RangePct", "shadowH4VolLog2", "shadowRsi7"],
};
const NUMERIC: string[] = Object.values(CAUSAL).flat();
// Derived, still causal: both computed from scores recorded at the decision.
const DERIVED = ["sideScore", "scoreEdge", "isLong"];
const FEATURES = [...NUMERIC, ...DERIVED];
assertCausalFeatureList(FEATURES);

type Rec = { r: number; t: number; f: Record<string, number> };
const f2 = (v: number) => (Number.isFinite(v) ? v.toFixed(2) : "-");
const f3 = (v: number) => (Number.isFinite(v) ? v.toFixed(3) : "-");
const mean = (a: readonly number[]) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : NaN);
function mulberry32(seed: number) { let a = seed; return () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

type Stats = { n: number; wr: number; net: number; rPerT: number; pf: number; maxDD: number };
const stats = (rs: readonly number[]): Stats => {
  const s = rs.filter(Number.isFinite);
  if (!s.length) return { n: 0, wr: NaN, net: 0, rPerT: NaN, pf: NaN, maxDD: 0 };
  let cum = 0, peak = 0, dd = 0, gp = 0, gl = 0, w = 0;
  for (const x of s) { cum += x; if (cum > peak) peak = cum; if (peak - cum > dd) dd = peak - cum; if (x > 0) { w++; gp += x; } else if (x < 0) gl -= x; }
  return { n: s.length, wr: (w / s.length) * 100, net: s.reduce((a, b) => a + b, 0), rPerT: s.reduce((a, b) => a + b, 0) / s.length, pf: gl > 0 ? gp / gl : NaN, maxDD: dd };
};

function pearson(a: readonly number[], b: readonly number[]): number {
  const n = Math.min(a.length, b.length);
  if (n < 10) return NaN;
  const ma = mean(a), mb = mean(b);
  let sab = 0, saa = 0, sbb = 0;
  for (let i = 0; i < n; i++) { const x = a[i]! - ma, y = b[i]! - mb; sab += x * y; saa += x * x; sbb += y * y; }
  return saa > 0 && sbb > 0 ? sab / Math.sqrt(saa * sbb) : NaN;
}
const fisherZ = (r: number, n: number) => (n > 3 && Math.abs(r) < 1) ? 0.5 * Math.log((1 + r) / (1 - r)) * Math.sqrt(n - 3) : NaN;

function main(): void {
  const t0 = Date.now();
  const rows = readFileSync(IN_PATH, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
  const closed = rows
    .filter((r) => r.status === "closed" && Number.isFinite(r.realizedR as number) && Number.isFinite(r.entryTime as number))
    .sort((a, b) => (a.entryTime as number) - (b.entryTime as number));

  console.log(`=== PAPER BOOK . fewer signals, better ones ===`);
  const base = stats(closed.map((r) => r.realizedR as number));
  const days = ((closed[closed.length - 1]!.entryTime as number) - (closed[0]!.entryTime as number)) / 86_400_000;
  console.log(`${closed.length} closed over ${days.toFixed(1)} days . R/t ${f3(base.rPerT)}  PF ${f3(base.pf)}  WR ${f2(base.wr)}%  net ${f2(base.net)}R  maxDD ${f2(base.maxDD)}R`);
  console.log(`${closed.filter((r) => r.type === "LONG").length} LONG / ${closed.filter((r) => r.type === "SHORT").length} SHORT . ${new Set(closed.map((r) => r.coin)).size} coins\n`);

  const recs: Rec[] = closed.map((r) => {
    const f: Record<string, number> = {};
    for (const k of NUMERIC) { const v = r[k]; if (typeof v === "number" && Number.isFinite(v)) f[k] = v; }
    const own = r.type === "LONG" ? r.longScore : r.shortScore;
    const opp = r.type === "LONG" ? r.shortScore : r.longScore;
    if (typeof own === "number" && Number.isFinite(own)) f.sideScore = own;
    if (typeof own === "number" && typeof opp === "number" && Number.isFinite(own) && Number.isFinite(opp)) f.scoreEdge = Math.abs(own - opp);
    f.isLong = r.type === "LONG" ? 1 : 0;
    return { r: r.realizedR as number, t: r.entryTime as number, f };
  });

  const mid = Math.floor(recs.length * TRAIN_FRACTION);
  const train = recs.slice(0, mid), test = recs.slice(mid);
  const barZ = Math.sqrt(2 * Math.log(FEATURES.length));
  console.log(`--- 1. UNIVARIATE SCREEN, train half only (n=${train.length}) ---`);
  console.log(`    k=${FEATURES.length} fields, bar |Fisher z| > sqrt(2*ln k) = ${f2(barZ)}\n`);
  const screened = FEATURES.map((name) => {
    const p = train.filter((x) => Number.isFinite(x.f[name]));
    if (p.length < 60) return null;
    const r = pearson(p.map((x) => x.f[name]!), p.map((x) => x.r));
    return { name, r, z: fisherZ(r, p.length), n: p.length };
  }).filter((x): x is NonNullable<typeof x> => x !== null && Number.isFinite(x.z))
    .sort((a, b) => Math.abs(b.z) - Math.abs(a.z));
  console.log(`    ${"field".padEnd(22)} ${"r".padStart(7)} ${"z".padStart(7)} ${"n".padStart(5)}`);
  for (const s of screened.slice(0, 16)) {
    console.log(`    ${s.name.padEnd(22)} ${f2(s.r).padStart(7)} ${f2(s.z).padStart(7)} ${String(s.n).padStart(5)}  ${Math.abs(s.z) > barZ ? "CLEARS" : ""}`);
  }
  const survivors = screened.filter((s) => Math.abs(s.z) > barZ).map((s) => s.name);
  console.log(`\n    survivors: ${survivors.length} -> ${survivors.join(", ") || "(none)"}`);

  // ── 2. The cutoff curve, priced against a size-matched null ───────────────
  const pricеArm = (rowsIn: Rec[], kept: Rec[], seed: number) => {
    const s = stats(kept.map((x) => x.r));
    const arms: number[] = [];
    for (let a = 0; a < NULL_ARMS; a++) {
      const rnd = mulberry32(seed + a * 4093);
      const pick = Array.from({ length: kept.length }, () => rowsIn[Math.floor(rnd() * rowsIn.length)]!);
      arms.push(stats(pick.map((x) => x.r)).rPerT);
    }
    arms.sort((x, y) => x - y);
    const q = (p: number) => arms[Math.min(arms.length - 1, Math.floor(p * arms.length))]!;
    return { s, nullP50: q(0.5), nullP95: q(0.95), percentile: Number(((arms.filter((x) => x <= s.rPerT).length / arms.length) * 100).toFixed(1)), clears: s.rPerT > q(0.95) };
  };

  const curves: Record<string, unknown>[] = [];
  const fieldsToPrice = [...new Set([...survivors, ...screened.slice(0, 3).map((s) => s.name)])];
  console.log(`\n--- 2. THE CUT-OFF CURVE . how much signal to give up for how much quality ---`);
  console.log(`    Each arm keeps the top N% by the field (direction set from the train half's own sign).`);
  console.log(`    Null = ${NULL_ARMS} random subsets of the SAME size from the SAME book.\n`);
  for (const name of fieldsToPrice) {
    const dir = (screened.find((s) => s.name === name)?.r ?? 0) >= 0 ? 1 : -1;
    const all = [...recs].sort((a, b) => dir * (b.f[name]! - a.f[name]!));
    console.log(`    ${name}  (keep the ${dir > 0 ? "HIGHEST" : "LOWEST"} values)`);
    console.log(`      ${"keep".padStart(5)} ${"n".padStart(4)} ${"R/t".padStart(8)} ${"PF".padStart(7)} ${"WR".padStart(7)} ${"net".padStart(8)} ${"maxDD".padStart(7)}  ${"nullP95".padStart(9)} ${"pctile".padStart(7)}  both halves`);
    for (const frac of KEEP_FRAC) {
      const k = Math.max(5, Math.floor(recs.length * frac));
      const kept = all.slice(0, k);
      const res = pricеArm(recs, kept, 0x31 + Math.round(frac * 1000) * 131);
      const h1 = stats(kept.filter((x) => x.t < recs[mid]!.t).map((x) => x.r));
      const h2 = stats(kept.filter((x) => x.t >= recs[mid]!.t).map((x) => x.r));
      const both = Number.isFinite(h1.rPerT) && Number.isFinite(h2.rPerT) && h1.rPerT > base.rPerT && h2.rPerT > base.rPerT;
      curves.push({ field: name, dir, keepFrac: frac, kept: k, ...res.s, nullP95: res.nullP95, percentile: res.percentile, clears: res.clears, half1: h1, half2: h2, bothHalvesAboveBase: both });
      console.log(`      ${(frac * 100).toFixed(0).padStart(4)}% ${String(res.s.n).padStart(4)} ${f3(res.s.rPerT).padStart(8)} ${f3(res.s.pf).padStart(7)} ${(f2(res.s.wr) + "%").padStart(7)} ${(f2(res.s.net) + "R").padStart(8)} ${(f2(res.s.maxDD) + "R").padStart(7)}  ${f3(res.nullP95).padStart(9)} ${(f2(res.percentile) + "th").padStart(7)}  ${both ? "YES" : "no"}${res.clears ? "  CLEARS" : ""}`);
    }
    console.log("");
  }

  // ── 3. The best arms, ranked by how much they cut vs how much they gain ───
  const viable = curves.filter((c) => c.clears === true && c.bothHalvesAboveBase === true);
  console.log(`--- 3. ARMS THAT CLEAR THEIR NULL AND HOLD IN BOTH HALVES ---`);
  if (!viable.length) {
    console.log(`    none. ${curves.filter((c) => c.clears).length} arm(s) cleared the null but none of those also held in both halves.`);
  } else {
    for (const c of viable.sort((a, b) => (b as { rPerT: number }).rPerT - (a as { rPerT: number }).rPerT)) {
      const x = c as { field: string; keepFrac: number; n: number; rPerT: number; pf: number; percentile: number };
      console.log(`    ${x.field.padEnd(20)} keep ${(x.keepFrac * 100).toFixed(0)}%  n ${String(x.n).padStart(3)}  R/t ${f3(x.rPerT)}  PF ${f3(x.pf)}  ${f2(x.percentile)}th pctile`);
    }
  }

  // ── 4. Power ──────────────────────────────────────────────────────────────
  const k = survivors.length;
  const perDay = recs.length / days;
  console.log(`\n--- 4. POWER ---`);
  console.log(`    ${recs.length} usable trades over ${days.toFixed(1)}d = ${perDay.toFixed(1)}/day`);
  console.log(`    ${k} field(s) cleared the bar -> ${k ? (recs.length / k).toFixed(1) : "-"} obs/field`);
  console.log(`    a 20% arm keeps ${Math.floor(recs.length * 0.2)} trades. Its own null is ${NULL_ARMS} subsets of that size,`);
  console.log(`    which is the honest comparison, but ${Math.floor(recs.length * 0.2)} rows cannot support a multi-field filter.`);
  console.log(`    ~250 rows is the floor for a stable quintile; this book has ${recs.length} and adds ~${perDay.toFixed(0)}/day.`);

  writeFileSync(OUT_PATH, JSON.stringify({
    generatedAt: new Date().toISOString(),
    source: "data/lab/mining/paper-trades.jsonl (convex data paperTrades)",
    book: { n: recs.length, days: Number(days.toFixed(1)), base },
    method: {
      causalOnly: FEATURES,
      blocked: "mfeR, maeR, mfeCaptureRatio, timeToMfe, timeToMae, trailPeakR, barsHeld, durationBucket, exitPrice, exitTime, reason, realizedR, pnlPercent, pnlUsd, volAtExit, volDelta, churn*AtExit, btcMoveDuringTrade, ethMoveDuringTrade, entrySlippageBps, shadowR, trail* — all post-hoc, guarded at import by assertCausalFeatureList().",
      screening: `Train half only, |Fisher z| > sqrt(2*ln k) = ${barZ.toFixed(2)} over k=${FEATURES.length}. Feature selection is a fitted step, so screening the whole book leaks the test half into the feature set.`,
      null: `Every arm is priced against ${NULL_ARMS} random subsets of the SAME size from the SAME book, because a filter that trades less flatters itself mechanically.`,
      bar: "An arm must clear its own null's p95 AND beat the whole-book R/t in BOTH chronological halves.",
    },
    screen: { barZ: Number(barZ.toFixed(2)), k: FEATURES.length, all: screened, survivors },
    curves, viableArms: viable,
    power: { n: recs.length, days: Number(days.toFixed(1)), perDay: Number(perDay.toFixed(1)), fieldsCleared: k, obsPerField: k ? Number((recs.length / k).toFixed(1)) : null },
  }, null, 2));
  console.log(`\nwrote ${OUT_PATH} . ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}

main();
