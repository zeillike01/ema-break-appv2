/**
 * A/B TEST — 3m EMA 31 gate, restricted to the ~30-day window
 * where genuine MEXC 1m→3m data exists.
 *
 * 5 extra days of 15m/4h for EMA warmup; the backtest only fires signals
 * on bars where the EMA(41) has fully materialised.
 *
 * Usage: bun run src/lib/run-confirm-ab-30d.ts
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

function sliceWindow(klines: Kline[], daysBack: number, extraWarmupDays: number): Kline[] {
  const cutoff = Date.now() - daysBack * 86_400_000;
  const start = Date.now() - (daysBack + extraWarmupDays) * 86_400_000;
  return klines.filter((k) => k.openTime >= start && k.closeTime <= cutoff);
}

function main() {
  // 30 days of window + 5 days of warmup for 15m EMA(41) to bootstrap
  const WINDOW_DAYS = 30;
  const WARMUP_DAYS = 5;

  console.log("═══════════════════════════════════════════════════════════════════");
  console.log(`  30-DAY A/B — 3m EMA 31 gate on REVERSAL variant`);
  console.log("  Only the window with genuine 3m data. 5d warmup for EMA bootstrap.");
  console.log("═══════════════════════════════════════════════════════════════════");

  const data: Record<string, { k15: Kline[]; k4h: Kline[]; k3m: Kline[] }> = {};
  for (const coin of PAIRS) {
    const raw15 = loadCached(coin, "15m");
    const raw4h = loadCached(coin, "4h");
    const raw3m = loadCached(coin, "3m");
    if (!raw15 || !raw4h || !raw3m) { console.log(`  SKIP ${coin}: no cache`); continue; }

    // The 3m data covers only the last ~30 days (MEXC 1m history limit).
    // Align 15m/4h to the same window: 30d active + 5d warmup for EMA bootstrap.
    data[coin] = {
      k15: sliceWindow(raw15, WINDOW_DAYS, WARMUP_DAYS),
      k4h: sliceWindow(raw4h, WINDOW_DAYS, WARMUP_DAYS),
      k3m: raw3m.slice(), // already ~30d
    };
    console.log(`  ${coin}: ${data[coin].k15.length} × 15m | ${data[coin].k4h.length} × 4h | ${data[coin].k3m.length} × 3m`);
  }

  for (const ema of EMAS) {
    console.log(`\n──────────────── TRIGGER EMA ${ema} — 30-DAY WINDOW ────────────────`);
    console.log(
      `  ${"Pair".padEnd(10)} | ${"OFF t".padStart(5)} ${"OFF PnL%".padStart(9)} ${"OFF DD%".padStart(8)} | ${"ON t".padStart(5)} ${"ON PnL%".padStart(9)} ${"ON DD%".padStart(8)} | ${"Δ PnL".padStart(8)}`,
    );
    console.log("  " + "─".repeat(85));

    let offPnl = 0, onPnl = 0, offT = 0, onT = 0;
    for (const coin of Object.keys(data)) {
      const { k15, k4h, k3m } = data[coin];
      const cfg = getPairConfig(coin);

      const common = {
        stopLossPercent: cfg.slPct * 100,
        takeProfitPercent: cfg.tpPct * 100,
        filterType: "macd" as const,
        ema15m: ema,
        pivotLookback: cfg.pivotLookback,
        variant: "reversal" as const,
        slAnchorStructure: true,
        tpMode: "rlock" as const,
        lockStartR: 3,
        maxTargetR: 20,
        leverage: Math.min(50, cfg.maxLev),
        startingCapital: 150,
        riskPct: 0.025,
        entrySlipPct: 0.05,
        exitSlipPct: 0.05,
        fundingPctPer8h: 0.01,
      };

      const off = runBacktest(k15, k4h, common);
      const on  = runBacktest(k15, k4h, { ...common, klinesConfirm: k3m, confirmEma: 31 });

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
  console.log("═══════════════════════════════════════════════════════════════════");
}

main();
