/**
 * EMA PERIOD SWEEP — Reversal variant trigger
 *
 * Tests ema15m ∈ {11, 21, 31, 41, 50} as the break trigger for the
 * reversal strategy (failed LL/HH → EMA break entry), everything else fixed:
 * 4H MACD filter, 3m EMA 31 confirmation, left-only LB pivots,
 * structure-anchored SL, ratchet TP (3R lock, 20R cap), full friction.
 *
 * Uses the /tmp cache written by run-reversal-sweep.ts (same day).
 *
 * Usage: bun run src/lib/run-ema-sweep-reversal.ts
 */

import { runBacktest } from "./backtest";
import { getPairConfig } from "./pair-config";
import * as fs from "fs";
import * as path from "path";

type Kline = {
  openTime: number; open: number; high: number; low: number; close: number;
  volume: number; closeTime: number; quoteVolume: number; trades: number; isClosed: boolean;
};

const PAIRS = ["ETH", "SOL", "DOGE", "NEAR", "INJ", "ENA", "HYPE", "FARTCOIN", "AAVE", "ARB"];
const EMAS = [11, 21, 31, 41, 50];
const DAYS = 90;

const CACHE_TAG = new Date().toISOString().slice(0, 10);

function loadCached(coin: string, tf: string): Kline[] | null {
  const p = path.join("/tmp", `revsweep-${coin}-${tf}-${CACHE_TAG}.json`);
  if (fs.existsSync(p)) {
    try {
      return JSON.parse(fs.readFileSync(p, "utf-8")) as Kline[];
    } catch {
      return null;
    }
  }
  return null;
}

function main() {
  console.log("═══════════════════════════════════════════════════════════════════");
  console.log(`  EMA SWEEP — REVERSAL VARIANT, ${DAYS}d, friction-inclusive`);
  console.log("  Fixed: 4H MACD + 3m EMA 31 + ratchet TP (3R lock, 20R cap)");
  console.log("═══════════════════════════════════════════════════════════════════");

  // Preload all pair data
  const data: Record<string, { k15: Kline[]; k4h: Kline[]; k3m: Kline[] }> = {};
  for (const coin of PAIRS) {
    const k15 = loadCached(coin, "15m");
    const k4h = loadCached(coin, "4h");
    const k3m = loadCached(coin, "3m");
    if (!k15 || !k4h || !k3m) {
      console.log(`  SKIP ${coin}: no cache — run run-reversal-sweep.ts first`);
      continue;
    }
    data[coin] = { k15, k4h, k3m };
  }

  const results: Record<number, Record<string, ReturnType<typeof runBacktest>>> = {};

  for (const ema of EMAS) {
    results[ema] = {};
    console.log(`\n  EMA ${ema}:`);
    for (const coin of Object.keys(data)) {
      const { k15, k4h, k3m } = data[coin];
      const cfg = getPairConfig(coin);
      const r = runBacktest(k15, k4h, {
        stopLossPercent: cfg.slPct * 100,
        takeProfitPercent: cfg.tpPct * 100,
        filterType: "macd",
        ema15m: ema,
        pivotLookback: cfg.pivotLookback,
        variant: "reversal",
        slAnchorStructure: true,
        tpMode: "rlock",
        lockStartR: 3,
        maxTargetR: 20,
        leverage: Math.min(50, cfg.maxLev),
        startingCapital: 150,
        riskPct: 0.025,
        entrySlipPct: 0.05,
        exitSlipPct: 0.05,
        fundingPctPer8h: 0.01,
        klinesConfirm: k3m,
        confirmEma: 31,
      });
      results[ema][coin] = r;
      console.log(
        `    ${coin.padEnd(10)} ${String(r.totalTrades).padStart(4)}t  WR ${r.winRate.toFixed(1).padStart(5)}%  PnL ${(r.totalPnl >= 0 ? "+" : "") + r.totalPnl.toFixed(1).padStart(8)}%  DD -${r.maxDrawdown.toFixed(1)}%  PF ${r.profitFactor === Infinity ? "∞" : r.profitFactor.toFixed(2)}`,
      );
    }
  }

  // ── Comparison table ──────────────────────────────────────────────
  console.log("\n═══════════════════════════════════════════════════════════════════");
  console.log("  EMA COMPARISON — per pair (PnL%, leveraged)");
  console.log("═══════════════════════════════════════════════════════════════════");
  const header = `${"Pair".padEnd(10)}` + EMAS.map((e) => `${`EMA${e}`.padStart(9)}`).join("");
  console.log(header);
  console.log("  " + "─".repeat(60));

  const totals: Record<number, number> = {};
  const tradeTotals: Record<number, number> = {};
  const winTotals: Record<number, number> = {};
  let bestCount: Record<number, number> = {};
  for (const e of EMAS) { totals[e] = 0; tradeTotals[e] = 0; winTotals[e] = 0; bestCount[e] = 0; }

  for (const coin of Object.keys(data)) {
    let line = `  ${coin.padEnd(8)}`;
    let bestEma = -1, bestPnl = -Infinity;
    for (const e of EMAS) {
      const r = results[e][coin];
      if (!r) continue;
      if (r.totalPnl > bestPnl) { bestPnl = r.totalPnl; bestEma = e; }
      line += `${(r.totalPnl >= 0 ? "+" : "") + r.totalPnl.toFixed(1)}`.padStart(9);
      totals[e] += r.totalPnl;
      tradeTotals[e] += r.totalTrades;
      winTotals[e] += r.winRate * r.totalTrades;
    }
    if (bestEma > 0) bestCount[bestEma]++;
    console.log(line + (bestEma > 0 ? `  ← ${bestEma}` : ""));
  }

  console.log("  " + "─".repeat(60));
  let line = `  ${"TOTAL".padEnd(8)}`;
  for (const e of EMAS) {
    line += `${(totals[e] >= 0 ? "+" : "") + totals[e].toFixed(1)}`.padStart(9);
  }
  console.log(line);

  console.log("\n═══════════════════════════════════════════════════════════════════");
  console.log("  AGGREGATE STATS");
  console.log("═══════════════════════════════════════════════════════════════════");
  for (const e of EMAS) {
    const wr = tradeTotals[e] > 0 ? (winTotals[e] / tradeTotals[e]).toFixed(1) : "0";
    const pairsWon = Object.keys(data).filter((c) => (results[e][c]?.totalPnl ?? 0) > 0).length;
    console.log(
      `  EMA ${String(e).padStart(2)}: total ${(totals[e] >= 0 ? "+" : "") + totals[e].toFixed(1)}% | ${tradeTotals[e]} trades | WR ${wr}% | profitable on ${pairsWon}/10 pairs | best on ${bestCount[e]} pairs`,
    );
  }
  console.log("═══════════════════════════════════════════════════════════════════");
}

main();
