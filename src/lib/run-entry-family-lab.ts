#!/usr/bin/env bun
/**
 * ENTRY FAMILY LAB — candidate 1 (book-state rules) + candidate 2 (contested-setup
 * veto) tested TOGETHER as one family, on the recorded book. (2026-09-23)
 *
 *   bun convex data paperTrades --limit 3000 --format jsonLines \
 *     | bun run src/lib/run-entry-family-lab.ts --book=paper
 *
 * WHY A FAMILY AND NOT TWO EXPERIMENTS. The advisor latch and the concurrency
 * cap both exist to stop the book from opening new risk while a same-side stop
 * cluster is firing; tested separately each would claim the other's wins. They
 * ship together or not at all, so they are measured together.
 *
 * PRE-REGISTERED (named before the run; see ENTRY_FAMILY_JOURNAL.md):
 *   PRIMARY FAMILY = three rules applied at entry time, in this order:
 *     1. CONTESTED-SETUP VETO — block when the decision's own two-sided margin
 *        |own − opp| falls in the bottom QUINTILE of the book's margin
 *        distribution. (The 2026-09-22 two-sided lab found the ambiguous fifth
 *        at −0.062 R/t, 33% WR against +0.935 R/t, 68% for the decisive fifth,
 *        with opposing-score t = −2.89.)
 *     2. CONCURRENCY CAP — never hold more than 8 positions at once. Verified
 *        2026-09-23 against the live deployment: the PAPER book has no
 *        open-position cap at all (recorded peak 25, median 13), so this is a
 *        genuinely new rule there; the LIVE book already runs
 *        maxOpenPositions = 7 (liveAccount doc) and its recorded peak IS 7, so
 *        on live the cap is already shipped and already binding — which is why
 *        the cap arms are a no-op in the --book=live run.
 *     3. CLUSTER PAUSE — after ≥ 3 same-side losing closes inside 60 minutes,
 *        block that side for 120 minutes. (Motivated by the live max drawdown:
 *        16 positions stopped out 15:17–18:12Z on 2026-09-21 while 18 new
 *        entries opened during the window, 5 of them at 15:18Z.)
 *   EXPLORATORY grid around each rule (plateau inspection only, never a
 *   promotion basis): margin cuts 10/15/25%, margin ≤ 0/5/10, caps 6/10/12,
 *   pause thresholds 2/60, 3/120, 4/120 min.
 *
 *   DD POLICY (operator, 2026-09-23): a rule may spend up to 25% of net R to
 *   remove at least 30% of max drawdown. Both conditions, not either:
 *       retained R ≥ 75% AND maxDD cut ≥ 30%
 *
 * WHAT THIS IS, AND IS NOT. It is a REPLAY over the recorded signal stream,
 * walked in entry-time order: a blocked entry contributes no state, so its slot
 * is free for the next signal in the stream. It is therefore not a subtraction
 * of the blocked trades (kept% at cap 8 is 57%, not 100% — the slots genuinely
 * run out). Each taken trade keeps its recorded R and risk, so selection is
 * isolated from compounding and from sizing.
 *
 * What is still NOT priced: (a) signals the live cap-25 book itself never
 * recorded — the cap bound at least once (peak 25), so the stream is slightly
 * thin against a tighter cap; (b) capital that idles when no signal is live;
 * (c) that a real trader ranks simultaneous signals instead of taking them
 * first-come-first-served. Bias direction is unknown; the L1 replay is the
 * confirmation step.
 *
 * THE CONTROL THAT DECIDES IT. Shrinking a book shrinks its drawdown. Any rule
 * that blocks a share of trades must beat a RANDOM block of the same size, or
 * its "DD cut" is dilution rather than mechanism. Every arm is therefore
 * reported against a volume-matched random control (400 deterministic draws
 * keeping the same n), and the verdict requires the arm's DD cut to exceed the
 * control's 90th percentile. A second, stricter read sits beside it: netR/DD —
 * if a rule cuts net R and maxDD in the same proportion, risk-adjusted return
 * is flat and the rule bought nothing.
 *
 * Also: the ambiguity feature was FOUND on this same population (the 166-trade
 * audit that preceded the two-sided lab), so candidate 2 is in-sample by
 * construction on the paper book. The `--book=live` run is the only independent
 * slice that exists (86 trades, disjoint period), and it is reported as a
 * replication, not a validation.
 *
 * Usage:
 *   bun convex data paperTrades --limit 3000 --format jsonLines | bun run src/lib/run-entry-family-lab.ts --book=paper
 *   bun convex data liveTrades  --limit 1000 --format jsonLines | bun run src/lib/run-entry-family-lab.ts --book=live
 */

import * as fs from "node:fs";

const argBook = (process.argv.find((a) => a.startsWith("--book=")) ?? "--book=paper").split("=")[1];
const BOOK_TAG = argBook === "live" ? "live" : "layer2";
const BOOK_LABEL = argBook === "live" ? "LIVE" : "PAPER";

// ── Pre-registered rules ─────────────────────────────────────────────────────
const AMBIG_QUANTILE = 0.20;      // contest veto: bottom quintile of |own − opp|
const CONCURRENCY_CAP = 8;         // max simultaneous open positions
const CLUSTER_STOPS = 3;           // same-side losing closes inside...
const CLUSTER_WINDOW_MIN = 60;     // ...this window trigger the pause
const CLUSTER_FREEZE_MIN = 120;    // pause length for that side
const DD_POLICY_RETAINED = 0.75;   // may spend up to 25% of net R
const DD_POLICY_CUT = 0.30;        // to remove at least 30% of max drawdown

