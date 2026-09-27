/**
 * R-LOCK MAX-TARGET AUDIT (2026-09-27) — what does moving the max target from
 * 6R to 8R do on the harness the lock was measured with?
 *
 * The 2026-09-27 user call raised DEFAULT_CONFIG.trailLockMaxR 6 → 8 ("extend
 * the max TP to 8R"). The documented edge was measured at 1.5R/0.25R/**6R**
 * (src/lib/run-6m-rlock-backtest.ts) with the plateau claim "any max from 3R
 * to 12R" (src/lib/r-lock.ts). This script puts the shipped 6R and the new 8R
 * (plus the plateau ends, 4R and 12R) through the IDENTICAL harness — same
 * universe, window, entries, costs, fill rules — so the comparison changes
 * exactly one variable: maxTargetR.
 *
 * Reports per arm: n, WR, net R, R/trade, PF, maxDD (R), avg win, exit mix
 * (Trail Lock vs R-Lock Max vs SL), best trade R. Then the paired-day test on
 * 8R − 6R (same days, day-level noise cancels; |t| ≥ 2 is the project's bar)
 * and 12R − 6R as the plateau-edge reference.
 *
 * Usage: bun run src/lib/run-rlock-max-audit.ts
 */

import type { Kline } from "./types";
import { getCachedKlines, type CachedKline } from "./kline-cache";
import { runBacktest, type BacktestConfig } from "./backtest";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";

// ── Window / bracket (byte-identical to run-6m-rlock-backtest.ts) ────────────
const WINDOW_START = Date.parse("2026-03-20T00:00:00Z");
const WINDOW_END = Date.parse("2026-09-20T00:00:00Z");
const BAR_MS = 900_000;
const WARMUP_15M_BARS = 300;
const WARMUP_4H_BARS = 300;
const SL_PCT = 1.5;
const RISK_FRACTION = 0.01;
const R_POINTS = SL_PCT * 50; // SL% × LEVERAGE — same R normalisation

const BASE: Partial<BacktestConfig> = {
  pivotLookback: 5,
  stopLossPercent: SL_PCT,
  takeProfitPercent: SL_PCT * 2,
  filterType: "ema",
  ema15m: 50,
  leverage: 50,
  startingCapital: 300,
  riskPct: RISK_FRACTION,
};
const lockBook = (maxR: number): Partial<BacktestConfig> => ({
  ...BASE,
  tpMode: "rlock",
  lockStartR: 1.5,
  lockStepR: 0.25,
  maxTargetR: maxR,
});

type Row = { pair: string; reason: string; r: number; day: number; entryTime: number };

function toK(bars: CachedKline[]): Kline[] {
  return bars.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true }) as Kline);
}

function runUniverse(
  cfg: Partial<BacktestConfig>,
  data: Map<string, { k15: Kline[]; k4h: Kline[] }>,
): Row[] {
  const rows: Row[] = [];
  for (const [pair, { k15, k4h }] of data) {
    const res = runBacktest(k15, k4h, cfg);
    for (const t of res.trades) {
      if (t.entryTime < WINDOW_START || t.entryTime >= WINDOW_END) continue;
      rows.push({
        pair,
        reason: t.reason ?? "?",
        r: (t.pnlPercent ?? 0) / R_POINTS,
        day: Math.floor(t.entryTime / 86_400_000),
        entryTime: t.entryTime,
      });
    }
  }
  return rows;
}

type Stats = { n: number; wr: number; net: number; netPerT: number; pf: number; maxDDr: number; avgWin: number; bestR: number };
function stats(rows: Row[]): Stats {
  const n = rows.length;
  if (!n) return { n: 0, wr: NaN, net: 0, netPerT: NaN, pf: NaN, maxDDr: 0, avgWin: NaN, bestR: NaN };
  const chrono = [...rows].sort((a, b) => a.entryTime - b.entryTime);
  let cum = 0, peak = 0, maxDDr = 0;
  for (const t of chrono) {
    cum += t.r;
    if (cum > peak) peak = cum;
    if (peak - cum > maxDDr) maxDDr = peak - cum;
  }
  const wins = rows.filter((t) => t.r > 0);
  const gp = wins.reduce((a, t) => a + t.r, 0);
  const gl = Math.abs(rows.filter((t) => t.r <= 0).reduce((a, t) => a + t.r, 0));
  return {
    n,
    wr: (wins.length / n) * 100,
    net: cum,
    netPerT: cum / n,
    pf: gl > 0 ? gp / gl : NaN,
    maxDDr,
    avgWin: wins.length ? gp / wins.length : NaN,
    bestR: Math.max(...rows.map((t) => t.r)),
  };
}

