/**
 * A/B TEST — Does the 3m EMA 31 confirmation help the reversal variant?
 *
 * Runs the reversal strategy with and without the 3m EMA 31 gate,
 * on both EMA 41 and EMA 50 triggers, 90d, friction-inclusive, cached data.
 *
 * Usage: bun run src/lib/run-confirm-ab-test.ts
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
const EMAS = [41, 50];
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

function runVariant(
  k15: Kline[], k4h: Kline[], k3m: Kline[] | null,
  ema15m: number, slPct: number, tpPct: number, maxLev: number, pivotLookback: number,
) {
  return runBacktest(k15, k4h, {
    stopLossPercent: slPct * 100,
    takeProfitPercent: tpPct * 100,
    filterType: "macd",
    ema15m,
    pivotLookback,
    variant: "reversal",
    slAnchorStructure: true,
    tpMode: "rlock",
    lockStartR: 3,
    maxTargetR: 20,
    leverage: Math.min(50, maxLev),
    startingCapital: 150,
    riskPct: 0.025,
    entrySlipPct: 0.05,
    exitSlipPct: 0.05,
    fundingPctPer8h: 0.01,
    ...(k3m ? { klinesConfirm: k3m, confirmEma: 31 } : {}),
  });
}

function main() {
  console.log("═══════════════════════════════════════════════════════════════════");
  console.log("  A/B — 3m EMA 31 CONFIRMATION GATE on the REVERSAL variant");
  console.log("  90d, friction-inclusive, 4H MACD + ratchet TP (3R lock, 20R cap)");
  console.log("═══════════════════════════════════════════════════════════════════");

  const data: Record<string, { k15: Kline[]; k4h: Kline[]; k3m: Kline[] | null }> = {};
  for (const coin of PAIRS) {
    const k15 = loadCached(coin, "15m");
    const k4h = loadCached(coin, "4h");
    const k3m = loadCached(coin, "3m");
    if (!k15 || !k4h) { console.log(`  SKIP ${coin}: no cache`); continue; }
    data[coin] = { k15, k4h, k3m };
  }

  for (const ema of EMAS) {
    console.log(`\n──────────────── TRIGGER EMA ${ema} ────────────────`);
    console.log(
      `  ${"Pair".padEnd(10)} | ${"OFF t".padStart(5)} ${"OFF PnL%".padStart(9)} ${"OFF DD%".padStart(8)} | ${"ON t".padStart(5)} ${"ON PnL%".padStart(9)} ${"ON DD%".padStart(8)} | ${"Δ PnL".padStart(8)}`,
    );
    console.log("  " + "─".repeat(85));

    let offPnl = 0, onPnl = 0, offT = 0, onT = 0;
    for (const coin of Object.keys(data)) {
      const { k15, k4h, k3m } = data[coin];
      const cfg = getPairConfig(coin);

      const off = runVariant(k15, k4h, null, ema, cfg.slPct, cfg.tpPct, cfg.maxLev, cfg.pivotLookback);
      const on = runVariant(k15, k4h, k3m, ema, cfg.slPct, cfg.tpPct, cfg.maxLev, cfg.pivotLookback);

      const delta = on.totalPnl - off.totalPnl;
      console.log(
        `  ${coin.padEnd(10)} | ${String(off.totalTrades).padStart(5)} ${(off.totalPnl >= 0 ? "+" : "") + off.totalPnl.toFixed(1).padStart(8)} ${off.maxDrawdown.toFixed(1).padStart(7)}% | ${String(on.totalTrades).padStart(5)} ${(on.totalPnl >= 0 ? "+" : "") + on.totalPnl.toFixed(1).padStart(8)} ${on.maxDrawdown.toFixed(1).padStart(7)}% | ${(delta >= 0 ? "+" : "") + delta.toFixed(1)}`.padEnd(8),
      );
      offPnl += off.totalPnl; onPnl += on.totalPnl;
      offT += off.totalTrades; onT += on.totalTrades;
    }
    console.log("  " + "─".repeat(85));
    console.log(
      `  ${"TOTAL".padEnd(10)} | ${String(offT).padStart(5)} ${(offPnl >= 0 ? "+" : "") + offPnl.toFixed(1).padStart(8)}${"".padEnd(8)} | ${String(onT).padStart(5)} ${(onPnl >= 0 ? "+" : "") + onPnl.toFixed(1).padStart(8)}${"".padEnd(8)} | ${(onPnl - offPnl >= 0 ? "+" : "") + (onPnl - offPnl).toFixed(1)}`,
    );
  }

  console.log("\n  Note: 3m data covers only the most recent ~30 days (MEXC 1m history");
  console.log("  limit), so the ON variant's gate genuinely applied only in month 1.");
  console.log("═══════════════════════════════════════════════════════════════════");
}

main();
