/**
 * SINGLE-ACCOUNT BACKTEST — $150 pool, 8 pairs, one position at a time
 *
 * Unlike the per-pair backtest (each pair gets $150), this simulates
 * a REAL trading account: one $150 balance, 2.5% risk per trade based
 * on CURRENT equity, positions sized by the actual stop distance.
 *
 * Flow:
 *   1. Generate reversal signals for all 8 pairs
 *   2. Merge all signals chronologically
 *   3. Walk through time: enter when signal fires + no open position
 *   4. Exit via ratchet TP (3R lock, 1.5R steps, 20R cap) or structure SL
 *   5. Update equity after each trade
 *
 * Usage: bun run src/lib/run-single-account-backtest.ts
 */

import { scanReversalSignals, checkEma3mFilter, calculateEMA } from "./strategy";
import { getPairConfig } from "./pair-config";
import * as fs from "fs";
import * as path from "path";

type Kline = {
  openTime: number; open: number; high: number; low: number; close: number;
  volume: number; closeTime: number; quoteVolume: number; trades: number; isClosed: boolean;
};

const PAIRS = ["SOL", "ADA", "PEPE", "AVAX", "NEAR", "INJ", "FARTCOIN", "ARB"];
const DAYS = 30;
const TRIGGER_EMA = 41;
const CACHE_TAG = new Date().toISOString().slice(0, 10);
const STARTING_CAPITAL = 150;
const RISK_PCT = 0.025;
const LOCK_START_R = 3;
const LOCK_STEP_R = 1.5;
const MAX_TARGET_R = 20;
const ENTRY_SLIP_PCT = 0.05;
const EXIT_SLIP_PCT = 0.05;
const FUNDING_PER_8H = 0.0001;
const MEXC_TAKER_FEE = 0.06;
const MEXC_MAKER_FEE = 0.02;

// MEXC fee schedule by pair (taker/maker)
const FEE_MAP: Record<string, { taker: number; maker: number }> = {
  SOL: { taker: 0.04, maker: 0.02 },
  ADA: { taker: 0.06, maker: 0.02 },
  PEPE: { taker: 0.06, maker: 0.02 },
  AVAX: { taker: 0.04, maker: 0.02 },
  NEAR: { taker: 0.06, maker: 0.02 },
  INJ: { taker: 0.04, maker: 0.02 },
  FARTCOIN: { taker: 0.06, maker: 0.02 },
  ARB: { taker: 0.06, maker: 0.02 },
};

function loadCache(coin: string, tf: string): Kline[] | null {
  const p = path.join("/tmp", `revsweep-${coin}-${tf}-${CACHE_TAG}.json`);
  if (fs.existsSync(p)) {
    try { return JSON.parse(fs.readFileSync(p, "utf-8")) as Kline[]; } catch { return null; }
  }
  const sp = path.join("/tmp", `screen-${CACHE_TAG}-${coin}-${tf === "4h" ? "4h" : "15m"}.json`);
  if (fs.existsSync(sp)) {
    try { return JSON.parse(fs.readFileSync(sp, "utf-8")) as Kline[]; } catch { return null; }
  }
  return null;
}

function filterDays(klines: Kline[], days: number): Kline[] {
  const cutoff = Date.now() - days * 86_400_000;
  return klines.filter(k => k.closeTime >= cutoff);
}

interface Signal {
  coin: string;
  type: "LONG" | "SHORT";
  time: number;        // signal fire time (15m bar close)
  price: number;       // close price at signal
  index: number;       // bar index in the pair's kline array
  structurePrice: number; // HL/LH price for SL anchoring
}

interface Position {
  coin: string;
  type: "LONG" | "SHORT";
  entryPrice: number;
  slPrice: number;
  riskDist: number;    // 1R in price terms
  sizeCoin: number;
  leverage: number;    // actual leverage used for this position
  entryTime: number;
  signalTime: number;
  peakR: number;
  lockPrice: number;
}

interface TradeResult {
  coin: string;
  type: string;
  entryPrice: number;
  exitPrice: number;
  entryTime: number;
  exitTime: number;
  pnlUsd: number;
  pnlPercent: number;
  rMultiple: number;
  reason: string;
  balanceAtEntry: number;
}

