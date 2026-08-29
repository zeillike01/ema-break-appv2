/**
 * Backtest: Fibonacci Retracement Pullback Strategy
 *
 * Compares two exit modes:
 *   A) Fixed 2R TP (current behavior in book45)
 *   B) Ratchet TP (lock at 2R, trail 1R steps, cap 8R)
 *
 * Uses real MEXC 15m + 4H klines.
 */
import { detectFibSignal, calculateRatchetExit, FIB_STOP_BUFFER } from "../convex/fibonacciStrategy";
import type { Kline } from "../lib/types";

const MEXC_BASE = "https://contract.mexc.com";
const LEV = 50;
const RISK_PCT = 0.025; // 2.5% — matches fib config
const START_BALANCE = 150;
const FIXED_TP_R = 2;

// ── MEXC kline fetcher ──

const IV: Record<string, string> = { "15m": "Min15", "4h": "Hour4" };
const IV_SEC: Record<string, number> = { "15m": 900, "4h": 14400 };

async function fetchKlines(coin: string, interval: string, bars: number): Promise<Kline[]> {
  const iv = IV[interval];
  const step = IV_SEC[interval];
  const collected: Kline[] = [];
  let end = Math.floor(Date.now() / 1000);
  while (collected.length < bars) {
    const start = end - 999 * step;
    const res = await fetch(`${MEXC_BASE}/api/v1/contract/kline/${coin}_USDT?interval=${iv}&start=${start}&end=${end}`);
    if (!res.ok) throw new Error(`MEXC HTTP ${res.status}`);
    const json = (await res.json()) as any;
    if (!json.success) throw new Error(`MEXC: ${json.message}`);
    const d = json.data as any;
    const n = d.time?.length ?? 0;
    if (n === 0) break;
    for (let i = 0; i < n; i++) {
      collected.push({
        openTime: d.time[i] * 1000, open: d.open[i], high: d.high[i],
        low: d.low[i], close: d.close[i], volume: d.vol[i],
        closeTime: d.time[i] * 1000 + step * 1000,
        quoteVolume: d.amount?.[i] ?? 0, trades: 0, isClosed: true,
      });
    }
    end = start - 1;
    if (n < 900) break;
  }
  collected.sort((a, b) => a.openTime - b.openTime);
  return collected.slice(-bars);
}

// ── Trade simulator ──

interface TradeResult {
  coin: string;
  type: "LONG" | "SHORT";
  entryPrice: number;
  slPrice: number;
  exitPrice: number;
  exitTime: number;
  reason: string;
  pnlUsd: number;
  pnlPercent: number;
  mfeR: number;
  maeR: number;
  holdBars: number;
  signalTime: number;
  fibLevel: number;
  exitMode: "fixed" | "ratchet";
}

function simulateTradeFixed(
  coin: string,
  klines: Kline[],
  signalIdx: number,
  entryPrice: number,
  slPrice: number,
  type: "LONG" | "SHORT",
  signalTime: number,
  fibLevel: number,
  stopDist: number,
): TradeResult {
  const tpPrice = type === "LONG"
    ? entryPrice + FIXED_TP_R * stopDist
    : entryPrice - FIXED_TP_R * stopDist;
  return simulateTrade(coin, klines, signalIdx, entryPrice, slPrice, tpPrice, type, signalTime, fibLevel, "fixed", stopDist);
}

function simulateTradeRatchet(
  coin: string,
  klines: Kline[],
  signalIdx: number,
  entryPrice: number,
  slPrice: number,
  type: "LONG" | "SHORT",
  signalTime: number,
  fibLevel: number,
  stopDist: number,
): TradeResult {
  return simulateTrade(coin, klines, signalIdx, entryPrice, slPrice, 0, type, signalTime, fibLevel, "ratchet", stopDist);
}