const MIN = 60_000;

// ── Row model ────────────────────────────────────────────────────────────────
interface Row {
  coin: string;
  side: "LONG" | "SHORT";
  entryTime: number;
  exitTime: number;
  r: number;
  own: number | null;   // side-matched score at decision time (null if not recorded)
  opp: number | null;   // opposing-side score at decision time
  /** |own − opp|, or null when the book never recorded the two scores.
   *  CRITICAL: liveTrades has no longScore/shortScore columns at all, so the
   *  contest veto is untestable there — it must skip, never silently pass. */
  margin: number | null;
}

function readStdin(): string {
  try {
    return fs.readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

function parseRows(raw: string): { rows: Row[]; skipped: number } {
  const rows: Row[] = [];
  let skipped = 0;
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let t: any;
    try {
      t = JSON.parse(line);
    } catch {
      continue;
    }
    // liveTrades carries no `book` column, so only filter when the column exists.
    if (t.book !== undefined && t.book !== BOOK_TAG) continue;
    if (t.status !== "closed") continue;
    const side = t.type ?? t.side;
    if (side !== "LONG" && side !== "SHORT") { skipped++; continue; }
    if (typeof t.entryTime !== "number" || typeof t.exitTime !== "number") { skipped++; continue; }
    let r = t.realizedR;
    if (typeof r !== "number" || !Number.isFinite(r)) {
      const risk = t.riskUsd ?? (typeof t.sizeUsd === "number" && typeof t.stopLossPct === "number"
        ? (t.sizeUsd * t.stopLossPct) / 100 : undefined);
      if (typeof t.pnlUsd === "number" && typeof risk === "number" && risk > 0) r = t.pnlUsd / risk;
      else { skipped++; continue; }
    }
    const hasScores = typeof t.longScore === "number" && typeof t.shortScore === "number";
    const own = hasScores ? (side === "LONG" ? t.longScore : t.shortScore) : null;
    const opp = hasScores ? (side === "LONG" ? t.shortScore : t.longScore) : null;
    rows.push({
      coin: t.coin, side, entryTime: t.entryTime, exitTime: t.exitTime,
      r, own, opp, margin: own !== null && opp !== null ? Math.abs(own - opp) : null,
    });
  }
  rows.sort((a, b) => a.entryTime - b.entryTime);
  return { rows, skipped };
}

// ── Metrics ──────────────────────────────────────────────────────────────────
interface Stats {
  n: number; wr: number; net: number; avgR: number; pf: number;
  maxDDr: number; netPerDDr: number; maxConcurrent: number; medConcurrent: number;
}

function stats(rows: Row[]): Stats {
  const n = rows.length;
  if (!n) return { n: 0, wr: NaN, net: 0, avgR: NaN, pf: NaN, maxDDr: 0, netPerDDr: NaN, maxConcurrent: 0, medConcurrent: NaN };
  const chrono = [...rows].sort((a, b) => a.exitTime - b.exitTime);
  let cum = 0, peak = 0, maxDDr = 0;
  for (const t of chrono) {
    cum += t.r;
    if (cum > peak) peak = cum;
    if (peak - cum > maxDDr) maxDDr = peak - cum;
  }
  const wins = rows.filter((t) => t.r > 0);
  const gp = wins.reduce((a, t) => a + t.r, 0);
  const gl = Math.abs(rows.filter((t) => t.r <= 0).reduce((a, t) => a + t.r, 0));
  const openAt = (ms: number) => rows.filter((t) => t.entryTime <= ms && t.exitTime > ms).length;
  const samples = rows.map((t) => openAt(t.entryTime)).sort((a, b) => a - b);
  return {
    n,
    wr: (100 * wins.length) / n,
    net: cum,
    avgR: cum / n,
    pf: gl > 0 ? gp / gl : gp > 0 ? Infinity : NaN,
    maxDDr,
    netPerDDr: maxDDr > 0 ? cum / maxDDr : NaN,
    maxConcurrent: Math.max(0, ...rows.map((t) => openAt(t.entryTime))),
    medConcurrent: samples.length ? samples[Math.floor(samples.length / 2)] : NaN,
  };
}

const f2 = (x: number) => (Number.isFinite(x) ? x.toFixed(2) : "—");
const f3 = (x: number) => (Number.isFinite(x) ? x.toFixed(3) : "—");
const f1 = (x: number) => (Number.isFinite(x) ? x.toFixed(1) : "—");
const pct = (x: number) => (Number.isFinite(x) ? `${x.toFixed(1)}%` : "—");
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

// ── Volume-matched random control ────────────────────────────────────────────
// Deterministic PRNG so the control is reproducible run to run.
function mulberry32(seed: number): () => number {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Net / maxDD / WR only — no concurrency scan, so the control loop stays cheap. */
function quick(rows: Row[]): { n: number; net: number; maxDDr: number; netPerDDr: number; wr: number } {
  const n = rows.length;
  const chrono = [...rows].sort((a, b) => a.exitTime - b.exitTime);
  let cum = 0, peak = 0, maxDDr = 0;
  for (const t of chrono) {
    cum += t.r;
    if (cum > peak) peak = cum;
    if (peak - cum > maxDDr) maxDDr = peak - cum;
  }
  return {
    n, net: cum, maxDDr,
    netPerDDr: maxDDr > 0 ? cum / maxDDr : NaN,
    wr: n ? (100 * rows.filter((t) => t.r > 0).length) / n : NaN,
  };
}

interface Control {
  ddCutMed: number; ddCutP90: number; ddCutP05: number;
  netPerDDrMed: number; netPerDDrP90: number;
  retainedMed: number;
}

const CONTROL_TRIALS = 400;

// ── DD distribution · circular block bootstrap ──────────────────────────────
// maxDD on a 10-day book is ONE episode (2026-09-21). Removing that episode
// drops DD to whatever episode survives it — which is why every pause-bearing
// family arm prints the identical 7.18R. So "DD cut ≥ 30%" read off the realised
// curve is a 1-sample test. Resampling the closed-trade sequence in blocks (to
// keep the clustering) gives the distribution the policy should be reading.
function ddDistribution(rows: Row[], draws = 2000, block = 8, seed = 11): { med: number; p90: number; p99: number; mean: number } {
  const n = rows.length;
  const seq = [...rows].sort((a, b) => a.exitTime - b.exitTime).map((t) => t.r);
  const rnd = mulberry32(seed);
  const nb = Math.ceil(n / block);
  const out: number[] = [];
  for (let d = 0; d < draws; d++) {
    let cum = 0, peak = 0, dd = 0, taken = 0;
    for (let b = 0; b < nb && taken < n; b++) {
      const s = Math.floor(rnd() * n);
      for (let k = 0; k < block && taken < n; k++, taken++) {
        cum += seq[(s + k) % n];
        if (cum > peak) peak = cum;
        if (peak - cum > dd) dd = peak - cum;
      }
    }
    out.push(dd);
  }
  const sorted = [...out].sort((a, b) => a - b);
  const q = (p: number) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(sorted.length * p)))];
  return { med: q(0.5), p90: q(0.9), p99: q(0.99), mean: out.reduce((a, b) => a + b, 0) / out.length };
}

