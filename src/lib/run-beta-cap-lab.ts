#!/usr/bin/env bun
/**
 * BETA-CAP LAB — does bounding NET BTC-BETA (instead of POSITION COUNT) cut
 * drawdown better than deleting the same number of trades at random?
 * (2026-09-23)
 *
 *   bun convex data paperTrades --limit 3000 --format jsonLines \
 *     | bun run src/lib/run-beta-cap-lab.ts --book=paper
 *   bun convex data liveTrades  --limit 1000 --format jsonLines \
 *     | bun run src/lib/run-beta-cap-lab.ts --book=live
 *
 * WHY THIS EXISTS. The book's only real damage event was a CONCURRENCY event:
 * 16 correlated alts stopped out together on 2026-09-21 while 18 new entries
 * opened during the cluster, 5 of them seconds after it began. The response
 * was a position-count cap — and that cap cut the paper book's max drawdown
 * 21.7% against a volume-matched random block's 27.9% MEDIAN, i.e. it removed
 * LESS risk than deleting the same number of trades at random. That is the
 * signature of bounding the wrong quantity. Position count cannot tell 8 alts
 * that each move 0.6 BTC-betas apart from 8 that each move 1.8.
 *
 * The factor-exposure cap (src/lib/btc-beta.ts, wired into strategyEngine and
 * liveBroker on 2026-09-23, default OFF at maxNetBtcBeta = 0) bounds the SIGNED
 * sum instead: longs add, shorts subtract, so a hedge is not charged. This lab
 * is the evidence step that decides whether to ARM it and at what cap.
 *
 * WHAT IT MEASURES, in order:
 *   1. EXPOSURE — the recorded book's |net beta| at every decision, and its
 *      peak: how much one-sided factor risk did the book actually carry?
 *   2. PREDICTION — does |net beta| at entry order the book's own R? If
 *      crowding carried no information the cap would be decoration.
 *   3. COUNTERFACTUAL — a sequential replay over the signal stream in
 *      entry-time order at candidate caps. A blocked entry contributes NO
 *      state, so its beta never reaches a later decision (the same causality
 *      the engine has). Each arm reports kept%, net R, maxDD, netR/DD and the
 *      drawdown cut against the volume-matched random control.
 *
 * THE CONTROL THAT DECIDES IT. Shrinking a book shrinks its drawdown, so any
 * arm that blocks k trades must beat a RANDOM block of the same size or its
 * "DD cut" is dilution rather than mechanism. The verdict requires the arm's
 * DD cut to exceed the control's 90th percentile, and the operator's DD policy
 * (retain ≥ 75% of net R AND cut ≥ 30% of maxDD) is applied on top.
 *
 * WHAT IT IS NOT. (a) The recorded book is the book the COUNT cap already
 * produced, so on live the stream is thin against a tighter rule. (b) Beta is
 * fitted from historical 15m closes with the SAME estimator the engine uses —
 * it is an estimate, clamped to [0.2, 3.0], falling back to 1.0 when the
 * window cannot be fitted. (c) Selection is isolated from compounding and
 * sizing: each taken trade keeps its recorded R. (d) maxDD on a 10-day book is
 * ONE episode, so the DD distribution — not the realised curve — is what the
 * policy should read; a circular block bootstrap is printed beside it.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fetchKlines } from "./mexc/mexcFetchers";
import {
  BTC_BETA_FALLBACK,
  BTC_BETA_LOOKBACK_BARS,
  betaCapBlocks,
  estimateBtcBeta,
  netBtcBeta,
  signedBeta,
} from "./btc-beta";

const argBook = (process.argv.find((a) => a.startsWith("--book=")) ?? "--book=paper").split("=")[1];
const BOOK_LABEL = argBook === "live" ? "LIVE" : "PAPER";

const MIN = 60_000;
const BAR_MS = 15 * MIN;

// Operator DD policy (2026-09-23): a rule may spend up to 25% of net R to
// remove at least 30% of max drawdown — and must beat the control's p90.
const DD_POLICY_RETAINED = 0.75;
const DD_POLICY_CUT = 0.30;

// Candidate caps, swept AFTER the anchor distribution is known (the sweep is
// built from the anchor's own quantiles so it is scale-free across books).
const EXPLICIT_CAPS = [3, 4, 5, 6, 7, 8, 10, 12, 16];

// ── Row model ────────────────────────────────────────────────────────────────
interface Row {
  coin: string;
  side: "LONG" | "SHORT";
  entryTime: number;
  exitTime: number;
  r: number;
  /** BTC beta fitted at this entry; filled after the series are loaded. */
  beta: number;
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
      skipped++;
      continue;
    }
    if (t.status !== "closed") continue;
    const r = t.realizedR;
    if (typeof r !== "number" || !Number.isFinite(r)) continue;
    const isPaper = t.book === "layer2";
    if (!isPaper && t.book !== undefined) continue;
    const entryTime = typeof t.entryTime === "number" ? t.entryTime : t.signalTime;
    const exitTime = typeof t.exitTime === "number" ? t.exitTime : undefined;
    if (typeof entryTime !== "number" || typeof exitTime !== "number") {
      skipped++;
      continue;
    }
    if (!t.coin) {
      skipped++;
      continue;
    }
    rows.push({
      coin: t.coin,
      side: (t.type ?? "LONG").toUpperCase() === "SHORT" ? "SHORT" : "LONG",
      entryTime,
      exitTime,
      r,
      beta: BTC_BETA_FALLBACK,
    });
  }
  rows.sort((a, b) => a.entryTime - b.entryTime);
  return { rows, skipped };
}

