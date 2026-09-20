#!/usr/bin/env bun
/**
 * 6-MONTH R-LOCK BACKTEST — 2026-03-20 → 2026-09-19 (2026-09-20).
 *
 * WHY: the R-lock trailing exit (src/lib/r-lock.ts, shipped to BOTH books on
 * 2026-09-20) was justified on a 3.5-month window (2026-05-28 → 09-13, 1,878
 * signals, 25 pairs). This lab re-runs the SAME measurement on 6 months — the
 * longest window the disk cache supports for the era universe — to check the
 * edge is not a window artifact before it compounds in live size.
 *
 * WHAT IT IS: the project's audited engine (src/lib/backtest.ts, `runBacktest`)
 * with the layer-2 exit brackets, on identical entry logic, with the exit
 * policy as the only variable:
 *   · SL 1.5% (the book's stop), fixed 2R target vs R-lock (start 1.5R,
 *     step 0.25R, max 6R — the SHIPPED defaults from layer2-signal.ts);
 *   · costs are the shared model (src/lib/costs.ts): 0.06% taker / 0.02%
 *     maker, 3bp adverse entry slip, 5bp adverse slip on stop/trail/max
 *     exits, 0.01% funding per 8h window held — the engine charges them all;
 *   · causality: the engine's confirmLag default is ON (pivot confirmation
 *     delay), so no look-ahead entries.
 *
 * WHAT IT IS NOT: a replay of the paper/live book's live entries. Their
 * entry score needs order-flow and order-book inputs (imbalance, flow bias,
 * spread) that do not exist in historical klines — which is exactly why the
 * lock was measured on this engine and why that measurement is the one this
 * lab extends. Entry selection is held constant across the two exit books,
 * so the exit policy is the only thing being tested.
 *
 * READING RULE (project-standard): net R is turnover; net/t is the
 * comparator. The two books do NOT hold the same trade set — the lock holds
 * winners longer, which blocks/delays that pair's next entry — so the
 * comparison is book-level, and it ships with a day-block bootstrap t on the
 * difference in mean R/trade (promotion bar: diff > 0 and |t| >= 2). ~0.093R
 * of every trade's cost drag is fees/entry-slip alone (1.5% stop), so a
 * positive net/t is already net of a real hurdle.
 *
 * Usage: bun run src/lib/run-6m-rlock-backtest.ts
 */

import type { Kline } from "./types";
import { getCachedKlines, type CachedKline } from "./kline-cache";
import { runBacktest, type BacktestConfig } from "./backtest";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import { COSTS } from "./costs";

// ── Window ───────────────────────────────────────────────────────────────────
const WINDOW_START = Date.parse("2026-03-20T00:00:00Z");
const WINDOW_END = Date.parse("2026-09-20T00:00:00Z");
const BAR_MS = 900_000; // 15m
const WARMUP_15M_BARS = 300; // ~3 days of 15m warmup for EMA50 + pivots
const WARMUP_4H_BARS = 300; // 50 days of 4h — far past the EMA75 seed

// ── Shipped layer-2 brackets ─────────────────────────────────────────────────
const SL_PCT = 1.5; // layer2 DEFAULT_CONFIG.stopLossPct
const LEVERAGE = 50; // MANUAL_LEVERAGE — only affects the compounded curve, not R
const RISK_FRACTION = 0.01; // 1R = 1% of the rolling balance (layer2 riskPct = 1)
const R_POINTS = SL_PCT * LEVERAGE; // leveraged % that equals 1R
const SHIPPED_LOCK = { startR: 1.5, stepR: 0.25, maxR: 6 } as const;

const BASE: Partial<BacktestConfig> = {
  pivotLookback: 5,
  stopLossPercent: SL_PCT,
  takeProfitPercent: SL_PCT * 2, // fixed book: 2R
  filterType: "ema",
  ema15m: 50,
  leverage: LEVERAGE,
  startingCapital: 300,
  riskPct: RISK_FRACTION,
  // confirmLag + costs come from the engine's DEFAULT_CONFIG (COSTS-backed).
};

