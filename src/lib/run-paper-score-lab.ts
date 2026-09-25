#!/usr/bin/env bun
/**
 * PAPER-BOOK TRADE SCORE . WHAT CAN ACTUALLY BE LEARNED FROM 138 CLOSED TRADES
 * (`bun run lab:paperscore`)
 *
 * THE DATA. data/shadow/trades.json — 160 paper trades the bot really took
 * (121 layer2 + 39 proxy), 138 closed, 4.6 days, 2026-09-13 -> 09-18. Every
 * field the request named is present: HTF EMA levels, the score, distance to
 * swing S/R, MFE/MAE/capture ratio, BTC state at entry and BTC move during the
 * trade.
 *
 * WHAT THIS LAB ESTABLISHES.
 *   1. Which of those fields may predict an outcome, and which may only label
 *      one. The split is enforced in paper-feature-contract.ts, not by
 *      convention, and the MFE correlation is measured rather than asserted.
 *   2. A leakage demo: fit the same model WITH mfeR and read the resulting
 *      "A+ tier". That number is what "the maximum R it takes" buys you, and
 *      it is worth exactly nothing live.
 *   3. The honest read on the causal half: per-feature correlation with the
 *      realized outcome, on the real paper book.
 *   4. A power check. A tier can only be claimed if the sample can support it,
 *      and 138 trades over 4.6 days cannot. That is stated with numbers rather
 *      than left implicit, because the pull toward "it looked good on 138
 *      trades" is the exact failure mode this repo has already paid for once
 *      (arm-score-lab: in-sample PF 1.490, out-of-sample 1.321 vs a 1.326 that
 *      was BETTER).
 */

import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { chronologicalSplit, rollingWalkForwardSplits, type TradeRecord } from "./analytics/01-types-and-split";
import { applyStandardizer, computeStandardizer, predictProba, trainLogisticRegression } from "./analytics/02-standardize-and-scoring";
import {
  DERIVED_CAUSAL_FEATURES,
  POST_HOC_FIELDS,
  assertCausalFeatureList,
  paperCausalFeatures,
  type PaperTrade,
} from "./paper-feature-contract";

const IN_PATH = path.join(process.cwd(), "data", "shadow", "trades.json");
const OUT_PATH = path.join(process.cwd(), "data", "lab", "paper-score-lab.json");
const NULL_ARMS = 400;

type Stats = { n: number; wr: number; net: number; rPerT: number; pf: number };
const stats = (rows: readonly { r: number }[]): Stats => {
  const n = rows.length;
  if (!n) return { n: 0, wr: NaN, net: 0, rPerT: NaN, pf: NaN };
  let gp = 0, gl = 0, w = 0;
  for (const x of rows) { if (x.r > 0) { w++; gp += x.r; } else if (x.r < 0) gl -= x.r; }
  return { n, wr: (w / n) * 100, net: rows.reduce((s, x) => s + x.r, 0), rPerT: rows.reduce((s, x) => s + x.r, 0) / n, pf: gl > 0 ? gp / gl : NaN };
};

const corr = (a: readonly number[], b: readonly number[]): number => {
  const n = Math.min(a.length, b.length);
  if (n < 3) return NaN;
  const ma = a.reduce((s, x) => s + x, 0) / n, mb = b.reduce((s, x) => s + x, 0) / n;
  let sab = 0, saa = 0, sbb = 0;
  for (let i = 0; i < n; i++) { const x = a[i]! - ma, y = b[i]! - mb; sab += x * y; saa += x * x; sbb += y * y; }
  return saa && sbb ? sab / Math.sqrt(saa * sbb) : NaN;
};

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

