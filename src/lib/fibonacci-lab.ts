/**
 * FIBONACCI RETRACEMENT PULLBACK (FRP) LAB
 *
 * Enters at key Fibonacci levels (38.2%, 50%, 61.8%) when price
 * shows rejection in the direction of the trend.
 *
 * Timeframe: 15m
 * Fib levels: 38.2%, 50%, 61.8%
 * Swing detection: 20-bar lookback
 * Rejection candle: body/range > 0.3 AND wick/range > 0.5
 * SL: Below/above swing point + 0.2% buffer
 * TP: Ratchet (lock at 2R, trail 1R steps, cap 8R)
 * Risk: 2.5% per trade
 * Leverage: 50x
 * 4H filter: MACD histogram direction
 * Session: all sessions (data collection mode)
 * Volatility: all (no filter for data collection)
 *
 * Usage: bun run src/lib/fibonacci-lab.ts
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
  reason: string;
  mfeR: number;
  maeR: number;
  fibLevel: number;
  volPct: number;
}

// ── Config ──
const RISK_PCT = 0.025;
const LEVERAGE = 50;
const STARTING_CAPITAL = 150;
const TAKER_FEE_PCT = 0.06;
const MAKER_FEE_PCT = 0.02;

// Fibonacci levels
const FIB_LEVELS = [0.382, 0.5, 0.618];

// Swing detection
const SWING_LOOKBACK = 20;

// Rejection candle params
const MIN_BODY_RATIO = 0.3;   // body/range > 0.3
const MIN_WICK_RATIO = 0.5;   // wick/range > 0.5

// Ratchet TP params
const LOCK_START_R = 2;       // Lock at 2R
const LOCK_STEP_R = 1;        // Trail 1R steps
const MAX_TARGET_R = 8;       // Cap at 8R

// SL buffer
const SL_BUFFER_PCT = 0.002;  // 0.2% beyond swing point

// Cooldown
const COOLDOWN_BARS = 4;      // 1 hour between trades

// ── Load cached data ──
function loadKlines(symbol: string): Kline[] {
  const cacheFile = `/tmp/cand-${symbol}-Min15.json`;
  if (!fs.existsSync(cacheFile)) throw new Error(`No cached data for ${symbol}`);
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

function loadKlines4h(symbol: string): Kline[] {
  const cacheFile = `/tmp/cand-${symbol}-Hour4.json`;
  if (!fs.existsSync(cacheFile)) throw new Error(`No cached 4h data for ${symbol}`);
  const cached = JSON.parse(fs.readFileSync(cacheFile, "utf-8"));
  return cached.map((k: any) => ({
    openTime: k.openTime,
    closeTime: k.closeTime || k.openTime + 14400_000,
    open: k.open,
    high: k.high,
    low: k.low,
    close: k.close,
    volume: k.volume,
  }));
}

// ── Calculate EMA ──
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

// ── Calculate MACD ──
function calculateMACD(closes: number[]): { macd: number; signal: number; histogram: number }[] {
  const ema12 = ema(closes, 12);
  const ema26 = ema(closes, 26);
  const macdLine = ema12.map((v, i) => v - ema26[i]);
  const signalLine = ema(macdLine, 9);
  return macdLine.map((m, i) => ({
    macd: m,
    signal: signalLine[i],
    histogram: m - signalLine[i],
  }));
}

// ── Get 4H MACD histogram direction ──
function get4hMacdDirection(klines4h: Kline[], time: number): "bullish" | "bearish" | "neutral" {
  // Find the 4h bar that covers this time
  const bar = klines4h.find(k => k.openTime <= time && k.closeTime > time);
  if (!bar) return "neutral";

  const idx = klines4h.indexOf(bar);
  if (idx < 30) return "neutral";

  const closes = klines4h.slice(0, idx + 1).map(k => k.close);
  const macd = calculateMACD(closes);
  const last = macd[macd.length - 1];

  if (last.histogram > 0) return "bullish";
  if (last.histogram < 0) return "bearish";
  return "neutral";
}

// ── Calculate ATR for volatility ──
function calculateATR(klines: Kline[], period: number = 14): number[] {
  const trs: number[] = [];
  for (let i = 1; i < klines.length; i++) {
    const high = klines[i].high;
    const low = klines[i].low;
    const prevClose = klines[i - 1].close;
    const tr = Math.max(high - low, Math.abs(high - prevClose), Math.abs(low - prevClose));
    trs.push(tr);
  }

  const atr: number[] = [];
  let sum = 0;
  for (let i = 0; i < trs.length; i++) {
    if (i < period - 1) {
      sum += trs[i];
      atr.push(NaN);
    } else if (i === period - 1) {
      sum += trs[i];
      atr.push(sum / period);
    } else {
      atr.push((atr[atr.length - 1] * (period - 1) + trs[i]) / period);
    }
  }
  return [NaN, ...atr]; // Shift to align with klines
}

// ── Detect swing highs/lows ──
function detectSwings(klines: Kline[]): { swingHighs: { idx: number; price: number }[]; swingLows: { idx: number; price: number }[] } {
  const swingHighs: { idx: number; price: number }[] = [];
  const swingLows: { idx: number; price: number }[] = [];

  for (let i = SWING_LOOKBACK; i < klines.length - SWING_LOOKBACK; i++) {
    let isHigh = true;
    let isLow = true;

    for (let j = i - SWING_LOOKBACK; j <= i + SWING_LOOKBACK; j++) {
      if (j === i) continue;
      if (klines[j].high >= klines[i].high) isHigh = false;
      if (klines[j].low <= klines[i].low) isLow = false;
    }

    if (isHigh) swingHighs.push({ idx: i, price: klines[i].high });
    if (isLow) swingLows.push({ idx: i, price: klines[i].low });
  }

  return { swingHighs, swingLows };
}

// ── Check if candle is a rejection candle ──
function isRejectionCandle(bar: Kline, direction: "bullish" | "bearish"): boolean {
  const body = Math.abs(bar.close - bar.open);
  const range = bar.high - bar.low;
  if (range === 0) return false;

  const bodyRatio = body / range;
  if (bodyRatio < MIN_BODY_RATIO) return false;

  if (direction === "bullish") {
    // Bullish rejection: long lower wick, close near high
    const lowerWick = Math.min(bar.open, bar.close) - bar.low;
    const wickRatio = lowerWick / range;
    return wickRatio >= MIN_WICK_RATIO && bar.close > bar.open;
  } else {
    // Bearish rejection: long upper wick, close near low
    const upperWick = bar.high - Math.max(bar.open, bar.close);
    const wickRatio = upperWick / range;
    return wickRatio >= MIN_WICK_RATIO && bar.close < bar.open;
  }
}

// ── Detect Fibonacci signal ──
function detectFibSignal(
  k15: Kline[],
  klines4h: Kline[],
): { type: "LONG" | "SHORT"; entryPrice: number; slPrice: number; fibLevel: number; signalTime: number } | null {
  if (k15.length < SWING_LOOKBACK * 2 + 10) return null;

  const { swingHighs, swingLows } = detectSwings(k15);
  const atr = calculateATR(k15);

  // Check the latest bar
  const i = k15.length - 1;
  const bar = k15[i];

  // Get ATR for volatility filter (record but don't filter for data collection)
  const currentAtr = atr[i];
  const volPct = currentAtr ? currentAtr / bar.close : 0;

  // Get 4H MACD direction
  const macdDir = get4hMacdDirection(klines4h, bar.closeTime);

  // ── LONG: look for bullish rejection at fib support ──
  if (macdDir === "bullish") {
    // Find recent swing low → swing high move
    const recentLows = swingLows.filter(s => s.idx < i - SWING_LOOKBACK && s.idx >= i - 100);
    const recentHighs = swingHighs.filter(s => s.idx < i - SWING_LOOKBACK && s.idx >= i - 100);

    if (recentLows.length > 0 && recentHighs.length > 0) {
      const swingLow = recentLows[recentLows.length - 1];
      const swingHigh = recentHighs.find(h => h.idx > swingLow.idx) || recentHighs[recentHighs.length - 1];

      if (swingHigh.idx > swingLow.idx) {
        const range = swingHigh.price - swingLow.price;

        // Check each fib level
        for (const fib of FIB_LEVELS) {
          const fibPrice = swingHigh.price - range * fib;

          // Price must be near the fib level (within 0.3%)
          const distPct = Math.abs(bar.low - fibPrice) / fibPrice;
          if (distPct < 0.003) {
            // Check for bullish rejection candle
            if (isRejectionCandle(bar, "bullish") && bar.close > fibPrice) {
              const entryPrice = bar.close;
              const slPrice = swingLow.price * (1 - SL_BUFFER_PCT);
              const stopDist = entryPrice - slPrice;
              const rp = stopDist / entryPrice;

              if (rp > 0.001 && rp < 0.03) {
                return { type: "LONG", entryPrice, slPrice, fibLevel: fib, signalTime: bar.closeTime };
              }
            }
          }
        }
      }
    }
  }

  // ── SHORT: look for bearish rejection at fib resistance ──
  if (macdDir === "bearish") {
    const recentLows = swingLows.filter(s => s.idx < i - SWING_LOOKBACK && s.idx >= i - 100);
    const recentHighs = swingHighs.filter(s => s.idx < i - SWING_LOOKBACK && s.idx >= i - 100);

    if (recentLows.length > 0 && recentHighs.length > 0) {
      const swingHigh = recentHighs[recentHighs.length - 1];
      const swingLow = recentLows.find(l => l.idx > swingHigh.idx) || recentLows[recentLows.length - 1];

      if (swingLow.idx > swingHigh.idx) {
        const range = swingLow.price - swingHigh.price;

        // Check each fib level
        for (const fib of FIB_LEVELS) {
          const fibPrice = swingHigh.price + range * fib;

          // Price must be near the fib level (within 0.3%)
          const distPct = Math.abs(bar.high - fibPrice) / fibPrice;
          if (distPct < 0.003) {
            // Check for bearish rejection candle
            if (isRejectionCandle(bar, "bearish") && bar.close < fibPrice) {
              const entryPrice = bar.close;
              const slPrice = swingHigh.price * (1 + SL_BUFFER_PCT);
              const stopDist = slPrice - entryPrice;
              const rp = stopDist / entryPrice;

              if (rp > 0.001 && rp < 0.03) {
                return { type: "SHORT", entryPrice, slPrice, fibLevel: fib, signalTime: bar.closeTime };
              }
            }
          }
        }
      }
    }
  }

  return null;
}

// ── Run backtest ──
function runBacktest(klines: Kline[], klines4h: Kline[], coin: string): Trade[] {
  const trades: Trade[] = [];
  let balance = STARTING_CAPITAL;
  let inPosition = false;
  let currentTrade: Partial<Trade> = {};
  let lastTradeBar = -COOLDOWN_BARS;
  let peakR = 0;
  let lockPrice = 0;

  for (let i = SWING_LOOKBACK * 2 + 10; i < klines.length; i++) {
    const bar = klines[i];

    // Check exit for open position
    if (inPosition && currentTrade.entryPrice) {
      const riskDist = Math.abs(currentTrade.entryPrice! - currentTrade.slPrice!);
      const isLong = currentTrade.type === "LONG";

      // Calculate current R
      const currentR = isLong
        ? (bar.high - currentTrade.entryPrice!) / riskDist
        : (currentTrade.entryPrice! - bar.low) / riskDist;

      // Update peak R
      if (currentR > peakR) peakR = currentR;

      // Ratchet logic: lock at LOCK_START_R, trail by LOCK_STEP_R
      if (peakR >= LOCK_START_R) {
        const lockR = LOCK_START_R + Math.floor((peakR - LOCK_START_R) / LOCK_STEP_R) * LOCK_STEP_R;
        const newLockPrice = isLong
          ? currentTrade.entryPrice! + lockR * riskDist
          : currentTrade.entryPrice! - lockR * riskDist;

        if (newLockPrice > lockPrice) lockPrice = newLockPrice;
      }

      // Check exit conditions
      let exitPrice = 0;
      let exitReason = "";

      // Check SL
      if (isLong && bar.low <= currentTrade.slPrice!) {
        exitPrice = currentTrade.slPrice!;
        exitReason = "Stop Loss";
      } else if (!isLong && bar.high >= currentTrade.slPrice!) {
        exitPrice = currentTrade.slPrice!;
        exitReason = "Stop Loss";
      }
      // Check lock price (ratchet exit)
      else if (lockPrice > 0) {
        if (isLong && bar.low <= lockPrice) {
          exitPrice = lockPrice;
          exitReason = "Ratchet Lock";
        } else if (!isLong && bar.high >= lockPrice) {
          exitPrice = lockPrice;
          exitReason = "Ratchet Lock";
        }
      }

      // Calculate MFE/MAE
      const fav = isLong
        ? (bar.high - currentTrade.entryPrice!) / riskDist
        : (currentTrade.entryPrice! - bar.low) / riskDist;
      const adv = isLong
        ? (currentTrade.entryPrice! - bar.low) / riskDist
        : (bar.high - currentTrade.entryPrice!) / riskDist;
      const mfeR = Math.max(currentTrade.mfeR || 0, fav);
      const maeR = Math.max(currentTrade.maeR || 0, adv);

      if (exitReason) {
        // Calculate PnL
        const riskUsd = balance * RISK_PCT;
        const rMultiple = (exitPrice - currentTrade.entryPrice!) / (isLong ? 1 : -1) / riskDist;
        const pnlUsd = riskUsd * rMultiple;
        balance += pnlUsd;

        trades.push({
          coin,
          type: currentTrade.type!,
          entryPrice: currentTrade.entryPrice!,
          slPrice: currentTrade.slPrice!,
          tpPrice: currentTrade.tpPrice!,
          entryTime: currentTrade.entryTime!,
          exitTime: bar.closeTime,
          exitPrice,
          pnlUsd,
          reason: exitReason,
          mfeR,
          maeR,
          fibLevel: currentTrade.fibLevel || 0,
          volPct: currentTrade.volPct || 0,
        });

        inPosition = false;
        lastTradeBar = i;
        continue;
      }

      // Update MFE/MAE
      currentTrade.mfeR = mfeR;
      currentTrade.maeR = maeR;
      continue;
    }

    // Look for new entry (with cooldown)
    if (!inPosition && (i - lastTradeBar) >= COOLDOWN_BARS) {
      const window = klines.slice(Math.max(0, i - 299), i + 1);
      const sig = detectFibSignal(window, klines4h);
      if (sig) {
        const riskDist = Math.abs(sig.entryPrice - sig.slPrice);
        const tpPrice = sig.type === "LONG"
          ? sig.entryPrice + MAX_TARGET_R * riskDist
          : sig.entryPrice - MAX_TARGET_R * riskDist;

        inPosition = true;
        peakR = 0;
        lockPrice = 0;
        currentTrade = {
          type: sig.type,
          entryPrice: sig.entryPrice,
          slPrice: sig.slPrice,
          tpPrice,
          entryTime: sig.signalTime,
          mfeR: 0,
          maeR: 0,
          fibLevel: sig.fibLevel,
          volPct: 0,
        };
      }
    }
  }

  // Force close at end
  if (inPosition && currentTrade.entryPrice) {
    const lastBar = klines[klines.length - 1];
    const riskDist = Math.abs(currentTrade.entryPrice! - currentTrade.slPrice!);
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
      tpPrice: currentTrade.tpPrice!,
      entryTime: currentTrade.entryTime!,
      exitTime: lastBar.closeTime,
      exitPrice: lastBar.close,
      pnlUsd,
      reason: "Force Close",
      mfeR: currentTrade.mfeR || 0,
      maeR: currentTrade.maeR || 0,
      fibLevel: currentTrade.fibLevel || 0,
      volPct: currentTrade.volPct || 0,
    });
  }

  return trades;
}

// ── Main ──
async function main() {
  const pairs = ["SOL", "ADA", "AVAX", "NEAR", "INJ", "FARTCOIN", "ARB"];
  console.log("═══ FIBONACCI RETRACEMENT PULLBACK LAB ═══");
  console.log(`Strategy: Fib level rejection + 4H MACD filter + Ratchet TP`);
  console.log(`Pairs: ${pairs.length} | Capital: $${STARTING_CAPITAL} | Risk: ${RISK_PCT * 100}%`);
  console.log(`Fib levels: ${FIB_LEVELS.join(", ")} | Swing LB: ${SWING_LOOKBACK}`);
  console.log(`Rejection: body>${MIN_BODY_RATIO} wick>${MIN_WICK_RATIO} | SL buffer: ${SL_BUFFER_PCT * 100}%`);
  console.log(`Ratchet: lock@${LOCK_START_R}R trail ${LOCK_STEP_R}R cap ${MAX_TARGET_R}R`);
  console.log(`4H MACD filter: ON | Session: ALL | Volatility: ALL (data collection)`);
  console.log("");

  const allTrades: Trade[] = [];
  let totalPnl = 0;
  let totalWins = 0;
  let totalLosses = 0;

  for (const pair of pairs) {
    try {
      process.stdout.write(`Loading ${pair}...`);
      const klines = loadKlines(pair);
      const klines4h = loadKlines4h(pair);
      const recentKlines = klines.slice(-3000);
      const recentKlines4h = klines4h.slice(-500);
      console.log(` ${recentKlines.length} bars (15m), ${recentKlines4h.length} bars (4h)`);

      const trades = runBacktest(recentKlines, recentKlines4h, pair);
      allTrades.push(...trades);

      const wins = trades.filter(t => t.pnlUsd > 0).length;
      const losses = trades.filter(t => t.pnlUsd < 0).length;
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
    console.log(`  ${coin.padEnd(10)}: ${trades.length} trades, ${wins}/${trades.length - wins} W/L, PnL: $${pnl.toFixed(2)}`);
  }

  // Session breakdown
  console.log("\n═══ SESSION BREAKDOWN ═══");
  const sessions: Record<string, { wins: number; losses: number; pnl: number }> = {};
  for (const t of allTrades) {
    const hour = new Date(t.entryTime).getUTCHours();
    let session = "late";
    if (hour >= 0 && hour < 8) session = "asia";
    else if (hour >= 8 && hour < 15) session = "london";
    else if (hour >= 15 && hour < 21) session = "ny";
    if (!sessions[session]) sessions[session] = { wins: 0, losses: 0, pnl: 0 };
    if (t.pnlUsd > 0) sessions[session].wins++;
    else sessions[session].losses++;
    sessions[session].pnl += t.pnlUsd;
  }
  for (const [s, v] of Object.entries(sessions)) {
    const total = v.wins + v.losses;
    const wr = total > 0 ? (v.wins / total * 100).toFixed(0) : "0";
    console.log(`  ${s.padEnd(8)}: ${v.wins}W/${v.losses}L (${wr}%) PnL: $${v.pnl.toFixed(2)}`);
  }

  // Direction breakdown
  console.log("\n═══ DIRECTION BREAKDOWN ═══");
  const directions: Record<string, { wins: number; losses: number; pnl: number }> = {};
  for (const t of allTrades) {
    if (!directions[t.type]) directions[t.type] = { wins: 0, losses: 0, pnl: 0 };
    if (t.pnlUsd > 0) directions[t.type].wins++;
    else directions[t.type].losses++;
    directions[t.type].pnl += t.pnlUsd;
  }
  for (const [d, v] of Object.entries(directions)) {
    const total = v.wins + v.losses;
    const wr = total > 0 ? (v.wins / total * 100).toFixed(0) : "0";
    console.log(`  ${d.padEnd(6)}: ${v.wins}W/${v.losses}L (${wr}%) PnL: $${v.pnl.toFixed(2)}`);
  }

  // Fib level breakdown
  console.log("\n═══ FIB LEVEL BREAKDOWN ═══");
  const fibs: Record<string, { wins: number; losses: number; pnl: number }> = {};
  for (const t of allTrades) {
    const key = `${(t.fibLevel * 100).toFixed(1)}%`;
    if (!fibs[key]) fibs[key] = { wins: 0, losses: 0, pnl: 0 };
    if (t.pnlUsd > 0) fibs[key].wins++;
    else fibs[key].losses++;
    fibs[key].pnl += t.pnlUsd;
  }
  for (const [f, v] of Object.entries(fibs)) {
    const total = v.wins + v.losses;
    const wr = total > 0 ? (v.wins / total * 100).toFixed(0) : "0";
    console.log(`  Fib ${f.padEnd(5)}: ${v.wins}W/${v.losses}L (${wr}%) PnL: $${v.pnl.toFixed(2)}`);
  }

  // Volatility breakdown
  console.log("\n═══ VOLATILITY BREAKDOWN ═══");
  const volBuckets: Record<string, { wins: number; losses: number; pnl: number }> = {};
  for (const t of allTrades) {
    let bucket = "unknown";
    if (t.volPct < 0.004) bucket = "low<0.4%";
    else if (t.volPct < 0.008) bucket = "mid0.4-0.8%";
    else bucket = "high>0.8%";
    if (!volBuckets[bucket]) volBuckets[bucket] = { wins: 0, losses: 0, pnl: 0 };
    if (t.pnlUsd > 0) volBuckets[bucket].wins++;
    else volBuckets[bucket].losses++;
    volBuckets[bucket].pnl += t.pnlUsd;
  }
  for (const [v, data] of Object.entries(volBuckets)) {
    const total = data.wins + data.losses;
    const wr = total > 0 ? (data.wins / total * 100).toFixed(0) : "0";
    console.log(`  ${v.padEnd(12)}: ${data.wins}W/${data.losses}L (${wr}%) PnL: $${data.pnl.toFixed(2)}`);
  }

  // Save trades
  fs.writeFileSync("/tmp/fibonacci-trades.json", JSON.stringify(allTrades, null, 2));
  console.log("\nTrades saved to /tmp/fibonacci-trades.json");
}

main().catch(console.error);
