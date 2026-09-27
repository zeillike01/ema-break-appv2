#!/usr/bin/env bun
/**
 * VOLATILITY-FLOOR RE-JUDGEMENT (2026-09-27) — the same gate, the right statistic.
 *
 * WHY THIS EXISTS
 *   `minAtrPct` is a shipped, default-OFF engine option. It was measured on
 *   2026-09-21 (`backtest:volgate`, PAPER_STOP_OUT_JOURNAL §"Mistake 3") and
 *   REJECTED — not because it did not make money, but because it failed the
 *   promotion bar on the per-trade statistic:
 *
 *     "floor 0.60% ATR: net +32.2R over the anchor, compounded return +68% →
 *      +169%, maxDD 55% → 26%, on 49% fewer trades … BUT the project promotion
 *      bar (paired-day diff > 0, |t| ≥ 2) is not met (best arm t ≈ 0)."
 *
 *   That verdict was read off a statistic that a GATE cannot move. The paired-day
 *   test in every lab in this tree compares mean R **per trade** per day, so a
 *   rule whose defining effect is that 49% fewer trades happen is judged on the
 *   quality of the trades it left behind — not on what the book earned. Measured
 *   2026-09-27 on the D1-extension lab, the distortion is explicit: an arm reading
 *   +0.031 R/t (t = 0.98) had actually LOST 71R of net and −0.386 R/day (t = −1.06).
 *
 *   Two independent readings say the floor deserves a second look:
 *     · the 09-21 autopsy itself — the removed 1,649 trades were a NEUTRAL set
 *       (987 losers −1,104.7R vs 662 winners +1,068.3R) removed from a book whose
 *       own net then rose +32.2R while drawdown halved. That is a gate that costs
 *       nothing to run.
 *     · `run-stop-width-sweep.ts` (independent, never touches `minAtrPct`): split
 *       the book at its own median entry ATR% and the calm half is net-NEGATIVE at
 *       every stop width from 0.75% to 3.0% (−242R … −43R) while the volatile half
 *       carries the entire edge (+127.5R at the shipped 1.5%). The floor's thesis,
 *       reproduced by a different method.
 *
 * WHAT THIS PRINTS
 *   The 09-21 grid, re-run through the IDENTICAL harness, reported with BOTH
 *   statistics side by side so the two verdicts can be compared directly:
 *     · per-trade paired-day t   — the statistic that killed it
 *     · net R/day paired-day t   — the money statistic (0 for a day it sat out)
 *   plus the anatomy a decision needs: n, WR, stop-out share, net R, R/t, PF,
 *   maxDD(R), and the removed population's own P&L.
 *
 *   Nothing is armed by this file. It re-judges; the operator decides.
 *
 * HARNESS — byte-identical to src/lib/run-rlock-max-audit.ts (25 era-frozen pairs,
 * 2026-03-20 → 2026-09-19, EMA50 break + HL/LH, 4H EMA75, confirmLag ON, R-lock
 * 1.5R/0.25R/8R, all costs). The no-gate arm must reproduce +84.892R / 3,212t.
 *
 * Usage: bun run src/lib/run-vol-floor-rejudge.ts
 */

import type { Kline } from "./types";
import { getCachedKlines, type CachedKline } from "./kline-cache";
import { runBacktest, atrPctSeries, type BacktestConfig } from "./backtest";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import { atr } from "./mexc/indicators";

const WINDOW_START = Date.parse("2026-03-20T00:00:00Z");
const WINDOW_END = Date.parse("2026-09-20T00:00:00Z");
const BAR_MS = 900_000;
const WARMUP_15M_BARS = 300;
const WARMUP_4H_BARS = 300;
const SL_PCT = 1.5;
const R_POINTS = SL_PCT * 50;

/**
 * The 09-21 grid (global `minAtrPct`), plus its plateau edges — and then the
 * per-side cut the grid implies but never ran. The global arms above show the
 * floor lifting LONGs hard (+32.9R → +78.3R at 0.60) while DEGRADING shorts
 * (+51.9R → +38.8R), which is the same asymmetry the 09-21 autopsy saw from the
 * other side ("65% of removals were SHORTS"). If that is real, the floor belongs
 * on the long side only. The engine has no per-side floor knob, so the LONG/SHORT
 * arms are run through the `entryVeto` hook against the same `atrPctSeries` the
 * engine's own gate reads and with the same fail-CLOSED convention on warm-up.
 */
