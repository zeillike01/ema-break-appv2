/**
 * Full 90-day backtest — BTC, ETH, HYPE
 * Full trade details + ranging market R:R analysis
 */
import { runBacktest, type BacktestConfig } from "./backtest";
import type { Kline } from "./types";
import { calculateEMA, detectPivots, detectSwings, hasBrokenAboveEma, hasBrokenBelowEma } from "./strategy";

const OKX_BASE = "https://www.okx.com";
const TOTAL_15M_BARS = 8640; // 90 days of 15m
const TOTAL_4H_BARS = 540;   // 90 days of 4h
const PAIRS = ["BTC", "ETH", "HYPE"] as const;
const STARTING_CAPITAL = 300;
const LEVERAGE = 50;
const TAKER_FEE = 0.08; // round-trip 0.04% per side

// ── Data Fetching (history-candles for full 90 days) ──────────

async function fetchOKXCandles(instId: string, bar: string, limit: number, after?: string): Promise<Kline[]> {
  const params = new URLSearchParams({ instId, bar, limit: String(Math.min(limit, 300)) });
  if (after) params.set("after", after);
  const res = await fetch(`${OKX_BASE}/api/v5/market/history-candles?${params}`);
  if (!res.ok) throw new Error(`OKX candles error: ${res.status}`);
  const data = await res.json();
  if (data.code !== "0") throw new Error(`OKX error: ${data.msg}`);
  return (data.data as string[][]).map((r) => ({
    openTime: parseInt(r[0]), open: parseFloat(r[1]), high: parseFloat(r[2]),
    low: parseFloat(r[3]), close: parseFloat(r[4]), volume: parseFloat(r[5]),
    closeTime: parseInt(r[0]) + 899_999, quoteVolume: parseFloat(r[7]),
    trades: 0, isClosed: r[8] === "1",
  })).reverse();
}

async function fetchKlines(instId: string, bar: string, totalBars: number): Promise<Kline[]> {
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
    await new Promise((r) => setTimeout(r, 120));
  }
  const seen = new Set<number>();
  return all.filter((k) => { if (seen.has(k.openTime)) return false; seen.add(k.openTime); return true; });
}

// ── Ranging Market Detection ──────────────────────────────────
// A market is "ranging" when ADX < 20 over a 14-period window

function calcADX(klines: Kline[], period: number = 14): number[] {
  const adx: number[] = new Array(klines.length).fill(NaN);
  if (klines.length < period * 2) return adx;

  const trList: number[] = [];
  const plusDM: number[] = [];
  const minusDM: number[] = [];

  for (let i = 1; i < klines.length; i++) {
    const high = klines[i].high;
    const low = klines[i].low;
    const prevHigh = klines[i - 1].high;
    const prevLow = klines[i - 1].low;
    const prevClose = klines[i - 1].close;

    const upMove = high - prevHigh;
    const downMove = prevLow - low;

    trList.push(Math.max(high - low, Math.abs(high - prevClose), Math.abs(low - prevClose)));
    plusDM.push(upMove > downMove && upMove > 0 ? upMove : 0);
    minusDM.push(downMove > upMove && downMove > 0 ? downMove : 0);
  }

  // Smoothed values
  let smoothTR = 0, smoothPlusDM = 0, smoothMinusDM = 0;
  for (let i = 0; i < period; i++) {
    smoothTR += trList[i];
    smoothPlusDM += plusDM[i];
    smoothMinusDM += minusDM[i];
  }

  const dxList: number[] = [];

  for (let i = period; i < trList.length; i++) {
    smoothTR = smoothTR - smoothTR / period + trList[i];
    smoothPlusDM = smoothPlusDM - smoothPlusDM / period + plusDM[i];
    smoothMinusDM = smoothMinusDM - smoothMinusDM / period + minusDM[i];

    const plusDI = smoothTR > 0 ? (smoothPlusDM / smoothTR) * 100 : 0;
    const minusDI = smoothTR > 0 ? (smoothMinusDM / smoothTR) * 100 : 0;
    const diSum = plusDI + minusDI;
    const dx = diSum > 0 ? (Math.abs(plusDI - minusDI) / diSum) * 100 : 0;
    dxList.push(dx);
  }

  // ADX = smoothed DX
  let adxVal = dxList.slice(0, period).reduce((a, b) => a + b, 0) / period;
  const startIdx = period * 2; // klines offset
  if (startIdx < klines.length) adx[startIdx] = adxVal;

  for (let i = period; i < dxList.length; i++) {
    adxVal = (adxVal * (period - 1) + dxList[i]) / period;
    const kIdx = startIdx + i - period + 1;
    if (kIdx < klines.length) adx[kIdx] = adxVal;
  }

  return adx;
}

