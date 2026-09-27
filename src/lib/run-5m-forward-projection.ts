#!/usr/bin/env bun
/**
 * FORWARD-TEST PROJECTION (2026-09-27).
 * Question: "if the 5m-EMA20 entry gate delivers in forward exactly like the
 * backtest, what is my profit factor, R per trade, and drawdown?"
 * Reuses the promotion lab's chassis (runBacktest longs, audited 92d window,
 * era-frozen pairs, cached 5m) and computes, per cohort (ALL longs / gate-KEPT
 * / gate-BLOCKED): n, R/t, win rate, profit factor, max drawdown on the
 * entry-time-ordered R equity curve, longest losing streak (trades + R), and
 * trades/day. LONG-only — the gate's scope. Costs as the engine books them.
 * Usage: bun run src/lib/run-5m-forward-projection.ts
 */

import type { Kline } from "./types";
import { getCachedKlines, type CachedKline } from "./kline-cache";
import { runBacktest, type BacktestConfig } from "./backtest";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";
import { fetchKlines } from "./mexc/mexcFetchers";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const WINDOW_START = Date.parse("2026-06-19T00:00:00Z");
const WINDOW_END = Date.parse("2026-09-19T00:00:00Z");
const BAR_MS = 900_000;
const R_POINTS = 1.5 * 50;
const DAYS = (WINDOW_END - WINDOW_START) / 86_400_000;

const BASE: Partial<BacktestConfig> = {
  pivotLookback: 5, stopLossPercent: 1.5, takeProfitPercent: 3,
  filterType: "ema", ema15m: 50, leverage: 50, startingCapital: 300,
  riskPct: 0.01, tpMode: "rlock", lockStartR: 1.5, lockStepR: 0.25, maxTargetR: 6,
};

type B5 = { t: number; c: number; h: number; l: number; v: number };

async function fetch5m(pair: string): Promise<B5[]> {
  const file = `data/klines/${pair}-5m-92d.json`;
  if (existsSync(file)) return JSON.parse(readFileSync(file, "utf8")) as B5[];
  const raw = await fetchKlines(pair, "5m", 28_000).catch(() => [] as any[]);
  const out: B5[] = raw
    .filter((k: any) => k.openTime >= WINDOW_START - 400 * 300_000)
    .map((k: any) => ({ t: k.openTime, c: k.close, h: k.high, l: k.low, v: k.volume }));
  if (out.length > 5000) writeFileSync(file, JSON.stringify(out));
  return out;
}

const toK = (bars: CachedKline[]) => bars.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true }) as Kline);

type Row = { r: number; day: number; entryTime: number; kept: boolean; pair: string };

function cohortStats(rows: Row[]) {
  const n = rows.length;
  const ordered = [...rows].sort((a, b) => a.entryTime - b.entryTime);
  let eq = 0, peak = 0, dd = 0;
  let streak = 0, worstStreak = 0, streakR = 0, worstStreakR = 0;
  for (const x of ordered) {
    eq += x.r;
    if (eq > peak) peak = eq;
    dd = Math.min(dd, eq - peak);
    if (x.r < 0) {
      streak++; streakR += x.r;
      if (streak > worstStreak) worstStreak = streak;
      if (streakR < worstStreakR) worstStreakR = streakR;
    } else { streak = 0; streakR = 0; }
  }
  const sum = ordered.reduce((s, x) => s + x.r, 0);
  const wins = ordered.filter((x) => x.r > 0);
  const gp = wins.reduce((s, x) => s + x.r, 0);
  const gl = Math.abs(ordered.filter((x) => x.r < 0).reduce((s, x) => s + x.r, 0));
  return {
    n,
    rT: n ? sum / n : NaN,
    net: sum,
    wr: n ? (100 * wins.length) / n : NaN,
    pf: gl > 0 ? gp / gl : Infinity,
    maxDD: -dd,
    worstStreak, worstStreakR: -worstStreakR,
    tpd: n / DAYS,
  };
}

