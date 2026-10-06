#!/usr/bin/env bun
/**
 * STALL RULE BACKTEST — Rule F (block LONG when pair-1h down + BTC-1h up, or
 * signal-bar ATR% < 0.6) and fallback Rule B (the conjunction without the ATR
 * leg), priced on the 6-month harness (2026-03-20 → 2026-09-19, R-LOCK exit).
 *
 * WHY IT EXISTS. Ledger pricing on the recorded 543-trade book (2026-09-13 →
 * 10-06) found the poison cohort for "continuation that stopped continuing":
 * 15m-momentum LONGs taken while the pair's 1h trends down AND BTC trends up
 * kept-book r/t 0.255 → 0.320 with both halves positive, and adding the
 * stall-tape leg (ATR% < 0.6) lifted r/t to 0.352, halved maxDD (41.4 → 20.2R)
 * and stayed positive in the drawdown window (+16.4R vs book −14.15R,
 * day-paired t = 2.74). That is IN-SAMPLE on one 22-day regime — the same
 * stage where 9 prior entry levers looked good and died OOS. This lab puts
 * the conjunction through the audited `entryVeto` hook (backtest.ts) so the
 * book is RE-SIMULATED with freed slots, with IS/OOS halves and the
 * promotion bar enforced.
 *
 * SAME HARNESS as run-stretch-floor-backtest.ts (window, universe, cost
 * model, confirmLag, R-LOCK exit, stats, paired-day test).
 *
 * FEATURE SEMANTICS (mirror src/convex/paperTrading.ts buildTradeEnrichment):
 *   htfTrend1h: pair 1h closes (≤60 bars, causal prefix at the signal bar),
 *     EMA20 seeded on the first close (k = 2/21); ema vs second-to-last
 *     close → up / down / flat. Needs ≥20 bars else fail-OPEN (allow).
 *   btcTrendAtEntry: BTC 1h prefix (≤720 bars), EMA20 per-bar slopes, current
 *     slope vs p33/p67 of its own history → up / down / chop. <20 bars → OPEN.
 *   atrPctAtEntry: computeAtrPct (src/lib/mexc/indicators.ts — the same fn
 *     the engine imports) over the causal 15m prefix. <15 bars → OPEN.
 * All reads use bars CLOSED at/before the signal bar — nothing peeks.
 *
 * PRE-REGISTRATION (named before the run):
 *   PRIMARY: Rule F — block LONG when (htf down AND btc up) OR (ATR% < 0.6).
 *     The ATR leg applies to BOTH sides (faithful to the ledger pricing,
 *     where the ATR cut was side-blind; SHORTs are 31/543 so the leg is
 *     LONG-dominated either way).
 *   FALLBACK: Rule B — the conjunction alone (LONG-only).
 *   EXPLORATORY (never a promotion basis): each leg alone (htf-leg only,
 *     btc-leg alone is meaningless — priced as LONG+htfDown for attribution,
 *     ATR leg alone), and Rule F LONG-only (ATR leg side-restricted).
 *   CONTROL: ATR% < −1 (impossible) — must block ~0 trades. If it "lifts"
 *     the book, the harness is flattering and every arm is unreadable.
 *
 * ⚠ WHAT THIS BOOK IS. `ema15m: 50` — the ORIGINAL EMA-break core, not
 * layer2's scored entry. The proxy every gate in this project has been judged
 * on. The cohort table re-reads the ledger claim on THIS book. Stated, not
 * hidden.
 *
 * Anchors (abort if anchor 1 fails): gate-OFF must reproduce the documented
 * 6-month numbers (lock 3,212t ±60, +0.026 R/t ±0.005); fixed-2R reported too
 * (3,071t, −0.065).
 *
 * Promotion bar: PRIMARY Δ net/t > 0 AND paired-day |t| ≥ 2, holding in BOTH
 * halves (IS/OOS split at the median day). 7 arms tested — multiple-arm
 * inflation stated, PRIMARY is the only promotion basis.
 *
 * Usage: bun run backtest:stallrule
 */

