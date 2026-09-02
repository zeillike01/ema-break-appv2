/**
 * EMA BACKTEST RUNNER
 *
 * Fetches historical 15m klines from MEXC for top pairs,
 * runs parameter optimization, and reports the sweet spot.
 *
 * Usage: bun src/scripts/run-ema-backtest.ts
 */

import { runEmaBacktest, optimizeEmaConfig } from "../lib/backtest-ema";
import type { Kline } from "../lib/types";

const MEXC_BASE = "https://contract.mexc.com";

// Top pairs by volume (smaller set for speed)
const PAIRS = [
  "SOL", "ETH", "BTC", "DOGE", "XRP", "PEPE",
  "AVAX", "LINK", "SUI", "NEAR",
];

const KLINE_INTERVAL = "Min15";
const KLINE_STEP = 900; // 15m in seconds
const BARS = 1000; // ~10 days of 15m data

async function fetchKlines(coin: string, bars: number): Promise<Kline[]> {
  const collected: Kline[] = [];
  let end = Math.floor(Date.now() / 1000);

  while (collected.length < bars) {
    const start = end - 999 * KLINE_STEP;
    try {
      const res = await fetch(
        `${MEXC_BASE}/api/v1/contract/kline/${coin}_USDT?interval=${KLINE_INTERVAL}&start=${start}&end=${end}`,
      );
      if (!res.ok) {
        console.error(`  HTTP ${res.status} for ${coin}`);
        break;
      }
      const json = (await res.json()) as any;
      if (!json.success || !json.data?.time?.length) break;

      const d = json.data;
      for (let i = 0; i < d.time.length; i++) {
        collected.push({
          openTime: d.time[i] * 1000,
          open: d.open[i],
          high: d.high[i],
          low: d.low[i],
          close: d.close[i],
          volume: d.vol[i],
          closeTime: d.time[i] * 1000 + KLINE_STEP * 1000,
          quoteVolume: d.amount?.[i] ?? 0,
          trades: 0,
          isClosed: true,
        });
      }
      end = start - 1;
      if (d.time.length < 900) break;
    } catch (e: any) {
      console.error(`  Error fetching ${coin}: ${e.message}`);
      break;
    }
    // Rate limit respect
    await new Promise((r) => setTimeout(r, 200));
  }

  collected.sort((a, b) => a.openTime - b.openTime);
  return collected.slice(-bars);
}