/** P(arm's resampled DD ≤ 70% of the anchor's own resampled DD) — paired draws. */
function pairedDdCutP(anchorRows: Row[], armRows: Row[], draws = 400): number {
  const aRnd = mulberry32(23), bRnd = mulberry32(29);
  const aSeq = [...anchorRows].sort((x, y) => x.exitTime - y.exitTime).map((t) => t.r);
  const bSeq = [...armRows].sort((x, y) => x.exitTime - y.exitTime).map((t) => t.r);
  const sample = (seq: number[], rnd: () => number) => {
    const n = seq.length, nb = Math.ceil(n / 8);
    let cum = 0, peak = 0, dd = 0, tk = 0;
    for (let b = 0; b < nb && tk < n; b++) {
      const s = Math.floor(rnd() * n);
      for (let k = 0; k < 8 && tk < n; k++, tk++) {
        cum += seq[(s + k) % n];
        if (cum > peak) peak = cum;
        if (peak - cum > dd) dd = peak - cum;
      }
    }
    return dd;
  };
  let hits = 0;
  for (let i = 0; i < draws; i++) if (sample(bSeq, bRnd) <= 0.7 * sample(aSeq, aRnd)) hits++;
  return hits / draws;
}

function randomControl(rows: Row[], keepN: number, anchor: Stats, seed = 7): Control {
  const rnd = mulberry32(seed);
  const ddCuts: number[] = [], ratios: number[] = [], retained: number[] = [];
  const base = rows.map((_, j) => j);
  for (let i = 0; i < CONTROL_TRIALS; i++) {
    const idx = [...base];
    for (let j = idx.length - 1; j > 0; j--) {
      const k = Math.floor(rnd() * (j + 1));
      const tmp = idx[j]; idx[j] = idx[k]; idx[k] = tmp;
    }
    const s = quick(idx.slice(0, keepN).map((j) => rows[j]));
    ddCuts.push(1 - s.maxDDr / anchor.maxDDr);
    ratios.push(s.netPerDDr);
    retained.push(s.net / anchor.net);
  }
  const qs = (a: number[], p: number) => {
    const s = [...a].sort((x, y) => x - y);
    return s[Math.min(s.length - 1, Math.max(0, Math.floor(s.length * p)))];
  };
  return {
    ddCutMed: qs(ddCuts, 0.5), ddCutP05: qs(ddCuts, 0.05), ddCutP90: qs(ddCuts, 0.9),
    netPerDDrMed: qs(ratios, 0.5), netPerDDrP90: qs(ratios, 0.9),
    retainedMed: qs(retained, 0.5),
  };
}

// ── The rules ────────────────────────────────────────────────────────────────
//
// A rule is a predicate over (candidate, book state at that moment). State is
// rebuilt from the trades the walk has ALREADY TAKEN, so a blocked entry never
// contributes to the state a later decision sees — the same causality the live
// engine has.

interface Taken { entryTime: number; exitTime: number; side: "LONG" | "SHORT"; r: number }

function openCount(taken: Taken[], ms: number): number {
  return taken.filter((t) => t.entryTime <= ms && t.exitTime > ms).length;
}