// ── Series (disk-cached so re-runs are free) ─────────────────────────────────

const TMP = "/tmp/beta-cap-lab";

async function closesFor(coin: string, bars: number, endMs: number): Promise<{ openTime: number; close: number }[] | null> {
  const f = path.join(TMP, `${coin}-${bars}-${Math.floor(endMs / 900_000)}.json`);
  if (fs.existsSync(f)) {
    try {
      return JSON.parse(fs.readFileSync(f, "utf8"));
    } catch {
      /* refetch */
    }
  }
  try {
    const ks: any[] = await fetchKlines(coin, "15m", bars, endMs);
    const out = ks.map((k) => ({ openTime: k.openTime, close: k.close })).filter((b) => b.close > 0);
    if (out.length < 10) return null;
    fs.mkdirSync(TMP, { recursive: true });
    fs.writeFileSync(f, JSON.stringify(out));
    return out;
  } catch {
    return null;
  }
}

async function withConcurrency<T, R>(items: T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (i < items.length) {
        const idx = i++;
        out[idx] = await fn(items[idx]);
      }
    }),
  );
  return out;
}

// ── Metrics ──────────────────────────────────────────────────────────────────
interface Stats {
  n: number; wr: number; net: number; avgR: number; pf: number;
  maxDDr: number; netPerDDr: number; maxConcurrent: number;
}

function stats(rows: Row[]): Stats {
  const n = rows.length;
  if (!n) return { n: 0, wr: NaN, net: 0, avgR: NaN, pf: NaN, maxDDr: 0, netPerDDr: NaN, maxConcurrent: 0 };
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
  return {
    n,
    wr: (100 * wins.length) / n,
    net: cum,
    avgR: cum / n,
    pf: gl > 0 ? gp / gl : gp > 0 ? Infinity : NaN,
    maxDDr,
    netPerDDr: maxDDr > 0 ? cum / maxDDr : NaN,
    maxConcurrent: Math.max(0, ...rows.map((t) => openAt(t.entryTime))),
  };
}

const f2 = (x: number) => (Number.isFinite(x) ? x.toFixed(2) : "—");
const f3 = (x: number) => (Number.isFinite(x) ? x.toFixed(3) : "—");
const pct = (x: number) => (Number.isFinite(x) ? `${x.toFixed(1)}%` : "—");
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

function quantile(xs: number[], p: number): number {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.floor(s.length * p)))];
}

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
  const chrono = [...rows].sort((a, b) => a.exitTime - b.exitTime);
  let cum = 0, peak = 0, maxDDr = 0;
  for (const t of chrono) {
    cum += t.r;
    if (cum > peak) peak = cum;
    if (peak - cum > maxDDr) maxDDr = peak - cum;
  }
  const n = rows.length;
  return {
    n,
    net: cum,
    maxDDr,
    netPerDDr: maxDDr > 0 ? cum / maxDDr : NaN,
    wr: n ? (100 * rows.filter((t) => t.r > 0).length) / n : NaN,
  };
}

const CONTROL_TRIALS = 400;