function simulateTrade(
  coin: string,
  klines: Kline[],
  signalIdx: number,
  entryPrice: number,
  slPrice: number,
  tpPrice: number,
  type: "LONG" | "SHORT",
  signalTime: number,
  fibLevel: number,
  exitMode: "fixed" | "ratchet",
  stopDist: number,
): TradeResult {
  const rd = Math.abs(entryPrice - slPrice);
  const sizeCoin = (START_BALANCE * RISK_PCT) / rd;
  const notional = entryPrice * sizeCoin;
  const margin = notional / LEV;

  let mfeR = 0, maeR = 0, peakR = 0;
  let exitPrice = entryPrice;
  let reason = "timeout";
  let holdBars = 0;
  let effectiveSl = slPrice;

  for (let i = signalIdx + 1; i < klines.length; i++) {
    const bar = klines[i];
    holdBars++;

    // Calculate excursion
    if (rd > 0) {
      const fav = type === "LONG"
        ? (bar.high - entryPrice) / rd
        : (entryPrice - bar.low) / rd;
      const adv = type === "LONG"
        ? (entryPrice - bar.low) / rd
        : (bar.high - entryPrice) / rd;
      if (fav > mfeR) mfeR = fav;
      if (adv > maeR) maeR = adv;
    }

    if (exitMode === "ratchet") {
      // Ratchet: track peakR, compute lock, check exit
      const highR = type === "LONG"
        ? (bar.high - entryPrice) / rd
        : (entryPrice - bar.low) / rd;
      const barPeakR = Math.max(peakR, mfeR, highR);
      peakR = barPeakR;

      const ratchet = calculateRatchetExit(entryPrice, slPrice, type, barPeakR, type === "LONG" ? bar.low : bar.high);
      if (ratchet.lockPrice > 0) {
        effectiveSl = type === "LONG"
          ? Math.max(effectiveSl, ratchet.lockPrice)
          : Math.min(effectiveSl, ratchet.lockPrice);
      }
      if (ratchet.shouldExit) {
        exitPrice = ratchet.exitPrice;
        reason = "Ratchet Exit";
        break;
      }
    }

    // Check SL
    if (type === "LONG") {
      if (bar.low <= effectiveSl) {
        exitPrice = effectiveSl;
        reason = effectiveSl > slPrice ? "Breakeven Stop" : "Stop Loss";
        break;
      }
    } else {
      if (bar.high >= effectiveSl) {
        exitPrice = effectiveSl;
        reason = effectiveSl < slPrice ? "Breakeven Stop" : "Stop Loss";
        break;
      }
    }

    // Fixed TP check (only for fixed mode)
    if (exitMode === "fixed") {
      if (type === "LONG" && bar.high >= tpPrice) {
        exitPrice = tpPrice;
        reason = "Take Profit";
        break;
      }
      if (type === "SHORT" && bar.low <= tpPrice) {
        exitPrice = tpPrice;
        reason = "Take Profit";
        break;
      }
    }

    // Timeout: 200 bars (50 hours on 15m)
    if (holdBars >= 200) {
      exitPrice = bar.close;
      reason = "timeout";
      break;
    }
  }

  const side = type === "LONG" ? 1 : -1;
  const entryFee = notional * 0.0008; // 0.08% round trip
  const exitFee = reason === "Take Profit" ? notional * 0.0004 : notional * 0.0006;
  const fees = entryFee + exitFee;
  const pnl = (exitPrice - entryPrice) * sizeCoin * side - fees;
  const pnlPercent = (pnl / margin) * 100;

  return {
    coin, type, entryPrice, slPrice, exitPrice,
    exitTime: klines[Math.min(signalIdx + holdBars, klines.length - 1)]?.closeTime ?? 0,
    reason, pnlUsd: pnl, pnlPercent, mfeR, maeR,
    holdBars, signalTime, fibLevel, exitMode,
  };
}

// ── Metrics ──