import type { Kline } from "./types";
import { getCachedKlines, type CachedKline } from "./kline-cache";
import { runBacktest, type BacktestConfig } from "./backtest";
import { computeAtrPct } from "./mexc/indicators";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";

// ── Window / universe — byte-identical to the 6m / stretch harness ───────────
const WINDOW_START = Date.parse("2026-03-20T00:00:00Z");
const WINDOW_END = Date.parse("2026-09-20T00:00:00Z");
const BAR_MS = 900_000;
const WARMUP_15M_BARS = 300;
const WARMUP_4H_BARS = 300;
// BTC-1h prefix for the percentile read (engine fetches 720 1h bars ≈ 30d).
const BTC_WARMUP_MS = 35 * 86_400_000;

// ── Shipped layer-2 brackets (identical to the 6m harness) ───────────────────
const SL_PCT = 1.5;
const LEVERAGE = 50;
const RISK_FRACTION = 0.01;
const R_POINTS = SL_PCT * LEVERAGE;
const SHIPPED_LOCK = { startR: 1.5, stepR: 0.25, maxR: 6 } as const;

const BASE: Partial<BacktestConfig> = {
  pivotLookback: 5,
  stopLossPercent: SL_PCT,
  takeProfitPercent: SL_PCT * 2,
  filterType: "ema",
  ema15m: 50,
  leverage: LEVERAGE,
  startingCapital: 300,
  riskPct: RISK_FRACTION,
};

const lockBook = (): Partial<BacktestConfig> => ({
  ...BASE,
  tpMode: "rlock",
  lockStartR: SHIPPED_LOCK.startR,
  lockStepR: SHIPPED_LOCK.stepR,
  maxTargetR: SHIPPED_LOCK.maxR,
});

// ── Feature reads (pure, causal-prefix, engine-identical) ────────────────────

/** EMA seeded on the FIRST close, then recursed — the engines' `ema()`. */
function emaSeedFirst(closes: number[], period: number): number[] {
  const out = new Array<number>(closes.length).fill(NaN);
  if (closes.length === 0) return out;
  const k = 2 / (period + 1);
  let e = closes[0];
  out[0] = e;
  for (let i = 1; i < closes.length; i++) {
    e = closes[i] * k + e * (1 - k);
    out[i] = e;
  }
  return out;
}

/** Latest index with closeTime <= t (bars time-ordered). -1 when none. */
function latestClosedIdx(closeTimes: number[], t: number): number {
  let lo = 0, hi = closeTimes.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (closeTimes[mid]! <= t) { ans = mid; lo = mid + 1; }
    else hi = mid - 1;
  }
  return ans;
}

/** Pair-1h trend at the signal bar: EMA20 vs second-to-last close. */
function htfDownAt(h1: CachedKline[], sigTime: number): boolean | undefined {
  const ct = h1.map((k) => k.closeTime);
  const j = latestClosedIdx(ct, sigTime);
  if (j < 19) return undefined; // fail-open: <20 bars
  const closes = h1.slice(Math.max(0, j - 59), j + 1).map((k) => k.close);
  if (closes.length < 20) return undefined;
  const e = emaSeedFirst(closes, 20);
  const ema = e[e.length - 1]!;
  const prev = closes[closes.length - 2]!;
  if (!Number.isFinite(ema) || !(prev > 0)) return undefined;
  if (ema === prev) return undefined; // "flat" is not down — fail-open
  return ema < prev;
}

/** BTC-1h trend at the signal bar: current EMA20 slope vs p33/p67. */
function btcUpAt(btcH1: CachedKline[], sigTime: number): boolean | undefined {
  const ct = btcH1.map((k) => k.closeTime);
  const j = latestClosedIdx(ct, sigTime);
  if (j < 19) return undefined;
  const closes = btcH1.slice(Math.max(0, j - 719), j + 1).map((k) => k.close);
  if (closes.length < 20) return undefined;
  const e = emaSeedFirst(closes, 20);
  const slopes: number[] = [];
  for (let i = 1; i < e.length; i++) {
    const prev = e[i - 1]!;
    if (Number.isFinite(e[i]!) && Number.isFinite(prev) && prev > 0) slopes.push((e[i]! - prev) / prev);
  }
  if (slopes.length < 5) return undefined;
  const sorted = [...slopes].sort((a, b) => a - b);
  const p67 = sorted[Math.floor(sorted.length * 0.67)]!;
  return slopes[slopes.length - 1]! > p67;
}