function pairedDayDiff(a: Row[], b: Row[]): { days: number; diff: number; t: number; aDays: number } {
  const A = new Map<number, { sum: number; n: number }>();
  const B = new Map<number, { sum: number; n: number }>();
  for (const t of a) { const x = A.get(t.day) ?? { sum: 0, n: 0 }; x.sum += t.r; x.n++; A.set(t.day, x); }
  for (const t of b) { const x = B.get(t.day) ?? { sum: 0, n: 0 }; x.sum += t.r; x.n++; B.set(t.day, x); }
  const diffs: number[] = [];
  let aDays = 0;
  for (const d of [...new Set([...A.keys(), ...B.keys()])].sort((x, y) => x - y)) {
    const x = A.get(d), y = B.get(d);
    if (!x || !y || !x.n || !y.n) continue;
    diffs.push(x.sum / x.n - y.sum / y.n);
    if (x.sum / x.n > y.sum / y.n) aDays++;
  }
  const D = diffs.length;
  if (!D) return { days: 0, diff: NaN, t: 0, aDays: 0 };
  const mu = diffs.reduce((s, v) => s + v, 0) / D;
  const sd = Math.sqrt(diffs.reduce((s, v) => s + (v - mu) ** 2, 0) / (D > 1 ? D - 1 : 1));
  return { days: D, diff: mu, t: sd > 0 ? mu / (sd / Math.sqrt(D)) : 0, aDays };
}

const r3 = (v: number) => (Number.isFinite(v) ? `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(3)}` : "  —  ");
const num = (v: number, d = 2) => (Number.isFinite(v) ? v.toFixed(d) : "—");

async function main(): Promise<void> {
  const t0 = Date.now();
  console.log("═══ R-LOCK MAX-TARGET AUDIT · 2026-03-20 → 2026-09-19 · 25 era-frozen pairs ═══");
  const since15 = WINDOW_START - WARMUP_15M_BARS * BAR_MS;
  const since4h = WINDOW_START - WARMUP_4H_BARS * 4 * 3_600_000;
  const data = new Map<string, { k15: Kline[]; k4h: Kline[] }>();
  for (const pair of SEP11_25_SNAPSHOT) {
    try {
      const [b15, b4h] = await Promise.all([
        getCachedKlines(pair, "15m", { startMs: since15, endMs: WINDOW_END, localOnly: true }),
        getCachedKlines(pair, "4h", { startMs: since4h, endMs: WINDOW_END, localOnly: true }),
      ]);
      const k15 = toK(b15), k4h = toK(b4h);
      if (k15.length < 200 || k4h.length < 90) continue;
      data.set(pair, { k15, k4h });
    } catch { /* skip */ }
  }
  console.log(`loaded ${data.size}/25 pairs · ${((Date.now() - t0) / 1000).toFixed(1)}s\n`);

  const arms = [4, 6, 8, 12];
  const books = new Map<number, Row[]>();
  for (const maxR of arms) {
    books.set(maxR, runUniverse(lockBook(maxR), data));
  }

  console.log("arm     n      WR      net R    R/t     PF    maxDD(R)  avgWin   bestR   TrailLock / R-LockMax / SL");
  for (const maxR of arms) {
    const rows = books.get(maxR)!;
    const s = stats(rows);
    const mix = (reason: string) => rows.filter((t) => t.reason === reason).length;
    const marker = maxR === 6 ? "  ← shipped" : maxR === 8 ? "  ← new" : "";
    console.log(
      `${String(maxR).padStart(2)}R ${String(s.n).padStart(7)} ${num(s.wr, 1).padStart(7)}% ${r3(s.net).padStart(9)} ${r3(s.netPerT).padStart(8)} ` +
      `${num(s.pf, 3).padStart(6)} ${num(s.maxDDr, 1).padStart(8)} ${num(s.avgWin).padStart(7)} ${num(s.bestR).padStart(7)} ` +
      `  ${String(mix("Trail Lock")).padStart(4)} / ${String(mix("R-Lock Max")).padStart(4)} / ${String(mix("Stop Loss")).padStart(4)}${marker}`,
    );
  }

  console.log("\nexit mix per arm:");
  for (const maxR of arms) {
    const rows = books.get(maxR)!;
    const hist = new Map<string, number>();
    for (const t of rows) hist.set(t.reason, (hist.get(t.reason) ?? 0) + 1);
    const sorted = [...hist.entries()].sort((a, b) => b[1] - a[1]);
    console.log(`${String(maxR).padStart(2)}R  ` + sorted.map(([r, n]) => `${r} ${n}`).join(" · "));
  }
  const above = (rows: Row[], r: number) => rows.filter((t) => t.r > r).length;
  console.log(
    `exits above 6R: ` + arms.map((maxR) => `${maxR}R ${above(books.get(maxR)!, 6)}`).join(" · ") +
    ` | above 8R: ` + arms.map((maxR) => `${maxR}R ${above(books.get(maxR)!, 8)}`).join(" · "),
  );

  for (const [label, a, b] of [
    ["8R − 6R", 8, 6],
    ["12R − 6R", 12, 6],
    ["4R − 6R", 4, 6],
  ] as const) {
    const p = pairedDayDiff(books.get(a)!, books.get(b)!);
    console.log(
      `\npaired-day ${label}: ${p.days} shared days · mean per-day diff ${r3(p.diff)} R/t · t = ${num(p.t, 2)} · better on ${p.aDays}/${p.days} days ` +
      `(${Math.abs(p.t) >= 2 && p.diff > 0 ? "clears the bar" : Math.abs(p.t) >= 2 ? "significant NEGATIVE" : "within noise"})`,
    );
  }
  console.log(`\nelapsed ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
