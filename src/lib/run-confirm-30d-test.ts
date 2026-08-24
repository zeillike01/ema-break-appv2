/**
 * 30-DAY A/B — 3m EMA 31 confirmation gate with GENUINE 3m data
 *
 * MEXC only serves ~30 days of 1m history, so the prior 90d tests
 * had stale confirm data for months 2–3. This test slices to 30 days
 * where all three timeframes (15m, 4h, 3m) are genuinely fresh.
 *
 * Usage: bun run src/lib/run-confirm-30d-test.ts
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
const DAYS = 30;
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

function filterDays(klines: Kline[], days: number): Kline[] {
  const cutoff = Date.now() - days * 86_400_000;
  return klines.filter((k) => k.closeTime >= cutoff);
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
  console.log(`  30-DAY A/B — 3m EMA 31 CONFIRMATION GATE (GENUINE 3m data)`);
  console.log("  Reversal variant, 4H MACD + ratchet TP (3R lock, 20R cap)");
  console.log("═══════════════════════════════════════════════════════════════════");

  const data: Record<string, { k15: Kline[]; k4h: Kline[]; k3m: Kline[] }> = {};
  for (const coin of PAIRS) {
    const k15raw = loadCached(coin, "15m");
    const k4hraw = loadCached(coin, "4h");
    const k3mraw = loadCached(coin, "3m");
    if (!k15raw || !k4hraw || !k3mraw) { console.log(`  SKIP ${coin}: no cache`); continue; }
    const k15 = filterDays(k15raw, DAYS);
    const k4h = filterDays(k4hraw, DAYS + 30); // extra 4H data for EMA warmup
    const k3m = filterDays(k3mraw, DAYS);
    if (k15.length < 50) { console.log(`  SKIP ${coin}: only ${k15.length} 15m bars in ${DAYS}d`); continue; }
    data[coin] = { k15, k4h, k3m };
  }

  for (const ema of EMAS) {
    console.log(`\n──────────────── TRIGGER EMA ${ema}  |  ${DAYS} DAYS ────────────────`);
    console.log(
      `  ${"Pair".padEnd(10)} | ${"OFF t".padStart(5)} ${"OFF WR%".padStart(8)} ${"OFF PnL%".padStart(9)} ${"OFF DD%".padStart(8)} ${"OFF PF".padStart(6)} | ${"ON t".padStart(5)} ${"ON WR%".padStart(8)} ${"ON PnL%".padStart(9)} ${"ON DD%".padStart(8)} ${"ON PF".padStart(6)} | ${"Δ".padStart(8)}`,
    );
    console.log("  " + "─".repeat(120));

    let offPnl = 0, onPnl = 0, offT = 0, onT = 0;
    for (const coin of Object.keys(data)) {
      const { k15, k4h, k3m } = data[coin];
      const cfg = getPairConfig(coin);

      const off = runVariant(k15, k4h, null, ema, cfg.slPct, cfg.tpPct, cfg.maxLev, cfg.pivotLookback);
      const on = runVariant(k15, k4h, k3m, ema, cfg.slPct, cfg.tpPct, cfg.maxLev, cfg.pivotLookback);

      const pfOff = off.profitFactor === Infinity ? "∞" : off.profitFactor.toFixed(2);
      const pfOn = on.profitFactor === Infinity ? "∞" : on.profitFactor.toFixed(2);
      const delta = on.totalPnl - off.totalPnl;

      console.log(
        `  ${coin.padEnd(10)} | ${String(off.totalTrades).padStart(5)} ${off.winRate.toFixed(1).padStart(7)}% ${(off.totalPnl >= 0 ? "+" : "") + off.totalPnl.toFixed(1).padStart(8)} ${off.maxDrawdown.toFixed(1).padStart(7)}% ${pfOff.padStart(6)} | ${String(on.totalTrades).padStart(5)} ${on.winRate.toFixed(1).padStart(7)}% ${(on.totalPnl >= 0 ? "+" : "") + on.totalPnl.toFixed(1).padStart(8)} ${on.maxDrawdown.toFixed(1).padStart(7)}% ${pfOn.padStart(6)} | ${(delta >= 0 ? "+" : "") + delta.toFixed(1)}`,
      );
      offPnl += off.totalPnl; onPnl += on.totalPnl;
      offT += off.totalTrades; onT += on.totalTrades;
    }
    console.log("  " + "─".repeat(120));
    console.log(
      `  ${"TOTAL".padEnd(10)} | ${String(offT).padStart(5)} ${"".padStart(8)} ${(offPnl >= 0 ? "+" : "") + offPnl.toFixed(1).padStart(8)}${"".padEnd(9)} ${"".padStart(6)} | ${String(onT).padStart(5)} ${"".padStart(8)} ${(onPnl >= 0 ? "+" : "") + onPnl.toFixed(1).padStart(8)}${"".padEnd(9)} ${"".padStart(6)} | ${(onPnl - offPnl >= 0 ? "+" : "") + (onPnl - offPnl).toFixed(1)}`,
    );
    console.log(`  Net effect of 3m EMA 31 gate: ${(onPnl - offPnl >= 0 ? "+" : "") + (onPnl - offPnl).toFixed(1)}%  |  ${offT - onT} trades filtered out`);
  }
  console.log("═══════════════════════════════════════════════════════════════════");
}

main();
