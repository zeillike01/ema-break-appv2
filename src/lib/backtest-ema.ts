/**
 * EMA-ONLY BACKTEST ENGINE
 *
 * Backtests the Layer 2 scoring logic using ONLY kline-derived signals:
 *   - EMA fast/slow direction (±16 / -10)
 *   - EMA gap bonus (+6)
 *   - Spread estimate from klines (+4 / -14 blocker)
 *   - ATR spike filter (-28 blocker)
 *   - Volume check (-20 blocker)
 *
 * Does NOT include order book imbalance or trade flow bias
 * (those require live Layer 1 data).
 */

import type { Kline } from "./types";

// ── Types ──

export interface EmaConfig {
  emaFast: number;          // fast EMA period (default 8)
  emaSlow: number;          // slow EMA period (default 21)
  gapThreshold: number;     // EMA gap % to trigger bonus (default 0.04)
  minScore: number;         // minimum score to qualify (default 64)
  minGap: number;           // minimum score gap between LONG and SHORT (default 6)
  spreadTight: number;      // spread % below which = tight (default 0.04)
  spreadWide: number;       // spread % above which = wide blocker (default 0.12)
  atrSpikeMult: number;     // candle range / ATR threshold for spike blocker (default 2.0)
  volCheckBars: number;     // bars to check for zero-volume (default 3)
  stopLossPct: number;      // stop loss % (default 1.5)
  takeProfitPct: number;    // take profit % (default 3.0)
  feePct: number;           // total fee % per trade (default 0.06)
}

export interface BacktestTrade {
  pair: string;
  type: "LONG" | "SHORT";
  entryPrice: number;
  entryTime: number;
  exitPrice: number;
  exitTime: number;
  exitReason: string;
  pnlPct: number;
  barsHeld: number;
}

export interface BacktestResult {
  config: EmaConfig;
  totalTrades: number;
  winners: number;
  losers: number;
  winRate: number;
  avgWinPct: number;
  avgLossPct: number;
  profitFactor: number;
  sharpeRatio: number;
  maxDrawdownPct: number;
  totalReturnPct: number;
  avgBarsHeld: number;
  trades: BacktestTrade[];
}

export interface OptimizationResult {
  bestConfig: EmaConfig;
  bestResult: BacktestResult;
  allResults: Array<{ config: EmaConfig; result: BacktestResult }>;
}

// ── EMA Calculation ──

function calculateEMA(data: number[], period: number): number[] {
  if (data.length === 0) return [];
  const k = 2 / (period + 1);
  const ema: number[] = [];
  let val = data[0];
  for (let i = 0; i < data.length; i++) {
    if (i === 0) {
      ema.push(val);
    } else {
      val = data[i] * k + val * (1 - k);
      ema.push(val);
    }
  }
  return ema;
}

// ── ATR Calculation ──

function calculateATR(klines: Kline[], period: number): number[] {
  const atr: number[] = [];
  for (let i = 0; i < klines.length; i++) {
    if (i === 0) {
      atr.push(klines[i].high - klines[i].low);
      continue;
    }
    const tr = Math.max(
      klines[i].high - klines[i].low,
      Math.abs(klines[i].high - klines[i - 1].close),
      Math.abs(klines[i].low - klines[i - 1].close),
    );
    if (i < period) {
      atr.push(tr);
      continue;
    }
    const prev = atr[i - 1];
    atr.push((prev * (period - 1) + tr) / period);
  }
  return atr;
}

// ── Spread Estimate from Klines ──
// Uses (high - low) / close as a proxy for spread when real bid/ask is unavailable

function estimateSpread(k: Kline): number {
  if (k.close <= 0) return 0;
  return ((k.high - k.low) / k.close) * 100;
}

// ── Scoring Engine ──

