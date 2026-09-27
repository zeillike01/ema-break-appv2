#!/usr/bin/env bun
/**
 * STOP-WIDTH SWEEP (2026-09-27) — is the flat 1.5% stop the right PRICE width?
 *
 * ORIGIN
 *   The operator's read on the last 60 paper closes: "almost the SL of the last
 *   trades comes from that data." Pulling the ledger: every one of those 60 rows
 *   carried the SAME stop (1.50% of price) while entry ATR% spanned 0.29 → 1.86,
 *   a 6.4× range. So the stop was 5.13 ATR-units wide in the calmest name (SOL)
 *   and 0.81 in the most volatile (SUI). Nothing in the tree reacts to that: the
 *   config surface has exactly one stop knob, `stopLossPct: 1.5` (src/lib/
 *   layer2-signal.ts:386), and no journal has ever swept it — `EXIT_SWEEP_JOURNAL`
 *   covers exits, `PAPER_STOP_OUT_JOURNAL` covered vol GATES (floor/ceiling), and
 *   both the vol CEILING and the stretch-floor veto were refuted at the entry
 *   layer. Four entry filters have now failed; this is not an entry filter.
 *
 * WHY THIS IS A CLEAN EXPERIMENT
 *   R is normalised to the stop (`riskDist`), and the R-lock's start/step/max are
 *   all in R — so holding them fixed means every arm is IDENTICAL in R-space by
 *   construction. The only things that can move are mechanical:
 *     (a) which trades the stop survives (noise vs real invalidation),
 *     (b) cost drag in R, since fees/slippage/funding are % of NOTIONAL and a
 *         wider stop means a smaller position for the same 1R — drag_R ≈ cost% / stop%,
 *     (c) which later signals get taken, because a surviving position occupies the slot.
 *   ⚠ A flat sweep does NOT bound ATR-scaling. Redistribution is a per-trade
 *   change, and a rule that widens the volatile names while tightening the calm
 *   ones is not the same arm as any flat width. So the sweep is run twice over:
 *   once flat (is the AVERAGE width right?) and once split by the entry's own
 *   ATR cohort (does the OPTIMAL width differ by cohort?). ATR-scaling only has
 *   a case if the second says the two cohorts want different widths.
 *
 * HARNESS — byte-identical to src/lib/run-rlock-max-audit.ts (25 era-frozen pairs,
 * 2026-03-20 → 2026-09-19, EMA50 break + HL/LH, 4H EMA75, confirmLag ON, R-lock
 * 1.5R/0.25R/8R, all costs). r = leveraged pnl% / (stop% × 50), so 1R is the arm's
 * own stop. The 1.5% arm is the anchor and must reproduce the audit's 8R arm
 * exactly (+84.9R / 3,212t) — printed as the fidelity check.
 *
 * Usage: bun run src/lib/run-stop-width-sweep.ts
 */

import type { Kline } from "./types";
import { getCachedKlines, type CachedKline } from "./kline-cache";
import { runBacktest, atrPctSeries, type BacktestConfig } from "./backtest";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";

const WINDOW_START = Date.parse("2026-03-20T00:00:00Z");
const WINDOW_END = Date.parse("2026-09-20T00:00:00Z");
const BAR_MS = 900_000;
const WARMUP_15M_BARS = 300;
const WARMUP_4H_BARS = 300;
const LEVERAGE = 50;
const ANCHOR_STOP = 1.5;
const MAX_R = 8;

type Row = {
  pair: string;
  side: "LONG" | "SHORT";
  reason: string;
  r: number;
  day: number;
  entryTime: number;
  exitTime: number;
  /** signal-bar 15m ATR as % of price — the stop's width in bar-range units */
  atrPct: number;
};