async function main() {
  console.log("═══════════════════════════════════════════════════");
  console.log("  EMA STRATEGY BACKTEST — Parameter Optimization");
  console.log("═══════════════════════════════════════════════════\n");

  // Step 1: Fetch data
  console.log(`Fetching ${BARS} × 15m bars for ${PAIRS.length} pairs...\n`);
  const pairData: Record<string, Kline[]> = {};
  let totalBars = 0;

  for (const pair of PAIRS) {
    process.stdout.write(`  ${pair.padEnd(8)}`);
    const klines = await fetchKlines(pair, BARS);
    pairData[pair] = klines;
    totalBars += klines.length;
    console.log(`${klines.length} bars`);
  }

  console.log(`\nTotal: ${totalBars} bars across ${PAIRS.length} pairs`);
  console.log(`Date range: ${new Date(Object.values(pairData)[0]?.[0]?.openTime ?? 0).toISOString().slice(0, 10)} → ${new Date().toISOString().slice(0, 10)}\n`);

  // Step 2: Run optimization
  console.log("Running parameter optimization...\n");

  const startTime = Date.now();
  const optimization = optimizeEmaConfig(pairData);
  const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);

  console.log(`Completed in ${elapsed}s\n`);

  // Step 3: Report results
  const { bestConfig, bestResult, allResults } = optimization;

  console.log("═══════════════════════════════════════════════════");
  console.log("  🏆 BEST CONFIGURATION");
  console.log("═══════════════════════════════════════════════════\n");

  console.log("EMA Settings:");
  console.log(`  Fast EMA:        ${bestConfig.emaFast}`);
  console.log(`  Slow EMA:        ${bestConfig.emaSlow}`);
  console.log(`  Gap Threshold:   ${bestConfig.gapThreshold}%`);
  console.log(`  Min Score:       ${bestConfig.minScore}`);
  console.log(`  Min Gap:         ${bestConfig.minGap}`);
  console.log(`  Stop Loss:       ${bestConfig.stopLossPct}%`);
  console.log(`  Take Profit:     ${bestConfig.takeProfitPct}%`);
  console.log(`  Spread Tight:    <${bestConfig.spreadTight}%`);
  console.log(`  Spread Wide:     >${bestConfig.spreadWide}%`);
  console.log(`  ATR Spike Mult:  ${bestConfig.atrSpikeMult}×`);
  console.log("");

  console.log("Performance:");
  console.log(`  Total Trades:    ${bestResult.totalTrades}`);
  console.log(`  Win Rate:        ${bestResult.winRate}%`);
  console.log(`  Winners:         ${bestResult.winners}`);
  console.log(`  Losers:          ${bestResult.losers}`);
  console.log(`  Avg Win:         +${bestResult.avgWinPct}%`);
  console.log(`  Avg Loss:        -${bestResult.avgLossPct}%`);
  console.log(`  Profit Factor:   ${bestResult.profitFactor}`);
  console.log(`  Sharpe Ratio:    ${bestResult.sharpeRatio}`);
  console.log(`  Max Drawdown:    ${bestResult.maxDrawdownPct}%`);
  console.log(`  Total Return:    ${bestResult.totalReturnPct}%`);
  console.log(`  Avg Bars Held:   ${bestResult.avgBarsHeld}`);
  console.log("");

  // Step 4: Top 10 configs
  const top10 = allResults
    .filter((r) => r.result.totalTrades >= 15)
    .sort((a, b) => b.result.sharpeRatio - a.result.sharpeRatio)
    .slice(0, 10);

  if (top10.length > 0) {
    console.log("═══════════════════════════════════════════════════");
    console.log("  TOP 10 CONFIGURATIONS (by Sharpe Ratio)");
    console.log("═══════════════════════════════════════════════════\n");

    console.log(
      "Rank │ EMA   │ Gap%  │ MinScore │ SL/TP   │ Trades │ WinRate │ PF    │ Sharpe │ Return",
    );
    console.log("─────┼───────┼───────┼──────────┼─────────┼────────┼─────────┼───────┼────────┼───────");

    top10.forEach((r, i) => {
      const c = r.config;
      const res = r.result;
      console.log(
        `  ${String(i + 1).padStart(2)}  │ ${String(c.emaFast).padStart(2)}/${String(c.emaSlow).padStart(2)} │ ${c.gapThreshold.toFixed(2)} │ ${String(c.minScore).padStart(4)}     │ ${c.stopLossPct.toFixed(1)}/${c.takeProfitPct.toFixed(1)} │ ${String(res.totalTrades).padStart(4)}   │ ${String(res.winRate).padStart(5)}%  │ ${String(res.profitFactor).padStart(5)} │ ${String(res.sharpeRatio).padStart(5)}  │ ${String(res.totalReturnPct).padStart(5)}%`,
      );
    });
    console.log("");
  }

  // Step 5: Worst configs (sanity check)
  const worst5 = allResults
    .filter((r) => r.result.totalTrades >= 10)
    .sort((a, b) => a.result.sharpeRatio - b.result.sharpeRatio)
    .slice(0, 5);

  if (worst5.length > 0) {
    console.log("═══════════════════════════════════════════════════");
    console.log("  WORST 5 (to avoid)");
    console.log("═══════════════════════════════════════════════════\n");

    worst5.forEach((r, i) => {
      const c = r.config;
      const res = r.result;
      console.log(
        `  ${i + 1}. EMA ${c.emaFast}/${c.emaSlow} gap=${c.gapThreshold}% minScore=${c.minScore} SL=${c.stopLossPct}% TP=${c.takeProfitPct}% → Sharpe ${res.sharpeRatio}, Return ${res.totalReturnPct}%, ${res.totalTrades} trades`,
      );
    });
    console.log("");
  }

  // Step 6: Configuration recommendations
  console.log("═══════════════════════════════════════════════════");
  console.log("  📋 RECOMMENDED CONFIG FOR LIVE TRADING");
  console.log("═══════════════════════════════════════════════════\n");

  console.log(`// Layer 2 Strategy Engine — EMA Config (backtested sweet spot)`);
  console.log(`export const EMA_CONFIG = {`);
  console.log(`  emaFast: ${bestConfig.emaFast},`);
  console.log(`  emaSlow: ${bestConfig.emaSlow},`);
  console.log(`  gapThreshold: ${bestConfig.gapThreshold},`);
  console.log(`  minScore: ${bestConfig.minScore},`);
  console.log(`  minGap: ${bestConfig.minGap},`);
  console.log(`  spreadTight: ${bestConfig.spreadTight},`);
  console.log(`  spreadWide: ${bestConfig.spreadWide},`);
  console.log(`  atrSpikeMult: ${bestConfig.atrSpikeMult},`);
  console.log(`  stopLossPct: ${bestConfig.stopLossPct},`);
  console.log(`  takeProfitPct: ${bestConfig.takeProfitPct},`);
  console.log(`};`);
  console.log("");
  console.log(`// Note: This backtest does NOT include order book imbalance or`);
  console.log(`// trade flow bias scores. Add +22 max to each side when Layer 1`);
  console.log(`// data is available. The minScore may need adjustment.`);

  console.log("\n═══════════════════════════════════════════════════");
  console.log("  Done!");
  console.log("═══════════════════════════════════════════════════");
}

main().catch((e) => {
  console.error("Fatal error:", e);
  process.exit(1);
});