/**
 * maxDD on a 10-day book is ONE episode, so "DD cut ≥ 30%" read off the
 * realised curve is a 1-sample test. Resampling the closed-trade sequence in
 * circular blocks (to keep the clustering) gives the distribution the policy
 * should actually read.
 */
function ddDistribution(rows: Row[], draws = 2000, block = 8, seed = 11): { med: number; p90: number } {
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
  return { med: quantile(out, 0.5), p90: quantile(out, 0.9) };
}

/** P(arm's resampled maxDD ≤ 70% of the anchor's) — paired draws, same seed pair. */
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

interface Control { ddCutMed: number; ddCutP90: number; netPerDDrMed: number; retainedMed: number }

/**
 * Volume-matched random block: draw the same NUMBER of trades uniformly. Two
 * readings come out of it and they answer different questions:
 *   - ddCutP90 — did the rule remove more RISK than deleting at random?
 *   - retainedMed — how much net R does a random block of the same size keep?
 * The second one is the tell for SELECTIVITY: a rule that keeps far less R
 * than its control is not merely diluting, it is deleting the book's winners,
 * and no drawdown cut can pay for that.
 */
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
  return {
    ddCutMed: quantile(ddCuts, 0.5),
    ddCutP90: quantile(ddCuts, 0.9),
    netPerDDrMed: quantile(ratios, 0.5),
    retainedMed: quantile(retained, 0.5),
  };
}

// ── Replay ───────────────────────────────────────────────────────────────────

interface Replay {
  taken: Row[];
  blocked: Row[];
  blockedByside: { LONG: number; SHORT: number };
  /** |net beta| BEFORE each decision, over the replayed book. */
  netsAtDecision: number[];
  peakAbsNet: number;
  peakAbsNetAt: number;
}

/**
 * Walk the signal stream in entry-time order. State is rebuilt from the entries
 * the walk has ALREADY TAKEN, so a blocked candidate never contributes beta to
 * a later decision — the same causality the engine has (`exposure.net` is
 * mutated only after a candidate is admitted).
 */
function replay(rows: Row[], cap: number): Replay {
  const open: Row[] = [];
  const taken: Row[] = [];
  const blocked: Row[] = [];
  const blockedByside = { LONG: 0, SHORT: 0 };
  const netsAtDecision: number[] = [];
  let peakAbsNet = 0;
  let peakAbsNetAt = 0;
  for (const r of rows) {
    for (let i = open.length - 1; i >= 0; i--) if (open[i].exitTime <= r.entryTime) open.splice(i, 1);
    const net = netBtcBeta(open.map((o) => ({ side: o.side, beta: o.beta })));
    netsAtDecision.push(Math.abs(net));
    if (betaCapBlocks({ net, side: r.side, beta: r.beta, cap })) {
      blocked.push(r);
      blockedByside[r.side]++;
      continue;
    }
    const next = net + signedBeta(r.side, r.beta);
    if (Math.abs(next) > peakAbsNet) {
      peakAbsNet = Math.abs(next);
      peakAbsNetAt = r.entryTime;
    }
    open.push(r);
    taken.push(r);
  }
  return { taken, blocked, blockedByside, netsAtDecision, peakAbsNet, peakAbsNetAt };
}

/** Spearman rank correlation of |net| at entry against realized R. */
function spearman(xs: number[], ys: number[]): number {
  const rank = (a: number[]) => {
    const idx = a.map((v, i) => [v, i] as [number, number]).sort((p, q) => p[0] - q[0]);
    const out = new Array(a.length).fill(0);
    let i = 0;
    while (i < idx.length) {
      let j = i;
      while (j + 1 < idx.length && idx[j + 1][0] === idx[i][0]) j++;
      const avg = (i + j) / 2;
      for (let k = i; k <= j; k++) out[idx[k][1]] = avg;
      i = j + 1;
    }
    return out;
  };
  if (xs.length < 4) return NaN;
  const rx = rank(xs), ry = rank(ys);
  const n = xs.length;
  const mx = rx.reduce((a, b) => a + b, 0) / n;
  const my = ry.reduce((a, b) => a + b, 0) / n;
  let cov = 0, vx = 0, vy = 0;
  for (let i = 0; i < n; i++) {
    cov += (rx[i] - mx) * (ry[i] - my);
    vx += (rx[i] - mx) ** 2;
    vy += (ry[i] - my) ** 2;
  }
  return vx > 0 && vy > 0 ? cov / Math.sqrt(vx * vy) : NaN;
}

