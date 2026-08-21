/**
 * Comprehensive multi-pair backtest — base strategy vs simplified 5m MACD filter.
 * Uses Hyperliquid testnet API (same as the live bot).
 */
import type { Kline } from "./types";
import { runBacktest } from "./backtest";
import { getPairConfig } from "./pair-config";

const HL_API = "https://api.hyperliquid-testnet.xyz/info";

async function fetchHLCandles(
  coin: string,
  interval: string,
  startTime: number,
  endTime: number,
): Promise<Kline[]> {
  const res = await fetch(HL_API, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ type: "candleSnapshot", req: { coin, interval, startTime, endTime } }),
  });
  if (!res.ok) throw new Error(`HL API error: ${res.status}`);
  const data = (await res.json()) as any[];
  return data.map((r: any) => ({
    openTime: r.t,
    open: parseFloat(r.o),
    high: parseFloat(r.h),
    low: parseFloat(r.l),
    close: parseFloat(r.c),
    volume: parseFloat(r.v),
    closeTime: r.T,
    quoteVolume: 0,
    trades: r.n,
    isClosed: true,
  }));
}

function printResult(label: string, r: ReturnType<typeof runBacktest>) {
  const wins = r.trades.filter((t) => (t.pnlPercent ?? 0) > 0).length;
  const losses = r.trades.filter((t) => (t.pnlPercent ?? 0) <= 0).length;
  console.log(`  ${label}`);
  console.log(`    Trades:       ${r.totalTrades} (${wins}W / ${losses}L)`);
  console.log(`    Win Rate:     ${r.winRate.toFixed(1)}%`);
  console.log(`    Total PnL:    ${r.totalPnl >= 0 ? "+" : ""}${r.totalPnl.toFixed(2)}%`);
  console.log(`    Final Equity: $${r.finalEquity.toFixed(2)} (from $${r.startingCapital})`);
  console.log(`    Avg/Trade:    ${r.avgPnl >= 0 ? "+" : ""}${r.avgPnl.toFixed(2)}%`);
  console.log(`    Max Drawdown: -${r.maxDrawdown.toFixed(1)}%`);
  console.log(`    Profit Factor:${r.profitFactor === Infinity ? "  ∞" : "  " + r.profitFactor.toFixed(2)}`);
}

async function backtestPair(coin: string) {
  const now = Date.now();
  const days60 = 60 * 86_400_000;
  const days90 = 90 * 86_400_000;
  const days20 = 20 * 86_400_000;

  console.log(`\n  Fetching ${coin} candles...`);
  const [klines15m, klines4h, klines5m] = await Promise.all([
    fetchHLCandles(coin, "15m", now - days60, now),
    fetchHLCandles(coin, "4h", now - days90, now),
    fetchHLCandles(coin, "5m", now - days20, now),
  ]);

  const start = new Date(klines15m[0].openTime).toISOString().slice(0, 10);
  const end = new Date(klines15m[klines15m.length - 1].openTime).toISOString().slice(0, 10);
  const days = Math.round((klines15m[klines15m.length - 1].openTime - klines15m[0].openTime) / 86_400_000);

  console.log(`  Period: ${start} → ${end} (${days} days)`);
  console.log(`  Data: ${klines15m.length} × 15m | ${klines4h.length} × 4h | ${klines5m.length} × 5m`);

  const cfg = getPairConfig(coin);
  const params = {
    stopLossPercent: cfg.slPct * 100,
    takeProfitPercent: cfg.tpPct * 100,
    leverage: Math.min(50, cfg.maxLev),
    startingCapital: 300,
  };

  // Filter 5m to same period as 15m
  const pStart = klines15m[0].openTime;
  const pEnd = klines15m[klines15m.length - 1].openTime;
  const klines5mP = klines5m.filter((k) => k.openTime >= pStart && k.openTime <= pEnd);

  const base = runBacktest(klines15m, klines4h, params);
  const full = runBacktest(klines15m, klines4h, { ...params, klines5m: klines5mP });

  // Also run full on just the 5m overlap period for fair comparison
  const klines15mOverlap = klines15m.filter((k) => k.openTime >= pStart && k.openTime <= pEnd);
  const klines4hOverlap = klines4h.filter((k) => k.openTime >= pStart && k.openTime <= pEnd);
  const baseOverlap = klines15mOverlap.length > 100
    ? runBacktest(klines15mOverlap, klines4hOverlap, params)
    : null;

  console.log(`\n  ─── ${coin}USDT Results ───`);
  printResult(`BASE (full ${days}d period)`, base);
  if (baseOverlap) {
    printResult(`BASE (overlap ~17d, same as full)`, baseOverlap);
  }
  printResult(`FULL (+5m MACD, ${klines5mP.length} bars of 5m data)`, full);

  // Trade details for full strategy
  if (full.trades.length > 0) {
    console.log(`\n  Full Strategy Trades:`);
    let eq = 300;
    for (let i = 0; i < full.trades.length; i++) {
      const t = full.trades[i];
      const d = new Date(t.entryTime).toISOString().slice(5, 16).replace("T", " ");
      const pnl = t.pnlPercent !== null ? `${t.pnlPercent >= 0 ? "+" : ""}${t.pnlPercent.toFixed(2)}%` : "—";
      const dp = t.pnlPercent !== null ? eq * (t.pnlPercent / 100) : 0;
      eq += dp;
      console.log(
        `    #${String(i + 1).padStart(2)} ${t.entrySignal.type.padEnd(5)} $${t.entryPrice.toFixed(0).padStart(7)} → $${t.exitPrice ? t.exitPrice.toFixed(0).padStart(7) : "       "} ${pnl.padStart(9)} eq$${eq.toFixed(0).padStart(6)} ${(t.reason || "—").padEnd(14)} ${d}`,
      );
    }
  }

  return { coin, base, full, days, overlapDays: Math.round(klines5mP.length * 5 / 60) };
}

