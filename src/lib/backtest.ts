import type { Kline, Signal, Trade, BacktestResult } from "./types";
import { scanForSignals, calculateEMA, detectPivots, detectSwings } from "./strategy";

export interface BacktestConfig {
  symbol: string;
  lookbackBars: number;
  pivotLookback: number;
  stopLossPercent: number;
  takeProfitPercent: number;
  useTrailingStop?: boolean;
  trailingStopPercent?: number;
}

const DEFAULT_CONFIG: BacktestConfig = {
  symbol: "BTCUSDT",
  lookbackBars: 500,
  pivotLookback: 5,
  stopLossPercent: 2.0,
  takeProfitPercent: 4.0,
  useTrailingStop: false,
  trailingStopPercent: 1.5,
};

/**
 * Run a backtest on historical data.
 * Enters at signal price, exits at SL/TP or end of data.
 */
export function runBacktest(
  klines15m: Kline[],
  klines4h: Kline[],
  config: Partial<BacktestConfig> = {},
): BacktestResult {
  const cfg = { ...DEFAULT_CONFIG, ...config };

  // Find signals
  const signals = scanForSignals(klines15m, klines4h, cfg.pivotLookback);

  const trades: Trade[] = [];

  for (const signal of signals) {
    let exitPrice: number | null = null;
    let exitTime: number | null = null;
    let tradeStatus: "open" | "closed" = "open";
    let exitReason = "";

    // Simulate forward from signal
    for (let i = signal.index; i < klines15m.length; i++) {
      const bar = klines15m[i];
      const entryPrice = signal.price;

      if (signal.type === "LONG") {
        // Check stop loss
        const slPrice = entryPrice * (1 - cfg.stopLossPercent / 100);
        if (bar.low <= slPrice) {
          exitPrice = slPrice;
          exitTime = bar.closeTime;
          tradeStatus = "closed";
          exitReason = "Stop Loss";
          break;
        }
        // Check take profit
        const tpPrice = entryPrice * (1 + cfg.takeProfitPercent / 100);
        if (bar.high >= tpPrice) {
          exitPrice = tpPrice;
          exitTime = bar.closeTime;
          tradeStatus = "closed";
          exitReason = "Take Profit";
          break;
        }
      } else {
        // SHORT
        const slPrice = entryPrice * (1 + cfg.stopLossPercent / 100);
        if (bar.high >= slPrice) {
          exitPrice = slPrice;
          exitTime = bar.closeTime;
          tradeStatus = "closed";
          exitReason = "Stop Loss";
          break;
        }
        const tpPrice = entryPrice * (1 - cfg.takeProfitPercent / 100);
        if (bar.low <= tpPrice) {
          exitPrice = tpPrice;
          exitTime = bar.closeTime;
          tradeStatus = "closed";
          exitReason = "Take Profit";
          break;
        }
      }
    }

    // If not exited, mark as open at last price
    if (tradeStatus === "open" && signal.index < klines15m.length) {
      const lastBar = klines15m[klines15m.length - 1];
      exitPrice = lastBar.close;
      exitTime = lastBar.closeTime;
    }

    const pnlPercent =
      exitPrice !== null
        ? signal.type === "LONG"
          ? ((exitPrice - signal.price) / signal.price) * 100
          : ((signal.price - exitPrice) / signal.price) * 100
        : null;

    trades.push({
      entrySignal: signal,
      entryPrice: signal.price,
      entryTime: signal.time,
      exitPrice,
      exitTime,
      pnlPercent,
      status: tradeStatus,
      reason: exitReason,
    });
  }

  // Calculate statistics
  const completedTrades = trades.filter((t) => t.status === "closed" && t.pnlPercent !== null);
  const totalTrades = trades.length;
  const winners = completedTrades.filter((t) => (t.pnlPercent ?? 0) > 0);
  const losers = completedTrades.filter((t) => (t.pnlPercent ?? 0) <= 0);
  const winRate = completedTrades.length > 0 ? (winners.length / completedTrades.length) * 100 : 0;

  const avgPnl =
    completedTrades.length > 0
      ? completedTrades.reduce((sum, t) => sum + (t.pnlPercent ?? 0), 0) / completedTrades.length
      : 0;

  const totalPnl = completedTrades.reduce((sum, t) => sum + (t.pnlPercent ?? 0), 0);

  // Calculate profit factor
  const grossProfit = winners.reduce((sum, t) => sum + (t.pnlPercent ?? 0), 0);
  const grossLoss = Math.abs(losers.reduce((sum, t) => sum + (t.pnlPercent ?? 0), 0));
  const profitFactor = grossLoss > 0 ? grossProfit / grossLoss : grossProfit > 0 ? Infinity : 0;

  // Max drawdown (running equity curve)
  let equity = 100;
  let peak = 100;
  let maxDrawdown = 0;
  for (const t of completedTrades) {
    equity *= 1 + (t.pnlPercent ?? 0) / 100;
    peak = Math.max(peak, equity);
    const dd = ((peak - equity) / peak) * 100;
    maxDrawdown = Math.max(maxDrawdown, dd);
  }

  // Sharpe ratio (simplified)
  const returns = completedTrades.map((t) => (t.pnlPercent ?? 0) / 100);
  const avgReturn = returns.length > 0 ? returns.reduce((a, b) => a + b, 0) / returns.length : 0;
  const stdDev =
    returns.length > 1
      ? Math.sqrt(
          returns.reduce((sum, r) => sum + Math.pow(r - avgReturn, 2), 0) /
            (returns.length - 1),
        )
      : 0;
  const sharpeRatio = stdDev > 0 ? (avgReturn / stdDev) * Math.sqrt(252) : 0;

  return {
    trades,
    totalTrades,
    winRate,
    avgPnl,
    maxDrawdown,
    totalPnl,
    sharpeRatio,
    profitFactor,
    startDate: klines15m.length > 0 ? klines15m[0].openTime : 0,
    endDate: klines15m.length > 0 ? klines15m[klines15m.length - 1].closeTime : 0,
  };
}