/**
 * The ATR% the ENGINES read, per bar — NOT the same series as the backtest gate.
 * `metrics.atrPct` comes from `computeAtrPct` = `atr(candles,14)` = **ema(TR,14)**
 * with tr[0] = high−low, seeded at bar 0. `atrPctSeries` (the backtest's
 * `minAtrPct` gate) is **Wilder**-smoothed: seed = mean(TR[1..14]), then
 * (13·prev + TR)/14. Different smoothing, different lag, so a floor measured on
 * one does NOT mean the same thing on the other — the shipped threshold has to
 * be calibrated on the runtime series, which is what the `runtime` arms below
 * are for. (Re-implemented per bar rather than sliced at each bar so one pass
 * covers every trade; identical to computeAtrPct at the last bar.)
 */
function runtimeAtrPctSeries(bars: Kline[]): number[] {
  const a = atr(bars, 14);
  return bars.map((b, i) => (Number.isFinite(a[i]!) && b.close > 0 ? (a[i]! / b.close) * 100 : NaN));
}

type Arm = { label: string; floor: number; sides: "both" | "LONG" | "SHORT"; atr?: "wilder" | "runtime" };
const ARMS: Arm[] = [
  { label: "anchor", floor: 0, sides: "both" },
  ...[0.45, 0.50, 0.55, 0.60, 0.65, 0.75].map<Arm>((f) => ({ label: `both ${f.toFixed(2)}`, floor: f, sides: "both" })),
  ...[0.50, 0.55, 0.60, 0.65, 0.75].map<Arm>((f) => ({ label: `LONG ${f.toFixed(2)}`, floor: f, sides: "LONG" })),
  ...[0.50, 0.60].map<Arm>((f) => ({ label: `SHORT ${f.toFixed(2)}`, floor: f, sides: "SHORT" })),
  // ── The arms the SHIPPED gate is calibrated against ──────────────────────
  // Same veto, read off the series the engines actually pass into
  // computeLayer2Signal (ema-smoothed TR), longs only.
  ...[0.45, 0.55, 0.60, 0.70, 0.80, 0.90, 1.00].map<Arm>((f) => ({
    label: `rtL ${f.toFixed(2)}`,
    floor: f,
    sides: "LONG",
    atr: "runtime",
  })),
];

const BASE: Partial<BacktestConfig> = {
  pivotLookback: 5,
  stopLossPercent: SL_PCT,
  takeProfitPercent: SL_PCT * 2,
  filterType: "ema",
  ema15m: 50,
  leverage: 50,
  startingCapital: 300,
  riskPct: 0.01,
  tpMode: "rlock",
  lockStartR: 1.5,
  lockStepR: 0.25,
  maxTargetR: 8,
};

type Row = {
  pair: string;
  side: "LONG" | "SHORT";
  reason: string;
  r: number;
  day: number;
  entryTime: number;
  exitTime: number;
  atrPct: number;
};

function toK(bars: CachedKline[]): Kline[] {
  return bars.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true }) as Kline);
}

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
  return { n, wr: (wins.length / n) * 100, net, netPerT: net / n, pf: gl > 0 ? gp / gl : NaN, maxDDr };
}

const tOf = (diffs: number[]) => {
  const D = diffs.length;
  if (D < 2) return { mu: NaN, t: 0, D };
  const mu = diffs.reduce((s, v) => s + v, 0) / D;
  const sd = Math.sqrt(diffs.reduce((s, v) => s + (v - mu) ** 2, 0) / (D - 1));
  return { mu, t: sd > 0 ? mu / (sd / Math.sqrt(D)) : 0, D };
};