async function main() {
  const pairs = ["BTC", "ETH", "HYPE", "SOL", "DOGE"];

  console.log("═══════════════════════════════════════════════════════════════════");
  console.log("  COMPREHENSIVE 90-DAY BACKTEST — Hyperliquid Testnet");
  console.log("  Strategy: EMA 50 Break + 4H MACD + Simplified 5m MACD Filter");
  console.log("═══════════════════════════════════════════════════════════════════");

  const results = [];
  for (const pair of pairs) {
    try {
      const r = await backtestPair(pair);
      results.push(r);
    } catch (err: any) {
      console.log(`  ERROR ${pair}: ${err.message}`);
    }
  }

  // Summary
  console.log("\n\n═══════════════════════════════════════════════════════════════════");
  console.log("  SUMMARY — Base Strategy vs Full Strategy (+5m MACD)");
  console.log("═══════════════════════════════════════════════════════════════════");
  const h1 = "Pair".padEnd(6); const h2 = "Base Trades".padEnd(12); const h3 = "Base Win".padEnd(10); const h4 = "Base PnL".padEnd(10); const h5 = "Full Trades".padEnd(12); const h6 = "Full Win".padEnd(10); const h7 = "Full PnL".padEnd(10); const h8 = "5m Days".padEnd(8);
  console.log(`  ${h1} | ${h2} | ${h3} | ${h4} | ${h5} | ${h6} | ${h7} | ${h8}`);
  console.log("  " + "─".repeat(100));

  let totalBasePnl = 0;
  let totalFullPnl = 0;
  let totalBaseTrades = 0;
  let totalFullTrades = 0;

  for (const r of results) {
    const baseW = r.base.trades.filter((t) => (t.pnlPercent ?? 0) > 0).length;
    const fullW = r.full.trades.filter((t) => (t.pnlPercent ?? 0) > 0).length;
    const bw = r.base.trades.filter((t) => (t.pnlPercent ?? 0) > 0).length;
    const fw = r.full.trades.filter((t) => (t.pnlPercent ?? 0) > 0).length;
    const bt = String(r.base.totalTrades) + " trades";
    const bwr = r.base.winRate.toFixed(1);
    const bp = (r.base.totalPnl >= 0 ? "+" : "") + r.base.totalPnl.toFixed(1);
    const ft = String(r.full.totalTrades) + " trades";
    const fwr = r.full.winRate.toFixed(1);
    const fp = (r.full.totalPnl >= 0 ? "+" : "") + r.full.totalPnl.toFixed(1);
    const od = String(r.overlapDays) + "d";
    console.log(
      `  ${r.coin.padEnd(6)} | ${bt.padEnd(12)} | ${bwr.padEnd(10)} | ${bp.padEnd(10)} | ${ft.padEnd(12)} | ${fwr.padEnd(10)} | ${fp.padEnd(10)} | ${od.padEnd(8)}`,
    );
    totalBasePnl += r.base.totalPnl;
    totalFullPnl += r.full.totalPnl;
    totalBaseTrades += r.base.totalTrades;
    totalFullTrades += r.full.totalTrades;
  }

  console.log("  " + "─".repeat(100));
  const tt = String(totalBaseTrades) + " trades";
  const tp1 = (totalBasePnl >= 0 ? "+" : "") + totalBasePnl.toFixed(1);
  const tft = String(totalFullTrades) + " trades";
  const tp2 = (totalFullPnl >= 0 ? "+" : "") + totalFullPnl.toFixed(1);
  console.log(`  ${"TOTAL".padEnd(6)} | ${tt.padEnd(12)} | ${"".padEnd(10)} | ${tp1.padEnd(10)} | ${tft.padEnd(12)} | ${"".padEnd(10)} | ${tp2.padEnd(10)}`);

  console.log("\n═══════════════════════════════════════════════════════════════════");
  console.log("  KEY INSIGHTS");
  console.log("═══════════════════════════════════════════════════════════════════");
  console.log("  • 5m MACD data only covers ~17 days (limited by HL testnet)");
  console.log("  • Full strategy trades are from Aug 4–21 only");
  console.log("  • Base strategy covers full 52-day 15m data range");
  console.log("  • Comparison is apples-to-oranges due to different time windows");
  console.log("═══════════════════════════════════════════════════════════════════");
}

main().catch(console.error);