function printMetrics(trades: TradeResult[], label: string) {
  if (trades.length === 0) {
    console.log(`\n=== ${label}: NO TRADES ===`);
    return;
  }
  const closed = trades.filter(t => t.reason !== "timeout");
  const timeouts = trades.filter(t => t.reason === "timeout");
  const wins = closed.filter(t => t.pnlUsd > 0);
  const losses = closed.filter(t => t.pnlUsd <= 0);
  const totalPnl = closed.reduce((s, t) => s + t.pnlUsd, 0);
  const grossWin = wins.reduce((s, t) => s + t.pnlUsd, 0);
  const grossLoss = Math.abs(losses.reduce((s, t) => s + t.pnlUsd, 0));
  const pf = grossLoss > 0 ? grossWin / grossLoss : Infinity;
  const avgMfe = closed.reduce((s, t) => s + t.mfeR, 0) / closed.length;
  const avgMae = closed.reduce((s, t) => s + t.maeR, 0) / closed.length;
  const avgHold = closed.reduce((s, t) => s + t.holdBars, 0) / closed.length;

  console.log(`\n=== ${label} ===`);
  console.log(`Trades: ${trades.length} | Closed: ${closed.length} | Timeouts: ${timeouts.length}`);
  console.log(`PnL: $${totalPnl.toFixed(2)} | WR: ${((wins.length / closed.length) * 100).toFixed(1)}% (${wins.length}W / ${losses.length}L)`);
  console.log(`PF: ${pf.toFixed(2)} | Avg Win: $${wins.length ? (grossWin / wins.length).toFixed(2) : "N/A"} | Avg Loss: $${losses.length ? (-grossLoss / losses.length).toFixed(2) : "N/A"}`);
  console.log(`Avg MFE: ${avgMfe.toFixed(2)}R | Avg MAE: ${avgMae.toFixed(2)}R | Avg Hold: ${avgHold.toFixed(0)} bars (${(avgHold * 15 / 60).toFixed(1)}h)`);

  // Exit reasons
  const reasons: Record<string, number> = {};
  for (const t of closed) reasons[t.reason] = (reasons[t.reason] || 0) + 1;
  console.log(`Exit reasons: ${Object.entries(reasons).map(([k, v]) => `${k} ${v}`).join(" | ")}`);

  // By pair
  const byPair: Record<string, { trades: number; pnl: number; wins: number }> = {};
  for (const t of closed) {
    if (!byPair[t.coin]) byPair[t.coin] = { trades: 0, pnl: 0, wins: 0 };
    byPair[t.coin].trades++;
    byPair[t.coin].pnl += t.pnlUsd;
    if (t.pnlUsd > 0) byPair[t.coin].wins++;
  }
  console.log(`\n  By Pair:`);
  for (const [p, d] of Object.entries(byPair).sort((a, b) => b[1].pnl - a[1].pnl)) {
    console.log(`    ${p.padEnd(8)} ${d.trades}T  WR:${((d.wins / d.trades) * 100).toFixed(0)}%  PnL:$${d.pnl.toFixed(2)}`);
  }

  // All trades
  console.log(`\n  All trades (newest first):`);
  console.log(`  ${"Date".padEnd(17)} ${"Pair".padEnd(8)} ${"Type".padEnd(6)} ${"PnL".padStart(8)} ${"MFE".padStart(7)} ${"MAE".padStart(7)} ${"Reason".padEnd(16)} ${"Hold".padStart(5)} ${"Fib"}`);
  for (const t of trades.slice().reverse()) {
    const d = new Date(t.signalTime).toISOString().slice(0, 16).replace("T", " ");
    console.log(`  ${d} ${t.coin.padEnd(8)} ${t.type.padEnd(6)} $${t.pnlUsd.toFixed(2).padStart(7)} ${t.mfeR.toFixed(2).padStart(5)}R ${t.maeR.toFixed(2).padStart(5)}R ${t.reason.padEnd(16)} ${String(t.holdBars).padStart(4)}b  ${t.fibLevel}`);
  }
}

// ── Main ──

const PAIRS = ["SOL", "ADA", "NEAR", "INJ", "ARB", "PEPE", "OP", "FARTCOIN", "AVAX"];