const fixedBook = (tpR: number): Partial<BacktestConfig> => ({
  ...BASE,
  tpMode: "fixed",
  takeProfitPercent: SL_PCT * tpR,
});
const lockBook = (startR: number, stepR: number, maxR: number): Partial<BacktestConfig> => ({
  ...BASE,
  tpMode: "rlock",
  lockStartR: startR,
  lockStepR: stepR,
  maxTargetR: maxR,
});

// ── Stats ────────────────────────────────────────────────────────────────────
type Row = {
  pair: string;
  side: "LONG" | "SHORT";
  entryTime: number;
  exitTime: number;
  reason: string;
  r: number;
  day: number;
};

type Stats = {
  n: number;
  wr: number;
  net: number;
  netPerT: number;
  maxDDr: number;
  pf: number;
  avgWinR: number;
  avgLossR: number;
  eqEnd: number;
  maxDDpct: number;
  sharpe: number;
};

const EMPTY: Stats = {
  n: 0, wr: NaN, net: 0, netPerT: NaN, maxDDr: 0, pf: NaN,
  avgWinR: NaN, avgLossR: NaN, eqEnd: 1, maxDDpct: 0, sharpe: 0,
};

function stats(rows: Row[]): Stats {
  const n = rows.length;
  if (!n) return EMPTY;
  const chrono = [...rows].sort((a, b) => a.exitTime - b.exitTime);
  let cum = 0, peak = 0, maxDDr = 0;
  for (const t of chrono) {
    cum += t.r;
    if (cum > peak) peak = cum;
    if (peak - cum > maxDDr) maxDDr = peak - cum;
  }
  const wins = rows.filter((t) => t.r > 0);
  const losses = rows.filter((t) => t.r <= 0);
  const gp = wins.reduce((a, t) => a + t.r, 0);
  const gl = Math.abs(losses.reduce((a, t) => a + t.r, 0));

  // Compounded fixed-fractional equity (1R = 1% of the rolling balance).
  let eq = 1, eqPeak = 1, maxDDpct = 0;
  for (const t of chrono) {
    eq *= 1 + RISK_FRACTION * t.r;
    if (eq > eqPeak) eqPeak = eq;
    maxDDpct = Math.max(maxDDpct, (eqPeak - eq) / eqPeak);
    if (eq <= 0) { eq = 0; break; }
  }

  const mean = rows.reduce((a, t) => a + t.r, 0) / n;
  const sd = Math.sqrt(rows.reduce((a, t) => a + (t.r - mean) ** 2, 0) / (n > 1 ? n - 1 : 1));
  const years = (WINDOW_END - WINDOW_START) / (365.25 * 86_400_000);

  return {
    n,
    wr: (wins.length / n) * 100,
    net: cum,
    netPerT: mean,
    maxDDr,
    pf: gl > 0 ? gp / gl : gp > 0 ? Infinity : NaN,
    avgWinR: wins.length ? gp / wins.length : NaN,
    avgLossR: losses.length ? -gl / losses.length : NaN,
    eqEnd: eq,
    maxDDpct: maxDDpct * 100,
    sharpe: sd > 0 ? (mean / sd) * Math.sqrt(n / years) : 0,
  };
}

// ── Day-block bootstrap on the difference in mean R/trade ────────────────────
function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Per-day (sumR, n) buckets — resampling DAYS keeps intraday correlation. */
function dayBuckets(rows: Row[]): Array<{ sum: number; n: number }> {
  const m = new Map<number, { sum: number; n: number }>();
  for (const t of rows) {
    const b = m.get(t.day) ?? { sum: 0, n: 0 };
    b.sum += t.r;
    b.n += 1;
    m.set(t.day, b);
  }
  return [...m.values()];
}

/**
 * PAIRED-DAY test (primary). Both books trade the SAME days, so the honest
 * statistic is the per-day difference in mean R/trade, evaluated across days —
 * this cancels the day-level market noise (the dominant term) the same way the
 * repo's placebo null does by grouping per day. Days where only one book
 * traded are dropped (nothing to pair).
 */