/** Signal-bar ATR% (Wilder ATR14, same fn the engine imports). */
function atrPctAt(k15: Kline[], signalIndex: number): number | undefined {
  if (signalIndex < 14) return undefined;
  const v = computeAtrPct(k15.slice(0, signalIndex + 1));
  return Number.isFinite(v) && v > 0 ? v : undefined;
}

// ── Arms ─────────────────────────────────────────────────────────────────────

type Arm = {
  label: string;
  /** Block LONG when pair-1h down AND BTC-1h up (the conjunction). */
  conj?: boolean;
  /** Block when signal-bar ATR% < this (both sides unless longOnly). */
  atrFloor?: number;
  /** Restrict ALL legs to LONG (the ATR leg is side-blind by default). */
  longOnly?: boolean;
  /** Impossible threshold — harness sanity control. */
  control?: boolean;
};

const PRIMARY: Arm = { label: "Rule F: conj + ATR<0.6", conj: true, atrFloor: 0.6 };
const FALLBACK: Arm = { label: "Rule B: conj only", conj: true };

const ARMS: Arm[] = [
  PRIMARY,
  FALLBACK,
  { label: "htf-down LONG (attrib)", conj: false, atrFloor: undefined, longOnly: true, control: false },
  { label: "ATR<0.6 both (attrib)", atrFloor: 0.6 },
  { label: "Rule F LONG-only", conj: true, atrFloor: 0.6, longOnly: true },
  { label: "CONTROL ATR<-1 (no-op)", atrFloor: -1, control: true },
];

type Precomp = {
  k15: Kline[];
  k4h: Kline[];
  h1: CachedKline[];
};

function makeVeto(
  pre: Precomp,
  btcH1: CachedKline[],
  arm: Arm,
): NonNullable<BacktestConfig["entryVeto"]> {
  return ({ side, signalIndex, signalTime }) => {
    if (arm.control) {
      const a = atrPctAt(pre.k15, signalIndex);
      if (a === undefined) return false;
      return a < (arm.atrFloor ?? -1);
    }
    const longOnlyGate = arm.longOnly ?? false;
    // Conjunction leg (LONG-only by construction — SHORTs never carry it).
    if (arm.conj && side === "LONG") {
      const down = htfDownAt(pre.h1, signalTime);
      const up = btcUpAt(btcH1, signalTime);
      if (down === true && up === true) return true;
    }
    // ATR leg.
    if (arm.atrFloor !== undefined) {
      if (longOnlyGate && side !== "LONG") return false;
      const a = atrPctAt(pre.k15, signalIndex);
      if (a === undefined) return false; // fail-open
      if (a < arm.atrFloor) return true;
    } else if (arm.label.startsWith("htf-down")) {
      // Attribution: htf-down alone on LONG.
      if (side !== "LONG") return false;
      const down = htfDownAt(pre.h1, signalTime);
      if (down === undefined) return false;
      return down === true;
    }
    return false;
  };
}

// ── Row / stats — copied from the stretch harness ────────────────────────────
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
  n: number; wr: number; net: number; netPerT: number; maxDDr: number; pf: number;
  avgWinR: number; avgLossR: number; eqEnd: number; maxDDpct: number; sharpe: number;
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
    n, wr: (wins.length / n) * 100, net: cum, netPerT: mean, maxDDr,
    pf: gl > 0 ? gp / gl : gp > 0 ? Infinity : NaN,
    avgWinR: wins.length ? gp / wins.length : NaN,
    avgLossR: losses.length ? -gl / losses.length : NaN,
    eqEnd: eq, maxDDpct: maxDDpct * 100,
    sharpe: sd > 0 ? (mean / sd) * Math.sqrt(n / years) : 0,
  };
}