function scoreBar(
  klines: Kline[],
  idx: number,
  emaFast: number[],
  emaSlow: number[],
  atr: number[],
  cfg: EmaConfig,
): { longScore: number; shortScore: number; blockers: string[] } {
  const bar = klines[idx];
  const ef = emaFast[idx];
  const es = emaSlow[idx];
  const currentAtr = atr[idx];

  let longScore = 0;
  let shortScore = 0;
  const blockers: string[] = [];

  // 1. EMA Direction (+16 / -10)
  if (ef > es) {
    longScore += 16;
    shortScore -= 10;
  } else {
    shortScore += 16;
    longScore -= 10;
  }

  // 2. EMA Gap Bonus (+6)
  const gapPct = Math.abs(ef - es) / es * 100;
  if (gapPct > cfg.gapThreshold) {
    if (ef > es) {
      longScore += 6;
    } else {
      shortScore += 6;
    }
  }

  // 3. Spread estimate from klines
  const spreadPct = estimateSpread(bar);
  if (spreadPct < cfg.spreadTight) {
    longScore += 4;
    shortScore += 4;
  } else if (spreadPct > cfg.spreadWide) {
    longScore -= 14;
    shortScore -= 14;
    blockers.push("wide-spread");
  }

  // 4. ATR spike filter
  if (currentAtr > 0) {
    const candleRange = bar.high - bar.low;
    const rangeToAtr = candleRange / currentAtr;
    if (rangeToAtr > cfg.atrSpikeMult) {
      longScore -= 28;
      shortScore -= 28;
      blockers.push("atr-spike");
    }
  }

  // 5. Volume check — zero volume in recent bars = invalid
  let zeroVolCount = 0;
  for (let j = idx; j >= Math.max(0, idx - cfg.volCheckBars + 1); j--) {
    if (klines[j].volume <= 0) zeroVolCount++;
  }
  if (zeroVolCount > 0) {
    longScore -= 20;
    shortScore -= 20;
    blockers.push("zero-volume");
  }

  return { longScore, shortScore, blockers };
}

// ── Single-Pair Backtest ──

function backtestPair(
  pair: string,
  klines: Kline[],
  cfg: EmaConfig,
): BacktestTrade[] {
  const trades: BacktestTrade[] = [];

  const closes = klines.map((k) => k.close);
  const emaFast = calculateEMA(closes, cfg.emaFast);
  const emaSlow = calculateEMA(closes, cfg.emaSlow);
  const atr = calculateATR(klines, 14);

  const warmup = Math.max(cfg.emaFast, cfg.emaSlow, 14) + 5;
  let inPosition = false;
  let posType: "LONG" | "SHORT" = "LONG";
  let entryPrice = 0;
  let entryTime = 0;
  let entryIdx = 0;

  for (let i = warmup; i < klines.length; i++) {
    const bar = klines[i];

    // If in position, check exit
    if (inPosition) {
      const slPct = cfg.stopLossPct / 100;
      const tpPct = cfg.takeProfitPct / 100;
      let exitPrice = 0;
      let exitReason = "";

      if (posType === "LONG") {
        const slPrice = entryPrice * (1 - slPct);
        const tpPrice = entryPrice * (1 + tpPct);
        if (bar.low <= slPrice) {
          exitPrice = slPrice;
          exitReason = "Stop Loss";
        } else if (bar.high >= tpPrice) {
          exitPrice = tpPrice;
          exitReason = "Take Profit";
        }
      } else {
        const slPrice = entryPrice * (1 + slPct);
        const tpPrice = entryPrice * (1 - tpPct);
        if (bar.high >= slPrice) {
          exitPrice = slPrice;
          exitReason = "Stop Loss";
        } else if (bar.low <= tpPrice) {
          exitPrice = tpPrice;
          exitReason = "Take Profit";
        }
      }

      if (exitPrice > 0) {
        const dir = posType === "LONG" ? 1 : -1;
        const grossPnl = ((exitPrice - entryPrice) / entryPrice) * 100 * dir;
        const pnlPct = grossPnl - cfg.feePct;
        trades.push({
          pair,
          type: posType,
          entryPrice,
          entryTime,
          exitPrice,
          exitTime: bar.closeTime,
          exitReason,
          pnlPct,
          barsHeld: i - entryIdx,
        });
        inPosition = false;
      }
      continue;
    }

    // Score for entry
    const { longScore, shortScore, blockers } = scoreBar(klines, i, emaFast, emaSlow, atr, cfg);

    if (blockers.length > 0) continue;

    const scoreGap = Math.abs(longScore - shortScore);
    if (scoreGap < cfg.minGap) continue;

    if (longScore >= cfg.minScore && longScore > shortScore) {
      // LONG entry at next bar open
      if (i + 1 < klines.length) {
        entryPrice = klines[i + 1].open;
        entryTime = klines[i + 1].openTime;
        entryIdx = i + 1;
        posType = "LONG";
        inPosition = true;
      }
    } else if (shortScore >= cfg.minScore && shortScore > longScore) {
      // SHORT entry at next bar open
      if (i + 1 < klines.length) {
        entryPrice = klines[i + 1].open;
        entryTime = klines[i + 1].openTime;
        entryIdx = i + 1;
        posType = "SHORT";
        inPosition = true;
      }
    }
  }

  // Force-close any open position at end
  if (inPosition && klines.length > 0) {
    const lastBar = klines[klines.length - 1];
    const dir = posType === "LONG" ? 1 : -1;
    const grossPnl = ((lastBar.close - entryPrice) / entryPrice) * 100 * dir;
    const pnlPct = grossPnl - cfg.feePct;
    trades.push({
      pair,
      type: posType,
      entryPrice,
      entryTime,
      exitPrice: lastBar.close,
      exitTime: lastBar.closeTime,
      exitReason: "End of Data",
      pnlPct,
      barsHeld: klines.length - 1 - entryIdx,
    });
  }

  return trades;
}