const armCfg = (stopPct: number): Partial<BacktestConfig> => ({
  pivotLookback: 5,
  stopLossPercent: stopPct,
  takeProfitPercent: stopPct * 2,
  filterType: "ema",
  ema15m: 50,
  leverage: LEVERAGE,
  startingCapital: 300,
  riskPct: 0.01,
  tpMode: "rlock",
  lockStartR: 1.5,
  lockStepR: 0.25,
  maxTargetR: MAX_R,
});

function toK(bars: CachedKline[]): Kline[] {
  return bars.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true }) as Kline);
}

const median = (xs: number[]) => {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};
const num = (v: number, d = 2) => (Number.isFinite(v) ? v.toFixed(d) : "—");
const r3 = (v: number) => (Number.isFinite(v) ? `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(3)}` : "  —  ");

function stats(rows: Row[]) {
  const n = rows.length;
  if (!n) return { n: 0, wr: NaN, net: 0, netPerT: NaN, pf: NaN, maxDDr: 0 };
  const chrono = [...rows].sort((a, b) => a.exitTime - b.exitTime);
  let cum = 0, peak = 0, maxDDr = 0;
  for (const t of chrono) {
    cum += t.r;
    if (cum > peak) peak = cum;
    if (peak - cum > maxDDr) maxDDr = peak - cum;
  }
  const net = rows.reduce((s, t) => s + t.r, 0);
  const wins = rows.filter((t) => t.r > 0);
  const gp = wins.reduce((s, t) => s + t.r, 0);
  const gl = Math.abs(rows.filter((t) => t.r <= 0).reduce((s, t) => s + t.r, 0));
  return {
    n,
    wr: (wins.length / n) * 100,
    net,
    netPerT: net / n,
    pf: gl > 0 ? gp / gl : NaN,
    maxDDr,
  };
}

/** Paired-day NET R per trading day (0 for a book that sat out) — the money stat. */
function netPerDay(a: Row[], b: Row[]) {
  const A = new Map<number, number>();
  const B = new Map<number, number>();
  for (const t of a) A.set(t.day, (A.get(t.day) ?? 0) + t.r);
  for (const t of b) B.set(t.day, (B.get(t.day) ?? 0) + t.r);
  const days = [...new Set([...A.keys(), ...B.keys()])].sort((x, y) => x - y);
  const diffs = days.map((d) => (A.get(d) ?? 0) - (B.get(d) ?? 0));
  const D = diffs.length;
  if (!D) return { days: 0, diff: NaN, t: 0 };
  const mu = diffs.reduce((s, v) => s + v, 0) / D;
  const sd = Math.sqrt(diffs.reduce((s, v) => s + (v - mu) ** 2, 0) / (D > 1 ? D - 1 : 1));
  return { days: D, diff: mu, t: sd > 0 ? mu / (sd / Math.sqrt(D)) : 0 };
}

