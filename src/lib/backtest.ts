import type { Kline, Signal, Trade, BacktestResult } from "./types";
import { scanForSignals, checkMacdConfirmation, isStructureIntact, type FilterType } from "./strategy";

export interface BacktestConfig {
  pivotLookback: number;
  stopLossPercent: number;
  takeProfitPercent: number;
  filterType: FilterType;
  leverage: number;
  startingCapital: number;
  /** 5m klines for MACD entry confirmation (optional) */
  klines5m?: Kline[];
}

const DEFAULT_CONFIG: BacktestConfig = {
  pivotLookback: 5,
  stopLossPercent: 0.3,
  takeProfitPercent: 1.2,
  filterType: "ema",
  leverage: 50,
  startingCapital: 300,
};

// Approximate 15-minute bars per year (365 * 24 * 4)
const BARS_PER_YEAR = 35040;

/**
 * Run a backtest on historical data.
 * - Enters at the OPEN of the bar after the signal bar (realistic execution).
 * - Only one position open at a time (no overlapping trades).
 * - Open trades are force-closed at the last bar for statistics.
 * - Includes configurable fee estimate (taker fee).
 */
export function runBacktest(
  klines15m: Kline[],
  klines4h: Kline[],
  config: Partial<BacktestConfig> = {},
): BacktestResult {
  const cfg = { ...DEFAULT_CONFIG, ...config };
  const TAKER_FEE_PCT = 0.04; // 0.04% per side, 0.08% round-trip
  const use5mFilter = cfg.klines5m && cfg.klines5m.length > 30;

  // Find signals
  const signals = scanForSignals(klines15m, klines4h, cfg.pivotLookback, cfg.filterType);

  const trades: Trade[] = [];
  let positionOpen = false;
  let exitPrice: number | null = null;
  let exitTime: number | null = null;
  let exitReason = "";
  let currentSignal: Signal | null = null;

  function closePosition(price: number, time: number, reason: string) {
    if (!currentSignal) return;
    exitPrice = price;
    exitTime = time;
    exitReason = reason;

    const rawPnl =
      currentSignal.type === "LONG"
        ? ((price - currentSignal.price) / currentSignal.price) * 100
        : ((currentSignal.price - price) / currentSignal.price) * 100;

    // Subtract round-trip fees, then apply leverage
    const netPnlPct = rawPnl - TAKER_FEE_PCT * 2;
    const pnlPercent = netPnlPct * cfg.leverage;

    trades.push({
      entrySignal: currentSignal,
      entryPrice: currentSignal.price,
      entryTime: currentSignal.time,
      exitPrice,
      exitTime,
      pnlPercent,
      status: "closed",
      reason: exitReason,
    });

    positionOpen = false;
    currentSignal = null;
    exitPrice = null;
    exitTime = null;
    exitReason = "";
  }

  for (let i = 1; i < klines15m.length; i++) {
    const bar = klines15m[i];

    // Check if a signal fired on the *previous* bar (i-1)
    const sig = signals.find((s) => s.index === i - 1);

    if (!positionOpen && sig) {
      // ── 5m MACD confirmation filter ──────────────────────
      if (use5mFilter && cfg.klines5m) {
        // Find 5m candles up to this signal's time
        const signalTime = sig.time;
        const klines5mUpTo = cfg.klines5m.filter((k) => k.openTime <= signalTime);
        if (klines5mUpTo.length < 30) {
          // Not enough 5m data to compute MACD — skip this signal
          continue;
        }
        const macdCheck = checkMacdConfirmation(klines5mUpTo, sig.type);
        if (!macdCheck.confirmed) {
          continue; // 5m MACD histogram doesn't agree
        }
        // Check structure intact on 5m
        const structPrice = sig.structurePrice ?? 0;
        if (structPrice > 0) {
          const structCheck = isStructureIntact(klines5mUpTo, sig.type, structPrice);
          if (!structCheck.intact) {
            continue; // Structure broken on 5m
          }
        }
      }
      // Enter at this bar's open price (realistic execution)
      currentSignal = { ...sig, price: bar.open };
      positionOpen = true;
    }

    if (positionOpen && currentSignal) {
      const entryPrice = currentSignal.price;

      if (currentSignal.type === "LONG") {
        const slPrice = entryPrice * (1 - cfg.stopLossPercent / 100);
        const tpPrice = entryPrice * (1 + cfg.takeProfitPercent / 100);

        // Check stop loss (hit first on this bar)
        if (bar.low <= slPrice) {
          closePosition(slPrice, bar.closeTime, "Stop Loss");
          continue;
        }
        // Check take profit
        if (bar.high >= tpPrice) {
          closePosition(tpPrice, bar.closeTime, "Take Profit");
          continue;
        }
      } else {
        // SHORT
        const slPrice = entryPrice * (1 + cfg.stopLossPercent / 100);
        const tpPrice = entryPrice * (1 - cfg.takeProfitPercent / 100);

        // Check stop loss
        if (bar.high >= slPrice) {
          closePosition(slPrice, bar.closeTime, "Stop Loss");
          continue;
        }
        // Check take profit
        if (bar.low <= tpPrice) {
          closePosition(tpPrice, bar.closeTime, "Take Profit");
          continue;
        }
      }
    }
  }

  // Force-close any still-open trade at the last bar's close
  if (positionOpen && currentSignal) {
    const lastBar = klines15m[klines15m.length - 1];
    closePosition(lastBar.close, lastBar.closeTime, "End of data");
  }

  // ── Statistics ──────────────────────────────────────────────────
  const totalTrades = trades.length;
  const winners = trades.filter((t) => (t.pnlPercent ?? 0) > 0);
  const losers = trades.filter((t) => (t.pnlPercent ?? 0) <= 0);
  const winRate = totalTrades > 0 ? (winners.length / totalTrades) * 100 : 0;

  const avgPnl =
    totalTrades > 0
      ? trades.reduce((sum, t) => sum + (t.pnlPercent ?? 0), 0) / totalTrades
      : 0;

  const totalPnl = trades.reduce((sum, t) => sum + (t.pnlPercent ?? 0), 0);

  // Profit factor
  const grossProfit = winners.reduce((sum, t) => sum + (t.pnlPercent ?? 0), 0);
  const grossLoss = Math.abs(losers.reduce((sum, t) => sum + (t.pnlPercent ?? 0), 0));
  const profitFactor =
    grossLoss > 0 ? grossProfit / grossLoss : grossProfit > 0 ? Infinity : 0;

  // Max drawdown (running equity curve)
  let equity = cfg.startingCapital;
  let peak = cfg.startingCapital;
  let maxDrawdown = 0;
  for (const t of trades) {
    const dollarPnl = equity * ((t.pnlPercent ?? 0) / 100);
    equity += dollarPnl;
    if (equity <= 0) { equity = 0; break; } // liquidated
    peak = Math.max(peak, equity);
    const dd = ((peak - equity) / peak) * 100;
    maxDrawdown = Math.max(maxDrawdown, dd);
  }

  // Sharpe ratio — annualized using actual bar count per year
  const returns = trades.map((t) => (t.pnlPercent ?? 0) / 100);
  const avgReturn = returns.length > 0 ? returns.reduce((a, b) => a + b, 0) / returns.length : 0;
  const stdDev =
    returns.length > 1
      ? Math.sqrt(
          returns.reduce((sum, r) => sum + Math.pow(r - avgReturn, 2), 0) /
            (returns.length - 1),
        )
      : 0;
  const sharpeRatio = stdDev > 0 ? (avgReturn / stdDev) * Math.sqrt(BARS_PER_YEAR) : 0;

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
    startingCapital: cfg.startingCapital,
    finalEquity: equity,
  };
}
