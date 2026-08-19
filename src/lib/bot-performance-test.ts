/**
 * Bot performance test — runs the exact backtest the bot would execute.
 * Fetches real BTC-USDT data from OKX, runs MACD 8/17/9 filtered strategy,
 * tests across stop loss / take profit configs with 50x leverage, $300 capital.
 */
import type { Kline } from "./types";
import { runBacktest } from "./backtest";
import { scanForSignals } from "./strategy";

const SYMBOL = "BTC-USDT";

async function fetchOKXCandles(
  instId: string,
  bar: string,
  limit: number,
  after?: string,
): Promise<Kline[]> {
  const params = new URLSearchParams({ instId, bar, limit: String(Math.min(limit, 300)) });
  if (after) params.set("after", after);
  const url = `https://www.okx.com/api/v5/market/history-candles?${params}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`OKX API error: ${res.status}`);
  const data = await res.json();
  if (data.code !== "0") throw new Error(`OKX error: ${data.msg}`);
  return (data.data as string[][]).map((r) => ({
    openTime: parseInt(r[0]),
    open: parseFloat(r[1]),
    high: parseFloat(r[2]),
    low: parseFloat(r[3]),
    close: parseFloat(r[4]),
    volume: parseFloat(r[5]),
    closeTime: parseInt(r[0]) + 899_999,
    quoteVolume: parseFloat(r[7]),
    trades: 0,
    isClosed: r[8] === "1",
  })).reverse();
}

async function fetchHistory(instId: string, bar: string, totalBars: number): Promise<Kline[]> {
  const all: Kline[] = [];
  let remaining = totalBars;
  let after: string | undefined;
  while (remaining > 0) {
    const batchSize = Math.min(remaining, 300);
    const batch = await fetchOKXCandles(instId, bar, batchSize, after);
    all.unshift(...batch);
    remaining -= batch.length;
    if (batch.length < batchSize) break;
    after = String(batch[0].openTime - 1);
    await new Promise((r) => setTimeout(r, 100));
  }
  const seen = new Set<number>();
  return all.filter((k) => { if (seen.has(k.openTime)) return false; seen.add(k.openTime); return true; });
}

function printLine(label: string, value: string, width = 16) {
  process.stdout.write(`  ${label.padEnd(width)} ${value}\n`);
}

async function main() {
  console.log("\n  ╔══════════════════════════════════════════════════════════════╗");
  console.log("  ║          TRADING BOT — LIVE PERFORMANCE BACKTEST           ║");
  console.log("  ╚══════════════════════════════════════════════════════════════╝\n");
  console.log("  Fetching BTC-USDT data from OKX...");

  const [klines15m, klines4h] = await Promise.all([
    fetchHistory(SYMBOL, "15m", 8640),  // 90 days
    fetchHistory(SYMBOL, "4H", 540),
  ]);

  const startDate = new Date(klines15m[0].openTime).toISOString().slice(0, 10);
  const endDate = new Date(klines15m[klines15m.length - 1].closeTime).toISOString().slice(0, 10);
  const startPrice = klines15m[0].close;
  const endPrice = klines15m[klines15m.length - 1].close;
  const buyHoldReturn = ((endPrice - startPrice) / startPrice * 100).toFixed(1);

  console.log(`  Data loaded: ${klines15m.length} × 15m bars, ${klines4h.length} × 4h bars`);
  console.log(`  Period: ${startDate} → ${endDate} (90 days)`);
  console.log(`  Price: $${startPrice.toLocaleString()} → $${endPrice.toLocaleString()} (${buyHoldReturn}% buy & hold)\n`);

  // ── Signal overview ─────────────────────────────────────────
  const signals = scanForSignals(klines15m, klines4h, 5, "macd");
  const longs = signals.filter((s) => s.type === "LONG");
  const shorts = signals.filter((s) => s.type === "SHORT");
  console.log(`  Signals (MACD 8/17/9): ${signals.length} total — ${longs.length} LONG, ${shorts.length} SHORT\n`);

  // ── Bot configs to test ─────────────────────────────────────
  const LEVERAGE = 50;
  const STARTING_CAPITAL = 300;

  const configs = [
    { name: "Tight   0.3 / 0.9  (1:3)",  sl: 0.3,  tp: 0.9  },
    { name: "Tight   0.3 / 1.2  (1:4)",  sl: 0.3,  tp: 1.2  },
    { name: "Tight   0.5 / 1.0  (1:2)",  sl: 0.5,  tp: 1.0  },
    { name: "Tight   0.5 / 1.5  (1:3)",  sl: 0.5,  tp: 1.5  },
    { name: "Medium  0.8 / 1.6  (1:2)",  sl: 0.8,  tp: 1.6  },
    { name: "Medium  0.8 / 2.4  (1:3)",  sl: 0.8,  tp: 2.4  },
    { name: "Wide    1.0 / 2.0  (1:2)",  sl: 1.0,  tp: 2.0  },
    { name: "Wide    1.0 / 3.0  (1:3)",  sl: 1.0,  tp: 3.0  },
    { name: "Classic 2.0 / 4.0  (1:2)",  sl: 2.0,  tp: 4.0  },
    { name: "Classic 3.0 / 6.0  (1:2)",  sl: 3.0,  tp: 6.0  },
  ];

  console.log("  ┌──────────────────────┬───────┬───────┬──────┬──────────┬──────────┬──────────┬──────────┬────────────┐");
  console.log("  │ Config               │ Trades│ WR %  │ R:R  │ Avg Win  │ Avg Loss │ Total PnL│ Final $  │ Net Profit │");
  console.log("  ├──────────────────────┼───────┼───────┼──────┼──────────┼──────────┼──────────┼──────────┼────────────┤");

  let bestConfig = { name: "", totalPnl: -Infinity, finalEquity: 0 };

  for (const cfg of configs) {
    const result = runBacktest(klines15m, klines4h, {
      stopLossPercent: cfg.sl,
      takeProfitPercent: cfg.tp,
      filterType: "macd",
      leverage: LEVERAGE,
      startingCapital: STARTING_CAPITAL,
      pivotLookback: 5,
    });

    const winners = result.trades.filter((t) => (t.pnlPercent ?? 0) > 0);
    const losers = result.trades.filter((t) => (t.pnlPercent ?? 0) <= 0);
    const avgWin = winners.length > 0
      ? winners.reduce((s, t) => s + (t.pnlPercent ?? 0), 0) / winners.length
      : 0;
    const avgLoss = losers.length > 0
      ? Math.abs(losers.reduce((s, t) => s + (t.pnlPercent ?? 0), 0) / losers.length)
      : 0;
    const rr = avgLoss > 0 ? (avgWin / avgLoss).toFixed(2) : "∞";

    const emoji = result.totalPnl > 0 ? "✅" : result.finalEquity === 0 ? "💀" : "❌";

    console.log(
      `  │ ${cfg.name.padEnd(20)} │  ${String(result.totalTrades).padStart(3)}  │ ${result.winRate.toFixed(0).padStart(5)}% │ 1:${rr.padStart(3)} │ +${avgWin.toFixed(1).padStart(6)}% │ -${avgLoss.toFixed(1).padStart(6)}% │ ${(result.totalPnl >= 0 ? "+" : "") + result.totalPnl.toFixed(1).padStart(6)}% │ $${result.finalEquity.toFixed(0).padStart(7)} │ ${emoji} ${(result.totalPnl >= 0 ? "+" : "") + (((result.finalEquity - STARTING_CAPITAL) / STARTING_CAPITAL) * 100).toFixed(1).padStart(7)}% │`
    );

    if (result.totalPnl > bestConfig.totalPnl) {
      bestConfig = { name: cfg.name, totalPnl: result.totalPnl, finalEquity: result.finalEquity };
    }
  }

  console.log("  └──────────────────────┴───────┴───────┴──────┴──────────┴──────────┴──────────┴──────────┴────────────┘");

  // ── Best config detail ──────────────────────────────────────
  const bestCfg = configs.find((c) => c.name === bestConfig.name)!;
  const bestResult = runBacktest(klines15m, klines4h, {
    stopLossPercent: bestCfg.sl,
    takeProfitPercent: bestCfg.tp,
    filterType: "macd",
    leverage: LEVERAGE,
    startingCapital: STARTING_CAPITAL,
    pivotLookback: 5,
  });

  console.log(`\n  ═══ Best Config: ${bestConfig.name} ═══\n`);
  console.log(`  Starting Capital:    $${STARTING_CAPITAL.toFixed(2)}`);
  console.log(`  Final Equity:        $${bestResult.finalEquity.toFixed(2)}`);
  console.log(`  Total Return:        ${bestResult.totalPnl >= 0 ? "+" : ""}${bestResult.totalPnl.toFixed(2)}%`);
  console.log(`  Win Rate:            ${bestResult.winRate.toFixed(1)}%`);
  console.log(`  Trades:              ${bestResult.totalTrades}`);
  console.log(`  Max Drawdown:        ${bestResult.maxDrawdown.toFixed(2)}%`);
  console.log(`  Profit Factor:       ${bestResult.profitFactor === Infinity ? "∞" : bestResult.profitFactor.toFixed(2)}`);
  console.log(`  Sharpe Ratio:        ${bestResult.sharpeRatio.toFixed(2)}`);

  // ── Trade log ───────────────────────────────────────────────
  console.log(`\n  ═══ Trade Log (best config) ═══\n`);
  for (const t of bestResult.trades) {
    const date = new Date(t.entryTime).toISOString().slice(0, 16);
    const exitDate = t.exitTime ? new Date(t.exitTime).toISOString().slice(0, 16) : "?";
    const emoji = (t.pnlPercent ?? 0) > 0 ? "🟢" : "🔴";
    const exitType = t.reason?.includes("Stop") ? "SL" : t.reason?.includes("Take") ? "TP" : t.reason?.includes("End") ? "EOD" : "?";
    console.log(
      `    ${emoji} ${t.entrySignal.type.padEnd(5)} ${date} → ${exitDate}  ` +
      `Entry: $${t.entryPrice.toLocaleString()}  Exit: $${t.exitPrice?.toLocaleString() ?? "?"}  ` +
      `PnL: ${(t.pnlPercent ?? 0) >= 0 ? "+" : ""}${(t.pnlPercent ?? 0).toFixed(2)}%  (${exitType})`
    );
  }

  // ── Direction breakdown ─────────────────────────────────────
  const longTrades = bestResult.trades.filter((t) => t.entrySignal.type === "LONG");
  const shortTrades = bestResult.trades.filter((t) => t.entrySignal.type === "SHORT");
  const longWinners = longTrades.filter((t) => (t.pnlPercent ?? 0) > 0);
  const shortWinners = shortTrades.filter((t) => (t.pnlPercent ?? 0) > 0);
  const longPnl = longTrades.reduce((s, t) => s + (t.pnlPercent ?? 0), 0);
  const shortPnl = shortTrades.reduce((s, t) => s + (t.pnlPercent ?? 0), 0);

  console.log(`\n  ═══ Direction Breakdown ═══\n`);
  const longWR = longTrades.length > 0 ? (longWinners.length / longTrades.length * 100).toFixed(0) : "0";
  const shortWR = shortTrades.length > 0 ? (shortWinners.length / shortTrades.length * 100).toFixed(0) : "0";
  console.log(`  LONG:  ${longTrades.length} trades, ${longWinners.length} winners (${longWR}% WR), PnL: ${longPnl >= 0 ? "+" : ""}${longPnl.toFixed(2)}%`);
  console.log(`  SHORT: ${shortTrades.length} trades, ${shortWinners.length} winners (${shortWR}% WR), PnL: ${shortPnl >= 0 ? "+" : ""}${shortPnl.toFixed(2)}%`);

  // ── Summary ─────────────────────────────────────────────────
  console.log(`\n  ═══ Summary ═══\n`);
  console.log(`  The bot runs the EMA 50 Break + Market Structure Shift strategy on 15m BTC-USDT`);
  console.log(`  with a Fast MACD (8,17,9) histogram filter on the 4h timeframe.`);
  console.log(`  At ${LEVERAGE}x leverage with $${STARTING_CAPITAL} starting capital over 90 days:\n`);

  const profitable = configs.filter((c) => {
    const r = runBacktest(klines15m, klines4h, {
      stopLossPercent: c.sl, takeProfitPercent: c.tp,
      filterType: "macd", leverage: LEVERAGE, startingCapital: STARTING_CAPITAL, pivotLookback: 5,
    });
    return r.totalPnl > 0;
  });
  console.log(`  ${profitable.length}/${configs.length} configs are profitable`);
  console.log(`  Best: ${bestConfig.name} → $${STARTING_CAPITAL} → $${bestConfig.finalEquity.toFixed(0)} (${bestConfig.totalPnl >= 0 ? "+" : ""}${bestConfig.totalPnl.toFixed(1)}%)`);

  console.log(`\n  Run the bot on OKX Demo to see live execution behavior.\n`);
}

main().catch(console.error);