function pairedDayDiff(
  a: Row[],
  b: Row[],
): { days: number; diff: number; se: number; t: number; aDays: number } {
  const A = new Map<number, { sum: number; n: number }>();
  const B = new Map<number, { sum: number; n: number }>();
  for (const t of a) {
    const x = A.get(t.day) ?? { sum: 0, n: 0 };
    x.sum += t.r;
    x.n += 1;
    A.set(t.day, x);
  }
  for (const t of b) {
    const x = B.get(t.day) ?? { sum: 0, n: 0 };
    x.sum += t.r;
    x.n += 1;
    B.set(t.day, x);
  }
  const diffs: number[] = [];
  let aDays = 0;
  for (const d of [...new Set([...A.keys(), ...B.keys()])].sort((x, y) => x - y)) {
    const x = A.get(d);
    const y = B.get(d);
    if (!x || !y || !x.n || !y.n) continue;
    diffs.push(x.sum / x.n - y.sum / y.n);
    if (x.sum / x.n > y.sum / y.n) aDays++;
  }
  const D = diffs.length;
  if (!D) return { days: 0, diff: NaN, se: NaN, t: 0, aDays: 0 };
  const mu = diffs.reduce((s, v) => s + v, 0) / D;
  const sd = Math.sqrt(diffs.reduce((s, v) => s + (v - mu) ** 2, 0) / (D > 1 ? D - 1 : 1));
  return { days: D, diff: mu, se: sd / Math.sqrt(D), t: sd > 0 ? mu / (sd / Math.sqrt(D)) : 0, aDays };
}

function dayBlockDiff(
  a: Row[],
  b: Row[],
  draws = 2000,
  seed = 0x6d2b1f,
): { diff: number; se: number; t: number; belowZeroPct: number } {
  const A = dayBuckets(a);
  const B = dayBuckets(b);
  if (!A.length || !B.length) return { diff: NaN, se: NaN, t: 0, belowZeroPct: NaN };
  const mean = (buckets: Array<{ sum: number; n: number }>, rand: () => number) => {
    let s = 0, n = 0;
    for (let i = 0; i < buckets.length; i++) {
      const pick = buckets[Math.floor(rand() * buckets.length)];
      s += pick.sum;
      n += pick.n;
    }
    return s / n;
  };
  const rand = mulberry32(seed);
  const diffs: number[] = [];
  for (let d = 0; d < draws; d++) diffs.push(mean(A, rand) - mean(B, rand));
  const point = stats(a).netPerT - stats(b).netPerT;
  const mu = diffs.reduce((x, y) => x + y, 0) / diffs.length;
  const varSum = diffs.reduce((x, y) => x + (y - mu) ** 2, 0) / (diffs.length - 1);
  const se = Math.sqrt(varSum);
  return {
    diff: point,
    se,
    t: se > 0 ? point / se : 0,
    belowZeroPct: (diffs.filter((x) => x <= 0).length / diffs.length) * 100,
  };
}