async function main(): Promise<void> {
  const t0 = Date.now();
  const STOPS = [0.75, 1.0, 1.25, 1.5, 2.0, 2.5, 3.0];
  console.log("═══ STOP-WIDTH SWEEP · 2026-03-20 → 2026-09-19 · 25 era-frozen pairs ═══");
  console.log(`exit: shipped R-lock 1.5R/0.25R/${MAX_R}R (all in R — stop-invariant) · all costs charged`);
  console.log("note: 1R = the arm's OWN stop, so net R is directly comparable across arms.\n");

  const since15 = WINDOW_START - WARMUP_15M_BARS * BAR_MS;
  const since4h = WINDOW_START - WARMUP_4H_BARS * 4 * 3_600_000;
  const data = new Map<string, { k15: Kline[]; k4h: Kline[]; atrPct: number[] }>();
  for (const pair of SEP11_25_SNAPSHOT) {
    try {
      const [b15, b4h] = await Promise.all([
        getCachedKlines(pair, "15m", { startMs: since15, endMs: WINDOW_END, localOnly: true }),
        getCachedKlines(pair, "4h", { startMs: since4h, endMs: WINDOW_END, localOnly: true }),
      ]);
      const k15 = toK(b15), k4h = toK(b4h);
      if (k15.length < 200 || k4h.length < 90) continue;
      data.set(pair, { k15, k4h, atrPct: atrPctSeries(k15) });
    } catch { /* skip */ }
  }
  console.log(`loaded ${data.size}/${SEP11_25_SNAPSHOT.length} pairs · ${((Date.now() - t0) / 1000).toFixed(1)}s\n`);

  const books = new Map<number, Row[]>();
  for (const stopPct of STOPS) {
    const R_POINTS = stopPct * LEVERAGE;
    const rows: Row[] = [];
    for (const [pair, d] of data) {
      const res = runBacktest(d.k15, d.k4h, armCfg(stopPct));
      for (const t of res.trades) {
        if (t.entryTime < WINDOW_START || t.entryTime >= WINDOW_END) continue;
        const idx = t.entrySignal?.index ?? -1;
        rows.push({
          pair,
          side: t.entrySignal.type,
          reason: t.reason ?? "?",
          r: (t.pnlPercent ?? 0) / R_POINTS,
          day: Math.floor(t.entryTime / 86_400_000),
          entryTime: t.entryTime,
          exitTime: t.exitTime ?? t.entryTime,
          atrPct: idx >= 0 ? (d.atrPct[idx] ?? NaN) : NaN,
        });
      }
    }
    books.set(stopPct, rows);
  }

  const base = books.get(ANCHOR_STOP)!;
  const sBase = stats(base);
  console.log("FIDELITY CHECK vs run-rlock-max-audit 8R arm:");
  console.log(`  1.5% anchor: n=${sBase.n} net=${r3(sBase.net)} PF=${num(sBase.pf, 3)}  →  ${sBase.n === 3212 && Math.abs(sBase.net - 84.9) < 1 ? "MATCH" : "MISMATCH — stop and investigate"}\n`);

  console.log("═══════ THE SWEEP ═══════");
  console.log("stop%    n     WR     SL share   net R     R/t      PF    maxDD(R)  cost% per trade*  stop-in-ATR");
  for (const stopPct of STOPS) {
    const rows = books.get(stopPct)!;
    const s = stats(rows);
    const sl = rows.filter((t) => t.reason === "Stop Loss").length;
    // Median entry ATR% is a property of the entries, not the stop; the stop's
    // own width in bar-range units is stop% / atr% — the quantity the ledger showed
    // spanning 0.81 → 5.13 under a flat 1.5% stop.
    const atrs = rows.map((t) => t.atrPct).filter((v) => Number.isFinite(v) && v > 0);
    const medAtr = median(atrs);
    const stopInAtr = median(atrs.map((a) => stopPct / a));
    // Cost drag in R: the modelled round-trip is ~0.20% of notional, and 1R is
    // stopPct of price, so drag_R ≈ 0.20 / stopPct.
    const costR = 0.20 / stopPct;
    const marker = stopPct === ANCHOR_STOP ? "  ← shipped" : "";
    console.log(
      `${num(stopPct, 2).padStart(5)}% ${String(s.n).padStart(5)} ${num(s.wr, 1).padStart(6)}% ` +
      `${num((sl / s.n) * 100, 1).padStart(8)}% ${r3(s.net).padStart(9)} ${r3(s.netPerT).padStart(8)} ` +
      `${num(s.pf, 3).padStart(6)} ${num(s.maxDDr, 1).padStart(8)} ${num(costR, 3).padStart(15)} ${num(stopInAtr, 2).padStart(13)}${marker}`,
    );
  }
  console.log("* modelled round-trip cost as a fraction of 1R — WIDER STOP = SMALLER POSITION = LESS DRAG.\n");

  console.log("exit mix:");
  for (const stopPct of STOPS) {
    const rows = books.get(stopPct)!;
    const hist = new Map<string, number>();
    for (const t of rows) hist.set(t.reason, (hist.get(t.reason) ?? 0) + 1);
    console.log(
      `  ${num(stopPct, 2).padStart(5)}%  ` +
      [...hist.entries()].sort((a, b) => b[1] - a[1]).map(([r, n]) => `${r} ${n}`).join(" · "),
    );
  }

  console.log("\npaired-day NET R/day vs the 1.5% anchor (the money stat):");
  for (const stopPct of STOPS) {
    if (stopPct === ANCHOR_STOP) continue;
    const p = netPerDay(books.get(stopPct)!, base);
    const verdict = Math.abs(p.t) >= 2 ? (p.diff > 0 ? "PASS" : "SIGNIFICANTLY WORSE") : "within noise";
    console.log(`  stop ${num(stopPct, 2).padStart(4)}%  vs 1.50%:  ΔnetR/day ${r3(p.diff).padStart(8)}  t = ${num(p.t, 2).padStart(5)}  ${verdict}`);
  }

  // ── Does the optimal width differ by volatility cohort? ────────────────────
  // ATR-scaling is a per-trade redistribution, and it can only pay if the calm
  // names want a TIGHTER stop than the volatile ones. Split each arm's own trades
  // at that arm's median entry ATR% and watch how net R responds to width on each
  // side of the split. (Cohorts are cut within the arm, so the comparison is
  // width-response, not two different universes.)
  console.log("\n═══════ WIDTH RESPONSE BY ENTRY-VOLATILITY COHORT ═══════");
  console.log("  each arm split at its own median entry ATR%; if ATR-scaling has a case,");
  console.log("  the CALM half should prefer tighter than 1.50% and the VOLATILE half wider.\n");
  console.log("stop%   ── calm (ATR < median) ──      ── volatile (ATR ≥ median) ──     median ATR");
  console.log("          n    net R     R/t             n    net R     R/t                 calm / volatile");
  for (const stopPct of STOPS) {
    const rows = books.get(stopPct)!;
    const atrs = rows.map((t) => t.atrPct).filter((v) => Number.isFinite(v) && v > 0);
    const cut = median(atrs);
    const calm = stats(rows.filter((t) => Number.isFinite(t.atrPct) && t.atrPct < cut));
    const vol = stats(rows.filter((t) => Number.isFinite(t.atrPct) && t.atrPct >= cut));
    const med = (xs: number[]) => median(xs);
    const calmAtr = med(rows.filter((t) => Number.isFinite(t.atrPct) && t.atrPct < cut).map((t) => t.atrPct));
    const volAtr = med(rows.filter((t) => Number.isFinite(t.atrPct) && t.atrPct >= cut).map((t) => t.atrPct));
    const marker = stopPct === ANCHOR_STOP ? "  ← shipped" : "";
    console.log(
      `${num(stopPct, 2).padStart(5)}%  ${String(calm.n).padStart(5)} ${r3(calm.net).padStart(9)} ${r3(calm.netPerT).padStart(8)}   ` +
      `${String(vol.n).padStart(6)} ${r3(vol.net).padStart(9)} ${r3(vol.netPerT).padStart(8)}   ` +
      `${num(calmAtr, 2).padStart(8)} / ${num(volAtr, 2).padStart(5)}${marker}`,
    );
  }

  console.log("\nby side (net R):");
  for (const stopPct of STOPS) {
    const rows = books.get(stopPct)!;
    const L = stats(rows.filter((t) => t.side === "LONG"));
    const S = stats(rows.filter((t) => t.side === "SHORT"));
    console.log(`  stop ${num(stopPct, 2).padStart(4)}%  LONG ${r3(L.net).padStart(9)} (n ${String(L.n).padStart(4)}, WR ${num(L.wr, 1)}%)   SHORT ${r3(S.net).padStart(8)} (n ${String(S.n).padStart(4)}, WR ${num(S.wr, 1)}%)`);
  }

  console.log(`\nelapsed ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

main().catch((e) => { console.error(e); process.exit(1); });
