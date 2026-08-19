/**
 * Test multiple 4H EMA periods as filters: 85, 100, 125, 150, 200
 * For each, measure:
 *   - How many trades it passes/blocks
 *   - Win rate of passed trades vs blocked trades
 *   - Which actually filters the worst trades
 */
import type { Kline } from "./types";
import { calculateEMA, detectPivots, detectSwings, hasBrokenAboveEma, hasBrokenBelowEma } from "./strategy";
import { runBacktest } from "./backtest";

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

/** Scan signals with a specific 4H EMA period */
function scanWithFilter(
  klines15m: Kline[],
  klines4h: Kline[],
  ema4hPeriod: number,
  pivotLookback: number = 5,
): { passed: SignalInfo[]; blocked: SignalInfo[] } {
  const closes15m = klines15m.map(k => k.close);
  const ema50 = calculateEMA(closes15m, 50);
  const closes4h = klines4h.map(k => k.close);
  const ema4h = calculateEMA(closes4h, ema4hPeriod);

  const pivots = detectPivots(klines15m, pivotLookback);
  const { higherLows, lowerHighs } = detectSwings(pivots);

  const h4Bars: Array<{ closeTime: number; openTime: number; price: number; ema: number }> = [];
  for (let i = 0; i < klines4h.length; i++) {
    if (!isNaN(ema4h[i])) {
      h4Bars.push({ closeTime: klines4h[i].closeTime, openTime: klines4h[i].openTime, price: klines4h[i].close, ema: ema4h[i] });
    }
  }

  function get4hData(openTime15m: number): { price: number; ema: number } | null {
    let best: (typeof h4Bars)[number] | null = null;
    for (const bar of h4Bars) {
      if (bar.openTime <= openTime15m) best = bar;
      else break;
    }
    if (best && best.closeTime < openTime15m) return { price: best.price, ema: best.ema };
    return null;
  }

  const passed: SignalInfo[] = [];
  const blocked: SignalInfo[] = [];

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

    // LONG candidate
    if (longBreakActive && recentHigherLow && recentHigherLow.index === i) {
      const data4h = get4hData(bar.openTime);
      if (data4h) {
        const info: SignalInfo = {
          direction: "LONG", time: bar.closeTime, entryPrice: bar.close, index: i,
          price4h: data4h.price, ema4hValue: data4h.ema, ema4hPeriod,
          closePrice4hBelow: data4h.price < data4h.ema,
        };
        if (data4h.price > data4h.ema) passed.push(info);
        else blocked.push(info);
      }
    }

    // SHORT candidate
    if (shortBreakActive && recentLowerHigh && recentLowerHigh.index === i) {
      const data4h = get4hData(bar.openTime);
      if (data4h) {
        const info: SignalInfo = {
          direction: "SHORT", time: bar.closeTime, entryPrice: bar.close, index: i,
          price4h: data4h.price, ema4hValue: data4h.ema, ema4hPeriod,
          closePrice4hAbove: data4h.price > data4h.ema,
        };
        if (data4h.price < data4h.ema) passed.push(info);
        else blocked.push(info);
      }
    }
  }

  return { passed, blocked };
}

interface SignalInfo {
  direction: "LONG" | "SHORT";
  time: number;
  entryPrice: number;
  index: number;
  price4h: number;
  ema4hValue: number;
  ema4hPeriod: number;
  closePrice4hBelow?: boolean;
  closePrice4hAbove?: boolean;
}

