/**
 * Backtest using Hyperliquid testnet API (same endpoint as the live bot).
 * Available: 52 days on 15m, 90 days on 4h, 17 days on 5m.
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

async function main() {
  const now = Date.now();
  const days90 = 90 * 86_400_000;
  const days60 = 60 * 86_400_000;
  const days20 = 20 * 86_400_000;

  console.log("Fetching BTC 15m candles (60 days)...");
  const klines15m = await fetchHLCandles("BTC", "15m", now - days60, now);
  console.log(`  → ${klines15m.length} candles`);

  console.log("Fetching BTC 4h candles (90 days)...");
  const klines4h = await fetchHLCandles("BTC", "4h", now - days90, now);
  console.log(`  → ${klines4h.length} candles`);

  console.log("Fetching BTC 5m candles (20 days)...");
  const klines5m = await fetchHLCandles("BTC", "5m", now - days20, now);
  console.log(`  → ${klines5m.length} candles`);

  if (klines15m.length < 100) {
    console.log("Insufficient data. Aborting.");
    return;
  }

  const cfg = getPairConfig("BTC");

  const start = new Date(klines15m[0].openTime).toISOString().slice(0, 10);
  const end = new Date(klines15m[klines15m.length - 1].openTime).toISOString().slice(0, 10);
  const days = Math.round((klines15m[klines15m.length - 1].openTime - klines15m[0].openTime) / 86_400_000);

  // Filter 5m to same period as 15m
  const pStart = klines15m[0].openTime;
  const pEnd = klines15m[klines15m.length - 1].openTime;
  const klines5mP = klines5m.filter((k) => k.openTime >= pStart && k.openTime <= pEnd);

  console.log("\n" + "═".repeat(65));
  console.log(`  BTCUSDT Backtest: ${start} → ${end} (${days} days)`);
  console.log(`  Exchange: Hyperliquid Testnet`);
  console.log(`  Config: SL=${(cfg.slPct * 100).toFixed(2)}% TP=${(cfg.tpPct * 100).toFixed(2)}% Leverage=50x`);
  console.log(`  Data: ${klines15m.length} × 15m | ${klines4h.length} × 4h | ${klines5mP.length} × 5m`);
  console.log("═".repeat(65));

  const params = {
    stopLossPercent: cfg.slPct * 100,
    takeProfitPercent: cfg.tpPct * 100,
    leverage: 50,
    startingCapital: 300,
  };

  console.log("\nRunning backtest WITHOUT 5m filter...");
  const base = runBacktest(klines15m, klines4h, params);

  console.log("Running backtest WITH 5m MACD filter...");
  const full = runBacktest(klines15m, klines4h, { ...params, klines5m: klines5mP });

  console.log("\n" + "═".repeat(65));
  console.log("  BASE STRATEGY (15m EMA Break + 4H MACD)");
  console.log("═".repeat(65));
  printResult(base);

  console.log("\n" + "═".repeat(65));
  console.log("  FULL STRATEGY (+ 5m MACD Confirmation)");
  console.log("═".repeat(65));
  printResult(full);

  // Print trade logs
  for (const [label, result] of [["FULL (+5m MACD)", full], ["BASE (no 5m)", base]] as const) {
    if (result.trades.length > 0) {
      console.log(`\n${"─".repeat(65)}`);
      console.log(`  ${label} — ${result.trades.length} TRADES`);
      console.log("─".repeat(65));
      let eq = 300;
      for (let i = 0; i < result.trades.length; i++) {
        const t = result.trades[i];
        const d = new Date(t.entryTime).toISOString().slice(5, 16).replace("T", " ");
        const pnl = t.pnlPercent !== null ? `${t.pnlPercent >= 0 ? "+" : ""}${t.pnlPercent.toFixed(2)}%` : "—";
        const dp = t.pnlPercent !== null ? eq * (t.pnlPercent / 100) : 0;
        eq += dp;
        console.log(
          `  #${String(i + 1).padStart(2)} ${t.entrySignal.type.padEnd(5)} $${t.entryPrice.toFixed(0).padStart(7)} → ${t.exitPrice ? "$" + t.exitPrice.toFixed(0).padStart(7) : "       "} ${pnl.padStart(9)} eq$${eq.toFixed(0).padStart(6)} ${(t.reason||"—").padEnd(14)} ${d}`,
        );
      }
    } else {
      console.log(`\n  ${label}: No trades`);
    }
  }
}

function printResult(r: ReturnType<typeof runBacktest>) {
  const wins = r.trades.filter((t) => (t.pnlPercent ?? 0) > 0).length;
  const losses = r.trades.filter((t) => (t.pnlPercent ?? 0) <= 0).length;
  console.log(`  Trades:       ${r.totalTrades} (${wins}W / ${losses}L)`);
  console.log(`  Win Rate:     ${r.winRate.toFixed(1)}%`);
  console.log(`  Total PnL:    ${r.totalPnl >= 0 ? "+" : ""}${r.totalPnl.toFixed(2)}%`);
  console.log(`  Final Equity: $${r.finalEquity.toFixed(2)} (from $${r.startingCapital})`);
  console.log(`  Avg/Trade:    ${r.avgPnl >= 0 ? "+" : ""}${r.avgPnl.toFixed(2)}%`);
  console.log(`  Max Drawdown: -${r.maxDrawdown.toFixed(1)}%`);
  console.log(`  Profit Factor:${r.profitFactor === Infinity ? "  ∞" : "  " + r.profitFactor.toFixed(2)}`);
  console.log(`  Sharpe:       ${r.sharpeRatio.toFixed(2)}`);
}

main().catch(console.error);
