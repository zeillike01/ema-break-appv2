/**
 * MACD ADVISOR LAB — should a 4H MACD join the advisor's vote pool?
 *
 * Question (2026-09-10): the user proposes MACD(6,14,10) on the 4H filter TF
 * as an additional advisor signal. Two sub-questions:
 *   1. How would its votes apply in the shipped weighted scheme
 *      (strong=2 / weak=0.5, LONG veto >=2 votes, SHORT veto >=1)?
 *      → that is an EMPIRICAL question: the weight class each MACD flag
 *        deserves depends on the WR/PnL of the trades it would have vetoed,
 *        measured the same way as the original advisor replay
 *        (run-advisor-backtest.ts, same book, same no-lookahead method).
 *   2. Is (6,14,10) even the right parameterization, or does a sweep find
 *      a better fit for this stack?
 *
 * Signals measured per trade (4H bars ≤ signalTime, last 200, no lookahead):
 *   macdBearDiv / macdBullDiv — pivot divergence (R=2 confirm, same
 *     machinery as the advisor's RSI/OBV/AD/CMF divs): price HH + MACD line
 *     LH at the pivot (bearish), price LL + MACD line HL (bullish); active
 *     within advisorDivergenceAgeBars (6 × 4H = 24h) of the fire bar.
 *   histXDown / histXUp — histogram sign flip within the last 3 closed 4H
 *     bars (fresh momentum rollover, an exhaustion tell the divergence flags
 *     miss when no clean pivot exists).
 *
 * Method:
 *   1. bun convex run mining:getAllTrades > /tmp/trades-export.json
 *   2. Fetch 4H MEXC klines per coin, slice per trade to signalTime.
 *   3. Bucket trades by each MACD flag per side → WR / sumR / PnL / net
 *      effect (saved losses − forgone wins) of vetoing that bucket.
 *   4. Parameter sweep: (6,14,10) proposal, (12,26,9) standard, plus two
 *      faster/slower variants — same buckets, to pick the best fit.
 *   5. Integration: shipped weighted advisor + MACD flags added to the vote
 *      pool at candidate weights (weak 0.5 / normal 1 / strong 2) → new
 *      vetoes added on top of the current stack, their PnL, and the net
 *      marginal effect. Additive-only: MACD can add vetoes, never remove.
 *
 * Usage: bun run src/lib/run-macd-advisor-lab.ts /tmp/trades-export.json
 */

import * as fs from "fs";
import { fetchKlines } from "./mexc/mexcFetchers";
import {
  evaluateAdvisor,
  type AdvisorPairState,
} from "./htf-advisor";

const ADVISOR_BARS = 300;
const WINDOW = 200;
const AGE_BARS = 6; // same 24h divergence-age window as the shipped advisor
const HIST_FLIP_BARS = 3; // histogram flip "fresh" if within last N closed bars

const TRADES_FILE = process.argv[2] ?? "/tmp/trades-export.json";

interface Trade {
  coin: string;
  type: string;
  signalTime?: number;
  status?: string;
  book?: string;
  realizedR?: number;
  pnlUsd?: number;
  session?: string;
  regime?: string;
}

interface MacdParams {
  fast: number;
  slow: number;
  signal: number;
}

const PARAM_SETS: MacdParams[] = [
  { fast: 6, slow: 14, signal: 10 }, // the user's proposal
  { fast: 12, slow: 26, signal: 9 }, // the standard
  { fast: 5, slow: 13, signal: 8 }, // fast variant
  { fast: 8, slow: 21, signal: 9 }, // mid variant
];

// ── EMA / MACD ──