// ── Aggregate Results ──

function aggregateResults(config: EmaConfig, allTrades: BacktestTrade[]): BacktestResult {
  const winners = allTrades.filter((t) => t.pnlPct > 0);
  const losers = allTrades.filter((t) => t.pnlPct <= 0);
  const winRate = allTrades.length > 0 ? (winners.length / allTrades.length) * 100 : 0;
  const avgWinPct = winners.length > 0 ? winners.reduce((s, t) => s + t.pnlPct, 0) / winners.length : 0;
  const avgLossPct = losers.length > 0 ? losers.reduce((s, t) => s + Math.abs(t.pnlPct), 0) / losers.length : 0;
  const grossProfit = winners.reduce((s, t) => s + t.pnlPct, 0);
  const grossLoss = losers.reduce((s, t) => s + Math.abs(t.pnlPct), 0);
  const profitFactor = grossLoss > 0 ? grossProfit / grossLoss : grossProfit > 0 ? 999 : 0;

  // Sharpe ratio (simplified — using trade returns)
  const returns = allTrades.map((t) => t.pnlPct);
  const avgReturn = returns.length > 0 ? returns.reduce((s, r) => s + r, 0) / returns.length : 0;
  const stdReturn = returns.length > 1
    ? Math.sqrt(returns.reduce((s, r) => s + (r - avgReturn) ** 2, 0) / (returns.length - 1))
    : 0;
  const sharpeRatio = stdReturn > 0 ? (avgReturn / stdReturn) * Math.sqrt(252) : 0; // annualized

  // Max drawdown
  let equity = 100;
  let peak = 100;
  let maxDd = 0;
  for (const t of allTrades) {
    equity *= 1 + t.pnlPct / 100;
    if (equity > peak) peak = equity;
    const dd = ((peak - equity) / peak) * 100;
    if (dd > maxDd) maxDd = dd;
  }

  const totalReturnPct = allTrades.length > 0 ? ((equity - 100)) : 0;
  const avgBarsHeld = allTrades.length > 0 ? allTrades.reduce((s, t) => s + t.barsHeld, 0) / allTrades.length : 0;

  return {
    config,
    totalTrades: allTrades.length,
    winners: winners.length,
    losers: losers.length,
    winRate: +winRate.toFixed(1),
    avgWinPct: +avgWinPct.toFixed(2),
    avgLossPct: +avgLossPct.toFixed(2),
    profitFactor: +profitFactor.toFixed(2),
    sharpeRatio: +sharpeRatio.toFixed(2),
    maxDrawdownPct: +maxDd.toFixed(2),
    totalReturnPct: +totalReturnPct.toFixed(2),
    avgBarsHeld: +avgBarsHeld.toFixed(1),
    trades: allTrades,
  };
}

