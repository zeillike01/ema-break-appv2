/**
 * VWAP PULLBACK TREND CONTINUATION LAB
 *
 * Strategy:
 *   LONG: Price > EMA50, EMA20 > EMA50, pullback toward VWAP/EMA20,
 *         volume decreasing, bullish close back above VWAP/EMA20.
 *   SHORT: Reverse of above.
 *   SL: Below/above pullback swing low/high.
 *   TP: Fixed 2R.
 *   4H MACD filter: histogram direction (same as other books).
 *   Risk: 2.5% per trade | Leverage: 50x | Cooldown: 3h per pair.
 *
 * Usage: bun run src/lib/vwap-pullback-lab.ts
 */

import * as fs from "fs";

// ── Types ──
interface Kline {
  openTime: number;
  closeTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

interface Trade {
  coin: string;
  type: "LONG" | "SHORT";
  entryPrice: number;
  slPrice: number;
  tpPrice: number;
  entryTime: number;
  exitTime: number;
  exitPrice: number;
  pnlUsd: number;
  pnlPct: number;
  rMultiple: number;
  reason: string;
  ema20: number;
  ema50: number;
  vwap: number;
  pullbackDepth: number;   // how close pullback got to VWAP (% distance)
  volumeRatio: number;     // bar volume / prev bar volume (< 1 = decreasing)
}

// ── Config ──
const RISK_PCT = 0.025;
const LEVERAGE = 50;
const STARTING_CAPITAL = 150;
const TAKER_FEE_PCT = 0.06;
const MAKER_FEE_PCT = 0.02;
const TP_R_MULTIPLE = 2;
const COOLDOWN_BARS = 12;    // 3 hours cooldown
const VWAP_TOUCH_PCT = 0.003; // price must come within 0.3% of VWAP or EMA20

// ── Load cached 15m data ──
function loadKlines15m(symbol: string): Kline[] {
  const cacheFile = `/tmp/cand-${symbol}-Min15.json`;
  if (!fs.existsSync(cacheFile)) throw new Error(`No cached 15m data for ${symbol}`);
  const cached = JSON.parse(fs.readFileSync(cacheFile, "utf-8"));
  return cached.map((k: any) => ({
    openTime: k.openTime,
    closeTime: k.closeTime || k.openTime + 900_000,
    open: k.open,
    high: k.high,
    low: k.low,
    close: k.close,
    volume: k.volume,
  }));
}

// ── EMA helper ──
function ema(data: number[], period: number): number[] {
  const result: number[] = [];
  const k = 2 / (period + 1);
  let prev = data[0];
  for (let i = 0; i < data.length; i++) {
    if (i === 0) {
      result.push(data[0]);
    } else {
      prev = data[i] * k + prev * (1 - k);
      result.push(prev);
    }
  }
  return result;
}

// ── Rolling daily VWAP ──
// Reset at each day boundary (UTC 00:00)
function computeVwap(klines: Kline[]): number[] {
  const vwap: number[] = [];
  let cumPV = 0;
  let cumVol = 0;
  let lastDay = -1;

  for (let i = 0; i < klines.length; i++) {
    const bar = klines[i];
    const day = new Date(bar.openTime).getUTCDate();
    if (day !== lastDay) {
      // New day — reset
      cumPV = 0;
      cumVol = 0;
      lastDay = day;
    }
    const tp = (bar.high + bar.low + bar.close) / 3;
    cumPV += tp * bar.volume;
    cumVol += bar.volume;
    vwap.push(cumVol > 0 ? cumPV / cumVol : bar.close);
  }
  return vwap;
}

// ── MACD histogram from 15m (approximates 4H) ──
function emaArray(data: number[], period: number): number[] {
  const result: number[] = [];
  const k = 2 / (period + 1);
  let prev = data[0];
  for (let i = 0; i < data.length; i++) {
    if (i === 0) result.push(data[0]);
    else {
      prev = data[i] * k + prev * (1 - k);
      result.push(prev);
    }
  }
  return result;
}

function computeMacdHistogram(closes15m: number[], idx: number): number {
  if (idx < 120) return 0;
  const window = closes15m.slice(Math.max(0, idx - 480), idx + 1);
  const e12 = emaArray(window, 12);
  const e26 = emaArray(window, 26);
  const macdLine = e12.map((v, i) => v - e26[i]);
  const signalLine = emaArray(macdLine, 9);
  return macdLine[macdLine.length - 1] - signalLine[signalLine.length - 1];
}

// ── Detect VWAP pullback signal ──
function detectSignal(
  klines: Kline[],
  idx: number,
  ema20Arr: number[],
  ema50Arr: number[],
  vwapArr: number[],
  macdHist: number,
): { type: "LONG" | "SHORT"; entryPrice: number; slPrice: number; pullbackDepth: number; volumeRatio: number; ema20: number; ema50: number; vwap: number } | null {
  if (idx < 2) return null;

  const bar = klines[idx];
  const prevBar = klines[idx - 1];
  const e20 = ema20Arr[idx];
  const e50 = ema50Arr[idx];
  const vwap = vwapArr[idx];

  if (!e20 || !e50 || !vwap || e50 === 0) return null;

  // Volume must be decreasing (pullback = decreasing conviction)
  if (bar.volume <= 0 || prevBar.volume <= 0) return null;
  const volumeRatio = bar.volume / prevBar.volume;
  if (volumeRatio >= 1) return null; // Volume not decreasing

  // The "value area" is the average of VWAP and EMA20
  const valueArea = (vwap + e20) / 2;

  // ── LONG ──
  const trendUp = bar.close > e50 && e20 > e50;
  if (trendUp && macdHist > 0) {
    // Check if the pullback reached the value area
    // Look back up to 10 bars to find the pullback low
    let pullbackLow = bar.close;
    for (let j = Math.max(0, idx - 10); j <= idx; j++) {
      pullbackLow = Math.min(pullbackLow, klines[j].low);
    }

    // Pullback must have come within 0.3% of value area
    const pullbackDepth = Math.abs(pullbackLow - valueArea) / valueArea;
    if (pullbackDepth > VWAP_TOUCH_PCT * 3) return null; // Too far from value area

    // Current bar must close back above value area (reversal candle)
    if (bar.close < valueArea) return null;

    // Must be a bullish close (close > open)
    if (bar.close <= bar.open) return null;

    // SL below pullback low
    const slPrice = pullbackLow * 0.998; // 0.2% buffer below

    return {
      type: "LONG",
      entryPrice: bar.close,
      slPrice,
      pullbackDepth: pullbackDepth * 100,
      volumeRatio,
      ema20: e20,
      ema50: e50,
      vwap,
    };
  }

  // ── SHORT ──
  const trendDown = bar.close < e50 && e20 < e50;
  if (trendDown && macdHist < 0) {
    // Look back up to 10 bars for pullback HIGH
    let pullbackHigh = bar.close;
    for (let j = Math.max(0, idx - 10); j <= idx; j++) {
      pullbackHigh = Math.max(pullbackHigh, klines[j].high);
    }

    // Pullback must have come within 0.3% of value area
    const pullbackDepth = Math.abs(pullbackHigh - valueArea) / valueArea;
    if (pullbackDepth > VWAP_TOUCH_PCT * 3) return null;

    // Current bar must close back below value area
    if (bar.close > valueArea) return null;

    // Must be a bearish close (close < open)
    if (bar.close >= bar.open) return null;

    // SL above pullback high
    const slPrice = pullbackHigh * 1.002;

    return {
      type: "SHORT",
      entryPrice: bar.close,
      slPrice,
      pullbackDepth: pullbackDepth * 100,
      volumeRatio,
      ema20: e20,
      ema50: e50,
      vwap,
    };
  }

  return null;
}

// ── Run backtest for a single pair ──
function runBacktest(klines: Kline[], coin: string): Trade[] {
  const trades: Trade[] = [];
  let balance = STARTING_CAPITAL;
  let inPosition = false;
  let currentTrade: Partial<Trade> = {};
  let lastTradeBar = -COOLDOWN_BARS;

  const closes = klines.map(k => k.close);
  const ema20Arr = ema(closes, 20);
  const ema50Arr = ema(closes, 50);
  const vwapArr = computeVwap(klines);

  for (let i = 60; i < klines.length; i++) {
    const bar = klines[i];

    // ── Check exit for open position ──
    if (inPosition && currentTrade.entryPrice) {
      const riskDist = Math.abs(currentTrade.entryPrice! - currentTrade.slPrice!);
      if (riskDist === 0) { inPosition = false; continue; }

      const isLong = currentTrade.type === "LONG";
      const tpPrice = isLong
        ? currentTrade.entryPrice! + TP_R_MULTIPLE * riskDist
        : currentTrade.entryPrice! - TP_R_MULTIPLE * riskDist;

      let exitPrice = 0;
      let exitReason = "";

      // SL first
      if (isLong && bar.low <= currentTrade.slPrice!) {
        exitPrice = currentTrade.slPrice!;
        exitReason = "Stop Loss";
      } else if (!isLong && bar.high >= currentTrade.slPrice!) {
        exitPrice = currentTrade.slPrice!;
        exitReason = "Stop Loss";
      }
      // TP
      else if (isLong && bar.high >= tpPrice) {
        exitPrice = tpPrice;
        exitReason = "Take Profit";
      } else if (!isLong && bar.low <= tpPrice) {
        exitPrice = tpPrice;
        exitReason = "Take Profit";
      }

      if (exitReason) {
        const riskUsd = balance * RISK_PCT;
        const rMultiple = (exitPrice - currentTrade.entryPrice!) / (isLong ? 1 : -1) / riskDist;
        const pnlUsd = riskUsd * rMultiple;

        balance += pnlUsd;

        trades.push({
          coin,
          type: currentTrade.type!,
          entryPrice: currentTrade.entryPrice!,
          slPrice: currentTrade.slPrice!,
          tpPrice,
          entryTime: currentTrade.entryTime!,
          exitTime: bar.closeTime,
          exitPrice,
          pnlUsd,
          pnlPct: 0,
          rMultiple,
          reason: exitReason,
          ema20: currentTrade.ema20 || 0,
          ema50: currentTrade.ema50 || 0,
          vwap: currentTrade.vwap || 0,
          pullbackDepth: currentTrade.pullbackDepth || 0,
          volumeRatio: currentTrade.volumeRatio || 0,
        });

        inPosition = false;
        lastTradeBar = i;
        continue;
      }
      continue;
    }

    // ── Look for new entry ──
    if (!inPosition && (i - lastTradeBar) >= COOLDOWN_BARS) {
      const macdHist = computeMacdHistogram(closes, i);
      const sig = detectSignal(klines, i, ema20Arr, ema50Arr, vwapArr, macdHist);
      if (sig) {
        inPosition = true;
        currentTrade = {
          type: sig.type,
          entryPrice: sig.entryPrice,
          slPrice: sig.slPrice,
          entryTime: bar.closeTime,
          ema20: sig.ema20,
          ema50: sig.ema50,
          vwap: sig.vwap,
          pullbackDepth: sig.pullbackDepth,
          volumeRatio: sig.volumeRatio,
        };
      }
    }
  }

  // Force close at end
  if (inPosition && currentTrade.entryPrice) {
    const lastBar = klines[klines.length - 1];
    const riskDist = Math.abs(currentTrade.entryPrice! - currentTrade.slPrice!);
    if (riskDist > 0) {
      const isLong = currentTrade.type === "LONG";
      const fav = isLong
        ? (lastBar.close - currentTrade.entryPrice!) / riskDist
        : (currentTrade.entryPrice! - lastBar.close) / riskDist;
      const riskUsd = balance * RISK_PCT;
      const pnlUsd = riskUsd * fav;
      balance += pnlUsd;
      trades.push({
        coin,
        type: currentTrade.type!,
        entryPrice: currentTrade.entryPrice!,
        slPrice: currentTrade.slPrice!,
        tpPrice: 0,
        entryTime: currentTrade.entryTime!,
        exitTime: lastBar.closeTime,
        exitPrice: lastBar.close,
        pnlUsd,
        pnlPct: 0,
        rMultiple: fav,
        reason: "Force Close",
        ema20: currentTrade.ema20 || 0,
        ema50: currentTrade.ema50 || 0,
        vwap: currentTrade.vwap || 0,
        pullbackDepth: currentTrade.pullbackDepth || 0,
        volumeRatio: currentTrade.volumeRatio || 0,
      });
    }
  }

  return trades;
}

// ── Main ──
async function main() {
  const pairs = ["SOL", "ADA", "NEAR", "INJ", "FARTCOIN", "ARB", "OP", "PEPE"];
  console.log("═══ VWAP PULLBACK TREND CONTINUATION LAB ═══");
  console.log(`Strategy: EMA20>EMA50 trend + VWAP pullback + volume dry-up + reversal candle`);
  console.log(`Pairs: ${pairs.length} | Capital: $${STARTING_CAPITAL} | Risk: ${RISK_PCT * 100}%`);
  console.log(`TP: ${TP_R_MULTIPLE}R fixed | SL: pullback swing + 0.2% buffer`);
  console.log(`4H MACD filter: ON | Leverage: ${LEVERAGE}x | Cooldown: ${COOLDOWN_BARS * 15}min`);
  console.log(`VWAP touch zone: ${VWAP_TOUCH_PCT * 100}% (x3 = ${VWAP_TOUCH_PCT * 300}%)`);
  console.log("");

  const allTrades: Trade[] = [];
  let totalPnl = 0;
  let totalWins = 0;
  let totalLosses = 0;

  for (const pair of pairs) {
    try {
      process.stdout.write(`Loading ${pair}...`);
      const klines = loadKlines15m(pair);
      const recentKlines = klines.slice(-3000); // ~31 days
      console.log(` ${recentKlines.length} bars`);

      const trades = runBacktest(recentKlines, pair);
      allTrades.push(...trades);

      const wins = trades.filter(t => t.pnlUsd > 0).length;
      const losses = trades.filter(t => t.pnlUsd <= 0).length;
      const pnl = trades.reduce((sum, t) => sum + t.pnlUsd, 0);
      totalPnl += pnl;
      totalWins += wins;
      totalLosses += losses;

      console.log(`  ${pair}: ${trades.length} trades, ${wins}W/${losses}L, PnL: $${pnl.toFixed(2)}`);
    } catch (e: any) {
      console.log(`  ${pair}: ERROR - ${e.message}`);
    }
  }

  // Summary
  console.log("\n═══ RESULTS ═══");
  console.log(`Total trades: ${allTrades.length}`);
  console.log(`Wins: ${totalWins} | Losses: ${totalLosses}`);
  console.log(`Win Rate: ${allTrades.length > 0 ? (totalWins / allTrades.length * 100).toFixed(1) : 0}%`);
  console.log(`Total PnL: $${totalPnl.toFixed(2)}`);
  console.log(`Final Capital: $${(STARTING_CAPITAL + totalPnl).toFixed(2)}`);

  if (allTrades.length > 0) {
    const avgR = allTrades.reduce((s, t) => s + t.rMultiple, 0) / allTrades.length;
    const avgWinR = allTrades.filter(t => t.rMultiple > 0).reduce((s, t) => s + t.rMultiple, 0) / (totalWins || 1);
    const avgLossR = allTrades.filter(t => t.rMultiple <= 0).reduce((s, t) => s + Math.abs(t.rMultiple), 0) / (totalLosses || 1);
    console.log(`Avg R: ${avgR.toFixed(2)} | Avg Win R: ${avgWinR.toFixed(2)} | Avg Loss R: ${avgLossR.toFixed(2)}`);

    // Max drawdown
    let peak = STARTING_CAPITAL;
    let maxDD = 0;
    let equity = STARTING_CAPITAL;
    for (const t of allTrades) {
      equity += t.pnlUsd;
      peak = Math.max(peak, equity);
      const dd = (peak - equity) / peak;
      maxDD = Math.max(maxDD, dd);
    }
    console.log(`Max Drawdown: ${(maxDD * 100).toFixed(1)}%`);
  }

  // Per-coin breakdown
  console.log("\n═══ PER COIN ═══");
  const byCoin = new Map<string, Trade[]>();
  for (const t of allTrades) {
    if (!byCoin.has(t.coin)) byCoin.set(t.coin, []);
    byCoin.get(t.coin)!.push(t);
  }
  for (const [coin, trades] of Array.from(byCoin.entries()).sort((a, b) => {
    const pnlA = a[1].reduce((s, t) => s + t.pnlUsd, 0);
    const pnlB = b[1].reduce((s, t) => s + t.pnlUsd, 0);
    return pnlB - pnlA;
  })) {
    const wins = trades.filter(t => t.pnlUsd > 0).length;
    const pnl = trades.reduce((sum, t) => sum + t.pnlUsd, 0);
    const avgR = trades.reduce((s, t) => s + t.rMultiple, 0) / trades.length;
    console.log(`  ${coin.padEnd(10)}: ${trades.length} trades, ${wins}/${trades.length - wins} W/L, PnL: $${pnl.toFixed(2)}, Avg R: ${avgR.toFixed(2)}`);
  }

  // Direction breakdown
  console.log("\n═══ DIRECTION BREAKDOWN ═══");
  const dirs: Record<string, { w: number; l: number; pnl: number; r: number[] }> = {};
  for (const t of allTrades) {
    if (!dirs[t.type]) dirs[t.type] = { w: 0, l: 0, pnl: 0, r: [] };
    if (t.pnlUsd > 0) dirs[t.type].w++;
    else dirs[t.type].l++;
    dirs[t.type].pnl += t.pnlUsd;
    dirs[t.type].r.push(t.rMultiple);
  }
  for (const [d, v] of Object.entries(dirs)) {
    const total = v.w + v.l;
    const wr = total > 0 ? (v.w / total * 100).toFixed(0) : "0";
    const avgR = v.r.reduce((s, x) => s + x, 0) / v.r.length;
    console.log(`  ${d.padEnd(6)}: ${v.w}W/${v.l}L (${wr}%) PnL: $${v.pnl.toFixed(2)}, Avg R: ${avgR.toFixed(2)}`);
  }

  // Exit reason breakdown
  console.log("\n═══ EXIT REASONS ═══");
  const reasons: Record<string, { count: number; pnl: number }> = {};
  for (const t of allTrades) {
    if (!reasons[t.reason]) reasons[t.reason] = { count: 0, pnl: 0 };
    reasons[t.reason].count++;
    reasons[t.reason].pnl += t.pnlUsd;
  }
  for (const [r, v] of Object.entries(reasons)) {
    console.log(`  ${r.padEnd(16)}: ${v.count} trades, PnL: $${v.pnl.toFixed(2)}`);
  }

  // Pullback depth analysis
  console.log("\n═══ PULLBACK DEPTH ANALYSIS ═══");
  const depthBuckets: Record<string, { wins: number; losses: number; pnl: number }> = {};
  for (const t of allTrades) {
    let bucket: string;
    if (t.pullbackDepth < 0.05) bucket = "shallow<0.05%";
    else if (t.pullbackDepth < 0.15) bucket = "mid0.05-0.15%";
    else bucket = "deep>0.15%";
    if (!depthBuckets[bucket]) depthBuckets[bucket] = { wins: 0, losses: 0, pnl: 0 };
    if (t.pnlUsd > 0) depthBuckets[bucket].wins++;
    else depthBuckets[bucket].losses++;
    depthBuckets[bucket].pnl += t.pnlUsd;
  }
  for (const [v, data] of Object.entries(depthBuckets)) {
    const total = data.wins + data.losses;
    const wr = total > 0 ? (data.wins / total * 100).toFixed(0) : "0";
    console.log(`  ${v.padEnd(18)}: ${data.wins}W/${data.losses}L (${wr}%) PnL: $${data.pnl.toFixed(2)}`);
  }

  // Volume ratio analysis
  console.log("\n═══ VOLUME DRY-UP ANALYSIS ═══");
  const volBuckets: Record<string, { wins: number; losses: number; pnl: number }> = {};
  for (const t of allTrades) {
    let bucket: string;
    if (t.volumeRatio < 0.5) bucket = "strong-dry<0.5x";
    else if (t.volumeRatio < 0.8) bucket = "moderate0.5-0.8x";
    else bucket = "mild0.8-1.0x";
    if (!volBuckets[bucket]) volBuckets[bucket] = { wins: 0, losses: 0, pnl: 0 };
    if (t.pnlUsd > 0) volBuckets[bucket].wins++;
    else volBuckets[bucket].losses++;
    volBuckets[bucket].pnl += t.pnlUsd;
  }
  for (const [v, data] of Object.entries(volBuckets)) {
    const total = data.wins + data.losses;
    const wr = total > 0 ? (data.wins / total * 100).toFixed(0) : "0";
    console.log(`  ${v.padEnd(18)}: ${data.wins}W/${data.losses}L (${wr}%) PnL: $${data.pnl.toFixed(2)}`);
  }

  fs.writeFileSync("/tmp/vwap-pullback-trades.json", JSON.stringify(allTrades, null, 2));
  console.log("\nTrades saved to /tmp/vwap-pullback-trades.json");
}

main().catch(console.error);
