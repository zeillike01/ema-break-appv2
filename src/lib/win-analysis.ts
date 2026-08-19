/**
 * Analyze winning trades: what was the actual R:R realized,
 * how many hit full TP vs ended early, and average win size.
 */
import type { Kline } from "./types";
import { calculateEMA, detectPivots, detectSwings, hasBrokenAboveEma, hasBrokenBelowEma } from "./strategy";

const SYMBOL = "BTC-USDT";

async function fetchOKXCandles(instId: string, bar: string, limit: number, after?: string): Promise<Kline[]> {
  const params = new URLSearchParams({ instId, bar, limit: String(Math.min(limit, 300)) });
  if (after) params.set("after", after);
  const url = `https://www.okx.com/api/v5/market/history-candles?${params}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`OKX API error: ${res.status} ${res.statusText}`);
  const data = await res.json();
  if (data.code !== "0") throw new Error(`OKX error: ${data.msg}`);
  return data.data.map((r: string[]) => ({
    openTime: parseInt(r[0]), open: parseFloat(r[1]), high: parseFloat(r[2]),
    low: parseFloat(r[3]), close: parseFloat(r[4]), volume: parseFloat(r[5]),
    closeTime: parseInt(r[0]) + 899999, quoteVolume: parseFloat(r[7]),
    trades: 0, isClosed: r[8] === "1",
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
    await new Promise(r => setTimeout(r, 100));
  }
  const seen = new Set<number>();
  return all.filter(k => { if (seen.has(k.openTime)) return false; seen.add(k.openTime); return true; });
}

function simulateDetailed(
  klines: Kline[],
  signalIndex: number,
  direction: "LONG" | "SHORT",
  slPct: number,
  tpPct: number,
): {
  result: "win" | "loss" | "end";
  pnl: number;
  exitPrice: number;
  exitType: string;
  barsHeld: number;
  maxFavorable: number;
  maxAdverse: number;
} {
  const entry = klines[signalIndex].close;
  let maxFavorable = 0;
  let maxAdverse = 0;

  for (let i = signalIndex + 1; i < klines.length; i++) {
    const bar = klines[i];
    const barsHeld = i - signalIndex;

    if (direction === "LONG") {
      const sl = entry * (1 - slPct / 100);
      const tp = entry * (1 + tpPct / 100);
      const favPnl = ((bar.high - entry) / entry) * 100;
      const advPnl = ((entry - bar.low) / entry) * 100;
      maxFavorable = Math.max(maxFavorable, favPnl);
      maxAdverse = Math.max(maxAdverse, advPnl);
      if (bar.low <= sl) {
        return { result: "loss", pnl: -slPct - 0.08, exitPrice: sl, exitType: "Stop Loss", barsHeld, maxFavorable, maxAdverse };
      }
      if (bar.high >= tp) {
        return { result: "win", pnl: tpPct - 0.08, exitPrice: tp, exitType: "Take Profit", barsHeld, maxFavorable, maxAdverse };
      }
    } else {
      const sl = entry * (1 + slPct / 100);
      const tp = entry * (1 - tpPct / 100);
      const favPnl = ((entry - bar.low) / entry) * 100;
      const advPnl = ((bar.high - entry) / entry) * 100;
      maxFavorable = Math.max(maxFavorable, favPnl);
      maxAdverse = Math.max(maxAdverse, advPnl);
      if (bar.high >= sl) {
        return { result: "loss", pnl: -slPct - 0.08, exitPrice: sl, exitType: "Stop Loss", barsHeld, maxFavorable, maxAdverse };
      }
      if (bar.low <= tp) {
        return { result: "win", pnl: tpPct - 0.08, exitPrice: tp, exitType: "Take Profit", barsHeld, maxFavorable, maxAdverse };
      }
    }
  }

  const last = klines[klines.length - 1].close;
  const pnl = direction === "LONG"
    ? ((last - entry) / entry) * 100 - 0.08
    : ((entry - last) / entry) * 100 - 0.08;
  return {
    result: pnl > 0 ? "win" : "loss",
    pnl, exitPrice: last, exitType: "End of data",
    barsHeld: klines.length - 1 - signalIndex, maxFavorable, maxAdverse,
  };
}

async function main() {
  console.log("\n  Fetching data...");
  const [klines15m, klines4h] = await Promise.all([
    fetchHistory(SYMBOL, "15m", 8640),
    fetchHistory(SYMBOL, "4H", 540),
  ]);
  console.log(`  Loaded: ${klines15m.length} × 15m, ${klines4h.length} × 4h`);
  const start = new Date(klines15m[0].openTime).toISOString().slice(0, 10);
  const end = new Date(klines15m[klines15m.length - 1].closeTime).toISOString().slice(0, 10);
  console.log(`  Period: ${start} → ${end}\n`);

  // ── Compute indicators ──────────────────────────────────────
  const closes15m = klines15m.map(k => k.close);
  const ema50 = calculateEMA(closes15m, 50);
  const closes4h = klines4h.map(k => k.close);

  // Fast MACD (8,17,9)
  const ema8 = calculateEMA(closes4h, 8);
  const ema17 = calculateEMA(closes4h, 17);
  const macdLine = closes4h.map((_, i) => isNaN(ema8[i]) || isNaN(ema17[i]) ? NaN : ema8[i] - ema17[i]);
  const validMacd = macdLine.filter(v => !isNaN(v));
  const signalOfValid = calculateEMA(validMacd, 9);
  const signalLine = new Array(closes4h.length).fill(NaN);
  let vi = 0;
  for (let i = 0; i < closes4h.length; i++) {
    if (!isNaN(macdLine[i])) {
      if (vi < signalOfValid.length) signalLine[i] = signalOfValid[vi];
      vi++;
    }
  }
  const histogram = closes4h.map((_, i) => isNaN(macdLine[i]) || isNaN(signalLine[i]) ? NaN : macdLine[i] - signalLine[i]);

  const h4Bars = klines4h.map((k, i) => ({ closeTime: k.closeTime, openTime: k.openTime, price: k.close, histogram: histogram[i] }));
  function get4hHist(openTime15m: number): number | null {
    let best: typeof h4Bars[number] | null = null;
    for (const bar of h4Bars) {
      if (bar.openTime <= openTime15m) best = bar;
      else break;
    }
    if (best && best.closeTime < openTime15m) return isNaN(best.histogram) ? null : best.histogram;
    return null;
  }

  // ── Collect candidates ──────────────────────────────────────
  const pivots = detectPivots(klines15m, 5);
  const { higherLows, lowerHighs } = detectSwings(pivots);

  const candidates: { direction: "LONG" | "SHORT"; index: number; time: number; entryPrice: number }[] = [];
  let longBreakActive = false, longBreakIndex = -1;
  let shortBreakActive = false, shortBreakIndex = -1;
  let recentHigherLow: any = null, recentLowerHigh: any = null;
  let hlIndex = 0, lhIndex = 0;

  for (let i = 1; i < klines15m.length; i++) {
    const bar = klines15m[i];
    if (!longBreakActive && hasBrokenAboveEma(closes15m, ema50, i)) { longBreakActive = true; longBreakIndex = i; }
    if (!shortBreakActive && hasBrokenBelowEma(closes15m, ema50, i)) { shortBreakActive = true; shortBreakIndex = i; }
    if (longBreakActive && closes15m[i] < ema50[i]) longBreakActive = false;
    if (shortBreakActive && closes15m[i] > ema50[i]) shortBreakActive = false;
    while (hlIndex < higherLows.length && higherLows[hlIndex].index <= i) {
      if (higherLows[hlIndex].index > longBreakIndex && longBreakActive) recentHigherLow = higherLows[hlIndex];
      hlIndex++;
    }
    while (lhIndex < lowerHighs.length && lowerHighs[lhIndex].index <= i) {
      if (lowerHighs[lhIndex].index > shortBreakIndex && shortBreakActive) recentLowerHigh = lowerHighs[lhIndex];
      lhIndex++;
    }
    if (longBreakActive && recentHigherLow && recentHigherLow.index === i) {
      candidates.push({ direction: "LONG", index: i, time: bar.closeTime, entryPrice: bar.close });
    }
    if (shortBreakActive && recentLowerHigh && recentLowerHigh.index === i) {
      candidates.push({ direction: "SHORT", index: i, time: bar.closeTime, entryPrice: bar.close });
    }
  }

  // ── Simulate with detail ────────────────────────────────────
  const slPct = 2;
  const tpPct = 4;

  interface TradeDetail {
    direction: string;
    time: string;
    entryPrice: number;
    result: string;
    pnl: number;
    exitType: string;
    exitPrice: number;
    barsHeld: number;
    maxFavorable: number;
    maxAdverse: number;
    macdFiltered: boolean;
  }

  const trades: TradeDetail[] = candidates.map(c => {
    const sim = simulateDetailed(klines15m, c.index, c.direction, slPct, tpPct);
    const hist = get4hHist(klines15m[c.index].openTime);
    const macdPass = hist !== null && (c.direction === "LONG" ? hist > 0 : hist < 0);
    return {
      direction: c.direction,
      time: new Date(klines15m[c.index].closeTime).toISOString().slice(0, 16),
      entryPrice: c.entryPrice,
      result: sim.result,
      pnl: sim.pnl,
      exitType: sim.exitType,
      exitPrice: sim.exitPrice,
      barsHeld: sim.barsHeld,
      maxFavorable: sim.maxFavorable,
      maxAdverse: sim.maxAdverse,
      macdFiltered: macdPass,
    };
  });

  // ── Print ALL trades ────────────────────────────────────────
  console.log("  ── ALL TRADES (unfiltered) ──────────────────────────────\n");
  const winners = trades.filter(t => t.result === "win");
  const losers = trades.filter(t => t.result === "loss");

  for (const t of trades) {
    const emoji = t.result === "win" ? "🟢" : "🔴";
    const filtered = t.macdFiltered ? "MACD✓" : "      ";
    console.log(
      `  ${emoji} ${t.direction.padEnd(5)} ${t.time}  ` +
      `Entry: ${t.entryPrice.toFixed(2)}  Exit: ${t.exitPrice.toFixed(2)}  ` +
      `PnL: ${t.pnl >= 0 ? "+" : ""}${t.pnl.toFixed(2)}%  ` +
      `Max fav: +${t.maxFavorable.toFixed(2)}%  Max adv: -${t.maxAdverse.toFixed(2)}%  ` +
      `Bars: ${String(t.barsHeld).padStart(3)}  ${t.exitType}  ${filtered}`
    );
  }

  // ── Stats ───────────────────────────────────────────────────
  console.log("\n  ── WINNING TRADE ANALYSIS ───────────────────────────────\n");

  console.log(`  Total trades:      ${trades.length}`);
  console.log(`  Winners:           ${winners.length}`);
  console.log(`  Losers:            ${losers.length}`);
  console.log(`  Win rate:          ${(winners.length / trades.length * 100).toFixed(1)}%\n`);

  // All winners
  const avgWinPnl = winners.length > 0 ? winners.reduce((s, t) => s + t.pnl, 0) / winners.length : 0;
  const avgLossPnl = losers.length > 0 ? losers.reduce((s, t) => s + t.pnl, 0) / losers.length : 0;
  const avgWinFav = winners.length > 0 ? winners.reduce((s, t) => s + t.maxFavorable, 0) / winners.length : 0;
  const avgWinAdv = winners.length > 0 ? winners.reduce((s, t) => s + t.maxAdverse, 0) / winners.length : 0;
  const avgLossFav = losers.length > 0 ? losers.reduce((s, t) => s + t.maxFavorable, 0) / losers.length : 0;
  const avgLossAdv = losers.length > 0 ? losers.reduce((s, t) => s + t.maxAdverse, 0) / losers.length : 0;
  const avgWinBars = winners.length > 0 ? winners.reduce((s, t) => s + t.barsHeld, 0) / winners.length : 0;
  const avgLossBars = losers.length > 0 ? losers.reduce((s, t) => s + t.barsHeld, 0) / losers.length : 0;

  console.log(`  Avg winner PnL:        +${avgWinPnl.toFixed(2)}%`);
  console.log(`  Avg loser PnL:         ${avgLossPnl.toFixed(2)}%`);
  console.log(`  Risk : Reward (PnL):   1 : ${(Math.abs(avgWinPnl) / Math.abs(avgLossPnl)).toFixed(2)}`);
  console.log(`  Avg winner max favor:  +${avgWinFav.toFixed(2)}%`);
  console.log(`  Avg winner max adverse:${-avgWinAdv.toFixed(2)}%`);
  console.log(`  Avg loser max favor:   +${avgLossFav.toFixed(2)}%`);
  console.log(`  Avg loser max adverse: ${-avgLossAdv.toFixed(2)}%`);
  console.log(`  Avg winner bars held:  ${avgWinBars.toFixed(0)}`);
  console.log(`  Avg loser bars held:   ${avgLossBars.toFixed(0)}`);

  // TP hits vs early exits
  const tpHits = winners.filter(t => t.exitType === "Take Profit").length;
  const earlyWins = winners.filter(t => t.exitType !== "Take Profit").length;
  console.log(`\n  Winners that hit full TP:  ${tpHits}/${winners.length} (${(tpHits / winners.length * 100).toFixed(0)}%)`);
  console.log(`  Winners that didn't hit TP: ${earlyWins}/${winners.length}`);

  if (earlyWins > 0) {
    const earlyPnl = winners.filter(t => t.exitType !== "Take Profit");
    const avgEarlyPnl = earlyPnl.reduce((s, t) => s + t.pnl, 0) / earlyPnl.length;
    console.log(`    Avg early win PnL:    +${avgEarlyPnl.toFixed(2)}%`);
  }

  // ── With MACD filter ────────────────────────────────────────
  console.log("\n  ── WINNING TRADES WITH MACD FILTER ──────────────────────\n");
  const filteredWinners = winners.filter(t => t.macdFiltered);
  const filteredLosers = losers.filter(t => t.macdFiltered);
  const filteredTrades = trades.filter(t => t.macdFiltered);

  console.log(`  Filtered trades:    ${filteredTrades.length}`);
  console.log(`  Filtered winners:   ${filteredWinners.length}`);
  console.log(`  Filtered losers:    ${filteredLosers.length}`);
  console.log(`  Filtered WR:        ${(filteredWinners.length / Math.max(filteredTrades.length, 1) * 100).toFixed(1)}%\n`);

  const fAvgWin = filteredWinners.length > 0 ? filteredWinners.reduce((s, t) => s + t.pnl, 0) / filteredWinners.length : 0;
  const fAvgLoss = filteredLosers.length > 0 ? filteredLosers.reduce((s, t) => s + t.pnl, 0) / filteredLosers.length : 0;
  const fAvgWinFav = filteredWinners.length > 0 ? filteredWinners.reduce((s, t) => s + t.maxFavorable, 0) / filteredWinners.length : 0;
  const fAvgWinBars = filteredWinners.length > 0 ? filteredWinners.reduce((s, t) => s + t.barsHeld, 0) / filteredWinners.length : 0;
  const fAvgLossBars = filteredLosers.length > 0 ? filteredLosers.reduce((s, t) => s + t.barsHeld, 0) / filteredLosers.length : 0;

  console.log(`  Avg winner PnL:        +${fAvgWin.toFixed(2)}%`);
  console.log(`  Avg loser PnL:         ${fAvgLoss.toFixed(2)}%`);
  console.log(`  Risk : Reward (PnL):   1 : ${(Math.abs(fAvgWin) / Math.abs(fAvgLoss)).toFixed(2)}`);
  console.log(`  Avg winner max favor:  +${fAvgWinFav.toFixed(2)}%`);
  console.log(`  Avg winner bars held:  ${fAvgWinBars.toFixed(0)}`);
  console.log(`  Avg loser bars held:   ${fAvgLossBars.toFixed(0)}`);

  const fTpHits = filteredWinners.filter(t => t.exitType === "Take Profit").length;
  console.log(`  Hit full TP:           ${fTpHits}/${filteredWinners.length}`);

  // ── Break-even R:R analysis ─────────────────────────────────
  console.log("\n  ── BREAK-EVEN ANALYSIS ─────────────────────────────────\n");
  const actualRR = Math.abs(fAvgWin) / Math.abs(fAvgLoss);
  const beWR = (1 / (1 + actualRR)) * 100;
  console.log(`  Actual R:R of filtered winners:  1 : ${actualRR.toFixed(2)}`);
  console.log(`  Break-even win rate needed:      ${beWR.toFixed(1)}%`);
  console.log(`  Current filtered win rate:       ${(filteredWinners.length / Math.max(filteredTrades.length, 1) * 100).toFixed(1)}%`);
  console.log(`  Edge:                            ${(filteredWinners.length / Math.max(filteredTrades.length, 1) * 100 - beWR) >= 0 ? "+" : ""}${(filteredWinners.length / Math.max(filteredTrades.length, 1) * 100 - beWR).toFixed(1)}%`);
}

main().catch(console.error);