const line = (name: string, s: ReturnType<typeof cohortStats>) =>
  `${name.padEnd(16)} n=${String(s.n).padStart(4)} · R/t ${s.rT.toFixed(3)} · net ${s.net >= 0 ? "+" : ""}${s.net.toFixed(1)}R · WR ${s.wr.toFixed(1)}% · PF ${Number.isFinite(s.pf) ? s.pf.toFixed(2) : "∞"} · maxDD ${s.maxDD.toFixed(1)}R · worst streak ${s.worstStreak} trades / ${s.worstStreakR.toFixed(1)}R · ${(s.tpd).toFixed(2)} trades/day`;

async function main() {
  const t0 = Date.now();
  console.log(`═══ FORWARD-TEST PROJECTION — 5m-EMA20 ENTRY GATE (92d, LONGs) ═══\n`);
  const rows: Row[] = [];
  let pairs = 0;

  for (const pair of SEP11_25_SNAPSHOT) {
    try {
      const [b15, b4h] = await Promise.all([
        getCachedKlines(pair, "15m", { startMs: WINDOW_START - 300 * BAR_MS, endMs: WINDOW_END, localOnly: true }),
        getCachedKlines(pair, "4h", { startMs: WINDOW_START - 300 * 4 * 3_600_000, endMs: WINDOW_END, localOnly: true }),
      ]);
      if (b15.length < 300) continue;
      const res = runBacktest(toK(b15), toK(b4h), BASE);
      const trades = res.trades.filter((t) => t.entryTime >= WINDOW_START && t.entryTime < WINDOW_END && t.entrySignal.type === "LONG");
      if (!trades.length) continue;
      const b5 = await fetch5m(pair);
      if (b5.length < 5000) continue;
      pairs++;
      const closes5 = b5.map((b) => b.c);
      const k = 2 / 21;
      const ema: number[] = [];
      let e = closes5[0]!;
      for (const c of closes5) { e = c * k + e * (1 - k); ema.push(e); }
      const t0ms = b5[0]!.t;

      for (const t of trades) {
        let i = Math.min(b5.length - 1, Math.max(0, Math.floor((t.entryTime - t0ms) / 300_000)));
        while (i > 0 && b5[i]!.t + 300_000 > t.entryTime) i--; // last CLOSED 5m bar
        const above = i >= 60 ? closes5[i]! > ema[i]! : true; // fail open like production
        rows.push({
          r: (t.pnlPercent ?? 0) / R_POINTS,
          day: Math.floor(t.entryTime / 86_400_000),
          entryTime: t.entryTime,
          kept: above,
          pair,
        });
      }
    } catch (e: any) { console.error(`${pair}: ${e.message}`); }
  }

  const kept = rows.filter((x) => x.kept);
  const blocked = rows.filter((x) => !x.kept);
  console.log(`pairs: ${pairs} · longs: ${rows.length} · kept ${kept.length} (${((100 * kept.length) / rows.length).toFixed(0)}%) · blocked ${blocked.length}\n`);
  console.log(line("ALL longs", cohortStats(rows)));
  console.log(line("GATE-KEPT", cohortStats(kept)));
  console.log(line("gate-BLOCKED", cohortStats(blocked)));

  // Monthly R/t for the kept cohort — the "delivers forward" robustness view
  console.log(`\n── GATE-KEPT by month ──`);
  const byMonth = new Map<string, Row[]>();
  for (const x of kept) {
    const m = new Date(x.entryTime).toISOString().slice(0, 7);
    const a = byMonth.get(m) ?? []; a.push(x); byMonth.set(m, a);
  }
  for (const [m, a] of [...byMonth.entries()].sort()) {
    const s = cohortStats(a);
    console.log(`  ${m}  n=${String(s.n).padStart(3)} · R/t ${s.rT >= 0 ? "+" : ""}${s.rT.toFixed(3)} · net ${s.net >= 0 ? "+" : ""}${s.net.toFixed(1)}R · PF ${Number.isFinite(s.pf) ? s.pf.toFixed(2) : "∞"}`);
  }

  console.log(`\n(${((Date.now() - t0) / 1000).toFixed(0)}s)`);
}
main();