// ── Full Trade Details ────────────────────────────────────────

interface TradeDetail {
  index: number;
  time: string;
  direction: "LONG" | "SHORT";
  entryPrice: number;
  exitPrice: number;
  exitType: string;
  barsHeld: number;
  pnlPct: number;    // raw price move %
  pnlLeveraged: number;  // after leverage + fees
  rr: number;         // actual R:R achieved
  adxAtEntry: number;
  marketRegime: "TRENDING" | "RANGING";
}

function simulateTrade(
  klines: Kline[],
  signalIndex: number,
  direction: "LONG" | "SHORT",
  slPct: number,
  tpPct: number,
  adxValues: number[],
): TradeDetail {
  const entry = klines[signalIndex].close;
  const adxVal = !isNaN(adxValues[signalIndex]) ? adxValues[signalIndex] : 50;

  for (let i = signalIndex + 1; i < klines.length; i++) {
    const bar = klines[i];
    if (direction === "LONG") {
      const sl = entry * (1 - slPct / 100);
      const tp = entry * (1 + tpPct / 100);
      if (bar.low <= sl) {
        const rawPnl = -slPct;
        const levPnl = rawPnl * LEVERAGE - TAKER_FEE * LEVERAGE;
        return {
          index: signalIndex,
          time: new Date(klines[signalIndex].closeTime).toISOString().slice(0, 16),
          direction, entryPrice: entry, exitPrice: sl, exitType: "Stop Loss",
          barsHeld: i - signalIndex, pnlPct: rawPnl, pnlLeveraged: levPnl,
          rr: -(slPct / tpPct), adxAtEntry: adxVal,
          marketRegime: adxVal < 20 ? "RANGING" : "TRENDING",
        };
      }
      if (bar.high >= tp) {
        const rawPnl = tpPct;
        const levPnl = rawPnl * LEVERAGE - TAKER_FEE * LEVERAGE;
        return {
          index: signalIndex,
          time: new Date(klines[signalIndex].closeTime).toISOString().slice(0, 16),
          direction, entryPrice: entry, exitPrice: tp, exitType: "Take Profit",
          barsHeld: i - signalIndex, pnlPct: rawPnl, pnlLeveraged: levPnl,
          rr: tpPct / slPct, adxAtEntry: adxVal,
          marketRegime: adxVal < 20 ? "RANGING" : "TRENDING",
        };
      }
    } else {
      const sl = entry * (1 + slPct / 100);
      const tp = entry * (1 - tpPct / 100);
      if (bar.high >= sl) {
        const rawPnl = -slPct;
        const levPnl = rawPnl * LEVERAGE - TAKER_FEE * LEVERAGE;
        return {
          index: signalIndex,
          time: new Date(klines[signalIndex].closeTime).toISOString().slice(0, 16),
          direction, entryPrice: entry, exitPrice: sl, exitType: "Stop Loss",
          barsHeld: i - signalIndex, pnlPct: rawPnl, pnlLeveraged: levPnl,
          rr: -(slPct / tpPct), adxAtEntry: adxVal,
          marketRegime: adxVal < 20 ? "RANGING" : "TRENDING",
        };
      }
      if (bar.low <= tp) {
        const rawPnl = tpPct;
        const levPnl = rawPnl * LEVERAGE - TAKER_FEE * LEVERAGE;
        return {
          index: signalIndex,
          time: new Date(klines[signalIndex].closeTime).toISOString().slice(0, 16),
          direction, entryPrice: entry, exitPrice: tp, exitType: "Take Profit",
          barsHeld: i - signalIndex, pnlPct: rawPnl, pnlLeveraged: levPnl,
          rr: tpPct / slPct, adxAtEntry: adxVal,
          marketRegime: adxVal < 20 ? "RANGING" : "TRENDING",
        };
      }
    }
  }

  // End of data
  const last = klines[klines.length - 1].close;
  const rawPnl = direction === "LONG"
    ? ((last - entry) / entry) * 100
    : ((entry - last) / entry) * 100;
  const levPnl = rawPnl * LEVERAGE - TAKER_FEE * LEVERAGE;
  return {
    index: signalIndex,
    time: new Date(klines[signalIndex].closeTime).toISOString().slice(0, 16),
    direction, entryPrice: entry, exitPrice: last, exitType: "End of data",
    barsHeld: klines.length - 1 - signalIndex, pnlPct: rawPnl, pnlLeveraged: levPnl,
    rr: rawPnl / slPct, adxAtEntry: adxVal,
    marketRegime: adxVal < 20 ? "RANGING" : "TRENDING",
  };
}