// ── Main Backtest Function ──

export function runEmaBacktest(
  pairData: Record<string, Kline[]>,
  cfg: EmaConfig,
): BacktestResult {
  const allTrades: BacktestTrade[] = [];
  for (const [pair, klines] of Object.entries(pairData)) {
    if (klines.length < 100) continue;
    const trades = backtestPair(pair, klines, cfg);
    allTrades.push(...trades);
  }
  allTrades.sort((a, b) => a.entryTime - b.entryTime);
  return aggregateResults(cfg, allTrades);
}

// ── Parameter Optimization ──

export function optimizeEmaConfig(
  pairData: Record<string, Kline[]>,
  paramGrid?: Partial<Record<keyof EmaConfig, number[]>>,
): OptimizationResult {
  // Default parameter grid (coarse for speed)
  const grid = {
    emaFast: paramGrid?.emaFast ?? [5, 7, 8, 10, 12],
    emaSlow: paramGrid?.emaSlow ?? [18, 21, 26, 30],
    gapThreshold: paramGrid?.gapThreshold ?? [0.02, 0.04, 0.06],
    minScore: paramGrid?.minScore ?? [8, 10, 12, 14, 16, 18, 20],
    minGap: paramGrid?.minGap ?? [2, 4, 6, 8],
    stopLossPct: paramGrid?.stopLossPct ?? [1.0, 1.5, 2.0],
    takeProfitPct: paramGrid?.takeProfitPct ?? [2.0, 3.0, 4.0],
  };

  const allResults: Array<{ config: EmaConfig; result: BacktestResult }> = [];

  // Generate configs — for speed, do a coarse grid then fine-tune
  const configs: EmaConfig[] = [];

  for (const emaFast of grid.emaFast) {
    for (const emaSlow of grid.emaSlow) {
      if (emaFast >= emaSlow) continue; // fast must be < slow
      for (const gapThreshold of grid.gapThreshold) {
        for (const minScore of grid.minScore) {
          for (const minGap of grid.minGap) {
            for (const stopLossPct of grid.stopLossPct) {
              for (const takeProfitPct of grid.takeProfitPct) {
                configs.push({
                  emaFast,
                  emaSlow,
                  gapThreshold,
                  minScore,
                  minGap,
                  spreadTight: 0.04,
                  spreadWide: 0.12,
                  atrSpikeMult: 2.0,
                  volCheckBars: 3,
                  stopLossPct,
                  takeProfitPct,
                  feePct: 0.06,
                });
              }
            }
          }
        }
      }
    }
  }

  // Run backtests
  for (const cfg of configs) {
    const result = runEmaBacktest(pairData, cfg);
    allResults.push({ config: cfg, result });
  }

  // Rank by Sharpe ratio (risk-adjusted return), with minimum trade count filter
  const minTrades = 20;
  const validResults = allResults.filter((r) => r.result.totalTrades >= minTrades);

  if (validResults.length === 0) {
    // Fall back to any result with trades
    const withTrades = allResults.filter((r) => r.result.totalTrades > 0);
    if (withTrades.length === 0) {
      return {
        bestConfig: configs[0],
        bestResult: aggregateResults(configs[0], []),
        allResults,
      };
    }
    withTrades.sort((a, b) => b.result.sharpeRatio - a.result.sharpeRatio);
    return {
      bestConfig: withTrades[0].config,
      bestResult: withTrades[0].result,
      allResults,
    };
  }

  validResults.sort((a, b) => b.result.sharpeRatio - a.result.sharpeRatio);

  return {
    bestConfig: validResults[0].config,
    bestResult: validResults[0].result,
    allResults,
  };
}
