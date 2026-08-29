/**
 * NET VOLUME MACD FILTER — A/B Backtest
 *
 * Tests whether adding a Net Volume MACD (Chaikin-style) histogram
 * direction filter improves the volume spike strategy.
 *
 * Usage: bun run src/lib/nv-macd-backtest.ts
 */

interface Candle {
  timestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

interface Trade {
  pair: string;
  side: "LONG" | "SHORT";
  entry: number;
  sl: number;
  tp: number;
  entryTime: number;
  exitTime: number;
  exitPrice: number;
  pnl: number;
  rMultiple: number;
  outcome: "WIN" | "LOSS" | "BREAKEVEN";
  nvMacdAtEntry: number;
  filterUsed: boolean;
}

// ---- CONFIG ----
const PAIRS = ["SOL","ADA","PEPE","NEAR","INJ","FARTCOIN","ARB","JTO","GRASS","JASMY","PYTH","WIF","PENDLE"];
const DAYS = 30;
const START_BALANCE = 150;
const RISK_PCT = 0.025;
const TP_R = 1.5;
const STOP_BUFFER = 0.001;
const COOLDOWN_MS = 12 * 900_000;
const LEVERAGE = 50;
const MEXC_BASE = "https://contract.mexc.com";

function intervalSec(interval: string): number {
  const map: Record<string, number> = {
    "1m": 60, "5m": 300, "15m": 900, "30m": 1800,
    "1h": 3600, "4h": 14400, "1d": 86400,
  };
  return map[interval] ?? 900;
}

const MEXC_INTERVALS: Record<string, string> = {
  "1m": "Min1", "5m": "Min5", "15m": "Min15", "30m": "Min30",
  "1h": "Min60", "4h": "Hour4", "1d": "Day1",
};

async function fetchKlines(pair: string, interval: string, bars: number): Promise<Candle[]> {
  const iv = MEXC_INTERVALS[interval];
  if (!iv) throw new Error("Unsupported interval: " + interval);
  const symbol = pair + "_USDT";
  const stepSec = intervalSec(interval);
  const collected: Candle[] = [];
  let end = Math.floor(Date.now() / 1000);

  while (collected.length < bars) {
    const start = end - 999 * stepSec;
    const url = MEXC_BASE + "/api/v1/contract/kline/" + symbol + "?interval=" + iv + "&start=" + start + "&end=" + end;
    const res = await fetch(url);
    if (!res.ok) throw new Error("MEXC HTTP " + res.status);
    const json = await res.json() as any;
    if (!json.success) throw new Error("MEXC error: " + json.message);
    const d = json.data as any;
    const n = d.time?.length ?? 0;
    if (n === 0) break;
    for (let i = 0; i < n; i++) {
      collected.push({
        timestamp: d.time[i] * 1000,
        open: d.open[i],
        high: d.high[i],
        low: d.low[i],
        close: d.close[i],
        volume: d.vol[i],
      });
    }
    end = start - 1;
    if (n < 900) break;
  }

  collected.sort((a, b) => a.timestamp - b.timestamp);
  return collected.slice(-bars);
}

function calcNVMacd(candles: Candle[], idx: number): { hist: number } | null {
  if (idx < 36) return null;
  const netVols: number[] = [];
  for (let i = 0; i <= idx; i++) {
    const bar = candles[i];
    const range = bar.high - bar.low;
    const clv = range === 0 ? 0 : ((bar.close - bar.low) - (bar.high - bar.close)) / range;
    netVols.push(clv * bar.volume);
  }
  const emaCalc = (vals: number[], period: number): number[] => {
    const k = 2 / (period + 1);
    const res: number[] = [];
    let sum = 0;
    for (let i = 0; i < vals.length; i++) {
      if (i < period - 1) { sum += vals[i]; res.push(NaN); }
      else if (i === period - 1) { sum += vals[i]; res.push(sum / period); }
      else { res.push((vals[i] - res[i - 1]) * k + res[i - 1]); }
    }
    return res;
  };
  const fastMA = emaCalc(netVols, 12);
  const slowMA = emaCalc(netVols, 26);
  const macdLine: number[] = [];
  for (let i = 0; i < netVols.length; i++) {
    if (isNaN(fastMA[i]) || isNaN(slowMA[i])) macdLine.push(NaN);
    else macdLine.push(fastMA[i] - slowMA[i]);
  }
  const validMacd = macdLine.filter(v => !isNaN(v));
  if (validMacd.length < 9) return null;
  const signalMA = emaCalc(validMacd, 9);
  const lastMacd = validMacd[validMacd.length - 1];
  const lastSignal = signalMA[signalMA.length - 1];
  if (isNaN(lastMacd) || isNaN(lastSignal)) return null;
  return { hist: lastMacd - lastSignal };
}

function detectVolumeSpike(candles: Candle[], idx: number): {
  side: "LONG" | "SHORT"; entry: number; sl: number; tp: number;
} | null {
  if (idx < 21) return null;
  const bar = candles[idx];
  const range = bar.high - bar.low;
  if (range <= 0) return null;
  let volSum = 0;
  for (let j = idx - 19; j <= idx; j++) volSum += candles[j].volume;
  const volSma = volSum / 20;
  if (volSma <= 0) return null;
  const volRatio = bar.volume / volSma;
  if (volRatio < 2) return null;
  const body = Math.abs(bar.close - bar.open);
  const bodyRatio = body / range;
  if (bodyRatio < 0.30 || bodyRatio > 0.70) return null;
  const midpoint = (bar.high + bar.low) / 2;
  if (bar.close > bar.open && bar.close > midpoint) {
    const sl = bar.low * (1 - STOP_BUFFER);
    const entry = bar.close;
    const stopDist = entry - sl;
    const rp = stopDist / entry;
    if (rp > 0.001 && rp < 0.03) {
      return { side: "LONG", entry, sl, tp: entry + TP_R * stopDist };
    }
  }
  if (bar.close < bar.open && bar.close < midpoint) {
    const sl = bar.high * (1 + STOP_BUFFER);
    const entry = bar.close;
    const stopDist = sl - entry;
    const rp = stopDist / entry;
    if (rp > 0.001 && rp < 0.03) {
      return { side: "SHORT", entry, sl, tp: entry - TP_R * stopDist };
    }
  }
  return null;
}

async function runBacktest(pair: string, candles: Candle[], useFilter: boolean): Promise<Trade[]> {
  const trades: Trade[] = [];
  let lastSignalTime = 0;
  for (let i = 25; i < candles.length; i++) {
    const bar = candles[i];
    const sig = detectVolumeSpike(candles, i);
    if (!sig) continue;
    if (bar.timestamp - lastSignalTime < COOLDOWN_MS) continue;
    let nvHist = 0;
    if (useFilter) {
      const nvMacd = calcNVMacd(candles, i);
      if (!nvMacd) continue;
      nvHist = nvMacd.hist;
      if (sig.side === "LONG" && nvHist <= 0) continue;
      if (sig.side === "SHORT" && nvHist >= 0) continue;
    }
    const stopDist = Math.abs(sig.entry - sig.sl);
    if (stopDist <= 0) continue;
    let exitPrice = sig.tp;
    let outcome: "WIN" | "LOSS" | "BREAKEVEN" = "WIN";
    let exitTime = bar.timestamp;
    for (let j = i + 1; j < candles.length; j++) {
      const next = candles[j];
      exitTime = next.timestamp;
      if (sig.side === "LONG") {
        if (next.low <= sig.sl) { exitPrice = sig.sl; outcome = "LOSS"; break; }
        if (next.high >= sig.tp) { exitPrice = sig.tp; outcome = "WIN"; break; }
      } else {
        if (next.high >= sig.sl) { exitPrice = sig.sl; outcome = "LOSS"; break; }
        if (next.low <= sig.tp) { exitPrice = sig.tp; outcome = "WIN"; break; }
      }
    }
    const side = sig.side === "LONG" ? 1 : -1;
    const sizeCoin = (START_BALANCE * RISK_PCT) / stopDist;
    const notional = sizeCoin * sig.entry;
    const grossPnl = (exitPrice - sig.entry) * sizeCoin * side;
    const fees = notional * 0.0006 * 2;
    const pnl = grossPnl - fees;
    const rMultiple = outcome === "WIN" ? TP_R : outcome === "LOSS" ? -1 : 0;
    lastSignalTime = bar.timestamp;
    trades.push({
      pair, side: sig.side, entry: sig.entry, sl: sig.sl, tp: sig.tp,
      entryTime: bar.timestamp, exitTime, exitPrice,
      pnl, rMultiple, outcome, nvMacdAtEntry: nvHist, filterUsed: useFilter,
    });
  }
  return trades;
}

function printResults(trades: Trade[], label: string) {
  const wins = trades.filter(t => t.outcome === "WIN");
  const losses = trades.filter(t => t.outcome === "LOSS");
  const wr = trades.length > 0 ? (wins.length / trades.length * 100) : 0;
  const totalPnl = trades.reduce((s, t) => s + t.pnl, 0);
  const avgR = trades.length > 0 ? trades.reduce((s, t) => s + t.rMultiple, 0) / trades.length : 0;
  const grossWin = wins.reduce((s, t) => s + t.pnl, 0);
  const grossLoss = Math.abs(losses.reduce((s, t) => s + t.pnl, 0));
  const profitFactor = losses.length > 0 ? grossWin / grossLoss : Infinity;
  const expectancy = trades.length > 0 ? totalPnl / trades.length : 0;

  console.log("");
  console.log("  == " + label + " ==");
  console.log("  Trades: " + trades.length);
  console.log("  Wins: " + wins.length + " | Losses: " + losses.length);
  console.log("  Win Rate: " + wr.toFixed(1) + "%");
  console.log("  Avg R: " + avgR.toFixed(2) + "R");
  console.log("  Profit Factor: " + (profitFactor === Infinity ? "inf" : profitFactor.toFixed(2)));
  console.log("  Total PnL: $" + totalPnl.toFixed(2));
  console.log("  Expectancy/trade: $" + expectancy.toFixed(3));
  console.log("  Final Balance: $" + (START_BALANCE + totalPnl).toFixed(2));

  const byPair = new Map<string, Trade[]>();
  for (const t of trades) {
    if (!byPair.has(t.pair)) byPair.set(t.pair, []);
    byPair.get(t.pair)!.push(t);
  }
  console.log("");
  console.log("  By Pair:");
  for (const [pair, pt] of byPair) {
    const pw = pt.filter(t => t.outcome === "WIN").length;
    const pwr = pt.length > 0 ? (pw / pt.length * 100) : 0;
    const par = pt.length > 0 ? pt.reduce((s, t) => s + t.rMultiple, 0) / pt.length : 0;
    const ppnl = pt.reduce((s, t) => s + t.pnl, 0);
    console.log("    " + pair.padEnd(10) + pt.length + " trades  " + pwr.toFixed(1) + "% WR  " + par.toFixed(2) + "R  $" + ppnl.toFixed(2));
  }

  return { trades, wins, losses, wr, totalPnl, avgR, profitFactor, expectancy };
}

async function main() {
  console.log("=== NET VOLUME MACD — A/B Filter Backtest ===");
  console.log("Pairs: " + PAIRS.join(", "));
  console.log("Period: " + DAYS + " days | Leverage: " + LEVERAGE + "x | Risk: " + (RISK_PCT * 100) + "%");
  console.log("TP: " + TP_R + "R | Start: $" + START_BALANCE);
  console.log("");

  const allA: Trade[] = [];
  const allB: Trade[] = [];

  for (const pair of PAIRS) {
    process.stdout.write("  Fetching " + pair + "...");
    try {
      const candles = await fetchKlines(pair, "15m", 3000);
      console.log(" " + candles.length + " candles");
      if (candles.length < 30) { console.log("    (insufficient data, skipping)"); continue; }
      const tradesA = await runBacktest(pair, candles, false);
      const tradesB = await runBacktest(pair, candles, true);
      allA.push(...tradesA);
      allB.push(...tradesB);
      console.log("    Baseline: " + tradesA.length + " trades | NV-MACD: " + tradesB.length + " trades");
    } catch (e: any) {
      console.log(" ERROR: " + e.message);
    }
    await new Promise(r => setTimeout(r, 300));
  }

  const statsA = printResults(allA, "WITHOUT NV-MACD Filter (Baseline)");
  const statsB = printResults(allB, "WITH NV-MACD Filter");

  console.log("");
  console.log("  == COMPARISON ==");
  console.log("  Baseline: " + statsA.trades.length + " trades, " + statsA.wr.toFixed(1) + "% WR, " + statsA.avgR.toFixed(2) + "R avg, $" + statsA.totalPnl.toFixed(2) + " PnL");
  console.log("  NV-MACD:  " + statsB.trades.length + " trades, " + statsB.wr.toFixed(1) + "% WR, " + statsB.avgR.toFixed(2) + "R avg, $" + statsB.totalPnl.toFixed(2) + " PnL");

  const blocked = allA.filter(a => !allB.some(b => b.pair === a.pair && b.entryTime === a.entryTime));
  const blockedWins = blocked.filter(t => t.outcome === "WIN").length;
  const blockedLosses = blocked.filter(t => t.outcome === "LOSS").length;
  console.log("");
  console.log("  Trades blocked by NV-MACD: " + blocked.length);
  if (blocked.length > 0) {
    console.log("    Were winners: " + blockedWins + " (" + (blockedWins / blocked.length * 100).toFixed(1) + "%)");
    console.log("    Were losers:  " + blockedLosses + " (" + (blockedLosses / blocked.length * 100).toFixed(1) + "%)");
  }

  console.log("");
  console.log("  == VERDICT ==");
  if (statsB.totalPnl > statsA.totalPnl && statsB.wr > statsA.wr) {
    console.log("  YES — NV-MACD filter IMPROVES the strategy (+$" + (statsB.totalPnl - statsA.totalPnl).toFixed(2) + ", +" + (statsB.wr - statsA.wr).toFixed(1) + "% WR)");
  } else if (statsB.totalPnl > statsA.totalPnl) {
    console.log("  MAYBE — improves PnL (+$" + (statsB.totalPnl - statsA.totalPnl).toFixed(2) + ") but may reduce WR");
  } else if (statsB.wr > statsA.wr) {
    console.log("  MAYBE — improves WR (+$" + (statsB.wr - statsA.wr).toFixed(1) + "%) but reduces PnL");
  } else {
    console.log("  NO — NV-MACD filter does NOT improve (-$" + (statsA.totalPnl - statsB.totalPnl).toFixed(2) + ")");
  }
}

main().catch(console.error);