// ── Main ──────────────────────────────────────────────────────

async function main() {
  const SL = 0.3;
  const TP = 1.2;

  console.log("═══════════════════════════════════════════════════════════════════════════════");
  console.log("  FULL 90-DAY BACKTEST — BTC · ETH · HYPE");
  console.log(`  Config: ${SL}% SL / ${TP}% TP (1:${(TP / SL).toFixed(0)}) · ${LEVERAGE}x · $${STARTING_CAPITAL} · MACD 8/17/9`);
  console.log("═══════════════════════════════════════════════════════════════════════════════");

  for (const pair of PAIRS) {
    const instId = `${pair}-USDT-SWAP`;

    console.log(`\n\n  ┌─────────────────────────────────────────────────────────────────────────────┐`);
    console.log(`  │  ${pair}-USDT                                                                     │`);
    console.log(`  └─────────────────────────────────────────────────────────────────────────────┘`);

    console.log(`  Fetching 90 days of data...`);
    const [klines15m, klines4h] = await Promise.all([
      fetchKlines(instId, "15m", TOTAL_15M_BARS),
      fetchKlines(instId, "4H", TOTAL_4H_BARS),
    ]);

    const firstDate = new Date(klines15m[0].openTime).toISOString().split("T")[0];
    const lastDate = new Date(klines15m[klines15m.length - 1].openTime).toISOString().split("T")[0];
    const startPrice = klines15m[0].close;
    const endPrice = klines15m[klines15m.length - 1].close;
    const priceChange = ((endPrice / startPrice - 1) * 100).toFixed(2);

    console.log(`  Period:    ${firstDate} → ${lastDate}`);
    console.log(`  Data:      ${klines15m.length} × 15m · ${klines4h.length} × 4h`);
    console.log(`  Price:     $${startPrice.toLocaleString()} → $${endPrice.toLocaleString()} (${priceChange}%)`);
    console.log();

    // Calculate ADX for ranging/trending detection
    const adx15m = calcADX(klines15m, 14);

    // Run the backtest for overall stats
    const btResult = runBacktest(klines15m, klines4h, {
      stopLossPercent: SL,
      takeProfitPercent: TP,
      leverage: LEVERAGE,
      startingCapital: STARTING_CAPITAL,
      pivotLookback: 5,
      filterType: "macd",
    });

    // Now do detailed simulation to get individual trade info
    const closes15m = klines15m.map(k => k.close);
    const ema50 = calculateEMA(closes15m, 50);
    const closes4h = klines4h.map(k => k.close);

    // MACD on 4h
    const ema8 = calculateEMA(closes4h, 8);
    const ema17 = calculateEMA(closes4h, 17);
    const macdLine = closes4h.map((_, i) => isNaN(ema8[i]) || isNaN(ema17[i]) ? NaN : ema8[i] - ema17[i]);
    const validMacd = macdLine.filter(v => !isNaN(v));
    const signalOfValid = calculateEMA(validMacd, 9);
    const signalLine = new Array(closes4h.length).fill(NaN);
    let vi = 0;
    for (let i = 0; i < closes4h.length; i++) {
      if (!isNaN(macdLine[i])) { if (vi < signalOfValid.length) signalLine[i] = signalOfValid[vi]; vi++; }
    }
    const histogram = closes4h.map((_, i) => isNaN(macdLine[i]) || isNaN(signalLine[i]) ? NaN : macdLine[i] - signalLine[i]);

    const h4Bars = klines4h.map((k, i) => ({ closeTime: k.closeTime, openTime: k.openTime, histogram: histogram[i] }));
    function get4hHist(openTime15m: number): number | null {
      let best: typeof h4Bars[number] | null = null;
      for (const bar of h4Bars) { if (bar.openTime <= openTime15m) best = bar; else break; }
      if (best && best.closeTime < openTime15m) return isNaN(best.histogram) ? null : best.histogram;
      return null;
    }

    // Collect signals
    const pivots = detectPivots(klines15m, 5);
    const { higherLows, lowerHighs } = detectSwings(pivots);
    let longBreakActive = false, longBreakIndex = -1, shortBreakActive = false, shortBreakIndex = -1;
    let recentHigherLow: any = null, recentLowerHigh: any = null, hlIndex = 0, lhIndex = 0;
    const signals: { direction: "LONG" | "SHORT"; index: number }[] = [];

    for (let i = 1; i < klines15m.length; i++) {
      if (!longBreakActive && hasBrokenAboveEma(closes15m, ema50, i)) { longBreakActive = true; longBreakIndex = i; }
      if (!shortBreakActive && hasBrokenBelowEma(closes15m, ema50, i)) { shortBreakActive = true; shortBreakIndex = i; }
      if (longBreakActive && closes15m[i] < ema50[i]) longBreakActive = false;
      if (shortBreakActive && closes15m[i] > ema50[i]) shortBreakActive = false;
      while (hlIndex < higherLows.length && higherLows[hlIndex].index <= i) {
        if (higherLows[hlIndex].index > longBreakIndex && longBreakActive) recentHigherLow = higherLows[hlIndex]; hlIndex++;
      }
      while (lhIndex < lowerHighs.length && lowerHighs[lhIndex].index <= i) {
        if (lowerHighs[lhIndex].index > shortBreakIndex && shortBreakActive) recentLowerHigh = lowerHighs[lhIndex]; lhIndex++;
      }
      if (longBreakActive && recentHigherLow && recentHigherLow.index === i) {
        const hist = get4hHist(klines15m[i].openTime);
        if (hist !== null && hist > 0) signals.push({ direction: "LONG", index: i });
      }
      if (shortBreakActive && recentLowerHigh && recentLowerHigh.index === i) {
        const hist = get4hHist(klines15m[i].openTime);
        if (hist !== null && hist < 0) signals.push({ direction: "SHORT", index: i });
      }
    }

    // Simulate each signal
    const trades: TradeDetail[] = [];
    let inPosition = false;
    let lastSignalIdx = -1;

    for (const sig of signals) {
      if (inPosition && sig.index <= lastSignalIdx) continue;
      const trade = simulateTrade(klines15m, sig.index, sig.direction, SL, TP, adx15m);
      trades.push(trade);
      inPosition = true;
      lastSignalIdx = trade.index + trade.barsHeld;
    }

    // ── FULL TRADE LOG ──────────────────────────────────────
    console.log(`  ── TRADE LOG (${trades.length} trades) ─────────────────────────────────────`);
    console.log(
      `  ${"#".padStart(3)} ${"Time".padEnd(17)} ${"Dir".padEnd(6)} ${"Entry".padStart(10)} ${"Exit".padStart(10)} ${"Result".padEnd(12)} ${"Bars".padStart(5)} ${"Raw%".padStart(8)} ${"Lev%".padStart(9)} ${"ADX".padStart(6)} ${"Regime".padEnd(9)}`
    );
    console.log(`  ${"─".repeat(105)}`);

    for (let i = 0; i < trades.length; i++) {
      const t = trades[i];
      const icon = t.pnlLeveraged > 0 ? "✅" : "❌";
      const dir = t.direction === "LONG" ? "🟢LONG" : "🔴SHRT";
      console.log(
        `  ${String(i + 1).padStart(3)} ${t.time.padEnd(17)} ${dir.padEnd(6)} $${t.entryPrice.toFixed(1).padStart(8)} $${t.exitPrice.toFixed(1).padStart(8)} ${(t.exitType + " " + icon).padEnd(12)} ${String(t.barsHeld).padStart(5)} ${(t.pnlPct >= 0 ? "+" : "") + t.pnlPct.toFixed(2).padStart(7)}% ${(t.pnlLeveraged >= 0 ? "+" : "") + t.pnlLeveraged.toFixed(1).padStart(8)}% ${t.adxAtEntry.toFixed(0).padStart(5)} ${t.marketRegime.padEnd(9)}`
      );
    }

    // ── OVERALL STATS ───────────────────────────────────────
    const winners = trades.filter(t => t.pnlLeveraged > 0);
    const losers = trades.filter(t => t.pnlLeveraged <= 0);
    const wr = trades.length > 0 ? (winners.length / trades.length * 100).toFixed(1) : "0";
    const avgWin = winners.length > 0 ? winners.reduce((s, t) => s + t.pnlLeveraged, 0) / winners.length : 0;
    const avgLoss = losers.length > 0 ? losers.reduce((s, t) => s + t.pnlLeveraged, 0) / losers.length : 0;
    const totalPnl = trades.reduce((s, t) => s + t.pnlLeveraged, 0);
    const grossProfit = winners.reduce((s, t) => s + t.pnlLeveraged, 0);
    const grossLoss = Math.abs(losers.reduce((s, t) => s + t.pnlLeveraged, 0));
    const pf = grossLoss > 0 ? (grossProfit / grossLoss).toFixed(2) : grossProfit > 0 ? "∞" : "0";
    const avgRR = avgLoss !== 0 ? (Math.abs(avgWin) / Math.abs(avgLoss)).toFixed(2) : "∞";

    console.log(`\n  ── OVERALL STATS ─────────────────────────────────────`);
    console.log(`  Total trades:     ${trades.length}`);
    console.log(`  Winners:          ${winners.length} (${wr}%)`);
    console.log(`  Losers:           ${losers.length}`);
    console.log(`  Avg win:          +${avgWin.toFixed(1)}%`);
    console.log(`  Avg loss:         ${avgLoss.toFixed(1)}%`);
    console.log(`  Avg R:R:          1 : ${avgRR}`);
    console.log(`  Profit factor:    ${pf}`);
    console.log(`  Total PnL:        ${totalPnl >= 0 ? "+" : ""}${totalPnl.toFixed(1)}%`);
    console.log(`  Final equity:     $${Math.round(STARTING_CAPITAL * (1 + totalPnl / 100)).toLocaleString()}`);
    console.log(`  Return:           ${((totalPnl / 100) * 100).toFixed(0)}%`);

    // ── LONG vs SHORT BREAKDOWN ─────────────────────────────
    const longTrades = trades.filter(t => t.direction === "LONG");
    const shortTrades = trades.filter(t => t.direction === "SHORT");

    function printDirStats(label: string, dirTrades: TradeDetail[]) {
      const w = dirTrades.filter(t => t.pnlLeveraged > 0);
      const l = dirTrades.filter(t => t.pnlLeveraged <= 0);
      const wr = dirTrades.length > 0 ? (w.length / dirTrades.length * 100).toFixed(1) : "0";
      const aw = w.length > 0 ? w.reduce((s, t) => s + t.pnlLeveraged, 0) / w.length : 0;
      const al = l.length > 0 ? l.reduce((s, t) => s + t.pnlLeveraged, 0) / l.length : 0;
      const rr = al !== 0 ? (Math.abs(aw) / Math.abs(al)).toFixed(2) : "∞";
      const tp = dirTrades.reduce((s, t) => s + t.pnlLeveraged, 0);
      console.log(`  ${label.padEnd(25)} ${String(dirTrades.length).padStart(4)} trades · ${wr}% WR · 1:${rr} R:R · ${(tp >= 0 ? "+" : "") + tp.toFixed(1)}% PnL · avg ${w.length > 0 ? (w.reduce((s, t) => s + t.barsHeld, 0) / w.length).toFixed(0) : 0} bars`);
    }

    console.log(`\n  ── DIRECTION BREAKDOWN ───────────────────────────────`);
    printDirStats("LONG trades", longTrades);
    printDirStats("SHORT trades", shortTrades);

    // ── TRENDING vs RANGING ─────────────────────────────────
    const trending = trades.filter(t => t.marketRegime === "TRENDING");
    const ranging = trades.filter(t => t.marketRegime === "RANGING");

    console.log(`\n  ── MARKET REGIME BREAKDOWN ───────────────────────────`);
    console.log(`  (ADX < 20 = Ranging · ADX ≥ 20 = Trending)\n`);

    function printRegimeStats(label: string, regimeTrades: TradeDetail[]) {
      if (regimeTrades.length === 0) { console.log(`  ${label.padEnd(25)} 0 trades`); return; }
      const w = regimeTrades.filter(t => t.pnlLeveraged > 0);
      const l = regimeTrades.filter(t => t.pnlLeveraged <= 0);
      const wr = (w.length / regimeTrades.length * 100).toFixed(1);
      const aw = w.length > 0 ? w.reduce((s, t) => s + t.pnlLeveraged, 0) / w.length : 0;
      const al = l.length > 0 ? l.reduce((s, t) => s + t.pnlLeveraged, 0) / l.length : 0;
      const rr = al !== 0 ? (Math.abs(aw) / Math.abs(al)).toFixed(2) : "∞";
      const tp = regimeTrades.reduce((s, t) => s + t.pnlLeveraged, 0);
      const gp = w.reduce((s, t) => s + t.pnlLeveraged, 0);
      const gl = Math.abs(l.reduce((s, t) => s + t.pnlLeveraged, 0));
      const pf = gl > 0 ? (gp / gl).toFixed(2) : gp > 0 ? "∞" : "0";
      const avgADX = regimeTrades.reduce((s, t) => s + t.adxAtEntry, 0) / regimeTrades.length;

      console.log(`  ${label}`);
      console.log(`    Trades:     ${regimeTrades.length}`);
      console.log(`    Win rate:   ${wr}%`);
      console.log(`    Avg win:    +${aw.toFixed(1)}%`);
      console.log(`    Avg loss:   ${al.toFixed(1)}%`);
      console.log(`    Avg R:R:    1 : ${rr}`);
      console.log(`    Profit factor: ${pf}`);
      console.log(`    Total PnL:  ${tp >= 0 ? "+" : ""}${tp.toFixed(1)}%`);
      console.log(`    Avg ADX:    ${avgADX.toFixed(1)}`);
    }

    printRegimeStats("TRENDING (ADX ≥ 20)", trending);
    console.log();
    printRegimeStats("RANGING (ADX < 20)", ranging);

    // ── RANGING MARKET R:R DEEP DIVE ───────────────────────
    console.log(`\n  ── RANGING MARKET R:R ANALYSIS ───────────────────────`);
    if (ranging.length === 0) {
      console.log(`  No trades occurred during ranging markets.`);
    } else {
      const rWins = ranging.filter(t => t.pnlLeveraged > 0);
      const rLosses = ranging.filter(t => t.pnlLeveraged <= 0);
      const rWR = (rWins.length / ranging.length * 100).toFixed(1);
      const rAvgWin = rWins.length > 0 ? rWins.reduce((s, t) => s + t.pnlLeveraged, 0) / rWins.length : 0;
      const rAvgLoss = rLosses.length > 0 ? rLosses.reduce((s, t) => s + t.pnlLeveraged, 0) / rLosses.length : 0;
      const rRR = rAvgLoss !== 0 ? (Math.abs(rAvgWin) / Math.abs(rAvgLoss)).toFixed(2) : "∞";
      const rPnl = ranging.reduce((s, t) => s + t.pnlLeveraged, 0);
      const rAvgBars = ranging.reduce((s, t) => s + t.barsHeld, 0) / ranging.length;

      console.log(`  Trades in ranging:  ${ranging.length} / ${trades.length} (${(ranging.length / trades.length * 100).toFixed(0)}%)`);
      console.log(`  Win rate:           ${rWR}%`);
      console.log(`  Avg win:            +${rAvgWin.toFixed(1)}%`);
      console.log(`  Avg loss:           ${rAvgLoss.toFixed(1)}%`);
      console.log(`  Average R:R:        1 : ${rRR}`);
      console.log(`  Total PnL:          ${rPnl >= 0 ? "+" : ""}${rPnl.toFixed(1)}%`);
      console.log(`  Avg bars held:      ${rAvgBars.toFixed(0)}`);
      console.log();
      console.log(`  → In ranging markets, for every $1 risked, the bot ${rAvgWin > Math.abs(rAvgLoss) ? "makes" : "loses"} $${rRR}`);
    }

    // ── EQUITY CURVE (text sparkline) ───────────────────────
    console.log(`\n  ── EQUITY CURVE ──────────────────────────────────────`);
    let eq = STARTING_CAPITAL;
    const eqPoints: number[] = [eq];
    for (const t of trades) {
      eq = eq * (1 + t.pnlLeveraged / 100);
      if (eq < 0) eq = 0;
      eqPoints.push(eq);
    }
    const maxEq = Math.max(...eqPoints);
    const minEq = Math.min(...eqPoints.filter(e => e > 0));
    const height = 12;
    for (let row = height; row >= 0; row--) {
      const threshold = minEq + (maxEq - minEq) * (row / height);
      let line = `  $${String(Math.round(threshold)).padStart(7)} │`;
      for (const pt of eqPoints) {
        if (pt <= 0) line += "▁";
        else if (pt >= threshold) line += "█";
        else line += " ";
      }
      console.log(line);
    }
    console.log(`           └${"─".repeat(eqPoints.length)}`);
    console.log(`            Start → ${firstDate} → ${lastDate} → End ($${Math.round(eq).toLocaleString()})`);

    // ── COMPARE ALL 3 EXITS ─────────────────────────────────
    console.log(`\n  ── EXIT TYPE BREAKDOWN ───────────────────────────────`);
    const tpTrades = trades.filter(t => t.exitType === "Take Profit");
    const slTrades = trades.filter(t => t.exitType === "Stop Loss");
    const endTrades = trades.filter(t => t.exitType === "End of data");
    console.log(`  Take Profit:  ${tpTrades.length} (${tpTrades.length > 0 ? (tpTrades.length / trades.length * 100).toFixed(0) : "0"}%)`);
    console.log(`  Stop Loss:    ${slTrades.length} (${slTrades.length > 0 ? (slTrades.length / trades.length * 100).toFixed(0) : "0"}%)`);
    console.log(`  End of data:  ${endTrades.length} (${endTrades.length > 0 ? (endTrades.length / trades.length * 100).toFixed(0) : "0"}%)`);

    // Wait between pairs
    if (pair !== PAIRS[PAIRS.length - 1]) {
      console.log(`\n  [Waiting 1s before next pair...]`);
      await new Promise(r => setTimeout(r, 1000));
    }
  }

  console.log(`\n\n═══════════════════════════════════════════════════════════════════════════════`);
  console.log(`  DONE — Full 90-day backtest complete`);
  console.log(`═══════════════════════════════════════════════════════════════════════════════`);
}

main().catch(console.error);