/** Most recent cluster trigger for a side, given the taken book. */
function clusterFreezeUntil(taken: Taken[], side: "LONG" | "SHORT", ms: number): number {
  const losses = taken
    .filter((t) => t.side === side && t.r <= 0 && t.exitTime <= ms)
    .sort((a, b) => a.exitTime - b.exitTime);
  let freezeUntil = -Infinity;
  for (let i = 0; i + CLUSTER_STOPS - 1 < losses.length; i++) {
    const first = losses[i];
    const kth = losses[i + CLUSTER_STOPS - 1];
    if (kth.exitTime - first.exitTime <= CLUSTER_WINDOW_MIN * MIN) {
      freezeUntil = Math.max(freezeUntil, kth.exitTime + CLUSTER_FREEZE_MIN * MIN);
    }
  }
  return freezeUntil;
}

type Rule = {
  label: string;
  /** margin cut (absolute) — keep only candidates with margin > cut */
  marginCut?: number;
  /** or a quantile of the anchor margin distribution */
  marginQuantile?: number;
  cap?: number;
  cluster?: { stops: number; windowMin: number; freezeMin: number };
};

function runRules(rows: Row[], rule: Rule): { taken: Row[]; blockedBy: { margin: number; cap: number; cluster: number } } {
  const anchor = rows;
  let marginCut = rule.marginCut ?? -Infinity;
  const contestOn = rule.marginQuantile !== undefined || rule.marginCut !== undefined;
  if (rule.marginQuantile !== undefined && anchor.length) {
    const sorted = anchor.map((t) => t.margin).filter((m): m is number => m !== null).sort((a, b) => a - b);
    marginCut = sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * rule.marginQuantile))] : -Infinity;
  }
  const taken: Row[] = [];
  const takenState: Taken[] = [];
  const blockedBy = { margin: 0, cap: 0, cluster: 0 };
  for (const c of rows) {
    // A candidate with no recorded scores cannot be contested — it passes through.
    if (contestOn && c.margin !== null && c.margin <= marginCut) { blockedBy.margin++; continue; }
    if (rule.cap !== undefined && openCount(takenState, c.entryTime) >= rule.cap) { blockedBy.cap++; continue; }
    if (rule.cluster) {
      const losses = takenState
        .filter((t) => t.side === c.side && t.r <= 0 && t.exitTime <= c.entryTime)
        .sort((a, b) => a.exitTime - b.exitTime);
      let frozen = false;
      for (let i = 0; i + rule.cluster.stops - 1 < losses.length; i++) {
        const first = losses[i];
        const kth = losses[i + rule.cluster.stops - 1];
        if (kth.exitTime - first.exitTime <= rule.cluster.windowMin * MIN) {
          if (c.entryTime < kth.exitTime + rule.cluster.freezeMin * MIN) { frozen = true; break; }
        }
      }
      if (frozen) { blockedBy.cluster++; continue; }
    }
    taken.push(c);
    takenState.push({ entryTime: c.entryTime, exitTime: c.exitTime, side: c.side, r: c.r });
  }
  return { taken, blockedBy };
}

const CLUSTER_RULE = { stops: CLUSTER_STOPS, windowMin: CLUSTER_WINDOW_MIN, freezeMin: CLUSTER_FREEZE_MIN };

/**
 * Arms are built per book. The contest term needs the two-sided scores, which
 * only the paper book recorded — on the live book the family degrades to the
 * book-state rules, and that is stated in the label rather than hidden.
 * Family grid is plateau inspection around the pre-registered point, never a
 * promotion basis: the cap is the only lever that touches maxDD, the contest
 * veto the only lever that improves avgR.
 */
function buildArms(scored: boolean): { arms: Rule[]; primary: Rule } {
  const arms: Rule[] = [];
  const contest = scored ? { marginQuantile: AMBIG_QUANTILE } : {};
  if (scored) {
    arms.push(
      { label: `contest only · bottom ${AMBIG_QUANTILE * 100}% margin`, ...contest },
      { label: `contest only · margin ≤ 0`, marginCut: 0 },
      { label: `contest only · margin ≤ 5`, marginCut: 5 },
      { label: `contest only · margin ≤ 10`, marginCut: 10 },
      { label: `contest only · bottom 10% margin`, marginQuantile: 0.10 },
      { label: `contest only · bottom 15% margin`, marginQuantile: 0.15 },
      { label: `contest only · bottom 25% margin`, marginQuantile: 0.25 },
    );
  }
  arms.push(
    { label: `book only · cap ${CONCURRENCY_CAP}`, cap: CONCURRENCY_CAP },
    { label: `book only · cap 6`, cap: 6 },
    { label: `book only · cap 10`, cap: 10 },
    { label: `book only · cap 12`, cap: 12 },
    { label: `book only · pause ${CLUSTER_STOPS}/${CLUSTER_WINDOW_MIN}m→${CLUSTER_FREEZE_MIN}m`, cluster: CLUSTER_RULE },
    { label: `book only · pause 2/60m→60m`, cluster: { stops: 2, windowMin: 60, freezeMin: 60 } },
    { label: `book only · pause 4/120m→120m`, cluster: { stops: 4, windowMin: 120, freezeMin: 120 } },
  );
  const familyLabel = (cap?: number, pause = true) =>
    `family · ${scored ? `contest q${AMBIG_QUANTILE * 100} + ` : ""}${cap !== undefined ? `cap ${cap}` : "pause only"}${pause && cap !== undefined ? " + pause" : ""}`;
  const primary: Rule = {
    label: `FAMILY · ${scored ? `contest q${AMBIG_QUANTILE * 100} + ` : ""}cap ${CONCURRENCY_CAP} + pause ${CLUSTER_STOPS}/${CLUSTER_WINDOW_MIN}m→${CLUSTER_FREEZE_MIN}m`,
    ...contest,
    cap: CONCURRENCY_CAP,
    cluster: CLUSTER_RULE,
  };
  arms.push(primary);
  for (const cap of [10, 12, 15, 20]) {
    if (scored) arms.push({ label: familyLabel(cap, false), ...contest, cap });
    arms.push({ label: familyLabel(cap), ...contest, cap, cluster: CLUSTER_RULE });
  }
  if (scored) arms.push({ label: familyLabel(undefined), ...contest, cluster: CLUSTER_RULE });
  return { arms, primary };
}