/** Simulate a trade to see if it would have won or lost */
function simulateTrade(
  klines15m: Kline[],
  signalIndex: number,
  direction: "LONG" | "SHORT",
  slPct: number,
  tpPct: number,
): { result: "win" | "loss" | "end"; pnl: number } {
  for (let i = signalIndex + 1; i < klines15m.length; i++) {
    const bar = klines15m[i];
    const entry = klines15m[signalIndex].close;

    if (direction === "LONG") {
      const sl = entry * (1 - slPct / 100);
      const tp = entry * (1 + tpPct / 100);
      if (bar.low <= sl) return { result: "loss", pnl: -slPct - 0.08 };
      if (bar.high >= tp) return { result: "win", pnl: tpPct - 0.08 };
    } else {
      const sl = entry * (1 + slPct / 100);
      const tp = entry * (1 - tpPct / 100);
      if (bar.high >= sl) return { result: "loss", pnl: -slPct - 0.08 };
      if (bar.low <= tp) return { result: "win", pnl: tpPct - 0.08 };
    }
  }
  const last = klines15m[klines15m.length - 1].close;
  const entry = klines15m[signalIndex].close;
  const pnl = direction === "LONG"
    ? ((last - entry) / entry) * 100 - 0.08
    : ((entry - last) / entry) * 100 - 0.08;
  return { result: "end", pnl };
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

  const emaPeriods = [75, 85, 100, 125, 150, 200];
  const slPct = 2;
  const tpPct = 4;

  // ── Baseline: no filter ─────────────────────────────────────
  console.log("  ── BASELINE (no 4H filter) ────────────────────────────");
  const baseResult = runBacktest(klines15m, klines4h, { stopLossPercent: slPct, takeProfitPercent: tpPct });
  console.log(`  Trades: ${baseResult.totalTrades}  Win rate: ${baseResult.winRate.toFixed(1)}%  PnL: ${baseResult.totalPnl >= 0 ? "+" : ""}${baseResult.totalPnl.toFixed(2)}%\n`);

  console.log("  ── Testing each 4H EMA period as filter ───────────────\n");

  // Table header
  console.log("  ┌──────────┬────────┬────────┬────────┬────────┬──────────┬──────────┬──────────┬──────────┐");
  console.log("  │ EMA 4H   │ Passes │ Blocks │ Pass W │ Block  │ Filter   │ Pass PnL │ Block    │ Filter   │");
  console.log("  │          │ trades │ trades │ rate%  │ W rate%│ saves?   │ total%   │ PnL total│ quality  │");
  console.log("  ├──────────┼────────┼────────┼────────┼────────┼──────────┼──────────┼──────────┼──────────┤");

  const results: Array<{
    period: number;
    passCount: number;
    blockCount: number;
    passWinRate: number;
    blockWinRate: number;
    passPnl: number;
    blockPnl: number;
    filterSaves: boolean;
    quality: string;
  }> = [];

  for (const period of emaPeriods) {
    const { passed, blocked } = scanWithFilter(klines15m, klines4h, period);

    // Simulate trades for passed and blocked
    let passWins = 0, passTotal = 0, passPnlSum = 0;
    let blockWins = 0, blockTotal = 0, blockPnlSum = 0;

    for (const s of passed) {
      const trade = simulateTrade(klines15m, s.index, s.direction, slPct, tpPct);
      passTotal++;
      passPnlSum += trade.pnl;
      if (trade.result === "win") passWins++;
    }

    for (const s of blocked) {
      const trade = simulateTrade(klines15m, s.index, s.direction, slPct, tpPct);
      blockTotal++;
      blockPnlSum += trade.pnl;
      if (trade.result === "win") blockWins++;
    }

    const passWinRate = passTotal > 0 ? (passWins / passTotal) * 100 : 0;
    const blockWinRate = blockTotal > 0 ? (blockWins / blockTotal) * 100 : 0;
    const passPnl = passTotal > 0 ? passPnlSum : 0;
    const blockPnl = blockTotal > 0 ? blockPnlSum : 0;

    // Does the filter actually save you? 
    // "Yes" if blocked trades have lower win rate than passed trades
    const filterSaves = blockWinRate < passWinRate;
    const diff = passWinRate - blockWinRate;
    let quality = "USELESS";
    if (diff > 15) quality = "★★★ GREAT";
    else if (diff > 8) quality = "★★  GOOD";
    else if (diff > 3) quality = "★   OK";
    else if (diff > 0) quality = "~   WEAK";
    else quality = "✗   BAD";

    results.push({ period, passCount: passTotal, blockCount: blockTotal, passWinRate, blockWinRate, passPnl, blockPnl, filterSaves, quality });

    console.log(
      `  │ ${String(period).padEnd(8)} │ ${String(passTotal).padStart(6)} │ ${String(blockTotal).padStart(6)} │ ` +
      `${passWinRate.toFixed(0).padStart(6)} │ ${blockWinRate.toFixed(0).padStart(6)} │ ` +
      `${filterSaves ? "YES     " : "NO      "} │ ` +
      `${passPnl >= 0 ? "+" : ""}${passPnl.toFixed(1).padStart(7)} │ ` +
      `${blockPnl >= 0 ? "+" : ""}${blockPnl.toFixed(1).padStart(7)} │ ${quality.padEnd(8)} │`
    );
  }

  console.log("  └──────────┴────────┴────────┴────────┴────────┴──────────┴──────────┴──────────┴──────────┘");

  // ── Summary ────────────────────────────────────────────────
  console.log("\n  ── Summary ────────────────────────────────────────────\n");

  const best = [...results].sort((a, b) => (b.passWinRate - b.blockWinRate) - (a.passWinRate - a.blockWinRate))[0];
  const bestProfitable = [...results].filter(r => r.passPnl > 0).sort((a, b) => b.passPnl - a.passPnl);

  console.log(`  Best filter (highest win-rate differential):`);
  console.log(`    EMA ${best.period}: passed trades ${best.passWinRate.toFixed(0)}% win vs blocked ${best.blockWinRate.toFixed(0)}% win (Δ ${best.passWinRate - best.blockWinRate > 0 ? "+" : ""}${(best.passWinRate - best.blockWinRate).toFixed(1)}%)\n`);

  if (bestProfitable.length > 0) {
    console.log(`  Profitable filters (passed trades are net positive):`);
    for (const r of bestProfitable) {
      console.log(`    EMA ${r.period}: ${r.passWinRate.toFixed(0)}% win rate, +${r.passPnl.toFixed(1)}% total PnL on ${r.passCount} trades`);
    }
  } else {
    console.log(`  No filter period produced profitable passed trades at ${slPct}% SL / ${tpPct}% TP.`);
  }

  // ── Also test wider TP for the best filter ──────────────────
  console.log("\n  ── Best filter at wider TP (3% SL / 6% TP) ───────────\n");
  const { passed, blocked } = scanWithFilter(klines15m, klines4h, best.period);
  let passWins = 0, passTotal = 0, passPnlSum = 0;
  let blockWins = 0, blockTotal = 0, blockPnlSum = 0;

  for (const s of passed) {
    const trade = simulateTrade(klines15m, s.index, s.direction, 3, 6);
    passTotal++;
    passPnlSum += trade.pnl;
    if (trade.result === "win") passWins++;
  }
  for (const s of blocked) {
    const trade = simulateTrade(klines15m, s.index, s.direction, 3, 6);
    blockTotal++;
    blockPnlSum += trade.pnl;
    if (trade.result === "win") blockWins++;
  }

  console.log(`  EMA ${best.period} filter at 3% SL / 6% TP:`);
  console.log(`    Passed:  ${passTotal} trades, ${passTotal > 0 ? (passWins/passTotal*100).toFixed(0) : 0}% win, PnL: ${passPnlSum >= 0 ? "+" : ""}${passPnlSum.toFixed(1)}%`);
  console.log(`    Blocked: ${blockTotal} trades, ${blockTotal > 0 ? (blockWins/blockTotal*100).toFixed(0) : 0}% win, PnL: ${blockPnlSum >= 0 ? "+" : ""}${blockPnlSum.toFixed(1)}%\n`);
}

main().catch(console.error);