/** Mean R PER TRADE per shared day — the statistic every earlier lab used. */
function perTradeDayDiff(a: Row[], b: Row[]) {
  const A = new Map<number, { sum: number; n: number }>();
  const B = new Map<number, { sum: number; n: number }>();
  for (const t of a) { const x = A.get(t.day) ?? { sum: 0, n: 0 }; x.sum += t.r; x.n++; A.set(t.day, x); }
  for (const t of b) { const x = B.get(t.day) ?? { sum: 0, n: 0 }; x.sum += t.r; x.n++; B.set(t.day, x); }
  const diffs: number[] = [];
  for (const d of [...new Set([...A.keys(), ...B.keys()])].sort((x, y) => x - y)) {
    const x = A.get(d), y = B.get(d);
    if (!x || !y || !x.n || !y.n) continue;
    diffs.push(x.sum / x.n - y.sum / y.n);
  }
  return tOf(diffs);
}

/** NET R per day over the union of days either book traded (0 for a no-trade day). */
function netPerDayDiff(a: Row[], b: Row[]) {
  const A = new Map<number, number>();
  const B = new Map<number, number>();
  for (const t of a) A.set(t.day, (A.get(t.day) ?? 0) + t.r);
  for (const t of b) B.set(t.day, (B.get(t.day) ?? 0) + t.r);
  const days = [...new Set([...A.keys(), ...B.keys()])].sort((x, y) => x - y);
  return tOf(days.map((d) => (A.get(d) ?? 0) - (B.get(d) ?? 0)));
}

const r3 = (v: number) => (Number.isFinite(v) ? `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(3)}` : "  —  ");
const num = (v: number, d = 2) => (Number.isFinite(v) ? v.toFixed(d) : "—");
const verdict = (t: number, mu: number) =>
  Math.abs(t) >= 2 ? (mu > 0 ? "PASS" : "SIGNIFICANTLY WORSE") : "within noise";

