import type { Kline, Signal, Trade, BacktestResult } from "./types";
import { scanForSignals, scanReversalSignals, calculateEMA, calculateMACD, checkEma3mFilter, type FilterType } from "./strategy";

export interface BacktestConfig {
  pivotLookback: number;
  /** "structure" (default) = EMA break first, then HL/LH confirms.
   *  "reversal" = failed lower-low/higher-high first, then EMA break triggers
   *  (the trendline-breakout reversal pattern, left-only pivots). */
  variant?: "structure" | "reversal";
  /** reversal: max bars between the failed pivot and the EMA break (default 12) */
  pivotMaxAge?: number;
  /** Right-side pivot bars (default = pivotLookback). 0 = left-only pivots,
   *  signal known at the pivot bar's own close — no confirmation delay. */
  pivotRightLookback?: number;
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
  /** rlock: lock-step size in R (default 1 = lock jumps each whole-R level).
   *  Wider steps give winners more room; the lock trails at
   *  lockStartR + floor((peakR - lockStartR) / stepR) * stepR. */
  lockStepR?: number;
  /** Market-order entry slippage, % of price, applied adversely (default 0) */
  entrySlipPct?: number;
  /** Market-order exit slippage, % of price, applied adversely on SL/trail/max exits; TP is a limit fill so no slip (default 0) */
  exitSlipPct?: number;
  /** Funding cost, % of notional per full 8h window held, always adverse (default 0) */
  fundingPctPer8h?: number;
  /** "signal" (default) = confirmed pivots only; "hybrid" = also enter fresh-break candidates pre-confirmation */
  entryMode?: "signal" | "hybrid";
  /** hybrid: max bars between the EMA break and a candidate pivot to qualify for early entry (default 6) */
  earlyMaxBreakAge?: number;
  /** Delay confirmed-signal entries by pivotLookback bars — models real-time structure confirmability.
   *  The default engine enters at signal-bar+1 using full-history knowledge (optimistic); live entries
   *  can only happen after `pivotLookback` right-side bars exist. Enable for honest comparisons. */
  confirmLag?: boolean;
  /** Override the number of bars of confirmability delay (default: pivotLookback when confirmLag/hybrid) */
  confirmLagBars?: number;
  /** Anchor the stop to the structure level (HL/LH price ± stopLossPercent) instead of entry price.
   *  Survives confirmation lag: a late entry isn't stopped by a routine retest of the pivot. */
  slAnchorStructure?: boolean;
  /** "retest": after confirmation, rest a LIMIT order at the HL/LH level instead of market-chasing.
   *  Fills only on a pullback to the structure; expires unfilled after retestWindowBars. */
  entryStyle?: "market" | "retest";
  /** retest: bars a resting limit order stays active before expiring (default 16 = 4h) */
  retestWindowBars?: number;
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
  const signals =
    cfg.variant === "reversal"
      ? scanReversalSignals(klines15m, klines4h, cfg.pivotLookback, cfg.filterType, cfg.ema15m, cfg.pivotMaxAge ?? 12)
      : scanForSignals(klines15m, klines4h, cfg.pivotLookback, cfg.filterType, cfg.ema15m, cfg.pivotRightLookback);

  // ── Hybrid early-entry pre-pass ─────────────────────────────────
  // Candidate pivot: extreme vs prior `pivotLookback` bars while a break leg is active.
  // Fresh candidates (breakAge ≤ earlyMaxBreakAge) may be entered at the NEXT bar open,
  // before full LB5 confirmation — trading certainty for entry price.
  const hybrid = cfg.entryMode === "hybrid";
  const maxAge = cfg.earlyMaxBreakAge ?? 6;
  const lb = cfg.pivotLookback;
  const earlyTriggers = new Map<number, Signal>(); // actionIndex (enter at open of this bar) -> pseudo-signal
  const closes15m = klines15m.map((k) => k.close);
  const emaEarly = calculateEMA(closes15m, cfg.ema15m);
  const macd4hE = cfg.filterType === "macd" ? calculateMACD(klines4h.map((k) => k.close), 8, 17, 9) : null;
  const ema4hE = cfg.filterType === "ema" ? calculateEMA(klines4h.map((k) => k.close), 75) : null;