// ── Main ─────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const raw = readStdin();
  const { rows, skipped } = parseRows(raw);
  console.log(`\n════════ BETA-CAP LAB · ${BOOK_LABEL} BOOK ════════`);
  if (rows.length < 10) {
    console.log(`Only ${rows.length} usable closed trades on stdin (skipped ${skipped}). Nothing to measure.`);
    console.log(`Pipe the ledger in, e.g.:  bun convex data ${argBook === "live" ? "liveTrades" : "paperTrades"} --limit 3000 --format jsonLines | bun run src/lib/run-beta-cap-lab.ts --book=${argBook}`);
    return;
  }
  console.log(`n ${rows.length} closed trades · ${day(rows[0].entryTime)} → ${day(rows[rows.length - 1].exitTime)} · skipped ${skipped}`);

  // ── Fit beta per trade (same estimator, same lookback as the engine) ──
  const firstEntry = rows[0].entryTime;
  const lastExit = rows[rows.length - 1].exitTime;
  const spanBars = Math.ceil((lastExit - firstEntry) / BAR_MS);
  const needBars = Math.min(2000, Math.max(200, spanBars + BTC_BETA_LOOKBACK_BARS + 30));
  const endMs = lastExit + 2 * BAR_MS;
  const coins = [...new Set(rows.map((r) => r.coin))].sort();
  console.log(`Fetching 15m closes: ${coins.length} pairs + BTC · ${needBars} bars each · cached in ${TMP}`);

  const [btcCloses, perCoin] = await Promise.all([
    closesFor("BTC", needBars, endMs),
    withConcurrency(coins, 5, (c) => closesFor(c, needBars, endMs)),
  ]);
  if (!btcCloses) {
    console.log("Could not load BTC 15m closes (network). Retry, or delete the cache dir and re-run.");
    return;
  }
  const seriesByCoin = new Map<string, { openTime: number; close: number }[]>();
  coins.forEach((c, i) => {
    if (perCoin[i]) seriesByCoin.set(c, perCoin[i]!);
  });
  const unfitted = { count: 0, coins: new Set<string>() };
  for (const r of rows) {
    const s = seriesByCoin.get(r.coin);
    if (!s) {
      unfitted.count++;
      unfitted.coins.add(r.coin);
      continue;
    }
    const upto = s.filter((b) => b.openTime + BAR_MS <= r.entryTime);
    const btcUpto = btcCloses.filter((b) => b.openTime + BAR_MS <= r.entryTime);
    const beta = estimateBtcBeta(upto, btcUpto);
    if (beta === BTC_BETA_FALLBACK && upto.length < BTC_BETA_LOOKBACK_BARS) {
      unfitted.count++;
      unfitted.coins.add(r.coin);
    }
    r.beta = beta;
  }
  console.log(
    `Beta fitted for ${rows.length - unfitted.count}/${rows.length} trades` +
      (unfitted.count ? ` · ${unfitted.count} charged the conservative fallback ${BTC_BETA_FALLBACK} (${[...unfitted.coins].slice(0, 6).join(", ")}${unfitted.coins.size > 6 ? ", …" : ""})` : ""),
  );

  const betas = rows.map((r) => r.beta);
  console.log(
    `\n── BETA DISTRIBUTION (per trade, clamped [0.2, 3.0]) ──\n` +
      `  median ${f2(quantile(betas, 0.5))} · p10 ${f2(quantile(betas, 0.1))} · p90 ${f2(quantile(betas, 0.9))} · ` +
      `mean ${f2(betas.reduce((a, b) => a + b, 0) / betas.length)} · max ${f2(Math.max(...betas))}`,
  );

  // ── 1. Exposure the recorded book actually carried ──
  const anchorRun = replay(rows, 0);
  const anchor = stats(anchorRun.taken);
  const nets = anchorRun.netsAtDecision;
  const ddBoot = ddDistribution(anchorRun.taken);
  console.log(`\n── 1 · EXPOSURE (|net BTC-beta| at each decision, recorded book) ──`);
  console.log(
    `  median ${f2(quantile(nets, 0.5))} · p75 ${f2(quantile(nets, 0.75))} · p90 ${f2(quantile(nets, 0.9))} · ` +
      `p99 ${f2(quantile(nets, 0.99))} · max ${f2(Math.max(...nets))}`,
  );
  console.log(
    `  peak |net| after admission ${f2(anchorRun.peakAbsNet)} at ${new Date(anchorRun.peakAbsNetAt).toISOString().slice(0, 16)}Z · ` +
      `peak POSITION count ${anchor.maxConcurrent} · net ${f2(anchor.net)}R · maxDD ${f2(anchor.maxDDr)}R`,
  );
  const p50 = quantile(nets, 0.5), p75 = quantile(nets, 0.75), p90 = quantile(nets, 0.9);
  console.log(
    `  → a count cap sees ${anchor.maxConcurrent} positions; a beta cap sees ${f2(anchorRun.peakAbsNet)} units of one-sided factor risk.`,
  );

  // ── 2. Does crowding predict R? ──
  console.log(`\n── 2 · PREDICTION · does |net beta| at entry order the book's own R? ──`);
  const order = anchorRun.taken.map((t, i) => i);
  const netsAtEntry = order.map((i) => anchorRun.netsAtDecision[i] ?? 0);
  const rhoAll = spearman(netsAtEntry, anchorRun.taken.map((t) => t.r));
  console.log(`  Spearman ρ(|net| , R) = ${f3(rhoAll)} over ${anchorRun.taken.length} trades (date noise is ±0.1 on n≈300)`);
  for (const [lo, hi, label] of [
    [0, 0.25, "Q1 lightest"],
    [0.25, 0.5, "Q2"],
    [0.5, 0.75, "Q3"],
    [0.75, 1, "Q4 most crowded"],
  ] as [number, number, string][]) {
    const a = quantile(nets, lo), b = quantile(nets, hi);
    const bucket = anchorRun.taken.filter((t, i) => {
      const v = anchorRun.netsAtDecision[i] ?? 0;
      return v >= a && (hi === 1 ? v <= b + 1e-9 : v < b);
    });
    if (!bucket.length) continue;
    const s = stats(bucket);
    console.log(
      `  ${label.padEnd(14)} n ${String(s.n).padStart(3)} · WR ${pct(s.wr).padStart(6)} · avgR ${f3(s.avgR).padStart(7)} · net ${f2(s.net).padStart(8)}R`,
    );
  }

  // ── 3. Counterfactual sweep ──
  const caps = [...new Set([...EXPLICIT_CAPS, Math.round(p50 * 2) / 2, Math.round(p75), Math.round(p90)])]
    .filter((c) => c > 0)
    .sort((a, b) => a - b);

  console.log(`\n── 3 · COUNTERFACTUAL · sequential replay at each cap (sorted by entry time) ──`);
  console.log(`anchor: n ${anchor.n} · WR ${pct(anchor.wr)} · net ${f2(anchor.net)}R · avgR ${f3(anchor.avgR)} · PF ${f2(anchor.pf)} · maxDD ${f2(anchor.maxDDr)}R · netR/DD ${f2(anchor.netPerDDr)}`);
  console.log(`bootstrapped anchor maxDD: median ${f2(ddBoot.med)}R · p90 ${f2(ddBoot.p90)}R`);
  console.log(`\ncap   n     kept%    WR      net R    avgR     PF    maxDD(R)  netR/DD   DD cut   ctrl med→p90   verdict`);

  interface Arm { cap: number; s: Stats; ddCut: number; control: Control; p: number; blocked: Row[]; run: Replay }
  const arms: Arm[] = [];
  for (const cap of caps) {
    const run = replay(rows, cap);
    if (run.blocked.length === 0) continue;
    const s = stats(run.taken);
    const ddCut = 1 - s.maxDDr / anchor.maxDDr;
    const control = randomControl(rows, s.n, anchor);
    // P(this arm's resampled maxDD ≤ 70% of the anchor's) — a paired-block read
    // that does not depend on which single episode happened to be realised.
    const p = pairedDdCutP(anchorRun.taken, run.taken);
    arms.push({ cap, s, ddCut, control, p, blocked: run.blocked, run });
  }
  for (const a of arms) {
    const retained = a.s.net / anchor.net;
    const beats = a.ddCut > a.control.ddCutP90;
    const clears = retained >= DD_POLICY_RETAINED && a.ddCut >= DD_POLICY_CUT && beats;
    const verdict = clears ? "CLEARS" : !beats ? "=control" : retained < DD_POLICY_RETAINED ? "spends R" : "short of DD";
    console.log(
      `${String(a.cap).padStart(3)} ${String(a.s.n).padStart(5)} ${pct((100 * a.s.n) / anchor.n).padStart(8)} ` +
        `${pct(a.s.wr).padStart(7)} ${f2(a.s.net).padStart(8)} ${f3(a.s.avgR).padStart(8)} ${f2(a.s.pf).padStart(6)} ` +
        `${f2(a.s.maxDDr).padStart(9)} ${f2(a.s.netPerDDr).padStart(9)} ${pct(100 * a.ddCut).padStart(8)} ` +
        `${pct(100 * a.control.ddCutMed)}→${pct(100 * a.control.ddCutP90)}`.padStart(16) +
        `   ${verdict}`,
    );
  }

  // ── DD policy table ──
  console.log(`\n── DD POLICY · bar: retain ≥${DD_POLICY_RETAINED * 100}% of net R AND cut ≥${DD_POLICY_CUT * 100}% of maxDD AND beat control p90 ──`);
  console.log("cap   kept%   R kept%   ctrl R kept%   DD cut   ctrl p90   netR/DD   Δ netR/DD   P(DD≤70%)   verdict");
  for (const a of arms) {
    const retained = a.s.net / anchor.net;
    const beats = a.ddCut > a.control.ddCutP90;
    const clears = retained >= DD_POLICY_RETAINED && a.ddCut >= DD_POLICY_CUT && beats;
    console.log(
      `${String(a.cap).padStart(3)} ${pct((100 * a.s.n) / anchor.n).padStart(7)} ${pct(100 * retained).padStart(9)} ` +
        `${pct(100 * a.control.retainedMed).padStart(13)} ${pct(100 * a.ddCut).padStart(8)} ${pct(100 * a.control.ddCutP90).padStart(9)} ` +
        `${f2(a.s.netPerDDr).padStart(9)} ${f2(a.s.netPerDDr - anchor.netPerDDr).padStart(10)} ${pct(100 * a.p).padStart(11)}   ${clears ? "CLEARS" : "fails"}`,
    );
  }

  // ── Cluster read: what would the cap have done on the drawdown episode? ──
  const worst = [...anchorRun.taken].sort((a, b) => a.exitTime - b.exitTime);
  let cum = 0, peak = 0, troughAt = 0, dd = 0;
  for (const t of worst) {
    cum += t.r;
    if (cum > peak) peak = cum;
    if (peak - cum > dd) {
      dd = peak - cum;
      troughAt = t.exitTime;
    }
  }
  const ddStart = troughAt;
  // Window R: the realized damage carried inside the episode window — the sum
  // of the R of trades that EXITED in the 24h ending at the trough. This is the
  // quantity a cap is trying to reduce, and it separates "fewer trades" from
  // "less damage".
  const winLo = ddStart - 24 * 60 * MIN;
  const inWin = (t: Row) => t.exitTime >= winLo && t.exitTime <= ddStart;
  const winR = (rs: Row[]) => rs.filter(inWin).reduce((a, t) => a + t.r, 0);
  const anchorWinR = winR(anchorRun.taken);
  console.log(`\n── 4 · THE DRAWDOWN EPISODE · deepest trough ${f2(anchor.maxDDr)}R ending ${new Date(ddStart).toISOString().slice(0, 16)}Z ──`);
  console.log(`  realized R of trades exiting in that 24h window: anchor ${f2(anchorWinR)}R`);
  console.log("cap   blocked in window   blocked LONG   window R   window R kept   DD cut");
  for (const a of arms) {
    const bWin = a.blocked.filter(inWin);
    const wR = winR(a.run.taken);
    const keepPct = anchorWinR !== 0 ? wR / anchorWinR : NaN;
    console.log(
      `${String(a.cap).padStart(3)} ${String(bWin.length).padStart(18)} ${String(bWin.filter((t) => t.side === "LONG").length).padStart(14)} ` +
        `${f2(wR).padStart(9)} ${pct(100 * keepPct).padStart(14)} ${pct(100 * a.ddCut).padStart(8)}`,
    );
  }

  // ── 5 · CAN THE CAP EVEN REACH THE DAMAGE? ──
  // A cap rations NEW risk; it cannot remove a position that is already open.
  // So the share of the episode's damage carried by positions that were ALREADY
  // OLD when the window began is the share no entry-time cap can touch. This is
  // the read that decides whether a null here means "wrong lever" or merely
  // "wrong threshold".
  console.log(`\n── 5 · REACH · the episode's damage by position age at window start ──`);
  {
    const windowLosers = anchorRun.taken.filter((t) => inWin(t) && t.r <= 0);
    const sumR = (rs: Row[]) => rs.reduce((a, t) => a + t.r, 0);
    const totalLoserR = sumR(windowLosers);
    const fresh = windowLosers.filter((t) => t.entryTime >= winLo);
    const committed = windowLosers.filter((t) => t.entryTime < winLo);
    const share = (rs: Row[]) => pct((100 * sumR(rs)) / (totalLoserR || 1));
    console.log(
      `  losers exiting in the window: ${windowLosers.length} for ${f2(totalLoserR)}R\n` +
        `    opened INSIDE the window — a cap could block these:      ${String(fresh.length).padStart(3)} · ${f2(sumR(fresh))}R · ${share(fresh)} of the damage\n` +
        `    already OPEN when the window began — no cap can reach:   ${String(committed.length).padStart(3)} · ${f2(sumR(committed))}R · ${share(committed)} of the damage`,
    );
  }

  // ── Read ──
  const clearing = arms.filter((a) => {
    const retained = a.s.net / anchor.net;
    return retained >= DD_POLICY_RETAINED && a.ddCut >= DD_POLICY_CUT && a.ddCut > a.control.ddCutP90;
  });
  console.log(`\n── READ ──`);
  if (!clearing.length) {
    // Which condition binds? Report it, so a null is informative rather than
    // just negative. Two distinct failure modes, and they call for different
    // follow-ups: MECHANISM (no better than deleting at random) versus
    // SELECTIVITY (it beats random on risk but pays in winners).
    const bestDd = arms.length ? Math.max(...arms.map((a) => a.ddCut)) : 0;
    const bestCtrl = arms.length ? Math.max(...arms.map((a) => a.control.ddCutP90)) : 0;
    console.log(`  No cap clears the policy. Best realised DD cut ${pct(100 * bestDd)} vs best control p90 ${pct(100 * bestCtrl)}.`);
    console.log(
      bestDd <= bestCtrl
        ? `  BINDING CONDITION: mechanism. The cap does not cut drawdown more than deleting the same number of trades at random — bounding factor exposure is not, on this record, a better lever than dilution.`
        : `  BINDING CONDITION: cost. The cap does beat its control on DD, but spends more than 25% of net R to get there.`,
    );
    // Selectivity check — independent of the DD verdict. If every arm keeps far
    // less net R than a random block of the same size, the rule is not
    // diluting, it is ANTI-SELECTIVE: it deletes the regime that pays.
    const anti = arms.filter((a) => a.s.net / anchor.net < 0.6 * a.control.retainedMed);
    if (anti.length) {
      const ex = anti[anti.length - 1];
      console.log(
        `  SELECTIVITY: anti-selective at ${anti.length}/${arms.length} caps. At cap ${ex.cap} the rule keeps ${pct((100 * ex.s.net) / anchor.net)} of net R where a random block of the same ` +
          `size keeps ${pct(100 * ex.control.retainedMed)} — it is not deleting trades at random, it is deleting winners.`,
      );
      console.log(
        `  → the crowding feature carries the WRONG sign for this purpose: exposure is a proxy for a broad, one-sided trend, which is where this book's edge is largest. Bounding it bounds the edge.`,
      );
    }
  } else {
    for (const a of clearing) {
      console.log(
        `  cap ${a.cap} CLEARS: kept ${pct((100 * a.s.n) / anchor.n)} of trades, retained ${pct((100 * a.s.net) / anchor.net)} of net R, ` +
          `cut maxDD ${pct(100 * a.ddCut)} (control p90 ${pct(100 * a.control.ddCutP90)}), netR/DD ${f2(a.s.netPerDDr)} vs anchor ${f2(anchor.netPerDDr)}.`,
      );
    }
    const widest = clearing[clearing.length - 1];
    console.log(`  → arming recommendation: maxNetBtcBeta = ${widest.cap} (the least restrictive cap that still clears).`);
  }
  console.log(`\n  Caveats: (a) beta is an estimate clamped to [0.2, 3.0] with a 1.0 fallback, so it under-left-tails a hedge and`);
  console.log(`  over-charges an unknown pair; (b) the recorded stream is what the COUNT cap already produced; (c) maxDD is one`);
  console.log(`  episode, which is why the bootstrap column is the one the policy should be read against.`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
