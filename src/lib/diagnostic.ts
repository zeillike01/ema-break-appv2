/**
 * Diagnostic: audit the 4H EMA 75 filter.
 * Show what it's blocking, what it's letting through, and whether it's aligned.
 */
import type { Kline } from "./types";
import { scanForSignals } from "./strategy";
import { calculateEMA, detectPivots, detectSwings, hasBrokenAboveEma, hasBrokenBelowEma } from "./strategy";

const SYMBOL = "BTC-USDT";

async function fetchOKXCandles(
  instId: string,
  bar: string,
  limit: number,
  after?: string,
): Promise<Kline[]> {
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

async function main() {
  console.log("\n  Fetching data...");
  const [klines15m, klines4h] = await Promise.all([
    fetchHistory(SYMBOL, "15m", 8640),
    fetchHistory(SYMBOL, "4H", 540),
  ]);
  console.log(`  Loaded: ${klines15m.length} × 15m, ${klines4h.length} × 4h\n`);

  const closes15m = klines15m.map(k => k.close);
  const ema50 = calculateEMA(closes15m, 50);
  const closes4h = klines4h.map(k => k.close);
  const ema75 = calculateEMA(closes4h, 75);

  // ── What does the 4H chart look like? ──────────────────────
  const last4hClose = closes4h[closes4h.length - 1];
  const lastEma75 = ema75[ema75.length - 1];
  console.log(`  4H: price=$${last4hClose.toFixed(2)}  EMA75=$${lastEma75.toFixed(2)}  ` +
    `price ${last4hClose > lastEma75 ? "ABOVE" : "BELOW"} EMA75`);

  // How many 4H bars are above vs below EMA75?
  let aboveCount = 0, belowCount = 0;
  for (let i = 0; i < closes4h.length; i++) {
    if (isNaN(ema75[i])) continue;
    if (closes4h[i] > ema75[i]) aboveCount++;
    else belowCount++;
  }
  console.log(`  4H bars above EMA75: ${aboveCount}  below: ${belowCount}  ` +
    `(${(aboveCount / (aboveCount + belowCount) * 100).toFixed(0)}% above)\n`);

  // ── Walk through all 15m bars and track what filter sees ────
  const FOUR_HOUR_MS = 14_400_000;
  const h4Bars: Array<{ closeTime: number; openTime: number; price: number; ema75: number }> = [];
  for (let i = 0; i < klines4h.length; i++) {
    if (!isNaN(ema75[i])) {
      h4Bars.push({ closeTime: klines4h[i].closeTime, openTime: klines4h[i].openTime, price: klines4h[i].close, ema75: ema75[i] });
    }
  }

  function get4hData(openTime15m: number): { price: number; ema75: number } | null {
    let best: (typeof h4Bars)[number] | null = null;
    for (const bar of h4Bars) {
      if (bar.openTime <= openTime15m) best = bar;
      else break;
    }
    if (best && best.closeTime < openTime15m) return { price: best.price, ema75: best.ema75 };
    return null;
  }

  // Detect pivots and swings
  const pivots = detectPivots(klines15m, 5);
  const { higherLows, lowerHighs } = detectSwings(pivots);

  // Walk the same logic as scanForSignals but log everything
  let longBreakActive = false;
  let longBreakIndex = -1;
  let shortBreakActive = false;
  let shortBreakIndex = -1;
  let recentHigherLow: any = null;
  let recentLowerHigh: any = null;
  let hlIndex = 0;
  let lhIndex = 0;

  let signalsPassed = 0;
  let signalsBlockedByFilter = 0;
  let signalBlockedDetails: string[] = [];

  for (let i = 1; i < klines15m.length; i++) {
    const bar = klines15m[i];

    if (!longBreakActive && hasBrokenAboveEma(closes15m, ema50, i)) {
      longBreakActive = true;
      longBreakIndex = i;
    }
    if (!shortBreakActive && hasBrokenBelowEma(closes15m, ema50, i)) {
      shortBreakActive = true;
      shortBreakIndex = i;
    }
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

    // LONG SIGNAL candidate
    if (longBreakActive && recentHigherLow && recentHigherLow.index === i) {
      const data4h = get4hData(bar.openTime);
      if (data4h) {
        if (data4h.price > data4h.ema75) {
          signalsPassed++;
        } else {
          signalsBlockedByFilter++;
          signalBlockedDetails.push(
            `  🚫 BLOCKED LONG @ ${new Date(bar.closeTime).toISOString().slice(0, 16)}  ` +
            `15m=$${bar.close.toFixed(2)}  4H=$${data4h.price.toFixed(2)} vs EMA75=$${data4h.ema75.toFixed(2)}`
          );
        }
      }
    }

    // SHORT SIGNAL candidate
    if (shortBreakActive && recentLowerHigh && recentLowerHigh.index === i) {
      const data4h = get4hData(bar.openTime);
      if (data4h) {
        if (data4h.price < data4h.ema75) {
          signalsPassed++;
        } else {
          signalsBlockedByFilter++;
          signalBlockedDetails.push(
            `  🚫 BLOCKED SHORT @ ${new Date(bar.closeTime).toISOString().slice(0, 16)}  ` +
            `15m=$${bar.close.toFixed(2)}  4H=$${data4h.price.toFixed(2)} vs EMA75=$${data4h.ema75.toFixed(2)}`
          );
        }
      }
    }
  }

  console.log("  ── 4H Filter Audit ───────────────────────────────────");
  console.log(`  Signals passed by filter:  ${signalsPassed}`);
  console.log(`  Signals blocked by filter: ${signalsBlockedByFilter}`);
  console.log(`  Filter rate: blocked ${(signalsBlockedByFilter / (signalsPassed + signalsBlockedByFilter) * 100).toFixed(0)}% of candidates\n`);

  if (signalBlockedDetails.length > 0) {
    console.log("  Blocked signals:");
    signalBlockedDetails.forEach(d => console.log(d));
  }

  // ── Also run backtest to compare with/without filter ────────
  const { runBacktest } = await import("./backtest");

  // Run with filter (current)
  const withFilter = runBacktest(klines15m, klines4h, { stopLossPercent: 2, takeProfitPercent: 4 });

  console.log("\n  ── With 4H Filter vs Without ──────────────────────────");
  console.log(`  With filter:    ${withFilter.totalTrades} trades, ${withFilter.winRate.toFixed(0)}% win rate, PnL: ${withFilter.totalPnl >= 0 ? "+" : ""}${withFilter.totalPnl.toFixed(2)}%`);

  // Check: when 4H filter blocks a long (price < EMA75), does that long actually lose?
  // And when it blocks a short (price > EMA75), does that short actually lose?
  // We need to simulate trades without the filter to check.
  // Since we can't easily toggle the filter in runBacktest, let's just report the filter's alignment.

  // Check alignment: when 4H says "go long" (price > EMA75), did the market actually go up over next N bars?
  console.log("\n  ── 4H Filter Alignment Check ──────────────────────────");
  console.log("  Checking: does 4H price > EMA75 predict bullish follow-through?\n");

  let bullishWins = 0, bullishTotal = 0;
  let bearishWins = 0, bearishTotal = 0;

  for (let i = 76; i < klines4h.length; i++) {
    if (isNaN(ema75[i])) continue;
    const price = closes4h[i];
    const ema = ema75[i];
    const futureBars = Math.min(6, klines4h.length - i - 1); // next 24h
    if (futureBars < 1) continue;

    const futurePrice = closes4h[i + futureBars];
    const wentUp = futurePrice > price;
    const wentDown = futurePrice < price;

    if (price > ema) {
      bullishTotal++;
      if (wentUp) bullishWins++;
    } else {
      bearishTotal++;
      if (wentDown) bearishWins++;
    }
  }

  console.log(`  When 4H price > EMA75 (bullish zone):`);
  console.log(`    Market went UP ${bullishWins}/${bullishTotal} times (${(bullishWins/bullishTotal*100).toFixed(0)}%)`);
  console.log(`  When 4H price < EMA75 (bearish zone):`);
  console.log(`    Market went DOWN ${bearishWins}/${bearishTotal} times (${(bearishWins/bearishTotal*100).toFixed(0)}%)`);
}

main().catch(console.error);