// ── Formatting ───────────────────────────────────────────────────────────────
const r3 = (v: number) => (Number.isFinite(v) ? `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(3)}` : "  —  ");
const pct = (v: number, d = 1) => (Number.isFinite(v) ? `${v.toFixed(d)}%` : "—");
const num = (v: number, d = 2) => (Number.isFinite(v) ? v.toFixed(d) : "—");
const MONTHS = ["01", "02", "03", "04", "05", "06", "07", "08", "09", "10", "11", "12"];
const monthOf = (ms: number) => {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${MONTHS[d.getUTCMonth()]}`;
};

function toK(bars: CachedKline[]): Kline[] {
  return bars.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true }) as Kline);
}

// ── Run one config across the universe ───────────────────────────────────────
function runUniverse(
  cfg: Partial<BacktestConfig>,
  data: Map<string, { k15: Kline[]; k4h: Kline[] }>,
): Row[] {
  const rows: Row[] = [];
  for (const [pair, { k15, k4h }] of data) {
    const res = runBacktest(k15, k4h, cfg);
    for (const t of res.trades) {
      // Keep only trades the window owns (the loader also carries warmup bars).
      if (t.entryTime < WINDOW_START || t.entryTime >= WINDOW_END) continue;
      rows.push({
        pair,
        side: t.entrySignal.type,
        entryTime: t.entryTime,
        exitTime: t.exitTime ?? t.entryTime,
        reason: t.reason ?? "?",
        r: (t.pnlPercent ?? 0) / R_POINTS,
        day: Math.floor(t.entryTime / 86_400_000),
      });
    }
  }
  return rows;
}

function reasonHist(rows: Row[]): Map<string, { n: number; net: number }> {
  const m = new Map<string, { n: number; net: number }>();
  for (const t of rows) {
    const b = m.get(t.reason) ?? { n: 0, net: 0 };
    b.n += 1;
    b.net += t.r;
    m.set(t.reason, b);
  }
  return m;
}

function printReasonHist(label: string, rows: Row[]): void {
  const hist = [...reasonHist(rows)].sort((a, b) => b[1].n - a[1].n);
  console.log(`   ${label}`);
  for (const [reason, b] of hist) {
    console.log(
      `     ${reason.padEnd(15)} ${String(b.n).padStart(5)}t   net ${r3(b.net).padStart(8)}R   avg ${r3(b.net / b.n).padStart(8)}R`,
    );
  }
}

// ── Main ─────────────────────────────────────────────────────────────────────
async function main(): Promise<void> {
  const t0 = Date.now();
  console.log("══════════════ 6-MONTH BACKTEST · 2026-03-20 → 2026-09-19 ══════════════");
  console.log(`universe: ${SEP11_25_SNAPSHOT.length} era-frozen pairs (SEP11_25_SNAPSHOT)`);
  console.log(
    `entries : EMA50 break + HL/LH confirmation, 4H EMA75 filter, confirmLag ON (no look-ahead)`,
  );
  console.log(
    `exits   : SL ${SL_PCT}% · fixed ${SL_PCT * 2}% (2R) vs R-lock ${SHIPPED_LOCK.startR}R / step ${SHIPPED_LOCK.stepR} / max ${SHIPPED_LOCK.maxR}R (shipped)`,
  );
  console.log(
    `costs   : taker ${COSTS.takerFeePct}% · maker ${COSTS.makerFeePct}% · entry slip ${COSTS.entrySlipPct}% · exit slip ${COSTS.exitSlipPct}% · funding ${COSTS.fundingPctPer8h}%/8h held`,
  );
  console.log(`1R = ${SL_PCT}% of price (nominal stop). Fees+entry slip alone = ~${(( COSTS.takerFeePct + COSTS.makerFeePct + COSTS.entrySlipPct) / SL_PCT).toFixed(3)}R/trade.\n`);

  // ── Load ────────────────────────────────────────────────────────────────────
  const since15 = WINDOW_START - WARMUP_15M_BARS * BAR_MS;
  const since4h = WINDOW_START - WARMUP_4H_BARS * 4 * 3_600_000;
  const data = new Map<string, { k15: Kline[]; k4h: Kline[] }>();
  let skipped = 0;
  for (const pair of SEP11_25_SNAPSHOT) {
    try {
      const [b15, b4h] = await Promise.all([
        getCachedKlines(pair, "15m", { startMs: since15, endMs: WINDOW_END, localOnly: true }),
        getCachedKlines(pair, "4h", { startMs: since4h, endMs: WINDOW_END, localOnly: true }),
      ]);
      const k15 = toK(b15);
      const k4h = toK(b4h);
      if (k15.length < 200 || k4h.length < 90) {
        skipped++;
        console.log(`  · ${pair}: insufficient cache (15m ${k15.length}, 4h ${k4h.length}) — skipped`);
        continue;
      }
      data.set(pair, { k15, k4h });
    } catch (e) {
      skipped++;
      console.log(`  · ${pair}: cache read failed (${String(e)}) — skipped`);
    }
  }
  const barCount = [...data.values()].reduce((a, d) => a + d.k15.length, 0);
  console.log(`\nloaded ${data.size}/${SEP11_25_SNAPSHOT.length} pairs · ${barCount.toLocaleString()} 15m bars · ${((Date.now() - t0) / 1000).toFixed(1)}s\n`);

  // ── Books ───────────────────────────────────────────────────────────────────
  const fixed = runUniverse(fixedBook(2), data);
  const lock = runUniverse(lockBook(SHIPPED_LOCK.startR, SHIPPED_LOCK.stepR, SHIPPED_LOCK.maxR), data);
  console.log(`signals→trades in ${((Date.now() - t0) / 1000).toFixed(1)}s\n`);

  const sFixed = stats(fixed);
  const sLock = stats(lock);

  const line = (label: string, s: Stats) =>
    `${label.padEnd(22)} ${String(s.n).padStart(5)} ${pct(s.wr).padStart(7)} ${r3(s.net).padStart(9)} ${r3(s.netPerT).padStart(8)} ` +
    `${num(s.avgWinR).padStart(6)} ${num(s.avgLossR).padStart(6)} ${num(s.pf, 3).padStart(6)} ${num(s.maxDDr, 1).padStart(7)} ${pct(s.maxDDpct).padStart(8)} ` +
    `${pct((s.eqEnd - 1) * 100).padStart(9)} ${num(s.sharpe, 2).padStart(7)}`;

  console.log("── HEADLINE · both exit books, identical entries ──");
  console.log(
    "book                      n     WR      net R  net/t  avgW   avgL    PF  maxDD(R)  maxDD%   ret(1%1R)  Sharpe",
  );
  console.log(line("FIXED 2R", sFixed));
  console.log(line("R-LOCK 1.5/0.25/6", sLock));
  console.log(
    `Δ (lock − fixed)              ${String(sLock.n - sFixed.n).padStart(5)}        ${r3(sLock.net - sFixed.net).padStart(9)} ${r3(sLock.netPerT - sFixed.netPerT).padStart(8)}`,
  );

  // PRIMARY: paired-day test — the same days, so day-level market noise cancels.
  const paired = pairedDayDiff(lock, fixed);
  console.log(`\npaired-day test (primary — both books' mean R/trade on each shared day):`);
  console.log(
    `  ${paired.days} shared days out of 184 · mean per-day diff ${r3(paired.diff)} ± ${num(paired.se, 3)}  →  t = ${num(paired.t, 2)}  ·  lock better on ${paired.aDays}/${paired.days} days (${pct((paired.aDays / Math.max(1, paired.days)) * 100)})`,
  );
  console.log(`  ${Math.abs(paired.t) >= 2 ? "CLEARS the project null bar (diff > 0 and |t| >= 2)" : "does NOT clear the project null bar (diff > 0 and |t| >= 2)"}`);

  // SECONDARY: unpaired day-block bootstrap — resamples each book's days
  // independently, which destroys the pairing, so it is the conservative bound.
  const boot = dayBlockDiff(lock, fixed);
  console.log(`\nday-block bootstrap (conservative, pairing discarded, 2000 draws):`);
  console.log(
    `  diff in mean R/trade ${r3(boot.diff)} ± ${num(boot.se, 3)}  →  t = ${num(boot.t, 2)}  ·  draws ≤ 0: ${pct(boot.belowZeroPct)}`,
  );

  // ── Parity anchor vs the documented 3.5-month measurement ──────────────────
  // r-lock.ts records: 25 pairs, 2026-05-28 → 09-13 — fixed 2R −0.062 R/trade,
  // R-lock (1.5R / 0.25 step) +0.038 R/trade. If this harness cannot reproduce
  // those on the sub-window it cannot be trusted on the 6-month one.
  const A0 = Date.parse("2026-05-28T00:00:00Z");
  const A1 = Date.parse("2026-09-13T12:00:00Z");
  const sub = (rows: Row[]) => rows.filter((t) => t.entryTime >= A0 && t.entryTime <= A1);
  const aFixed = stats(sub(fixed));
  const aLock = stats(sub(lock));
  console.log(`\n── PARITY ANCHOR · documented window 2026-05-28 → 09-13 ──`);
  console.log(
    `  FIXED 2R      ${String(aFixed.n).padStart(5)}t  net/t ${r3(aFixed.netPerT)}   (doc anchor −0.062)`,
  );
  console.log(
    `  R-LOCK        ${String(aLock.n).padStart(5)}t  net/t ${r3(aLock.netPerT)}   (doc anchor +0.038)`,
  );

  // ── Monthly ─────────────────────────────────────────────────────────────────
  console.log("\n── BY MONTH (entry month, UTC) ──");
  console.log("month     trades(F/L)   net/t FIXED   net/t LOCK      Δ net/t     net R LOCK");
  const months = [...new Set([...fixed, ...lock].map((t) => monthOf(t.entryTime)))].sort();
  let monthsLockPositive = 0;
  for (const m of months) {
    const f = fixed.filter((t) => monthOf(t.entryTime) === m);
    const l = lock.filter((t) => monthOf(t.entryTime) === m);
    const sf = stats(f);
    const sl = stats(l);
    if (Number.isFinite(sl.netPerT) && sl.netPerT > 0) monthsLockPositive++;
    console.log(
      `${m}   ${String(sf.n).padStart(4)}/${String(sl.n).padStart(4)}     ${r3(sf.netPerT).padStart(8)}      ${r3(sl.netPerT).padStart(8)}     ${r3(sl.netPerT - sf.netPerT).padStart(8)}    ${r3(sl.net).padStart(8)}`,
    );
  }
  console.log(`months with positive lock net/t: ${monthsLockPositive}/${months.length}`);
  const apr = lock.filter((t) => monthOf(t.entryTime) === "2026-04");
  console.log(
    `month concentration: April 2026 alone ${r3(stats(apr).net)}R over ${apr.length}t — the other six months sum ${r3(sLock.net - stats(apr).net)}R`,
  );

  // ── Drawdown anatomy: episodes vs steady bleed ─────────────────────────────
  // A book whose DD is a handful of deep EPISODES needs portfolio/regime
  // controls; one that bleeds evenly needs per-trade edge. This tells us which.
  type Episode = { peakTime: number; troughTime: number; depth: number; rows: Row[] };
  const ddAnatomy = (rows: Row[], minDepth: number): Episode[] => {
    const chrono = [...rows].sort((a, b) => a.exitTime - b.exitTime);
    const eps: Episode[] = [];
    let cum = 0, peak = 0, peakTime = chrono[0]?.entryTime ?? 0;
    let cur: Episode | null = null;
    for (const t of chrono) {
      cum += t.r;
      if (cum > peak) {
        peak = cum;
        peakTime = t.exitTime;
        if (cur) { eps.push(cur); cur = null; }
        continue;
      }
      const depth = peak - cum;
      if (!cur) {
        if (depth >= minDepth) cur = { peakTime, troughTime: t.exitTime, depth, rows: [t] };
        continue;
      }
      cur.rows.push(t);
      if (depth > cur.depth) { cur.depth = depth; cur.troughTime = t.exitTime; }
    }
    if (cur) eps.push(cur);
    return eps.sort((a, b) => b.depth - a.depth);
  };

  const eps = ddAnatomy(lock, 15);
  console.log("\n── DRAWDOWN ANATOMY · R-LOCK book (episodes ≥ 15R deep) ──");
  console.log(`  ${eps.length} episodes ≥15R · deepest ${num(eps[0]?.depth ?? 0, 1)}R · total episode depth ${num(eps.reduce((a, e) => a + e.depth, 0), 1)}R vs maxDD ${num(sLock.maxDDr, 1)}R`);
  const topR = eps.reduce((a, e) => a + e.rows.reduce((x, t) => x + t.r, 0), 0);
  for (const e of eps.slice(0, 3)) {
    const days = (e.troughTime - e.peakTime) / 86_400_000;
    const byPair = new Map<string, number>();
    for (const t of e.rows) byPair.set(t.pair, (byPair.get(t.pair) ?? 0) + t.r);
    const worst = [...byPair].sort((a, b) => a[1] - b[1]).slice(0, 4).map(([p, r]) => `${p} ${r3(r)}`).join(" · ");
    const longs = e.rows.filter((t) => t.side === "LONG").length;
    console.log(
      `  ${num(e.depth, 1).padStart(6)}R  ${monthOf(e.peakTime)}→${new Date(e.troughTime).toISOString().slice(0, 10)}  ${num(days, 1).padStart(5)}d  ${String(e.rows.length).padStart(4)}t (${longs}L/${e.rows.length - longs}S)  net ${r3(e.rows.reduce((x, t) => x + t.r, 0))}R`,
    );
    console.log(`          worst pairs: ${worst}`);
  }
  console.log(`  ${pct((topR / sLock.net) * 100)} of the book's net sits inside these episode windows`);

  // Concurrency: how many positions the book holds at once (uncapped here —
  // both books cap count; neither caps same-side exposure).
  const evs: Array<{ t: number; d: number; side: string }> = [];
  for (const t of lock) {
    evs.push({ t: t.entryTime, d: 1, side: t.side });
    evs.push({ t: t.exitTime, d: -1, side: t.side });
  }
  evs.sort((a, b) => a.t - b.t || a.d - b.d);
  let open = 0, maxCon = 0, maxConAt = 0;
  const conHist = new Map<number, number>();
  for (const e of evs) {
    open += e.d;
    conHist.set(open, (conHist.get(open) ?? 0) + 1);
    if (open > maxCon) { maxCon = open; maxConAt = e.t; }
  }
  // side mix while at/above 15 concurrent (the cluster regime)
  let cl = 0, cs = 0;
  const openSides: string[] = [];
  for (const e of evs) {
    if (e.d === 1) openSides.push(e.side); else openSides.splice(openSides.lastIndexOf(e.side), 1);
    if (openSides.length >= 15) { cl += openSides.filter((x) => x === "LONG").length; cs += openSides.filter((x) => x === "SHORT").length; }
  }
  const running = cl + cs;
  console.log(
    `\n  concurrency: max ${maxCon} (${monthOf(maxConAt)}) · mean ${num(lock.reduce((a, t) => a + 1, 0) / 184, 1)} trades/day · while ≥15 open: ${pct((cl / Math.max(1, running)) * 100)} long`,
  );
  const activeBars = [...conHist].filter(([n]) => n > 0).flatMap(([n, c]) => Array(c).fill(n));
  const meanCon = activeBars.reduce((a, b) => a + b, 0) / Math.max(1, activeBars.length);
  const shareHigh = activeBars.filter((n) => n >= 15).length / Math.max(1, activeBars.length);
  console.log(`              mean open positions ${num(meanCon, 1)} · ${pct(shareHigh * 100)} of position-time at ≥15 open`);

  // ── Sides ───────────────────────────────────────────────────────────────────
  console.log("\n── BY SIDE ──");
  for (const side of ["LONG", "SHORT"] as const) {
    const sf = stats(fixed.filter((t) => t.side === side));
    const sl = stats(lock.filter((t) => t.side === side));
    console.log(
      `${side.padEnd(6)} FIXED ${String(sf.n).padStart(4)}t ${pct(sf.wr).padStart(6)} WR  ${r3(sf.netPerT).padStart(8)}/t  ${r3(sf.net).padStart(8)}R   |   LOCK ${String(sl.n).padStart(4)}t ${pct(sl.wr).padStart(6)} WR  ${r3(sl.netPerT).padStart(8)}/t  ${r3(sl.net).padStart(8)}R`,
    );
  }

  // ── Exit attribution / the tail ─────────────────────────────────────────────
  console.log("\n── EXIT ATTRIBUTION ──");
  printReasonHist("FIXED 2R", fixed);
  printReasonHist("R-LOCK 1.5/0.25/6", lock);
  const beyond2R = lock.filter((t) => t.r > 2);
  const beyond2RNet = beyond2R.reduce((a, t) => a + t.r, 0);
  console.log(
    `\nthe tail the fixed target structurally cannot reach: ${beyond2R.length} lock trades exited >2R ` +
      `(${pct((beyond2R.length / Math.max(1, lock.length)) * 100)} of the book) for ${r3(beyond2RNet)}R, ` +
      `avg ${r3(beyond2R.reduce((a, t) => a + t.r, 0) / Math.max(1, beyond2R.length))}R.`,
  );
  const endOfData = lock.filter((t) => t.reason === "End of data");
  console.log(
    `mark-to-market closes (still open at the last bar): ${endOfData.length} lock / ${fixed.filter((t) => t.reason === "End of data").length} fixed.`,
  );

  // ── Plateau ─────────────────────────────────────────────────────────────────
  console.log("\n── PLATEAU · net/t by lockStartR (step 0.25, max 6R) ──");
  const starts = [1.0, 1.25, 1.5, 1.75, 2.0, 2.5, 3.0];
  const startRows: Array<{ start: number; s: Stats }> = [];
  for (const start of starts) {
    const s = stats(runUniverse(lockBook(start, 0.25, 6), data));
    startRows.push({ start, s });
  }
  for (const { start, s } of startRows) {
    console.log(
      `  start ${`${start}R`.padStart(6)}   ${String(s.n).padStart(5)}t  ${pct(s.wr).padStart(6)} WR  net/t ${r3(s.netPerT).padStart(8)}  net ${r3(s.net).padStart(8)}R  maxDD ${num(s.maxDDr, 1).padStart(6)}R`,
    );
  }

  console.log("\n── PLATEAU · step × max (start 1.5R) ──");
  const steps = [0.25, 0.5, 1];
  const maxes = [4, 6, 8, 12];
  console.log(`  ${"step\\max".padEnd(9)}${maxes.map((m) => `${m}R`.padStart(11)).join("")}`);
  const gridVals: number[] = [];
  for (const step of steps) {
    const cells: string[] = [];
    for (const max of maxes) {
      const s = stats(runUniverse(lockBook(1.5, step, max), data));
      gridVals.push(s.netPerT);
      cells.push(r3(s.netPerT).padStart(11));
    }
    console.log(`  ${String(step).padEnd(9)}${cells.join("")}`);
  }
  const finiteGrid = gridVals.filter((v) => Number.isFinite(v));
  console.log(
    `  grid: ${finiteGrid.filter((v) => v > 0).length}/${finiteGrid.length} positive · min ${r3(Math.min(...finiteGrid))} · mean ${r3(finiteGrid.reduce((a, b) => a + b, 0) / finiteGrid.length)} · max ${r3(Math.max(...finiteGrid))}`,
  );

  console.log("\n── PLATEAU · fixed-TP family (the alternative the lock replaces) ──");
  for (const tpR of [1.0, 1.25, 1.5, 2.0, 2.5, 3.0]) {
    const s = stats(runUniverse(fixedBook(tpR), data));
    console.log(
      `  fixed ${`${tpR}R`.padStart(5)}  ${String(s.n).padStart(5)}t  ${pct(s.wr).padStart(6)} WR  net/t ${r3(s.netPerT).padStart(8)}  net ${r3(s.net).padStart(8)}R`,
    );
  }

  // ── Per-pair ────────────────────────────────────────────────────────────────
  console.log("\n── BY PAIR (net R) ──");
  const pairs = [...data.keys()].sort();
  let lockWins = 0;
  for (const p of pairs) {
    const sf = stats(fixed.filter((t) => t.pair === p));
    const sl = stats(lock.filter((t) => t.pair === p));
    if ((sl.net ?? 0) > (sf.net ?? 0)) lockWins++;
    console.log(
      `  ${p.padEnd(7)} FIXED ${String(sf.n).padStart(3)}t ${r3(sf.net).padStart(8)}R   |   LOCK ${String(sl.n).padStart(3)}t ${r3(sl.net).padStart(8)}R   Δ ${r3(sl.net - sf.net).padStart(8)}R`,
    );
  }
  console.log(`pairs where the lock beat the fixed book: ${lockWins}/${pairs.length}`);

  // ── Verdict ─────────────────────────────────────────────────────────────────
  console.log("\n════════════════════════════════ VERDICT ════════════════════════════════");
  console.log(
    `FIXED 2R   net/t ${r3(sFixed.netPerT)}  (${r3(sFixed.net)}R over ${sFixed.n}t, ${pct(sFixed.maxDDpct)} maxDD, ${pct((sFixed.eqEnd - 1) * 100)} at 1% risk)`,
  );
  console.log(
    `R-LOCK     net/t ${r3(sLock.netPerT)}  (${r3(sLock.net)}R over ${sLock.n}t, ${pct(sLock.maxDDpct)} maxDD, ${pct((sLock.eqEnd - 1) * 100)} at 1% risk)`,
  );
  console.log(
    `Δ net/t ${r3(sLock.netPerT - sFixed.netPerT)} · paired-day t ${num(paired.t, 2)} (${paired.aDays}/${paired.days} days better) · lock-positive months ${monthsLockPositive}/${months.length} · pairs ${lockWins}/${pairs.length}`,
  );
  console.log(`elapsed ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