async function main(): Promise<void> {
  const t0 = Date.now();
  console.log("═══ VOLATILITY-FLOOR RE-JUDGEMENT · 2026-03-20 → 2026-09-19 · 25 era-frozen pairs ═══");
  console.log("gate : minAtrPct — skip entries whose SIGNAL-bar 15m ATR% is below the floor");
  console.log(`exit : shipped R-lock 1.5R/0.25R/8R · SL ${SL_PCT}% · all costs charged · 1R = ${SL_PCT}%\n`);

  const since15 = WINDOW_START - WARMUP_15M_BARS * BAR_MS;
  const since4h = WINDOW_START - WARMUP_4H_BARS * 4 * 3_600_000;
  const data = new Map<string, { k15: Kline[]; k4h: Kline[]; atrPct: number[]; rtAtrPct: number[] }>();
  for (const pair of SEP11_25_SNAPSHOT) {
    try {
      const [b15, b4h] = await Promise.all([
        getCachedKlines(pair, "15m", { startMs: since15, endMs: WINDOW_END, localOnly: true }),
        getCachedKlines(pair, "4h", { startMs: since4h, endMs: WINDOW_END, localOnly: true }),
      ]);
      const k15 = toK(b15), k4h = toK(b4h);
      if (k15.length < 200 || k4h.length < 90) continue;
      data.set(pair, { k15, k4h, atrPct: atrPctSeries(k15), rtAtrPct: runtimeAtrPctSeries(k15) });
    } catch { /* skip */ }
  }
  console.log(`loaded ${data.size}/${SEP11_25_SNAPSHOT.length} pairs · ${((Date.now() - t0) / 1000).toFixed(1)}s\n`);

  const books = new Map<string, Row[]>();
  for (const arm of ARMS) {
    const rows: Row[] = [];
    for (const [pair, d] of data) {
      const cfg: Partial<BacktestConfig> = arm.floor === 0
        ? BASE
        : arm.sides === "both"
          ? { ...BASE, minAtrPct: arm.floor }
          : {
              ...BASE,
              // Same read, same fail-closed warm-up rule as the engine's own
              // volGateAllows — just restricted to one side.
              entryVeto: (ctx) => {
                if (ctx.side !== arm.sides) return false;
                const series = arm.atr === "runtime" ? d.rtAtrPct : d.atrPct;
                const v = series[ctx.signalIndex]!;
                return !(Number.isFinite(v) && v >= arm.floor);
              },
            };
      const res = runBacktest(d.k15, d.k4h, cfg);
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
    books.set(arm.label, rows);
  }

  const anchor = books.get("anchor")!;
  const sA = stats(anchor);
  console.log("FIDELITY CHECK vs run-rlock-max-audit 8R arm:");
  console.log(`  no gate: n=${sA.n} net=${r3(sA.net)} PF=${num(sA.pf, 3)}  →  ${sA.n === 3212 && Math.abs(sA.net - 84.9) < 1 ? "MATCH" : "MISMATCH — stop"}\n`);

  console.log("═══════ THE GATE ═══════");
  console.log("arm          n     WR     SL share   net R     R/t      PF    maxDD(R)   LONG net   SHORT net   compounded");
  for (const arm of ARMS) {
    const rows = books.get(arm.label)!;
    const s = stats(rows);
    const sl = rows.filter((t) => t.reason === "Stop Loss").length;
    const L = stats(rows.filter((t) => t.side === "LONG"));
    const S = stats(rows.filter((t) => t.side === "SHORT"));
    const growth = rows.reduce((g, t) => g * (1 + 0.01 * t.r), 1);
    const marker = arm.label === "anchor" ? "  ← anchor" : arm.label === "both 0.60" ? "  ← the 09-21 arm" : "";
    console.log(
      `${arm.label.padEnd(12)} ${String(s.n).padStart(5)} ${num(s.wr, 1).padStart(6)}% ` +
      `${num((sl / (s.n || 1)) * 100, 1).padStart(8)}% ${r3(s.net).padStart(9)} ${r3(s.netPerT).padStart(8)} ` +
      `${num(s.pf, 3).padStart(6)} ${num(s.maxDDr, 1).padStart(8)} ${r3(L.net).padStart(10)} ${r3(S.net).padStart(11)} ` +
      `×${num(growth, 2).padStart(5)}${marker}`,
    );
  }

  console.log("\n═══════ THE REMOVED POPULATION (what the gate throws away) ═══════");
  console.log("arm          removed n   removed net R   removed R/t   Δnet R vs anchor");
  const keyOf = (t: Row) => `${t.pair}|${t.entryTime}|${t.side}`;
  for (const arm of ARMS) {
    if (arm.label === "anchor") continue;
    const kept = new Set(books.get(arm.label)!.map(keyOf));
    // "Removed" = anchor trades whose exact entry does not survive; second-order
    // new entries the freed slot admits are counted by the Δnet column instead.
    const removed = anchor.filter((t) => !kept.has(keyOf(t)));
    const s = stats(removed);
    console.log(
      `${arm.label.padEnd(12)} ${String(s.n).padStart(9)} ${r3(s.net).padStart(14)} ${r3(s.netPerT).padStart(13)} ` +
      `${r3(stats(books.get(arm.label)!).net - sA.net).padStart(17)}`,
    );
  }

  // ── The two verdicts, side by side ──────────────────────────────────────────
  console.log("\n═══════ TWO STATISTICS, TWO VERDICTS (vs the no-gate anchor) ═══════");
  console.log("         ── per-trade/day (the statistic that killed it 09-21) ──   ── net R/day (the money statistic) ──");
  console.log("arm           ΔR/t      t    verdict                                ΔnetR/day     t    verdict");
  for (const arm of ARMS) {
    if (arm.label === "anchor") continue;
    const rows = books.get(arm.label)!;
    const pt = perTradeDayDiff(rows, anchor);
    const nd = netPerDayDiff(rows, anchor);
    console.log(
      `${arm.label.padEnd(12)} ${r3(pt.mu).padStart(7)} ${num(pt.t, 2).padStart(6)}   ${verdict(pt.t, pt.mu).padEnd(20)} ` +
      `${r3(nd.mu).padStart(16)} ${num(nd.t, 2).padStart(6)}   ${verdict(nd.t, nd.mu)}`,
    );
  }

  console.log(`\nelapsed ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

main().catch((e) => { console.error(e); process.exit(1); });