const r3 = (x: number) => (Number.isFinite(x) ? x.toFixed(3) : "—");
const num = (x: number, d = 2) => (Number.isFinite(x) ? x.toFixed(d) : "—");
const pct = (x: number) => (Number.isFinite(x) ? `${x.toFixed(1)}%` : "—");
const monthOf = (ms: number) => new Date(ms).toISOString().slice(0, 7);

/** Paired-day comparison — mean R/trade of A minus B on days BOTH traded. */
function pairedDayDiff(a: Row[], b: Row[]) {
  const da = new Map<number, { sum: number; n: number }>();
  const db = new Map<number, { sum: number; n: number }>();
  for (const t of a) { const x = da.get(t.day) ?? { sum: 0, n: 0 }; x.sum += t.r; x.n++; da.set(t.day, x); }
  for (const t of b) { const x = db.get(t.day) ?? { sum: 0, n: 0 }; x.sum += t.r; x.n++; db.set(t.day, x); }
  const diffs: number[] = [];
  for (const [day, xa] of da) {
    const xb = db.get(day);
    if (!xb) continue;
    diffs.push(xa.sum / xa.n - xb.sum / xb.n);
  }
  const n = diffs.length;
  if (!n) return { days: 0, diff: NaN, se: NaN, t: NaN, better: 0 };
  const mean = diffs.reduce((x, y) => x + y, 0) / n;
  const sd = Math.sqrt(diffs.reduce((x, y) => x + (y - mean) ** 2, 0) / (n - 1));
  const se = sd / Math.sqrt(n);
  return { days: n, diff: mean, se, t: se > 0 ? mean / se : 0, better: diffs.filter((d) => d > 0).length };
}

function toK(bars: CachedKline[]): Kline[] {
  return bars.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true }) as Kline);
}