function main(): void {
  const raw = JSON.parse(readFileSync(IN_PATH, "utf8")) as PaperTrade[];
  const closed = raw
    .filter((t) => t.status === "closed" && typeof t.realizedR === "number" && typeof t.entryTime === "number")
    .sort((a, b) => a.entryTime! - b.entryTime!);
  const spanDays = (closed[closed.length - 1]!.entryTime! - closed[0]!.entryTime!) / 86_400_000;

  console.log(`=== PAPER-BOOK TRADE SCORE . ${raw.length} recorded, ${closed.length} closed ===`);
  console.log(`span ${new Date(closed[0]!.entryTime!).toISOString().slice(0, 16)} -> ${new Date(closed[closed.length - 1]!.entryTime!).toISOString().slice(0, 16)} (${spanDays.toFixed(1)} days)`);
  const byBook = closed.reduce<Record<string, number>>((m, t) => ({ ...m, [t.book ?? "?"]: (m[t.book ?? "?"] ?? 0) + 1 }), {});
  console.log(`books ${JSON.stringify(byBook)}  types ${JSON.stringify(closed.reduce<Record<string, number>>((m, t) => ({ ...m, [t.type ?? "?"]: (m[t.type ?? "?"] ?? 0) + 1 }), {}))}`);
  const all = stats(closed.map((t) => ({ r: t.realizedR! })));
  console.log(`outcome mean R/t ${f3(all.rPerT)}  PF ${f3(all.pf)}  WR ${f2(all.wr)}%  net ${f2(all.net)}R\n`);

  // ── 1. Which fields may predict, and which may only label ──────────────────
  console.log("--- 1. FIELD CLASSIFICATION (r = correlation with realizedR) ---");
  const postHocCorr: Record<string, { r: number; n: number }> = {};
  for (const f of POST_HOC_FIELDS) {
    const pairs = closed.filter((t) => typeof (t as Record<string, unknown>)[f] === "number" && Number.isFinite((t as Record<string, unknown>)[f] as number));
    if (pairs.length < 10) continue;
    const r = corr(pairs.map((t) => (t as Record<string, number>)[f]!), pairs.map((t) => t.realizedR!));
    if (Number.isFinite(r)) postHocCorr[f] = { r: Number(r.toFixed(3)), n: pairs.length };
  }
  const ranked = Object.entries(postHocCorr).sort((a, b) => Math.abs(b[1].r) - Math.abs(a[1].r));
  console.log("POST-HOC (knowable only AFTER the close -- labels, never predictors):");
  for (const [f, v] of ranked.slice(0, 7)) console.log(`  ${f.padEnd(22)} r = ${f2(v.r).padStart(6)}  n=${v.n}`);

  const causalCorr: Record<string, { r: number; n: number }> = {};
  for (const f of DERIVED_CAUSAL_FEATURES) {
    const pairs = closed.filter((t) => {
      const cf = paperCausalFeatures(t);
      return cf && typeof cf[f] === "number" && Number.isFinite(cf[f]!);
    });
    if (pairs.length < 20) continue;
    const r = corr(pairs.map((t) => paperCausalFeatures(t)![f]!), pairs.map((t) => t.realizedR!));
    if (Number.isFinite(r)) causalCorr[f] = { r: Number(r.toFixed(3)), n: pairs.length };
  }
  const cRanked = Object.entries(causalCorr).sort((a, b) => Math.abs(b[1].r) - Math.abs(a[1].r));
  console.log("\nCAUSAL (knowable at the entry decision -- safe to predict from):");
  for (const [f, v] of cRanked) console.log(`  ${f.padEnd(22)} r = ${f2(v.r).padStart(6)}  n=${v.n}`);
  const bestCausal = cRanked[0];
  console.log(`\n  strongest causal feature: ${bestCausal![0]} at r = ${f2(bestCausal![1].r)}`);
  console.log(`  strongest post-hoc feature: ${ranked[0]![0]} at r = ${f2(ranked[0]![1].r)}  <-- not knowable at entry`);

  // ── 2. Leakage demo ────────────────────────────────────────────────────────
  const records: TradeRecord[] = [];
  for (const [i, t] of closed.entries()) {
    const cf = paperCausalFeatures(t);
    if (!cf) continue;
    records.push({ id: String(i), timestamp: t.entryTime!, features: cf, forwardR: t.realizedR! });
  }
  const usable = DERIVED_CAUSAL_FEATURES.filter((f) => records.every((r) => typeof r.features[f] === "number" && Number.isFinite(r.features[f]!)));
  assertCausalFeatureList(usable);

  const gradeTopQuintile = (recs: TradeRecord[], names: readonly string[], seed: number) => {
    if (recs.length < 30) return null;
    const std = computeStandardizer(recs, [...names]);
    const model = trainLogisticRegression(
      recs.map((r) => applyStandardizer(r, std)), recs.map((r) => (r.forwardR > 0 ? 1 : 0)),
      [...names], { epochs: 300, learningRate: 0.1, l2: 0.1 },
    );
    const scored = recs.map((r) => ({ r: r.forwardR, p: predictProba(model, applyStandardizer(r, std)) })).sort((a, b) => b.p - a.p);
    const k = Math.floor(scored.length / 5);
    const top = stats(scored.slice(0, k));
    const arms: number[] = [];
    for (let a = 0; a < NULL_ARMS; a++) {
      const rnd = mulberry32(seed + a * 7919);
      arms.push(stats(Array.from({ length: k }, () => scored[Math.floor(rnd() * scored.length)]!)).rPerT);
    }
    arms.sort((a, b) => a - b);
    const q = (p: number) => arms[Math.min(arms.length - 1, Math.floor(p * arms.length))]!;
    return { top, all: stats(scored), nullP50: q(0.5), nullP95: q(0.95), percentile: (arms.filter((x) => x <= top.rPerT).length / arms.length) * 100, nFeatures: names.length };
  };

  console.log("\n--- 2. LEAKAGE DEMO: the same fit, with and without mfeR ---");
  const leakNames = [...usable, "mfeR"];
  const causalFit = gradeTopQuintile(records, usable, 0x1234);
  const leakyRecs: TradeRecord[] = records.map((r, i) => ({ ...r, features: { ...r.features, mfeR: closed[i]!.mfeR! } }));
  const leakyFit = gradeTopQuintile(leakyRecs.filter((r) => Number.isFinite(r.features.mfeR!)), leakNames, 0x1234);
  if (causalFit) {
    console.log(`CAUSAL ONLY (${causalFit.nFeatures} features, n=${causalFit.all.n})`);
    console.log(`  A+ quintile R/t ${f3(causalFit.top.rPerT)}  PF ${f3(causalFit.top.pf)}  net ${f2(causalFit.top.net)}R`);
    console.log(`  all trades   R/t ${f3(causalFit.all.rPerT)}  PF ${f3(causalFit.all.pf)}  net ${f2(causalFit.all.net)}R`);
    console.log(`  vs its own null: p50 ${f3(causalFit.nullP50)}  p95 ${f3(causalFit.nullP95)}  -> ${f2(causalFit.percentile)}th pctile`);
  }
  if (leakyFit) {
    console.log(`\nWITH mfeR ADDED (${leakyFit.nFeatures} features, n=${leakyFit.all.n})  <-- ILLEGAL`);
    console.log(`  A+ quintile R/t ${f3(leakyFit.top.rPerT)}  PF ${f3(leakyFit.top.pf)}  net ${f2(leakyFit.top.net)}R`);
    console.log(`  vs its own null: p50 ${f3(leakyFit.nullP50)}  p95 ${f3(leakyFit.nullP95)}  -> ${f2(leakyFit.percentile)}th pctile`);
    console.log(`  This is what "use the maximum R it takes" buys you: an unusable number.`);
  }

  // ── 3. Walk-forward on the real paper book ──────────────────────────────────
  console.log("\n--- 3. WALK-FORWARD on the paper book ---");
  const wf: Array<Record<string, unknown>> = [];
  let beats = 0, folds = 0;
  for (const [fi, fold] of rollingWalkForwardSplits(records, 5, 0.7).entries()) {
    const res = gradeTopQuintile(fold.train, usable, 0x9000 + fi * 331);
    if (!res) continue;
    folds++;
    if (res.percentile > 95) beats++;
    wf.push({ fold: fi + 1, trainN: fold.train.length, testAllR: fold.test.reduce((s, r) => s + r.forwardR, 0) / fold.test.length, ...res });
    console.log(`  fold ${fi + 1}: train ${fold.train.length}t  A+ R/t ${f3(res.top.rPerT)}  null p50 ${f3(res.nullP50)} p95 ${f3(res.nullP95)}  -> ${f2(res.percentile)}th pctile`);
  }
  console.log(`  A+ beat its own null p95 in ${beats}/${folds} folds`);

  // ── 4. Power check ─────────────────────────────────────────────────────────
  const feats = usable.length;
  const obsPerParam = records.length / Math.max(1, feats);
  const minForQuintile = 250;
  const ruleOfThumb = feats * 30;
  console.log(`\n--- 4. POWER CHECK ---`);
  console.log(`  closed trades                ${records.length}`);
  console.log(`  usable causal features       ${feats}`);
  console.log(`  observations per feature     ${f2(obsPerParam)}`);
  console.log(`  days of history              ${f2(spanDays)}`);
  console.log(`  rows needed for a 5-way tier (>=50/tier)   ${minForQuintile}  -> ${f2(Math.max(0, (minForQuintile - records.length) / (records.length / spanDays)))} more days at this rate`);
  console.log(`  rows for a comfortable 30 obs/feature        ${ruleOfThumb}  -> ${f2(Math.max(0, (ruleOfThumb - records.length) / (records.length / spanDays)))} more days at this rate`);

  const out = {
    generatedAt: new Date().toISOString(),
    source: "data/shadow/trades.json (paper bot, real trades)",
    population: {
      recorded: raw.length, closed: closed.length, books: byBook,
      from: new Date(closed[0]!.entryTime!).toISOString(), to: new Date(closed[closed.length - 1]!.entryTime!).toISOString(),
      days: Number(spanDays.toFixed(2)), meanR: Number(all.rPerT.toFixed(4)), pf: Number(all.pf.toFixed(3)), winRate: Number(all.wr.toFixed(2)),
    },
    fieldClassification: {
      rule: "A feature may predict an outcome only if it was knowable when the entry was taken.",
      postHoc: ranked.map(([f, v]) => ({ field: f, corrWithRealizedR: v.r, n: v.n, use: "label / diagnosis only" })),
      causal: cRanked.map(([f, v]) => ({ field: f, corrWithRealizedR: v.r, n: v.n, use: "predictor" })),
      strongestCausal: { field: bestCausal![0], corr: bestCausal![1].r },
      strongestPostHoc: { field: ranked[0]![0], corr: ranked[0]![1].r, note: "not knowable at entry -- this is the leakage hazard" },
    },
    leakageDemo: { causalOnly: causalFit, withMfe: leakyFit ? { ...leakyFit, legal: false } : null },
    walkForward: { folds: wf, beats, foldsRun: folds },
    power: {
      closedTrades: records.length, features: feats, observationsPerFeature: Number(obsPerParam.toFixed(1)),
      daysOfHistory: Number(spanDays.toFixed(2)),
      rowsForReliableQuintile: minForQuintile, rowsForComfortable: ruleOfThumb,
      daysToQuintile: Number(Math.max(0, (minForQuintile - records.length) / (records.length / spanDays)).toFixed(0)),
      daysToComfortable: Number(Math.max(0, (ruleOfThumb - records.length) / (records.length / spanDays)).toFixed(0)),
      verdict: `n=${records.length} across ${spanDays.toFixed(1)} days cannot validate a tiered score. Any A+ result from this file is an in-sample artifact.`,
    },
  };
  writeFileSync(OUT_PATH, JSON.stringify(out, null, 2));
  console.log(`\n  ${out.power.verdict}`);
  console.log(`\nwrote ${OUT_PATH}`);
}

main();
