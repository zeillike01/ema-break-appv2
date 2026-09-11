/**
 * Backtest runner — fetches real BTC/USDT data from OKX
 * (Binance is geo-blocked from this server)
 * and runs the EMA 50 Break + Market Structure Shift strategy.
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

  // Use history endpoint for older data
  const url = `https://www.okx.com/api/v5/market/history-candles?${params}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`OKX API error: ${res.status} ${res.statusText}`);
  const data = await res.json();
  if (data.code !== "0") throw new Error(`OKX error: ${data.msg}`);

  // OKX returns newest first: [ts, o, h, l, c, vol, volCcy, volCcyQuote, confirm]
  return data.data.map((r: string[]) => ({
    openTime: parseInt(r[0]),
    open: parseFloat(r[1]),
    high: parseFloat(r[2]),
    low: parseFloat(r[3]),
    close: parseFloat(r[4]),
    volume: parseFloat(r[5]),
    closeTime: parseInt(r[0]) + 899999,
    quoteVolume: parseFloat(r[7]),
    trades: 0,
    isClosed: r[8] === "1",
  })).reverse(); // OKX returns newest-first, we need oldest-first
}

async function fetchHistory(
  instId: string,
  bar: string,
  totalBars: number,
): Promise<Kline[]> {
  const all: Kline[] = [];
  let remaining = totalBars;
  let after: string | undefined;

  while (remaining > 0) {
    const batchSize = Math.min(remaining, 300);
    const batch = await fetchOKXCandles(instId, bar, batchSize, after);
    all.unshift(...batch);
    remaining -= batch.length;
    if (batch.length < batchSize) break;
    // Use the oldest timestamp as cursor
    after = String(batch[0].openTime - 1);
    await new Promise(r => setTimeout(r, 100));
  }

  // Dedup by openTime
  const seen = new Set<number>();
  return all.filter(k => {
    if (seen.has(k.openTime)) return false;
    seen.add(k.openTime);
    return true;
  });
}

async function main() {
  console.log(`\n  Fetching ${SYMBOL} data from OKX... (MACD 8/17/9 filter, 50x leverage, $300 capital)`);
  console.log(`  90 days × 15m candles + 4h candles\n`);

  const [klines15m, klines4h] = await Promise.all([
    fetchHistory(SYMBOL, "15m", 8640),
    fetchHistory(SYMBOL, "4H", 540),
  ]);

  console.log(`  Loaded: ${klines15m.length} × 15m bars, ${klines4h.length} × 4h bars`);

  const startDate = new Date(klines15m[0].openTime);
  const endDate = new Date(klines15m[klines15m.length - 1].closeTime);
  console.log(`  Period: ${startDate.toISOString().slice(0, 16)} → ${endDate.toISOString().slice(0, 16)}`);
  console.log(`  First: $${klines15m[0].close.toFixed(2)}  Last: $${klines15m[klines15m.length - 1].close.toFixed(2)}\n`);

  // ── Run signal scanner ──────────────────────────────────────
  const signals = scanForSignals(klines15m, klines4h, 5);
  console.log(`  Signals detected: ${signals.length}`);
  const longs = signals.filter(s => s.type === "LONG");
  const shorts = signals.filter(s => s.type === "SHORT");
  console.log(`    LONG:  ${longs.length}`);
  console.log(`    SHORT: ${shorts.length}\n`);

  // ── Run backtests ──────────────────────────────────────────
  const LEVERAGE = 50;
  const STARTING_CAPITAL = 300;

  const configs = [
    { name: `Conservative 2/4 (${LEVERAGE}x)`, stopLossPercent: 2, takeProfitPercent: 4 },
    { name: `Moderate 3/6 (${LEVERAGE}x)`,     stopLossPercent: 3, takeProfitPercent: 6 },
    { name: `Aggressive 1.5/4.5 (${LEVERAGE}x)`, stopLossPercent: 1.5, takeProfitPercent: 4.5 },
    { name: `Wide 4/8 (${LEVERAGE}x)`,         stopLossPercent: 4, takeProfitPercent: 8 },
  ];

  for (const cfg of configs) {
    console.log(`  ── ${cfg.name} ──────────────────────────────────`);
    const result = runBacktest(klines15m, klines4h, {
      stopLossPercent: cfg.stopLossPercent,
      takeProfitPercent: cfg.takeProfitPercent,
      filterType: "macd",
      leverage: LEVERAGE,
      startingCapital: STARTING_CAPITAL,
    });

    if (result.totalTrades === 0) {
      console.log("  No trades.\n");
      continue;
    }

    const winners = result.trades.filter(t => (t.pnlPercent ?? 0) > 0);
    const losers  = result.trades.filter(t => (t.pnlPercent ?? 0) <= 0);

    const avgWin = winners.length > 0
      ? winners.reduce((s, t) => s + (t.pnlPercent ?? 0), 0) / winners.length
      : 0;
    const avgLoss = losers.length > 0
      ? Math.abs(losers.reduce((s, t) => s + (t.pnlPercent ?? 0), 0) / losers.length)
      : 0;
    const rr = avgLoss > 0 ? (avgWin / avgLoss).toFixed(2) : "∞";

    console.log(`  Total trades:    ${result.totalTrades}`);
    console.log(`  Winners:         ${winners.length}`);
    console.log(`  Losers:          ${losers.length}`);
    console.log(`  Win rate:        ${result.winRate.toFixed(1)}%`);
    console.log(`  Avg win:         +${avgWin.toFixed(2)}%`);
    console.log(`  Avg loss:        -${avgLoss.toFixed(2)}%`);
    console.log(`  Risk : Reward:   1 : ${rr}`);
    console.log(`  Avg PnL/trade:   ${result.avgPnl >= 0 ? "+" : ""}${result.avgPnl.toFixed(2)}%`);
    console.log(`  Sum of trade %:  ${result.totalPnl >= 0 ? "+" : ""}${result.totalPnl.toFixed(2)}% (non-compounded)`);
    console.log(`  Compounded ret:  ${result.totalReturnPct >= 0 ? "+" : ""}${result.totalReturnPct.toFixed(2)}%`);
    console.log(`  Profit factor:   ${result.profitFactor === Infinity ? "∞" : result.profitFactor.toFixed(2)}`);
    console.log(`  Max drawdown:    ${result.maxDrawdown.toFixed(2)}%`);
    console.log(`  Sharpe (annual): ${result.sharpeRatio.toFixed(2)}`);
    console.log(`  Net profitable:  ${result.totalReturnPct > 0 ? "✅ YES" : "❌ NO"}`);
    console.log(`  Starting cap:    $${STARTING_CAPITAL.toFixed(2)}`);
    console.log(`  Final equity:    $${result.finalEquity.toFixed(2)}`);
    console.log(`  Return:          ${result.finalEquity >= STARTING_CAPITAL ? "+" : ""}${((result.finalEquity - STARTING_CAPITAL) / STARTING_CAPITAL * 100).toFixed(1)}%\n`);

    // Print each trade
    for (const t of result.trades) {
      const date = new Date(t.entryTime).toISOString().slice(0, 16);
      const exitDate = t.exitTime ? new Date(t.exitTime).toISOString().slice(0, 16) : "open";
      const emoji = (t.pnlPercent ?? 0) > 0 ? "🟢" : "🔴";
      console.log(
        `    ${emoji} ${t.entrySignal.type.padEnd(5)} ${date} → ${exitDate}  ` +
        `Entry: ${t.entryPrice.toFixed(2)}  Exit: ${t.exitPrice?.toFixed(2) ?? "?"}  ` +
        `PnL: ${(t.pnlPercent ?? 0) >= 0 ? "+" : ""}${(t.pnlPercent ?? 0).toFixed(2)}%  (${t.reason})`
      );
    }
    console.log();
  }
}

main().catch(console.error);