function runUniverse(
  cfgFor: (pair: string, pre: Precomp) => Partial<BacktestConfig>,
  data: Map<string, Precomp>,
): Row[] {
  const rows: Row[] = [];
  for (const [pair, pre] of data) {
    const res = runBacktest(pre.k15, pre.k4h, cfgFor(pair, pre));
    for (const t of res.trades) {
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

const line = (label: string, s: Stats) =>
  `${label.padEnd(28)} ${String(s.n).padStart(5)} ${pct(s.wr).padStart(7)} ${r3(s.net).padStart(9)} ${r3(s.netPerT).padStart(8)} ` +
  `${num(s.avgWinR).padStart(6)} ${num(s.avgLossR).padStart(6)} ${num(s.pf, 3).padStart(6)} ${num(s.maxDDr, 1).padStart(7)} ${pct(s.maxDDpct).padStart(8)} ${num(s.sharpe, 2).padStart(7)}`;

// ── Main ─────────────────────────────────────────────────────────────────────
async function main(): Promise<void> {
  const t0 = Date.now();
  console.log("══════ STALL RULE BACKTEST · 2026-03-20 → 2026-09-19 · R-LOCK exit ══════");
  console.log("PRIMARY (pre-registered): Rule F — LONG blocked when (pair-1h EMA20 down AND");
  console.log("BTC-1h slope above its p67) OR signal-bar ATR% < 0.6 (ATR leg both sides).");
  console.log("FALLBACK: Rule B — the conjunction alone. Attrib: each leg alone + F LONG-only.");
  console.log("Control: ATR% < −1 (impossible) — must be a near-no-op.");
  console.log("Bar: PRIMARY Δnet/t > 0 AND paired-|t| ≥ 2 AND same sign in BOTH halves.\n");
  console.log("⚠ The measured book is the EMA50-break core (ema15m 50) — the proxy every gate here");
  console.log("  has been judged on, NOT layer2's scored entry. Stated, not hidden.\n");

  const data = new Map<string, Precomp>();
  let skipped = 0;
  const since15 = WINDOW_START - WARMUP_15M_BARS * BAR_MS;
  const since4h = WINDOW_START - WARMUP_4H_BARS * 4 * 3_600_000;
  const since1h = WINDOW_START - BTC_WARMUP_MS;
  for (const pair of SEP11_25_SNAPSHOT) {
    try {
      const [b15, b4h, b1h] = await Promise.all([
        getCachedKlines(pair, "15m", { startMs: since15, endMs: WINDOW_END, localOnly: true }),
        getCachedKlines(pair, "4h", { startMs: since4h, endMs: WINDOW_END, localOnly: true }),
        getCachedKlines(pair, "1h", { startMs: since1h, endMs: WINDOW_END, localOnly: true }),
      ]);
      const kk15 = toK(b15);
      if (kk15.length < 200 || b4h.length < 90 || b1h.length < 30) { skipped++; continue; }
      data.set(pair, { k15: kk15, k4h: toK(b4h), h1: b1h });
    } catch { skipped++; }
  }
  let btcH1: CachedKline[] = [];
  try {
    btcH1 = await getCachedKlines("BTC", "1h", { startMs: since1h, endMs: WINDOW_END, localOnly: true });
  } catch { /* fail-open everywhere below */ }
  const barCount = [...data.values()].reduce((a, d) => a + d.k15.length, 0);
  console.log(`loaded ${data.size}/${SEP11_25_SNAPSHOT.length} pairs · ${barCount.toLocaleString()} 15m bars · BTC-1h ${btcH1.length} bars · ${skipped} skipped · ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  if (btcH1.length < 720) console.log(`⚠ BTC-1h covers <720 bars — the BTC leg fails open on early-window signals (stated, counted below).`);
  console.log("");

  // ── Anchor 1: parity ───────────────────────────────────────────────────────
  const off = runUniverse(() => lockBook(), data);
  const sOff = stats(off);
  console.log("── ANCHOR · gate OFF vs documented 6-month run ──");
  console.log(`  this harness: ${sOff.n} trades, net/t ${r3(sOff.netPerT)}   (documented: 3,212 trades, +0.026)`);
  const parityOk = Math.abs(sOff.netPerT - 0.026) < 0.005 && Math.abs(sOff.n - 3212) < 60;
  console.log(`  ${parityOk ? "PARITY OK — the harness reproduces the documented engine" : "PARITY FAILED — do not trust the grid below"}`);
  if (!parityOk) { console.log("\naborting: arm results would not be interpretable."); return; }

  // ── Anchor 2: fixed-2R ─────────────────────────────────────────────────────
  const fixed = runUniverse(() => ({ ...BASE, tpMode: "fixed" }), data);
  const sFixed = stats(fixed);
  console.log(`  fixed 2R: ${sFixed.n} trades, net/t ${r3(sFixed.netPerT)}   (documented: 3,071 trades, −0.065)\n`);

  // ── Cohort table: the ledger claim re-read on THIS book ────────────────────
  console.log("── ANCHOR COHORTS · the removed set, read on the gate-OFF book ──");
  console.log("(feature reads recomputed at each trade's signal bar; fail-open reads listed)");
  {
    const leg = (t: Row, idx: { i: number }, _pre: Precomp): string => `${t.side}`;
    void leg;
    // Recompute per-trade legs by re-walking: pair h1 + btc h1 + atr at entry.
    // entryTime → signal bar index via k15 scan is O(n·m); instead reuse the
    // veto path once per trade below (counted, not re-simulated).
    const rows: Array<Row & { conj: boolean | undefined; atrLow: boolean | undefined }> = [];
    let openReads = 0;
    for (const [pair, pre] of data) {
      const ct15 = pre.k15.map((k) => k.closeTime);
      for (const t of off.filter((x) => x.pair === pair)) {
        // signal bar ≈ latest 15m bar closed at/before entry (entry = sig+1).
        const si = latestClosedIdx(ct15, t.entryTime) - 1;
        if (si < 0) { openReads++; rows.push({ ...t, conj: undefined, atrLow: undefined }); continue; }
        const sigTime = pre.k15[si]!.closeTime;
        const down = htfDownAt(pre.h1, sigTime);
        const up = btcUpAt(btcH1, sigTime);
        const a = atrPctAt(pre.k15, si);
        rows.push({
          ...t,
          conj: t.side === "LONG" ? (down === true && up === true ? true : down === undefined || up === undefined ? undefined : false) : false,
          atrLow: a === undefined ? undefined : a < 0.6,
        });
        if (down === undefined || up === undefined || a === undefined) openReads++;
      }
    }
    const tab = (name: string, f: (r: (typeof rows)[number]) => boolean | undefined) => {
      const hit = rows.filter((x) => f(x) === true);
      const miss = rows.filter((x) => f(x) === undefined).length;
      if (!hit.length && !miss) return;
      const s = stats(hit);
      console.log(`${name.padEnd(34)} ${String(s.n).padStart(5)} ${pct(s.wr).padStart(7)} ${r3(s.net).padStart(9)} ${r3(s.netPerT).padStart(8)}   (fail-open ${miss})`);
    };
    console.log("cohort                              n      WR      net R    net/t   ");
    tab("LONG conj (htf-down + btc-up)", (x) => x.conj);
    tab("ATR% < 0.6 (both sides)", (x) => x.atrLow);
    tab("Rule F union", (x) => x.conj === true || x.atrLow === true ? true : x.conj === undefined && x.atrLow === undefined ? undefined : false);
    console.log("");
  }

  // ── The arms ───────────────────────────────────────────────────────────────
  console.log("── ARMS · R-LOCK exit, the stall conjunction as the only variable ──");
  console.log("arm                            n     WR      net R  net/t  avgW   avgL    PF  maxDD(R)  maxDD%   Sharpe");
  const results = new Map<string, { rows: Row[]; s: Stats }>();
  results.set("gate OFF (anchor)", { rows: off, s: sOff });
  for (const arm of ARMS) {
    const rows = runUniverse((_pair, pre) => ({ ...lockBook(), entryVeto: makeVeto(pre, btcH1, arm) }), data);
    const s = stats(rows);
    results.set(arm.label, { rows, s });
    console.log(line(arm.label, s));
  }

  // ── Promotion table ────────────────────────────────────────────────────────
  console.log("\n── PROMOTION TABLE · gated vs gate-OFF anchor ──");
  console.log("arm                            Δtrades   Δ net R   Δ net/t  blocked  paired-days  t       better%");
  const ranked = [...results.entries()]
    .filter(([k]) => k !== "gate OFF (anchor)")
    .map(([k, v]) => {
      const p = pairedDayDiff(v.rows, off);
      return { k, s: v.s, p, dNet: v.s.net - sOff.net, dT: v.s.netPerT - sOff.netPerT, blocked: sOff.n - v.s.n };
    })
    .sort((x, y) => y.dT - x.dT);
  for (const x of ranked) {
    const clears = x.dT > 0 && Math.abs(x.p.t) >= 2;
    console.log(
      `${x.k.padEnd(28)} ${String(-x.blocked).padStart(8)} ${r3(x.dNet).padStart(9)} ${r3(x.dT).padStart(9)} ${String(x.blocked).padStart(8)} ${String(x.p.days).padStart(13)} ${num(x.p.t, 2).padStart(7)} ${(Number.isFinite(x.p.days) ? (100 * x.p.better) / x.p.days : NaN).toFixed(0).padStart(7)}% ${clears ? "← clears bar" : ""}`,
    );
  }
  console.log(`(${ARMS.length + 1} arms tested — a |t| near 2 carries multiple-arm inflation; PRIMARY is the only promotion basis.)`);

  // ── Control check ──────────────────────────────────────────────────────────
  const control = ranked.find((x) => x.k.startsWith("CONTROL"))!;
  console.log(`\n── CONTROL · ${control.k} ──`);
  console.log(
    `  blocked ${control.blocked} of ${sOff.n} trades (${pct((100 * control.blocked) / sOff.n)}) · Δnet/t ${r3(control.dT)} → ` +
    `${Math.abs(control.dT) < 0.005 && control.blocked < sOff.n * 0.02 ? "NO-OP as designed — the harness is not manufacturing a lift" : "⚠ NOT a no-op: read every arm above with suspicion"}`,
  );

  // ── PRIMARY + FALLBACK verdicts with IS/OOS ────────────────────────────────
  const days = [...new Set(off.map((t) => t.day))].sort((a, b) => a - b);
  const mid = days[Math.floor(days.length / 2)];
  for (const name of [PRIMARY.label, FALLBACK.label]) {
    const x = ranked.find((r) => r.k === name)!;
    const g = results.get(name)!.rows;
    const halves: Array<[string, number, number]> = [["IS  (first half)", days[0]!, mid!], ["OOS (second half)", mid! + 1, days[days.length - 1]!]];
    console.log(`\n── VERDICT · ${name} ──`);
    console.log(
      `  Δnet/t ${r3(x.dT)} · Δnet R ${r3(x.dNet)} · ${x.blocked} trades blocked · paired-day t ${num(x.p.t, 2)} over ${x.p.days} days → ` +
      `${x.dT > 0 && Math.abs(x.p.t) >= 2 ? "CLEARS the promotion bar (Δ>0 & |t|≥2)" : "DOES NOT clear the promotion bar"}`,
    );
    let sameSign = true;
    for (const [hname, lo, hi] of halves) {
      const a = off.filter((t) => t.day >= lo && t.day <= hi);
      const b = g.filter((t) => t.day >= lo && t.day <= hi);
      if (!a.length) continue;
      const dT = (b.length ? b.reduce((t, r) => t + r.r, 0) / b.length : NaN) - a.reduce((t, r) => t + r.r, 0) / a.length;
      if (!(dT > 0)) sameSign = false;
      console.log(`  ${hname}: Δnet/t ${r3(dT)} (${a.length} anchor trades)`);
    }
    console.log(`  holds in BOTH halves: ${sameSign ? "YES" : "NO"}`);
  }

  // ── Autopsy of the PRIMARY arm ─────────────────────────────────────────────
  {
    const keptKeys = new Set(results.get(PRIMARY.label)!.rows.map((t) => `${t.pair}|${t.entryTime}`));
    const removed = off.filter((t) => !keptKeys.has(`${t.pair}|${t.entryTime}`));
    const removedNet = removed.reduce((a, t) => a + t.r, 0);
    const removedWinners = removed.filter((t) => t.r > 0);
    const removedLosers = removed.filter((t) => t.r <= 0);
    console.log(`\n── AUTOPSY · ${PRIMARY.label} ──`);
    console.log(`  removed ${removed.length} anchor trades worth ${r3(removedNet)}R  (positive = dropped LOSERS, negative = dropped WINNERS)`);
    console.log(`  removed by side: LONG ${removed.filter((t) => t.side === "LONG").length} / SHORT ${removed.filter((t) => t.side === "SHORT").length}`);
    console.log(`  removed WINNERS: ${removedWinners.length} worth ${r3(removedWinners.reduce((a, t) => a + t.r, 0))}R — the price of the gate`);
    console.log(`  removed LOSERS:  ${removedLosers.length} worth ${r3(removedLosers.reduce((a, t) => a + t.r, 0))}R — the bleed it stops`);
  }

  // ── Monthly stability of the PRIMARY arm ───────────────────────────────────
  {
    console.log("\n── PRIMARY ARM BY MONTH (net/t: anchor → gated) ──");
    const g = results.get(PRIMARY.label)!.rows;
    const months = [...new Set(off.map((t) => monthOf(t.entryTime)))].sort();
    let pos = 0, neg = 0;
    for (const m of months) {
      const a = off.filter((t) => monthOf(t.entryTime) === m);
      const b = g.filter((t) => monthOf(t.entryTime) === m);
      if (!a.length) continue;
      const aT = a.reduce((x, t) => x + t.r, 0) / a.length;
      const bT = b.length ? b.reduce((x, t) => x + t.r, 0) / b.length : NaN;
      const d = bT - aT;
      if (Number.isFinite(d)) { if (d > 0) pos++; else neg++; }
      console.log(`  ${m}  ${String(a.length).padStart(4)}t ${r3(aT)} → ${String(b.length).padStart(4)}t ${r3(bT)}   Δ ${r3(d)}`);
    }
    console.log(`  months positive: ${pos} / negative: ${neg}`);
  }

  console.log(`\n(${((Date.now() - t0) / 1000).toFixed(1)}s total)`);
}

main();