export interface SingleAccountResult {
  lb: number;
  trades: number;
  wins: number;
  winRate: number;
  pf: number;
  avgR: number;
  finalBalance: number;
  returnPct: number;
  maxDrawdown: number;
  signalsProcessed: number;
  signalsSkipped: number;
}

export function runSingleAccount(lbOverride?: number, quiet = false, emaOverride?: number): SingleAccountResult {
  const quietLog = (...args: unknown[]) => { if (!quiet) console.log(...args); };
  const lbLabel = lbOverride != null ? ` (LB override: ${lbOverride})` : "";
  quietLog("═══════════════════════════════════════════════════════════════════");
  quietLog(`  SINGLE-ACCOUNT BACKTEST — $150 pool, 8 pairs, one position${lbLabel}`);
  quietLog("  Risk: 2.5% of current balance per trade");
  quietLog("  TP: Ratchet 3R lock → 1.5R steps → 20R cap");
  quietLog("  SL: Structure-anchored (actual stop distance for sizing)");
  quietLog("═══════════════════════════════════════════════════════════════════\n");

  // Step 1: Load data and generate signals for all pairs
  const allSignals: Signal[] = [];
  const pairKlines: Record<string, { k15: Kline[]; k4h: Kline[]; k3m: Kline[] }> = {};

  for (const coin of PAIRS) {
    const k15raw = loadCache(coin, "15m");
    const k4hraw = loadCache(coin, "4h");
    const k3mraw = loadCache(coin, "3m");

    if (!k15raw || !k4hraw || !k3mraw) {
      quietLog(`  ${coin.padEnd(10)} — no data, skipping`);
      continue;
    }

    const k15 = filterDays(k15raw, DAYS);
    const k4h = filterDays(k4hraw, DAYS + 30);
    const k3m = filterDays(k3mraw, DAYS);

    if (k15.length < 50) {
      quietLog(`  ${coin.padEnd(10)} — only ${k15.length} bars, skipping`);
      continue;
    }

    pairKlines[coin] = { k15, k4h, k3m };

    // Generate signals
    const cfg = getPairConfig(coin);
    const signals = scanReversalSignals(k15, k4h, lbOverride ?? cfg.pivotLookback, "macd", emaOverride ?? TRIGGER_EMA, 12);

    for (const sig of signals) {
      // Check 3m EMA 31 at signal time (backtest limitation — no park-and-wait)
      if (k3m.length >= 40) {
        const k3mUpTo = k3m.filter(k => k.openTime <= sig.time);
        if (k3mUpTo.length >= 40) {
          const confirm = checkEma3mFilter(k3mUpTo, sig.type as "LONG" | "SHORT", cfg.confirmEma);
          if (!confirm.confirmed) continue; // skip — 3m not aligned
        }
      }

      // Check 4H MACD filter at signal time
      const closes4h = k4h.map(k => k.close);
      const macd4h = calculateMACD(closes4h, 8, 17, 9);
      const bestIdx = k4h.findIndex(k => k.openTime <= sig.time && k.closeTime > sig.time);
      if (bestIdx >= 0 && !isNaN(macd4h.histogram[bestIdx])) {
        const allowed = sig.type === "LONG" ? macd4h.histogram[bestIdx] > 0 : macd4h.histogram[bestIdx] < 0;
        if (!allowed) continue; // blocked by 4H filter
      }

      allSignals.push({
        coin,
        type: sig.type,
        time: sig.time,
        price: sig.price,
        index: sig.index,
        structurePrice: sig.structurePrice ?? sig.price,
      });
    }

    quietLog(`  ${coin.padEnd(10)} — ${signals.length} signals generated`);
  }

  // Sort all signals chronologically
  allSignals.sort((a, b) => a.time - b.time);
  quietLog(`\n  Total signals across all pairs: ${allSignals.length}\n`);

  // Step 2: Walk through time with a single equity pool
  let balance = STARTING_CAPITAL;
  let peakBalance = STARTING_CAPITAL;
  let maxDrawdown = 0;
  let position: Position | null = null;
  const trades: TradeResult[] = [];
  let signalsProcessed = 0;
  let signalsSkipped = 0;

  for (const sig of allSignals) {
    // If we have an open position, check if this signal's time is AFTER the position was entered
    if (position) {
      // Check if position should have exited before this signal
      const posData = pairKlines[position.coin];
      if (!posData) continue;

      // Find bars between position entry and this signal
      const entryBarIdx = posData.k15.findIndex(k => k.closeTime >= position!.entryTime);
      const signalBarIdx = posData.k15.findIndex(k => k.closeTime >= sig.time);

      if (entryBarIdx < 0 || signalBarIdx < 0) continue;

      // Check each bar for exits
      for (let i = entryBarIdx + 1; i <= signalBarIdx && i < posData.k15.length; i++) {
        if (!position) break; // exited earlier in the loop
        const bar = posData.k15[i];
        const riskDist = position.riskDist;
        const fees = FEE_MAP[position.coin] ?? { taker: MEXC_TAKER_FEE, maker: MEXC_MAKER_FEE };

        if (position.type === "LONG") {
          const maxPrice = position.entryPrice + riskDist * MAX_TARGET_R;

          // Stop loss
          if (bar.low <= position.slPrice) {
            const exitPrice = position.slPrice * (1 - EXIT_SLIP_PCT / 100);
            const notional = position.entryPrice * position.sizeCoin;
            const feesUsd = notional * ((fees.taker + fees.taker) / 100);
            const held8h = Math.floor((bar.closeTime - position.entryTime) / (8 * 3_600_000));
            const funding = held8h * FUNDING_PER_8H * notional;
            const pnl = ((exitPrice - position.entryPrice) * position.sizeCoin) - feesUsd - funding;
            const pnlPct = (pnl / (notional / position!.leverage)) * 100;
            const rMult = (exitPrice - position.entryPrice) / riskDist;

            trades.push({
              coin: position.coin, type: position.type,
              entryPrice: position.entryPrice, exitPrice,
              entryTime: position.entryTime, exitTime: bar.closeTime,
              pnlUsd: pnl, pnlPercent: pnlPct, rMultiple: rMult,
              reason: "Stop Loss", balanceAtEntry: balance,
            });
            balance += pnl;
            position = null;
            break;
          }

          // Trail lock
          if (position.lockPrice > 0 && bar.low <= position.lockPrice) {
            const exitPrice = position.lockPrice;
            const notional = position.entryPrice * position.sizeCoin;
            const feesUsd = notional * ((fees.taker + fees.maker) / 100);
            const held8h = Math.floor((bar.closeTime - position.entryTime) / (8 * 3_600_000));
            const funding = held8h * FUNDING_PER_8H * notional;
            const pnl = ((exitPrice - position.entryPrice) * position.sizeCoin) - feesUsd - funding;
            const pnlPct = (pnl / (notional / position!.leverage)) * 100;
            const rMult = (exitPrice - position.entryPrice) / riskDist;

            trades.push({
              coin: position.coin, type: position.type,
              entryPrice: position.entryPrice, exitPrice,
              entryTime: position.entryTime, exitTime: bar.closeTime,
              pnlUsd: pnl, pnlPercent: pnlPct, rMultiple: rMult,
              reason: "Trail Lock", balanceAtEntry: balance,
            });
            balance += pnl;
            position = null;
            break;
          }

          // Max target
          if (bar.high >= maxPrice) {
            const exitPrice = maxPrice;
            const notional = position.entryPrice * position.sizeCoin;
            const feesUsd = notional * ((fees.taker + fees.maker) / 100);
            const held8h = Math.floor((bar.closeTime - position.entryTime) / (8 * 3_600_000));
            const funding = held8h * FUNDING_PER_8H * notional;
            const pnl = ((exitPrice - position.entryPrice) * position.sizeCoin) - feesUsd - funding;
            const pnlPct = (pnl / (notional / position!.leverage)) * 100;
            const rMult = (exitPrice - position.entryPrice) / riskDist;

            trades.push({
              coin: position.coin, type: position.type,
              entryPrice: position.entryPrice, exitPrice,
              entryTime: position.entryTime, exitTime: bar.closeTime,
              pnlUsd: pnl, pnlPercent: pnlPct, rMultiple: rMult,
              reason: "Max Target 20R", balanceAtEntry: balance,
            });
            balance += pnl;
            position = null;
            break;
          }

          // Update trail
          const barPeakR = (bar.high - position.entryPrice) / riskDist;
          if (barPeakR > position.peakR) position.peakR = barPeakR;
          if (position.peakR >= LOCK_START_R) {
            const lockR = LOCK_START_R + Math.floor((position.peakR - LOCK_START_R) / LOCK_STEP_R) * LOCK_STEP_R;
            const newLock = position.entryPrice + riskDist * lockR;
            if (newLock > position.lockPrice) position.lockPrice = newLock;
          }
        } else {
          // SHORT
          const maxPrice = position.entryPrice - riskDist * MAX_TARGET_R;

          if (bar.high >= position.slPrice) {
            const exitPrice = position.slPrice * (1 + EXIT_SLIP_PCT / 100);
            const notional = position.entryPrice * position.sizeCoin;
            const feesUsd = notional * ((fees.taker + fees.taker) / 100);
            const held8h = Math.floor((bar.closeTime - position.entryTime) / (8 * 3_600_000));
            const funding = held8h * FUNDING_PER_8H * notional;
            const pnl = ((position.entryPrice - exitPrice) * position.sizeCoin) - feesUsd - funding;
            const pnlPct = (pnl / (notional / position!.leverage)) * 100;
            const rMult = (position.entryPrice - exitPrice) / riskDist;

            trades.push({
              coin: position.coin, type: position.type,
              entryPrice: position.entryPrice, exitPrice,
              entryTime: position.entryTime, exitTime: bar.closeTime,
              pnlUsd: pnl, pnlPercent: pnlPct, rMultiple: rMult,
              reason: "Stop Loss", balanceAtEntry: balance,
            });
            balance += pnl;
            position = null;
            break;
          }

          if (position.lockPrice > 0 && bar.high >= position.lockPrice) {
            const exitPrice = position.lockPrice;
            const notional = position.entryPrice * position.sizeCoin;
            const feesUsd = notional * ((fees.taker + fees.maker) / 100);
            const held8h = Math.floor((bar.closeTime - position.entryTime) / (8 * 3_600_000));
            const funding = held8h * FUNDING_PER_8H * notional;
            const pnl = ((position.entryPrice - exitPrice) * position.sizeCoin) - feesUsd - funding;
            const pnlPct = (pnl / (notional / position!.leverage)) * 100;
            const rMult = (position.entryPrice - exitPrice) / riskDist;

            trades.push({
              coin: position.coin, type: position.type,
              entryPrice: position.entryPrice, exitPrice,
              entryTime: position.entryTime, exitTime: bar.closeTime,
              pnlUsd: pnl, pnlPercent: pnlPct, rMultiple: rMult,
              reason: "Trail Lock", balanceAtEntry: balance,
            });
            balance += pnl;
            position = null;
            break;
          }

          if (bar.low <= maxPrice) {
            const exitPrice = maxPrice;
            const notional = position.entryPrice * position.sizeCoin;
            const feesUsd = notional * ((fees.taker + fees.maker) / 100);
            const held8h = Math.floor((bar.closeTime - position.entryTime) / (8 * 3_600_000));
            const funding = held8h * FUNDING_PER_8H * notional;
            const pnl = ((position.entryPrice - exitPrice) * position.sizeCoin) - feesUsd - funding;
            const pnlPct = (pnl / (notional / position!.leverage)) * 100;
            const rMult = (position.entryPrice - exitPrice) / riskDist;

            trades.push({
              coin: position.coin, type: position.type,
              entryPrice: position.entryPrice, exitPrice,
              entryTime: position.entryTime, exitTime: bar.closeTime,
              pnlUsd: pnl, pnlPercent: pnlPct, rMultiple: rMult,
              reason: "Max Target 20R", balanceAtEntry: balance,
            });
            balance += pnl;
            position = null;
            break;
          }

          const barPeakR = (position.entryPrice - bar.low) / riskDist;
          if (barPeakR > position.peakR) position.peakR = barPeakR;
          if (position.peakR >= LOCK_START_R) {
            const lockR = LOCK_START_R + Math.floor((position.peakR - LOCK_START_R) / LOCK_STEP_R) * LOCK_STEP_R;
            const newLock = position.entryPrice - riskDist * lockR;
            if (position.lockPrice === 0 || newLock < position.lockPrice) position.lockPrice = newLock;
          }
        }
      }

      // Track drawdown
      if (balance > peakBalance) peakBalance = balance;
      const dd = ((peakBalance - balance) / peakBalance) * 100;
      if (dd > maxDrawdown) maxDrawdown = dd;
    }

    // If no position open, try to enter on this signal
    if (!position && balance > 0) {
      signalsProcessed++;
      const data = pairKlines[sig.coin];
      if (!data) { signalsSkipped++; continue; }

      const cfg = getPairConfig(sig.coin);
      const fees = FEE_MAP[sig.coin] ?? { taker: MEXC_TAKER_FEE, maker: MEXC_MAKER_FEE };

      // Entry price (slipped)
      const entryPrice = sig.type === "LONG"
        ? sig.price * (1 + ENTRY_SLIP_PCT / 100)
        : sig.price * (1 - ENTRY_SLIP_PCT / 100);

      // Structure-anchored SL
      const slPrice = sig.type === "LONG"
        ? sig.structurePrice * (1 - cfg.slPct)
        : sig.structurePrice * (1 + cfg.slPct);

      const riskDist = Math.abs(entryPrice - slPrice);
      if (riskDist <= 0) { signalsSkipped++; continue; }

      // Size based on ACTUAL risk distance (not nominal slPct)
      const riskAmount = balance * RISK_PCT;
      const sizeCoin = riskAmount / riskDist;

      // Leverage check
      const notional = entryPrice * sizeCoin;
      const margin = notional / Math.min(50, cfg.maxLev);
      if (margin > balance * 0.8) { signalsSkipped++; continue; } // margin too high

      const actualLev = Math.min(50, cfg.maxLev);

      position = {
        coin: sig.coin,
        type: sig.type,
        entryPrice,
        slPrice,
        riskDist,
        sizeCoin,
        leverage: actualLev,
        entryTime: sig.time,
        signalTime: sig.time,
        peakR: 0,
        lockPrice: 0,
      };
    } else if (!position) {
      signalsSkipped++;
    }
  }

  // Force-close any remaining position at last bar
  if (position) {
    const data = pairKlines[position.coin];
    if (data) {
      const lastBar = data.k15[data.k15.length - 1];
      const exitPrice = position.type === "LONG"
        ? lastBar.close * (1 - EXIT_SLIP_PCT / 100)
        : lastBar.close * (1 + EXIT_SLIP_PCT / 100);
      const fees = FEE_MAP[position.coin] ?? { taker: MEXC_TAKER_FEE, maker: MEXC_MAKER_FEE };
      const notional = position.entryPrice * position.sizeCoin;
      const feesUsd = notional * ((fees.taker + fees.taker) / 100);
      const held8h = Math.floor((lastBar.closeTime - position.entryTime) / (8 * 3_600_000));
      const funding = held8h * FUNDING_PER_8H * notional;
      const pnl = position.type === "LONG"
        ? ((exitPrice - position.entryPrice) * position.sizeCoin) - feesUsd - funding
        : ((position.entryPrice - exitPrice) * position.sizeCoin) - feesUsd - funding;
      const pnlPct = (pnl / (notional / position!.leverage)) * 100;
      const rMult = position.type === "LONG"
        ? (exitPrice - position.entryPrice) / position.riskDist
        : (position.entryPrice - exitPrice) / position.riskDist;

      trades.push({
        coin: position.coin, type: position.type,
        entryPrice: position.entryPrice, exitPrice,
        entryTime: position.entryTime, exitTime: lastBar.closeTime,
        pnlUsd: pnl, pnlPercent: pnlPct, rMultiple: rMult,
        reason: "End of data", balanceAtEntry: balance,
      });
      balance += pnl;
      position = null;
    }
  }

  // Step 3: Results
  const wins = trades.filter(t => t.pnlUsd > 0);
  const losses = trades.filter(t => t.pnlUsd <= 0);
  const grossWin = wins.reduce((s, t) => s + t.pnlUsd, 0);
  const grossLoss = Math.abs(losses.reduce((s, t) => s + t.pnlUsd, 0));
  const pf = grossLoss > 0 ? grossWin / grossLoss : grossWin > 0 ? Infinity : 0;
  const avgR = trades.length > 0 ? trades.reduce((s, t) => s + t.rMultiple, 0) / trades.length : 0;

  quietLog("═══════════════════════════════════════════════════════════════════");
  quietLog("  SINGLE-ACCOUNT RESULTS — $150 pool, 30 days");
  quietLog("═══════════════════════════════════════════════════════════════════");
  quietLog(`  Starting capital:  $${STARTING_CAPITAL}`);
  quietLog(`  Final balance:     $${balance.toFixed(2)}`);
  quietLog(`  Return:            ${((balance / STARTING_CAPITAL - 1) * 100).toFixed(1)}%`);
  quietLog(`  Total trades:      ${trades.length} (${wins.length}W / ${losses.length}L)`);
  quietLog(`  Win rate:          ${trades.length > 0 ? ((wins.length / trades.length) * 100).toFixed(1) : 0}%`);
  quietLog(`  Profit factor:     ${pf === Infinity ? "∞" : pf.toFixed(2)}`);
  quietLog(`  Avg R/trade:       ${avgR >= 0 ? "+" : ""}${avgR.toFixed(2)}R`);
  quietLog(`  Max drawdown:      -${maxDrawdown.toFixed(1)}%`);
  quietLog(`  Avg win:           +$${wins.length > 0 ? (grossWin / wins.length).toFixed(2) : "0.00"}`);
  quietLog(`  Avg loss:          -$${losses.length > 0 ? (grossLoss / losses.length).toFixed(2) : "0.00"}`);
  quietLog(`  Signals processed: ${signalsProcessed}`);
  quietLog(`  Signals skipped:   ${signalsSkipped} (position open or sizing failed)`);
  quietLog("═══════════════════════════════════════════════════════════════════");

  // Trade list
  quietLog("\n  TRADE LOG:");
  quietLog("  " + "-".repeat(95));
  let runningBalance = STARTING_CAPITAL;
  for (const t of trades) {
    const d = new Date(t.entryTime).toISOString().slice(5, 16).replace("T", " ");
    const pnl = t.pnlUsd >= 0 ? `+$${t.pnlUsd.toFixed(2)}` : `-$${Math.abs(t.pnlUsd).toFixed(2)}`;
    const r = t.rMultiple >= 0 ? `+${t.rMultiple.toFixed(1)}R` : `${t.rMultiple.toFixed(1)}R`;
    runningBalance += t.pnlUsd;
    const status = t.pnlUsd > 0 ? "✅" : "❌";
    quietLog(`  ${status} ${t.coin.padEnd(8)} ${t.type.padEnd(5)} $${t.entryPrice.toFixed(4)} → $${t.exitPrice.toFixed(4)} ${pnl.padStart(10)} ${r.padStart(7)} ${t.reason.padEnd(15)} bal $${runningBalance.toFixed(0)}  ${d}`);
  }
  quietLog("  " + "-".repeat(95));

  // Per-pair breakdown
  quietLog("\n  PER-PAIR BREAKDOWN:");
  const byPair = new Map<string, TradeResult[]>();
  for (const t of trades) byPair.set(t.coin, [...(byPair.get(t.coin) ?? []), t]);
  for (const [coin, ts] of byPair) {
    const w = ts.filter(t => t.pnlUsd > 0).length;
    const pnl = ts.reduce((s, t) => s + t.pnlUsd, 0);
    const avgR = ts.reduce((s, t) => s + t.rMultiple, 0) / ts.length;
    quietLog(`  ${coin.padEnd(10)} ${ts.length}t  ${w}/${ts.length - w}  avg ${avgR >= 0 ? "+" : ""}${avgR.toFixed(2)}R  pnl ${pnl >= 0 ? "+" : ""}$${pnl.toFixed(2)}`);
  }
  quietLog("═══════════════════════════════════════════════════════════════════");

  return {
    lb: lbOverride ?? 5,
    trades: trades.length,
    wins: wins.length,
    winRate: trades.length > 0 ? (wins.length / trades.length) * 100 : 0,
    pf,
    avgR,
    finalBalance: balance,
    returnPct: (balance / STARTING_CAPITAL - 1) * 100,
    maxDrawdown,
    signalsProcessed,
    signalsSkipped,
  };
}

// CLI entry — run directly with `bun run src/lib/run-single-account-backtest.ts`
if (import.meta.main) runSingleAccount();

// MACD helper (same as strategy.ts)
function calculateMACD(closes: number[], fast: number, slow: number, signal: number) {
  const emaFast = calculateEMA(closes, fast);
  const emaSlow = calculateEMA(closes, slow);
  const macd = emaFast.map((v, i) => v - emaSlow[i]);
  const signalLine = calculateEMA(macd, signal);
  const histogram = macd.map((v, i) => v - signalLine[i]);
  return { macd, signal: signalLine, histogram };
}
