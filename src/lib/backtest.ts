import type { Kline, Signal, Trade, BacktestResult } from "./types";
import { scanForSignals, checkEma3mFilter, type FilterType } from "./strategy";

export interface BacktestConfig {
  pivotLookback: number;
  stopLossPercent: number;
  takeProfitPercent: number;
  filterType: FilterType;
  /** EMA period on 15m entry (default 50) */
  ema15m: number;
  leverage: number;
  startingCapital: number;
  /** Fraction of CURRENT equity risked per trade for the compounded equity curve (default 0.025 = 2.5%) */
  riskPct?: number;
  /** Confirmation timeframe klines for EMA entry confirmation (optional) */
  klinesConfirm?: Kline[];
  /** EMA period on the confirmation timeframe (default 31) */
  confirmEma?: number;
  /** Exit mode: "fixed" = TP at takeProfitPercent (legacy 4R), "rlock" = ride to maxTargetR with stepped 0.5R trailing lock */
  tpMode?: "fixed" | "rlock";
  /** rlock: profit level (in R) where locking starts (default 3) */
  lockStartR?: number;
  /** rlock: full-exit level in R (default 8) */
  maxTargetR?: number;
  /** Market-order entry slippage, % of price, applied adversely (default 0) */
  entrySlipPct?: number;
  /** Market-order exit slippage, % of price, applied adversely on SL/trail/max exits; TP is a limit fill so no slip (default 0) */
  exitSlipPct?: number;
  /** Funding cost, % of notional per full 8h window held, always adverse (default 0) */
  fundingPctPer8h?: number;
}