function emaSeries(values: number[], period: number): number[] {
  const out = new Array(values.length).fill(NaN);
  if (values.length < period) return out;
  let sum = 0;
  for (let i = 0; i < period; i++) sum += values[i];
  let prev = sum / period;
  out[period - 1] = prev;
  const k = 2 / (period + 1);
  for (let i = period; i < values.length; i++) {
    prev = values[i] * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}

function macdSeries(closes: number[], p: MacdParams): { line: number[]; hist: number[] } {
  const fast = emaSeries(closes, p.fast);
  const slow = emaSeries(closes, p.slow);
  const line = closes.map((_, i) => (Number.isFinite(fast[i]) && Number.isFinite(slow[i]) ? fast[i] - slow[i] : NaN));
  const firstValid = line.findIndex((v) => Number.isFinite(v));
  const compact = firstValid >= 0 ? line.slice(firstValid) : [];
  const sigCompact = emaSeries(compact, p.signal);
  const hist = new Array(closes.length).fill(NaN);
  for (let i = 0; i < sigCompact.length; i++) {
    const idx = firstValid + i;
    if (Number.isFinite(sigCompact[i])) hist[idx] = line[idx] - sigCompact[i];
  }
  return { line, hist };
}

// ── Pivots + divergence (same confirm rules as htf-advisor) ──

interface Pivot { idx: number; price: number }

function findPivots(k: { high: number; low: number }[]): { highs: Pivot[]; lows: Pivot[] } {
  const L = 2, R = 2;
  const highs: Pivot[] = [], lows: Pivot[] = [];
  for (let i = L; i < k.length - R; i++) {
    let isH = true, isL = true;
    for (let j = i - L; j <= i + R; j++) {
      if (j === i) continue;
      if (k[j].high >= k[i].high) isH = false;
      if (k[j].low <= k[i].low) isL = false;
    }
    if (isH) highs.push({ idx: i, price: k[i].high });
    if (isL) lows.push({ idx: i, price: k[i].low });
  }
  return { highs, lows };
}

function lastDivergence(pivots: Pivot[], series: number[], mode: "bearish" | "bullish"): number | null {
  const MIN_SEP = 3;
  for (let i = pivots.length - 1; i >= 1; i--) {
    const prior = pivots[i - 1], cur = pivots[i];
    if (cur.idx - prior.idx < MIN_SEP) continue;
    const pv = series[prior.idx], cv = series[cur.idx];
    if (!Number.isFinite(pv) || !Number.isFinite(cv)) continue;
    const priceAgrees = mode === "bearish" ? cur.price > prior.price : cur.price < prior.price;
    const seriesAgrees = mode === "bearish" ? cv < pv : cv > pv;
    if (priceAgrees && seriesAgrees) return cur.idx + 2; // fire bar = pivot + R
  }
  return null;
}

// ── MACD flags for one trade's 4H window ──

interface MacdFlags {
  macdBearDiv: boolean;
  macdBullDiv: boolean;
  histXDown: boolean;
  histXUp: boolean;
}

function evalMacd(bars: { high: number; low: number; close: number }[], p: MacdParams): MacdFlags {
  const closes = bars.map((b) => b.close);
  const { line, hist } = macdSeries(closes, p);
  const last = bars.length - 1;
  const { highs, lows } = findPivots(bars);
  const bearFire = lastDivergence(highs, line, "bearish");
  const bullFire = lastDivergence(lows, line, "bullish");
  const active = (fire: number | null) => fire != null && last - fire >= 0 && last - fire <= AGE_BARS;
  // Fresh histogram flip: sign changed within the last HIST_FLIP_BARS closed bars.
  let histXDown = false, histXUp = false;
  for (let i = Math.max(1, last - HIST_FLIP_BARS + 1); i <= last; i++) {
    const a = hist[i - 1], b = hist[i];
    if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
    if (a > 0 && b <= 0) histXDown = true;
    if (a < 0 && b >= 0) histXUp = true;
  }
  return {
    macdBearDiv: active(bearFire),
    macdBullDiv: active(bullFire),
    histXDown,
    histXUp,
  };
}

// ── Reporting ──

/** One evaluated trade: the book row + its per-param MACD flags + advisor state. */
interface Row {
  t: Trade;
  flags: Record<string, MacdFlags>; // key: "6/14/10"
  adv: AdvisorPairState | undefined;
}

function stats(rows: Row[]): { n: number; wr: number; sumR: number; pnl: number; net: number } {
  const n = rows.length;
  const wins = rows.filter((r) => (r.t.realizedR ?? 0) > 0);
  const sumR = rows.reduce((s, r) => s + (r.t.realizedR ?? 0), 0);
  const pnl = rows.reduce((s, r) => s + (r.t.pnlUsd ?? 0), 0);
  const saved = Math.abs(rows.filter((r) => (r.t.realizedR ?? 0) < 0).reduce((s, r) => s + (r.t.pnlUsd ?? 0), 0));
  const forgone = rows.filter((r) => (r.t.realizedR ?? 0) > 0).reduce((s, r) => s + (r.t.pnlUsd ?? 0), 0);
  return { n, wr: n ? (wins.length / n) * 100 : 0, sumR, pnl, net: saved - forgone };
}

function bucket(label: string, rows: Row[]): void {
  const s = stats(rows);
  if (!s.n) {
    console.log(`  ${label.padEnd(28)} no trades`);
    return;
  }
  console.log(
    `  ${label.padEnd(28)} ${String(s.n).padStart(3)}t  WR ${s.wr.toFixed(0).padStart(3)}%  sumR ${s.sumR >= 0 ? "+" : ""}${s.sumR.toFixed(1).padStart(6)}  PnL ${s.pnl >= 0 ? "+" : ""}$${Math.abs(s.pnl).toFixed(2).padStart(7)}  net-of-veto ${s.net >= 0 ? "+" : ""}$${s.net.toFixed(2)}`,
  );
}

// ── Shipped advisor baseline for the integration pass ──

function advisorCfg() {
  return {
    advisorVetoThreshold: 2,
    advisorLongThreshold: 2,
    advisorShortThreshold: 1,
    advisorDivergenceAgeBars: AGE_BARS,
    advisorVwapExtremePct: 3,
    advisorRsiExtreme: 70,
    advisorStrongWeight: 2,
    advisorWeakWeight: 0.5,
  };
}

async function main(): Promise<void> {
  const raw = JSON.parse(fs.readFileSync(TRADES_FILE, "utf8")) as Trade[];
  const trades = raw.filter(
    (t) =>
      t.book === "layer2" &&
      t.status === "closed" &&
      t.type &&
      typeof t.signalTime === "number" &&
      typeof t.realizedR === "number",
  );
  if (trades.length < 10) {
    console.error(`Only ${trades.length} usable trades — export first: bun convex run mining:getAllTrades > /tmp/trades-export.json`);
    process.exit(1);
  }
  const coins = [...new Set(trades.map((t) => t.coin))];
  console.log(`═══════════════════════════════════════════════════════════════`);
  console.log(`  MACD ADVISOR LAB — 4H MACD as an advisor vote`);
  console.log(`  ${trades.length} closed trades · ${coins.length} coins · age ${AGE_BARS} bars · hist-flip ≤${HIST_FLIP_BARS} bars`);
  console.log(`═══════════════════════════════════════════════════════════════\n`);

  const k4h = new Map<string, Awaited<ReturnType<typeof fetchKlines>>>();
  for (const coin of coins) {
    try {
      const k = await fetchKlines(coin, "4h", ADVISOR_BARS);
      if (k && k.length > 150) k4h.set(coin, k);
    } catch {
      /* skip coin */
    }
  }

  // Per-trade evaluation: MACD flags for every param set + shipped advisor state.
  const rows: Row[] = [];
  for (const t of trades) {
    const k = k4h.get(t.coin);
    if (!k) continue;
    const slice = k.filter((b) => b.closeTime <= t.signalTime!);
    if (slice.length < 150) continue;
    const win = slice.slice(-WINDOW);
    const flags: Record<string, MacdFlags> = {};
    for (const p of PARAM_SETS) flags[`${p.fast}/${p.slow}/${p.signal}`] = evalMacd(win, p);
    rows.push({ t, flags, adv: evaluateAdvisor(win, advisorCfg()) });
  }
  console.log(`evaluated ${rows.length} trades with full 4H context\n`);

  // ── Pass 1: per-flag bucket economics for the proposal params ──
  const PROPOSAL = PARAM_SETS[0];
  const pk = `${PROPOSAL.fast}/${PROPOSAL.slow}/${PROPOSAL.signal}`;
  console.log(`── MACD(${pk}) flag buckets — what a veto of each bucket does ──`);
  console.log(`  (net-of-veto = losses saved − wins forgone; positive = good veto)`);
  bucket("LONG: macd bear-div", rows.filter((r) => r.t.type === "LONG" && r.flags[pk].macdBearDiv));
  bucket("LONG: hist flip-down", rows.filter((r) => r.t.type === "LONG" && r.flags[pk].histXDown));
  bucket("SHORT: macd bull-div", rows.filter((r) => r.t.type === "SHORT" && r.flags[pk].macdBullDiv));
  bucket("SHORT: hist flip-up", rows.filter((r) => r.t.type === "SHORT" && r.flags[pk].histXUp));

  // ── Pass 2: parameter sweep on the strongest-looking flag family ──
  console.log(`\n── Parameter sweep (same buckets per param set) ──`);
  for (const p of PARAM_SETS) {
    const key = `${p.fast}/${p.slow}/${p.signal}`;
    console.log(`  MACD(${key}):`);
    bucket("    LONG: macd bear-div", rows.filter((r) => r.t.type === "LONG" && r.flags[key].macdBearDiv));
    bucket("    LONG: hist flip-down", rows.filter((r) => r.t.type === "LONG" && r.flags[key].histXDown));
    bucket("    SHORT: macd bull-div", rows.filter((r) => r.t.type === "SHORT" && r.flags[key].macdBullDiv));
    bucket("    SHORT: hist flip-up", rows.filter((r) => r.t.type === "SHORT" && r.flags[key].histXUp));
  }

  // ── Pass 3: integration — MACD votes added to the shipped weighted model ──
  console.log(`\n── Integration: MACD added to the shipped advisor (weighted 2/0.5, L≥2 / S≥1) ──`);
  const baseLong = rows.filter((r) => r.t.type === "LONG" && r.adv && r.adv.long.status === "veto");
  const baseShort = rows.filter((r) => r.t.type === "SHORT" && r.adv && r.adv.short.status === "veto");
  console.log(`  shipped advisor vetoes today: LONG ${baseLong.length}t (net ${stats(baseLong).net >= 0 ? "+" : ""}$${stats(baseLong).net.toFixed(2)}) · SHORT ${baseShort.length}t (net ${stats(baseShort).net >= 0 ? "+" : ""}$${stats(baseShort).net.toFixed(2)})`);

  const weights: Array<{ name: string; w: number }> = [
    { name: "weak (0.5)", w: 0.5 },
    { name: "normal (1)", w: 1 },
    { name: "strong (2)", w: 2 },
  ];
  for (const p of PARAM_SETS) {
    const key = `${p.fast}/${p.slow}/${p.signal}`;
    console.log(`  MACD(${key}):`);
    for (const { name, w } of weights) {
      // LONG votes: existing advisor votes + MACD bear flags at weight w each.
      const newLongVeto = rows.filter((r) => {
        if (r.t.type !== "LONG" || !r.adv) return false;
        if (r.adv.long.status === "veto") return false;
        const macdVotes = (r.flags[key].macdBearDiv ? w : 0) + (r.flags[key].histXDown ? w : 0);
        return r.adv.long.votes + macdVotes >= 2;
      });
      // SHORT votes: existing + MACD bull flags; threshold 1 → any single
      // MACD flag at any weight ≥ veto threshold fires only for new vetoes.
      const newShortVeto = rows.filter((r) => {
        if (r.t.type !== "SHORT" || !r.adv) return false;
        if (r.adv.short.status === "veto") return false;
        const macdVotes = (r.flags[key].macdBullDiv ? w : 0) + (r.flags[key].histXUp ? w : 0);
        return r.adv.short.votes + macdVotes >= 1;
      });
      const lNet = stats(newLongVeto).net;
      const sNet = stats(newShortVeto).net;
      const total = lNet + sNet;
      console.log(
        `    MACD as ${name.padEnd(11)} → new LONG vetoes ${String(newLongVeto.length).padStart(3)}t (net ${lNet >= 0 ? "+" : ""}$${lNet.toFixed(2)}) · new SHORT vetoes ${String(newShortVeto.length).padStart(2)}t (net ${sNet >= 0 ? "+" : ""}$${sNet.toFixed(2)}) · marginal ${total >= 0 ? "+" : ""}$${total.toFixed(2)}`,
      );
    }
  }

  // ── Pass 4: overlap check — does MACD just repeat existing flags? ──
  console.log(`\n── Overlap: MACD(${pk}) flags vs existing advisor flags (all evaluated trades) ──`);
  const both = rows.filter((r) => r.adv);
  const overlap = (macdOf: (f: MacdFlags) => boolean, advOf: (s: AdvisorPairState) => boolean) => {
    const bothFire = both.filter((r) => macdOf(r.flags[pk]) && advOf(r.adv!)).length;
    const macdOnly = both.filter((r) => macdOf(r.flags[pk]) && !advOf(r.adv!)).length;
    const advOnly = both.filter((r) => !macdOf(r.flags[pk]) && advOf(r.adv!)).length;
    return { bothFire, macdOnly, advOnly };
  };
  const oBear = overlap((f) => f.macdBearDiv || f.histXDown, (s) => s.rsiBear || s.obvBear || s.adBear || s.cmfBear);
  const oBull = overlap((f) => f.macdBullDiv || f.histXUp, (s) => s.rsiBull || s.obvBull || s.adBull || s.cmfBull);
  console.log(`  bear family: both ${oBear.bothFire} · MACD-only ${oBear.macdOnly} · advisor-only ${oBear.advOnly}`);
  console.log(`  bull family: both ${oBull.bothFire} · MACD-only ${oBull.macdOnly} · advisor-only ${oBull.advOnly}`);
  console.log(`  (MACD-only = the incremental coverage MACD brings; advisor-only = unchanged)`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