// ── Main ─────────────────────────────────────────────────────────────────────
function main(): void {
  const raw = readStdin();
  const { rows, skipped } = parseRows(raw);
  // The contest veto exists only where the two-sided scores were recorded.
  const scoredCount = rows.filter((t) => t.margin !== null).length;
  const scored = rows.length > 0 && scoredCount >= rows.length * 0.8;
  const { arms, primary } = buildArms(scored);
  console.log(`══════ ENTRY FAMILY LAB · ${BOOK_LABEL} book · book="${BOOK_TAG}" ══════`);
  if (scored) {
    console.log(`PRIMARY (pre-registered): contest veto (bottom ${AMBIG_QUANTILE * 100}% margin) + concurrency cap ${CONCURRENCY_CAP}` + ` + cluster pause (${CLUSTER_STOPS} same-side losses / ${CLUSTER_WINDOW_MIN}m → freeze ${CLUSTER_FREEZE_MIN}m)`);
  } else {
    console.log(`PRIMARY: concurrency cap ${CONCURRENCY_CAP} + cluster pause (${CLUSTER_STOPS} same-side losses / ${CLUSTER_WINDOW_MIN}m → freeze ${CLUSTER_FREEZE_MIN}m)`);
    console.log(`  ⚠ CONTEST VETO UNAVAILABLE on this book: only ${scoredCount}/${rows.length} closed trades carry longScore/shortScore.`);
    console.log(`    The two-sided margin cannot be reconstructed from the trade log, so candidate 2 is SKIPPED here —`);
    console.log(`    not silently passed. This book therefore tests candidate 1 only.`);
  }
  console.log(`DD POLICY (operator): spend ≤ ${(1 - DD_POLICY_RETAINED) * 100}% of net R to remove ≥ ${DD_POLICY_CUT * 100}% of max drawdown — both conditions.`);
  console.log(`Replay semantics: entry-time order; a blocked entry frees its slot for the next signal in the stream (not a subtraction).`);
  console.log(`Control: every arm is compared against ${CONTROL_TRIALS} volume-matched RANDOM blocks of the same size (deterministic seed 7).\n`);
  if (!rows.length) {
    console.log(`no rows for book="${BOOK_TAG}" on stdin (skipped ${skipped}). Did you pipe the right table?`);
    return;
  }

  const anchor = stats(rows);
  const margins = rows.map((t) => t.margin).filter((m): m is number => m !== null).sort((a, b) => a - b);
  const q = (p: number) => (margins.length ? margins[Math.min(margins.length - 1, Math.floor(margins.length * p))] : NaN);
  const span = `${day(rows[0].entryTime)} → ${day(rows[rows.length - 1].entryTime)}`;
  const sides = { LONG: rows.filter((t) => t.side === "LONG").length, SHORT: rows.filter((t) => t.side === "SHORT").length };

  console.log("── ANCHOR ──");
  console.log(`  ${anchor.n} closed trades · ${span} · LONG ${sides.LONG} / SHORT ${sides.SHORT} · skipped ${skipped}`);
  console.log(margins.length
    ? `  margin |own−opp|: min ${f1(margins[0])} · p10 ${f1(q(0.10))} · p20 ${f1(q(0.20))} · median ${f1(q(0.5))}  (n=${margins.length} with scores)`
    : `  margin |own−opp|: UNAVAILABLE — no longScore/shortScore on this table`);
  console.log(`  net ${f2(anchor.net)}R · avgR ${f3(anchor.avgR)} · WR ${pct(anchor.wr)} · PF ${f2(anchor.pf)} · maxDD ${f2(anchor.maxDDr)}R · netR/DD ${f2(anchor.netPerDDr)}`);
  console.log(`  concurrency: median ${f1(anchor.medConcurrent)} · peak ${anchor.maxConcurrent} · (recorded book, all sides)\n`);

  // ── Ambiguity as a standalone read (does the split exist on THIS book?) ────
  console.log("── AMBIGUITY SPLIT · margin quintiles (the claim candidate 2 rests on) ──");
  if (!scored) {
    console.log("  SKIPPED — this book recorded no two-sided scores (see warning above). Candidate 2 is untestable here,");
    console.log("  and the paper book is the population it was discovered on, so on this evidence candidate 2 has NO");
    console.log("  out-of-sample slice anywhere in the repo.");
  } else {
  console.log("quintile        n     WR      net R   avgR     PF");
  {
    const sorted = [...rows].sort((a, b) => (a.margin ?? 0) - (b.margin ?? 0));
    const size = Math.max(1, Math.floor(sorted.length / 5));
    for (let i = 0; i < 5; i++) {
      const slice = sorted.slice(i * size, i === 4 ? sorted.length : (i + 1) * size);
      const s = stats(slice);
      const lo = f1(slice[0].margin ?? NaN), hi = f1(slice[slice.length - 1].margin ?? NaN);
      console.log(`Q${i + 1} (${lo}–${hi})`.padEnd(15) + ` ${String(s.n).padStart(4)} ${pct(s.wr).padStart(7)} ${f2(s.net).padStart(8)} ${f3(s.avgR).padStart(7)} ${f2(s.pf).padStart(6)}`);
    }
  }
  }
  console.log("");

  // ── Arms ──────────────────────────────────────────────────────────────────
  console.log("── ARMS · selection on the recorded book ──");
  console.log("arm                                          n    kept%   WR      net R   avgR    PF   maxDD(R)  netR/DD");
  interface Res {
    rule: Rule; rows: Row[]; s: Stats; ctrl: Control;
    dd: { med: number; p90: number; p99: number; mean: number }; pHit30: number;
    blockedBy: { margin: number; cap: number; cluster: number };
  }
  const anchorDD = ddDistribution(rows);
  const results: Res[] = [];
  for (const rule of arms) {
    const { taken, blockedBy } = runRules(rows, rule);
    const s = stats(taken);
    const ctrl = randomControl(rows, s.n, anchor);
    const dd = s.n === anchor.n ? anchorDD : ddDistribution(taken);
    const pHit30 = s.n === anchor.n ? 0 : pairedDdCutP(rows, taken);
    results.push({ rule, rows: taken, s, ctrl, dd, pHit30, blockedBy });
    console.log(
      `${rule.label.padEnd(44)} ${String(s.n).padStart(4)} ${pct((100 * s.n) / anchor.n).padStart(7)} ${pct(s.wr).padStart(7)} ${f2(s.net).padStart(8)} ${f3(s.avgR).padStart(7)} ${f2(s.pf).padStart(5)} ${f2(s.maxDDr).padStart(9)} ${f2(s.netPerDDr).padStart(8)}`,
    );
  }

  // ── The policy table ──────────────────────────────────────────────────────
  const verdictOf = (r: Res): string => {
    const retained = r.s.net / anchor.net;
    const ddCut = 1 - r.s.maxDDr / anchor.maxDDr;
    if (r.s.n === anchor.n) return "no-op";
    if (ddCut <= 0) return "no DD cut";
    if (ddCut <= r.ctrl.ddCutMed) return "DD cut short";
    if (ddCut <= r.ctrl.ddCutP90) return "dilution";
    if (retained < DD_POLICY_RETAINED) return "too expensive";
    if (ddCut < DD_POLICY_CUT) return "DD cut short";
    return "PASS";
  };

  console.log(`\n── DD POLICY TABLE · bar: ≥${DD_POLICY_RETAINED * 100}% of net R AND ≥${DD_POLICY_CUT * 100}% of maxDD AND DD cut > control p90 ──`);
  console.log("arm                                       kept%   R ret   DD cut  ctrl DD med→p90   netR/DD  ctrl/DD  verdict");
  for (const r of results) {
    const retained = r.s.net / anchor.net;
    const ddCut = 1 - r.s.maxDDr / anchor.maxDDr;
    console.log(
      `${r.rule.label.padEnd(40)} ${pct((100 * r.s.n) / anchor.n).padStart(7)} ${pct(retained * 100).padStart(7)} ${pct(ddCut * 100).padStart(7)} ${(`${pct(r.ctrl.ddCutMed * 100)}→${pct(r.ctrl.ddCutP90 * 100)}`).padStart(14)} ${f2(r.s.netPerDDr).padStart(8)} ${f2(r.ctrl.netPerDDrP90).padStart(7)}  ${verdictOf(r)}`,
    );
  }

  // ── Ratio check: dilution vs mechanism ────────────────────────────────────
  // If kept%, R-kept% and DD-kept% all land on the same number, the rule is a
  // volume filter, not a risk rule — netR/DD is the tell (unchanged = bought nothing).
  console.log(`\n── RATIO CHECK · arms that move maxDD by ≥20% · did risk-adjusted return improve? (anchor netR/DD ${f2(anchor.netPerDDr)}) ──`);
  console.log("arm                                       kept%   R kept%  DD kept%   netR/DD   Δ vs anchor");
  for (const r of results) {
    const ddCut = 1 - r.s.maxDDr / anchor.maxDDr;
    if (ddCut < 0.20 || r.s.n === anchor.n) continue;
    console.log(
      `${r.rule.label.padEnd(40)} ${pct((100 * r.s.n) / anchor.n).padStart(7)} ${pct((100 * r.s.net) / anchor.net).padStart(8)} ${pct((100 * r.s.maxDDr) / anchor.maxDDr).padStart(9)} ${f2(r.s.netPerDDr).padStart(9)} ${(r.s.netPerDDr - anchor.netPerDDr >= 0 ? "+" : "") + f2(r.s.netPerDDr - anchor.netPerDDr)}`,
    );
  }
  console.log(`  read: kept% ≈ R kept%? then the rule is volume. DD kept% ≈ kept%? then the DD cut is dilution.`);
  console.log(`  ctrl/DD column: a random block of the same size cuts this much DD at p90 — the arm must beat it to count.`);

  // ── DD distribution ───────────────────────────────────────────────────────
  console.log(`\n── DD DISTRIBUTION · circular block bootstrap (block 8 · 2000 draws) · is the cut robust or one episode? ──`);
  console.log(`  anchor realised maxDD ${f2(anchor.maxDDr)}R → resampled median ${f2(anchorDD.med)}R · p90 ${f2(anchorDD.p90)}R · p99 ${f2(anchorDD.p99)}R`);
  console.log(`  (a 10-day book contains roughly ONE drawdown episode; p99 is what the policy should be sized against)`);
  console.log("arm                                       DD med   DD p90   DD p99   P(cut ≥ 30%)");
  for (const r of results) {
    if (r.s.n === anchor.n) continue;
    console.log(
      `${r.rule.label.padEnd(40)} ${f2(r.dd.med).padStart(7)} ${f2(r.dd.p90).padStart(8)} ${f2(r.dd.p99).padStart(8)} ${pct(100 * r.pHit30).padStart(12)}`,
    );
  }

  // ── Frontier: what the policy asks for vs what this book can deliver ──────
  const rBar = anchor.net * DD_POLICY_RETAINED;
  const ddBar = anchor.maxDDr * (1 - DD_POLICY_CUT);
  console.log(`\n── FRONTIER · the policy asks net R ≥ ${f2(rBar)}R AND maxDD ≤ ${f2(ddBar)}R (anchor ${f2(anchor.net)}R / ${f2(anchor.maxDDr)}R) ──`);
  const both = results.filter((r) => r.s.n < anchor.n && r.s.net >= rBar && r.s.maxDDr <= ddBar);
  const ddOK = results.filter((r) => r.s.n < anchor.n && r.s.maxDDr <= ddBar);
  console.log(`  arms meeting BOTH conditions: ${both.length ? both.map((r) => r.rule.label).join(" · ") : "NONE"}`);
  if (ddOK.length) {
    const cheapest = ddOK.reduce((a, b) => (a.s.net >= b.s.net ? a : b));
    console.log(`  cheapest arm that reaches the DD bar: ${cheapest.rule.label}`);
    console.log(`    → net ${f2(cheapest.s.net)}R · spends ${pct((1 - cheapest.s.net / anchor.net) * 100)} of net R for a ${pct((1 - cheapest.s.maxDDr / anchor.maxDDr) * 100)} DD cut · netR/DD ${f2(anchor.netPerDDr)} → ${f2(cheapest.s.netPerDDr)}`);
  } else {
    console.log(`  no arm reaches the DD bar at all`);
  }
  const bestRatio = [...results].filter((r) => r.s.n < anchor.n && r.s.netPerDDr > anchor.netPerDDr)
    .sort((a, b) => b.s.netPerDDr - a.s.netPerDDr)[0];
  console.log(bestRatio
    ? `  best risk-adjusted arm: ${bestRatio.rule.label} → netR/DD ${f2(bestRatio.s.netPerDDr)} (+${f2(bestRatio.s.netPerDDr - anchor.netPerDDr)}) for ${pct((1 - bestRatio.s.net / anchor.net) * 100)} of net R`
    : `  best risk-adjusted arm: NONE — no arm improves netR/DD`);

  // ── Exchange rate: the policy read as a RATIO, not as two absolutes ───────
  // "spend ≤25% of net R for ≥30% of maxDD" fixes a price: 0.833% of net R per
  // 1% of DD removed. An arm satisfies the policy as WRITTEN only by clearing
  // both absolute thresholds; it satisfies the policy as PRICED if its own rate
  // is at or below that price. The two readings disagree, so both are shown.
  const POLICY_RATE = (1 - DD_POLICY_RETAINED) / DD_POLICY_CUT;
  console.log(`\n── EXCHANGE RATE · the policy implies ${f3(POLICY_RATE * 100)}% of net R per 1% of DD removed ──`);
  console.log("arm                                       R spent  DDcut real   rate   DDcut resamp   rate   priced?");
  for (const r of results) {
    if (r.s.n === anchor.n) continue;
    const spent = 1 - r.s.net / anchor.net;
    const cutReal = 1 - r.s.maxDDr / anchor.maxDDr;
    if (cutReal < 0.20) continue;
    const cutBoot = anchorDD.med > 0 ? 1 - r.dd.med / anchorDD.med : NaN;
    const rateReal = cutReal > 0 ? spent / cutReal : NaN;
    const rateBoot = cutBoot > 0 ? spent / cutBoot : NaN;
    console.log(
      `${r.rule.label.padEnd(40)} ${pct(spent * 100).padStart(7)} ${pct(cutReal * 100).padStart(11)} ${f3(rateReal).padStart(6)} ${pct(cutBoot * 100).padStart(12)} ${f3(rateBoot).padStart(6)}   ${rateReal <= POLICY_RATE ? (rateBoot <= POLICY_RATE ? "YES" : "borderline") : "no"}`,
    );
  }
  console.log(`  "priced?" requires the arm's rate ≤ policy on BOTH the realised curve and the resampled median.`);

  // ── PRIMARY detail ────────────────────────────────────────────────────────
  const prim = results.find((r) => r.rule.label === primary.label)!;
  console.log(`\n── PRIMARY DETAIL · ${primary.label} ──`);
  console.log(`  blocked: contested ${prim.blockedBy.margin} · cap ${prim.blockedBy.cap} · cluster pause ${prim.blockedBy.cluster} (total ${anchor.n - prim.s.n})`);
  console.log(`  concurrency: median ${f1(prim.s.medConcurrent)} (was ${f1(anchor.medConcurrent)}) · peak ${prim.s.maxConcurrent} (was ${anchor.maxConcurrent})`);
  console.log(`  control (same n=${prim.s.n}): random DD cut median ${pct(prim.ctrl.ddCutMed * 100)} · p05 ${pct(prim.ctrl.ddCutP05 * 100)} · p90 ${pct(prim.ctrl.ddCutP90 * 100)} · random netR/DD p90 ${f2(prim.ctrl.netPerDDrP90)}`);
  console.log(`  verdict: ${verdictOf(prim)} · netR/DD ${f2(anchor.netPerDDr)} → ${f2(prim.s.netPerDDr)}`);
  {
    const entries = rows.map((t) => t.entryTime).sort((a, b) => a - b);
    const cut = entries[Math.floor(entries.length / 2)];
    for (const [name, lo, hi] of [["IS  (first half)", 0, cut], ["OOS (second half)", cut + 1, Infinity]] as const) {
      const a = rows.filter((t) => t.entryTime >= lo && t.entryTime <= hi);
      const b = prim.rows.filter((t) => t.entryTime >= lo && t.entryTime <= hi);
      if (!a.length) continue;
      const sa = stats(a), sb = stats(b);
      console.log(`  ${name}: R retained ${pct((sb.net / sa.net) * 100)} · DD cut ${pct((1 - sb.maxDDr / sa.maxDDr) * 100)} · ΔavgR ${f3(sb.avgR - sa.avgR)}`);
    }
  }
  {
    console.log(`\n── BY MONTH (net R: anchor → family, DD) ──`);
    const months = [...new Set(rows.map((t) => day(t.entryTime).slice(0, 7)))].sort();
    for (const m of months) {
      const a = rows.filter((t) => day(t.entryTime).startsWith(m));
      const b = prim.rows.filter((t) => day(t.entryTime).startsWith(m));
      if (!a.length) continue;
      const sa = stats(a), sb = stats(b);
      console.log(`  ${m}  ${String(sa.n).padStart(3)}t ${f2(sa.net).padStart(7)}R dd ${f2(sa.maxDDr).padStart(6)} → ${String(sb.n).padStart(3)}t ${f2(sb.net).padStart(7)}R dd ${f2(sb.maxDDr).padStart(6)}`);
    }
  }

  // ── The cluster that motivated rule 3 ─────────────────────────────────────
  console.log(`\n── CLUSTER WINDOWS · same-side runs of ≥${CLUSTER_STOPS} losing closes inside ${CLUSTER_WINDOW_MIN}m (anchor vs family) ──`);
  {
    const find = (list: Row[]) => {
      const out: { side: string; from: number; to: number; losses: number; newEntries: number }[] = [];
      for (const side of ["LONG", "SHORT"] as const) {
        const losses = list.filter((t) => t.side === side && t.r <= 0).sort((a, b) => a.exitTime - b.exitTime);
        let i = 0;
        while (i + CLUSTER_STOPS - 1 < losses.length) {
          const first = losses[i], kth = losses[i + CLUSTER_STOPS - 1];
          if (kth.exitTime - first.exitTime <= CLUSTER_WINDOW_MIN * MIN) {
            const until = kth.exitTime + CLUSTER_FREEZE_MIN * MIN;
            const newEntries = list.filter((t) => t.entryTime > first.exitTime && t.entryTime <= until).length;
            out.push({ side, from: first.exitTime, to: kth.exitTime, losses: CLUSTER_STOPS, newEntries });
            i += CLUSTER_STOPS;
          } else i++;
        }
      }
      return out;
    };
    const a = find(rows), b = find(prim.rows);
    console.log(`  anchor: ${a.length} cluster windows · entries opened inside them: ${a.reduce((x, c) => x + c.newEntries, 0)}`);
    for (const c of a.slice(0, 6)) console.log(`    ${c.side} ${day(c.from)} ${new Date(c.from).toISOString().slice(11, 16)}Z→${new Date(c.to).toISOString().slice(11, 16)}Z · ${c.newEntries} new entries`);
    console.log(`  family: ${b.length} cluster windows · entries opened inside them: ${b.reduce((x, c) => x + c.newEntries, 0)}`);
  }

  console.log(`\n── EVIDENCE LIMITS · read before acting on any row above ──`);
  const notes: string[] = scored
    ? [
        `CANDIDATE 2 IS IN-SAMPLE BY CONSTRUCTION. The two-sided margin feature was discovered on this
     paper population, so its quintile split here is a fit, not a finding.`,
        `CANDIDATE 2 HAS NO OUT-OF-SAMPLE SLICE ANYWHERE. liveTrades records no longScore/shortScore, so the
     margin cannot be reconstructed there or in the kline proxy (no order-flow history). A new feature has
     to be persisted at decision time before this family can be validated.`,
      ]
    : [
        `CANDIDATE 2 IS UNTESTABLE ON THIS BOOK (no scores recorded) — these rows test candidate 1 only.`,
      ];
  notes.push(
    `THE BOOK IS 10 DAYS, MOSTLY ONE REGIME AND ~90% LONG. The policy's "≥30% DD cut" is read off a single
     drawdown episode unless the bootstrap table is used instead.`,
    `FIVE-PLUS ENTRY FILTERS HAVE ALREADY FAILED THIS SAME PROXY. Treat a pass here as a licence to
     forward-test, never as a licence to arm.`,
  );
  notes.forEach((n, i) => console.log(`  ${i + 1}. ${n.replace(/\n     /g, "\n     ")}`));
}

main();