const DEFAULT_CONFIG: BacktestConfig = {
  pivotLookback: 5,
  stopLossPercent: 0.3,
  takeProfitPercent: 1.2,
  filterType: "ema",
  ema15m: 50,
  leverage: 50,
  startingCapital: 300,
  riskPct: 0.025,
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
  // Real MEXC futures fees: taker 0.06% (market entry + SL trigger exit),
  // maker 0.02% (TP limit exit). Conservative round trips: SL 0.12%, TP 0.08%.
  const TAKER_FEE_PCT = 0.06;
  const MAKER_FEE_PCT = 0.02;
  // Find signals
  const signals = scanForSignals(klines15m, klines4h, cfg.pivotLookback, cfg.filterType, cfg.ema15m);

  const trades: Trade[] = [];
  let positionOpen = false;
  // R-lock trailing state (tpMode "rlock"), reset on each close
  let peakR = 0;
  let lockPrice = 0;
  let exitPrice: number | null = null;
  let exitTime: number | null = null;
  let exitReason = "";
  let currentSignal: Signal | null = null;

  function closePosition(price: number, time: number, reason: string) {
    if (!currentSignal) return;
    exitPrice = price;
    exitTime = time;
    exitReason = reason;

    // Market-order exits slip adversely (TP is a resting limit → fills at price)
    const slipped =
      reason === "Take Profit"
        ? price
        : currentSignal.type === "LONG"
          ? price * (1 - (cfg.exitSlipPct ?? 0) / 100)
          : price * (1 + (cfg.exitSlipPct ?? 0) / 100);

    const rawPnl =
      currentSignal.type === "LONG"
        ? ((slipped - currentSignal.price) / currentSignal.price) * 100
        : ((currentSignal.price - slipped) / currentSignal.price) * 100;

    // Funding: % of notional per full 8h window held
    const fundingPct = Math.floor((time - currentSignal.time) / (8 * 3600_000)) * (cfg.fundingPctPer8h ?? 0);

    // Subtract round-trip fees (exit fee depends on exit type) + funding, then apply leverage
    const exitFeePct = reason === "Take Profit" ? MAKER_FEE_PCT : TAKER_FEE_PCT;
    const netPnlPct = rawPnl - (TAKER_FEE_PCT + exitFeePct) - fundingPct;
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
    peakR = 0;
    lockPrice = 0;
  }

  for (let i = 1; i < klines15m.length; i++) {
    const bar = klines15m[i];

    // Check if a signal fired on the *previous* bar (i-1)
    const sig = signals.find((s) => s.index === i - 1);

    if (!positionOpen && sig) {
      // ── Confirmation EMA filter ──────────────────
      if (cfg.klinesConfirm && cfg.klinesConfirm.length > 40) {
        const klinesConfirmUpTo = cfg.klinesConfirm.filter((k) => k.openTime <= sig.time);
        if (klinesConfirmUpTo.length >= 40) {
          const confirmCheck = checkEma3mFilter(klinesConfirmUpTo, sig.type, cfg.confirmEma ?? 31);
          if (!confirmCheck.confirmed) {
            continue; // EMA not broken yet — skip this signal
          }
        }
      }
      // Enter at this bar's open price (realistic execution), slipped adversely
      const entryFill =
        sig.type === "LONG"
          ? bar.open * (1 + (cfg.entrySlipPct ?? 0) / 100)
          : bar.open * (1 - (cfg.entrySlipPct ?? 0) / 100);
      currentSignal = { ...sig, price: entryFill };
      positionOpen = true;
    }

    if (positionOpen && currentSignal) {
      const entryPrice = currentSignal.price;
      const rlock = cfg.tpMode === "rlock";
      const riskDist = entryPrice * (cfg.stopLossPercent / 100);

      if (currentSignal.type === "LONG") {
        const slPrice = entryPrice * (1 - cfg.stopLossPercent / 100);
        const tpPrice = entryPrice * (1 + cfg.takeProfitPercent / 100);
        const maxPrice = entryPrice + riskDist * (cfg.maxTargetR ?? 8);

        // Conservative within-bar ordering: adverse exits before favorable ones
        if (bar.low <= slPrice) {
          closePosition(slPrice, bar.closeTime, "Stop Loss");
          continue;
        }
        if (rlock) {
          // Trailing lock: exit at the locked rung if price falls back to it
          if (lockPrice > 0 && bar.low <= lockPrice) {
            closePosition(lockPrice, bar.closeTime, "Trail Lock");
            continue;
          }
          if (bar.high >= maxPrice) {
            closePosition(maxPrice, bar.closeTime, "Max Target 8R");
            continue;
          }
          // Update peak; lock jumps to each whole-R level once past lockStartR
          // (generous ~1R room per bracket so retraces don't shake us out)
          const barPeakR = (bar.high - entryPrice) / riskDist;
          if (barPeakR > peakR) peakR = barPeakR;
          if (peakR >= (cfg.lockStartR ?? 3)) {
            const lockR = Math.floor(peakR);
            const newLock = entryPrice + riskDist * lockR;
            if (newLock > lockPrice) lockPrice = newLock;
          }
          continue;
        }
        // Check take profit (legacy fixed TP)
        if (bar.high >= tpPrice) {
          closePosition(tpPrice, bar.closeTime, "Take Profit");
          continue;
        }
      } else {
        // SHORT
        const slPrice = entryPrice * (1 + cfg.stopLossPercent / 100);
        const tpPrice = entryPrice * (1 - cfg.takeProfitPercent / 100);
        const maxPrice = entryPrice - riskDist * (cfg.maxTargetR ?? 8);

        // Check stop loss
        if (bar.high >= slPrice) {
          closePosition(slPrice, bar.closeTime, "Stop Loss");
          continue;
        }
        if (rlock) {
          if (lockPrice > 0 && bar.high >= lockPrice) {
            closePosition(lockPrice, bar.closeTime, "Trail Lock");
            continue;
          }
          if (bar.low <= maxPrice) {
            closePosition(maxPrice, bar.closeTime, "Max Target 8R");
            continue;
          }
          const barPeakR = (entryPrice - bar.low) / riskDist;
          if (barPeakR > peakR) peakR = barPeakR;
          if (peakR >= (cfg.lockStartR ?? 3)) {
            const lockR = Math.floor(peakR);
            const newLock = entryPrice - riskDist * lockR;
            if (lockPrice === 0 || newLock < lockPrice) lockPrice = newLock;
          }
          continue;
        }
        // Check take profit (legacy fixed TP)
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

  // Max drawdown — COMPOUNDED fixed-fractional equity curve.
  // Each trade risks riskPct of CURRENT equity; 1R = stopLoss × leverage in leveraged-pnl points.
  let equity = cfg.startingCapital;
  let peak = cfg.startingCapital;
  let maxDrawdown = 0;
  const equityCurve: number[] = [equity];
  const rPoints = Math.max(cfg.stopLossPercent * cfg.leverage, 1e-9); // leveraged % that equals 1R
  const riskPct = cfg.riskPct ?? 0.025;
  for (const t of trades) {
    const rMultiple = (t.pnlPercent ?? 0) / rPoints;
    equity += equity * riskPct * rMultiple;
    equityCurve.push(equity);
    if (equity <= 0) { equity = 0; break; } // wiped out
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
    equityCurve,
  };
}