async function main() {
  console.log(`\nFibonacci Retracement Pullback — Fixed TP vs Ratchet TP`);
  console.log(`=======================================================`);
  console.log(`Pairs: ${PAIRS.join(", ")}`);
  console.log(`Risk: ${RISK_PCT * 100}% | Leverage: ${LEV}x | Fixed TP: ${FIXED_TP_R}R`);
  console.log(`Ratchet: lock at 2R, step 1R, cap 8R`);

  const allFixed: TradeResult[] = [];
  const allRatchet: TradeResult[] = [];

  for (const pair of PAIRS) {
    try {
      console.error(`\n  Fetching ${pair}...`);
      const [k15, k4h] = await Promise.all([
        fetchKlines(pair, "15m", 2000),  // ~21 days of 15m
        fetchKlines(pair, "4h", 200),     // ~33 days of 4H
      ]);
      console.error(`  Got ${k15.length} 15m bars, ${k4h.length} 4H bars`);

      // Walk forward bar by bar, detect signals
      const cooldown = 4; // 4 bars = 1 hour on 15m
      let lastSigIdx = -Infinity;

      for (let i = 50; i < k15.length; i++) {
        if (i - lastSigIdx < cooldown) continue;

        // Build the kline array up to bar i (no lookahead)
        const slice15 = k15.slice(0, i + 1);
        const sig = detectFibSignal(slice15, k4h);
        if (!sig) continue;

        lastSigIdx = i;

        // Simulate both exit modes
        const fixed = simulateTradeFixed(pair, k15, i, sig.entryPrice, sig.slPrice, sig.type, sig.signalTime, sig.fibLevel, sig.stopDist);
        const ratchet = simulateTradeRatchet(pair, k15, i, sig.entryPrice, sig.slPrice, sig.type, sig.signalTime, sig.fibLevel, sig.stopDist);

        allFixed.push(fixed);
        allRatchet.push(ratchet);
      }

      // Per-pair summary
      const fTrades = allFixed.filter(t => t.coin === pair);
      const rTrades = allRatchet.filter(t => t.coin === pair);
      const fClosed = fTrades.filter(t => t.reason !== "timeout");
      const rClosed = rTrades.filter(t => t.reason !== "timeout");
      const fPnl = fClosed.reduce((s, t) => s + t.pnlUsd, 0);
      const rPnl = rClosed.reduce((s, t) => s + t.pnlUsd, 0);
      const fWr = fClosed.length ? ((fClosed.filter(t => t.pnlUsd > 0).length / fClosed.length) * 100).toFixed(0) : "N/A";
      const rWr = rClosed.length ? ((rClosed.filter(t => t.pnlUsd > 0).length / rClosed.length) * 100).toFixed(0) : "N/A";
      console.error(`  ${pair}: Fixed ${fTrades.length}T PnL:$${fPnl.toFixed(2)} WR:${fWr}% | Ratchet ${rTrades.length}T PnL:$${rPnl.toFixed(2)} WR:${rWr}%`);

    } catch (e: any) {
      console.error(`  ERROR ${pair}: ${e.message}`);
    }
  }

  console.log(`\n${"=".repeat(60)}`);
  printMetrics(allFixed, "FIXED 2R TP (current)");
  console.log(`\n${"=".repeat(60)}`);
  printMetrics(allRatchet, "RATCHET TP (lock 2R → trail 1R → cap 8R)");

  // Head-to-head comparison
  const fClosed = allFixed.filter(t => t.reason !== "timeout");
  const rClosed = allRatchet.filter(t => t.reason !== "timeout");
  const fPnl = fClosed.reduce((s, t) => s + t.pnlUsd, 0);
  const rPnl = rClosed.reduce((s, t) => s + t.pnlUsd, 0);
  const fWins = fClosed.filter(t => t.pnlUsd > 0);
  const rWins = rClosed.filter(t => t.pnlUsd > 0);
  const fAvgWin = fWins.length ? fWins.reduce((s, t) => s + t.pnlUsd, 0) / fWins.length : 0;
  const rAvgWin = rWins.length ? rWins.reduce((s, t) => s + t.pnlUsd, 0) / rWins.length : 0;

  console.log(`\n${"=".repeat(60)}`);
  console.log(`HEAD-TO-HEAD COMPARISON`);
  console.log(`${"=".repeat(60)}`);
  console.log(`                    Fixed 2R        Ratchet         Delta`);
  console.log(`PnL:                $${fPnl.toFixed(2).padStart(8)}      $${rPnl.toFixed(2).padStart(8)}      $${(rPnl - fPnl).toFixed(2)}`);
  console.log(`WR:                 ${((fWins.length / fClosed.length) * 100).toFixed(1)}%`.padEnd(20) + `${((rWins.length / rClosed.length) * 100).toFixed(1)}%`);
  console.log(`Avg Win:            $${fAvgWin.toFixed(2).padStart(8)}      $${rAvgWin.toFixed(2).padStart(8)}      $${(rAvgWin - fAvgWin).toFixed(2)}`);
  console.log(`Total trades:       ${fClosed.length}`.padEnd(20) + `${rClosed.length}`);

  // Ratchet exit distribution
  const rExits: Record<string, number> = {};
  for (const t of rClosed) rExits[t.reason] = (rExits[t.reason] || 0) + 1;
  console.log(`\nRatchet exit breakdown: ${Object.entries(rExits).map(([k, v]) => `${k} ${v}`).join(" | ")}`);
}

main().catch(console.error);