  function filterAllows(barOpenTime: number, type: "LONG" | "SHORT"): boolean {
    for (let x = klines4h.length - 1; x >= 0; x--) {
      if (klines4h[x].closeTime <= barOpenTime) {
        if (macd4hE) return type === "LONG" ? macd4hE.histogram[x] > 0 : macd4hE.histogram[x] < 0;
        if (ema4hE) return type === "LONG" ? klines4h[x].close > ema4hE[x] : klines4h[x].close < ema4hE[x];
        return true;
      }
    }
    return false;
  }

  if (hybrid) {
    let longActive = false, shortActive = false, longIdx = -1, shortIdx = -1;
    for (let j = lb; j < klines15m.length - 1; j++) {
      if (!longActive && closes15m[j - 1] < emaEarly[j - 1] && closes15m[j] > emaEarly[j]) { longActive = true; longIdx = j; }
      if (!shortActive && closes15m[j - 1] > emaEarly[j - 1] && closes15m[j] < emaEarly[j]) { shortActive = true; shortIdx = j; }
      if (longActive && closes15m[j] < emaEarly[j]) longActive = false;
      if (shortActive && closes15m[j] > emaEarly[j]) shortActive = false;
      if (!longActive && !shortActive) continue;
      const bar = klines15m[j];
      const range = bar.high - bar.low;
      if (range <= 0) continue;

      const tryCandidate = (type: "LONG" | "SHORT", breakIdx: number): boolean => {
        const dir = type === "LONG" ? "low" as const : "high" as const;
        for (let p = 1; p <= lb; p++) if ((dir === "low" ? klines15m[j - p].low >= bar.low : klines15m[j - p].high <= bar.high)) return false;
        const breakAge = j - breakIdx;
        if (breakAge > maxAge || breakAge < 0) return false;
        if (!filterAllows(bar.openTime, type)) return false;
        earlyTriggers.set(j + 1, {
          type, time: bar.closeTime, price: bar.close, index: j,
          ema50: emaEarly[j], ema75_4h: 0,
          reason: `EARLY ${type}: ${dir === "low" ? "HL" : "LH"} candidate @ $${(dir === "low" ? bar.low : bar.high).toFixed(4)}, breakAge=${breakAge}, awaiting LB${lb} confirmation`,
        });
        return true;
      };

      if (longActive && tryCandidate("LONG", longIdx)) longActive = false;
      else if (shortActive && tryCandidate("SHORT", shortIdx)) shortActive = false;
    }
  }

  // Confirmed-signal entries are delayed by `lb` bars under confirm-lag / hybrid baselines
  const lag = cfg.confirmLag || hybrid ? (cfg.confirmLagBars ?? lb) : 0;
  // Early entries consume their own structure's later confirmed signal
  const suppressed = new Set<string>();

  // ── Retest-limit state ──────────────────────────────────────────
  // After confirmation delay, rest a limit at the structure level; fill on pullback.
  let pending: { sig: Signal; expireIdx: number } | null = null;

  const trades: Trade[] = [];
  let positionOpen = false;
  // R-lock trailing state (tpMode "rlock"), reset on each close
  let peakR = 0;
  let lockPrice = 0;
  // Per-position stop level / risk distance (differs from nominal when structure-anchored)
  let curSl = 0;
  let curRiskDist = 0;
  // Retest-limit entries are maker fills
  let curEntryMaker = false;

  function computeStop(sig: Signal): { sl: number; dist: number } {
    const nomDist = sig.price * (cfg.stopLossPercent / 100);
    if ((cfg.slAnchorStructure || cfg.entryStyle === "retest") && sig.structurePrice && sig.structurePrice > 0) {
      const sl = sig.type === "LONG"
        ? sig.structurePrice * (1 - cfg.stopLossPercent / 100)
        : sig.structurePrice * (1 + cfg.stopLossPercent / 100);
      const dist = Math.abs(sig.price - sl);
      // Guard: if structure is unreasonably far (>3× nominal risk), fall back to nominal
      if (dist <= nomDist * 3) return { sl, dist };
    }
    return { sl: sig.type === "LONG" ? sig.price - nomDist : sig.price + nomDist, dist: nomDist };
  }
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
    const entryFeePct = curEntryMaker ? MAKER_FEE_PCT : TAKER_FEE_PCT;
    const netPnlPct = rawPnl - (entryFeePct + exitFeePct) - fundingPct;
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
    curSl = 0;
    curRiskDist = 0;
    curEntryMaker = false;
  }

  for (let i = 1; i < klines15m.length; i++) {
    const bar = klines15m[i];

    // Check if a signal fired on the *previous* bar (i-1), delayed by confirm-lag
    const earlyHit = hybrid ? earlyTriggers.get(i - 1) : undefined;
    const sig = signals.find((s) => s.index === i - 1 - lag && !suppressed.has(`${s.index}|${s.type}`));
    const retestMode = cfg.entryStyle === "retest";

    // Manage a resting retest limit: fill on pullback to structure, or expire
    if (retestMode && !positionOpen && pending) {
      const p = pending.sig;
      const filled = p.type === "LONG" ? bar.low <= p.structurePrice! : bar.high >= p.structurePrice!;
      if (filled) {
        currentSignal = { ...p, price: p.structurePrice! }; // limit fills at price (maker)
        positionOpen = true;
        curEntryMaker = true;
        ({ sl: curSl, dist: curRiskDist } = computeStop(currentSignal));
        pending = null;
      } else if (i > pending.expireIdx) {
        pending = null;
      }
    }

    if (!positionOpen && !retestMode && earlyHit) {
      // Enter at this bar's open (slipped adversely)
      const entryFill =
        earlyHit.type === "LONG"
          ? bar.open * (1 + (cfg.entrySlipPct ?? 0) / 100)
          : bar.open * (1 - (cfg.entrySlipPct ?? 0) / 100);
      currentSignal = { ...earlyHit, price: entryFill };
      positionOpen = true;
      ({ sl: curSl, dist: curRiskDist } = computeStop(currentSignal));
      suppressed.add(`${earlyHit.index}|${earlyHit.type}`); // this pivot's own LB5 signal is consumed
    } else if (!positionOpen && !(retestMode && pending) && sig) {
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
      if (retestMode) {
        if (!sig.structurePrice || sig.structurePrice <= 0) continue; // no structure level to rest at
        pending = { sig, expireIdx: i + (cfg.retestWindowBars ?? 16) };
        continue;
      }
      // Enter at this bar's open price (realistic execution), slipped adversely
      const entryFill =
        sig.type === "LONG"
          ? bar.open * (1 + (cfg.entrySlipPct ?? 0) / 100)
          : bar.open * (1 - (cfg.entrySlipPct ?? 0) / 100);
      currentSignal = { ...sig, price: entryFill };
      positionOpen = true;
      ({ sl: curSl, dist: curRiskDist } = computeStop(currentSignal));
    }

    if (positionOpen && currentSignal) {
      const entryPrice = currentSignal.price;
      const rlock = cfg.tpMode === "rlock";
      const riskDist = curRiskDist > 0 ? curRiskDist : entryPrice * (cfg.stopLossPercent / 100);

      if (currentSignal.type === "LONG") {
        const slPrice = curSl > 0 ? curSl : entryPrice * (1 - cfg.stopLossPercent / 100);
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
            const start = cfg.lockStartR ?? 3;
            const step = cfg.lockStepR ?? 1;
            const lockR = start + Math.floor((peakR - start) / step) * step;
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
        const slPrice = curSl > 0 ? curSl : entryPrice * (1 + cfg.stopLossPercent / 100);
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
            const start = cfg.lockStartR ?? 3;
            const step = cfg.lockStepR ?? 1;
            const lockR = start + Math.floor((peakR - start) / step) * step;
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
