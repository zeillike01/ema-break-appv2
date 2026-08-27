/**
 * VWAP PULLBACK TREND CONTINUATION v2 LAB
 *
 * Enhanced version based on user feedback:
 *   - 1H EMA 200 as HTF filter (replaces 4H MACD)
 *   - Triple EMA alignment: EMA 9 > EMA 20 > EMA 50 (longs)
 *   - Price > VWAP for longs (additional filter)
 *   - Pullback toward EMA 20 / VWAP zone
 *   - Volume INCREASES on reversal candle (momentum confirmation)
 *   - EMA 9 stays above EMA 20 throughout (no crossover)
 *   - SL below pullback swing low
 *   - TP: Fixed 2R
 *   - Risk: 2.5% | Leverage: 50x | Cooldown: 3h
 *
 * Usage: bun run src/lib/vwap-pullback-v2-lab.ts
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
  entryTime: number;
  exitTime: number;
  exitPrice: number;
  pnlUsd: number;
  rMultiple: number;
  reason: string;
  ema9: number;
  ema20: number;
  ema50: number;
  vwap: number;
  htfEma200: number;
  volIncrease: number;     // entry volume / prev bar volume
}

// ── Config ──
const RISK_PCT = 0.025;
const LEVERAGE = 50;
const STARTING_CAPITAL = 150;
const TAKER_FEE_PCT = 0.06;
const MAKER_FEE_PCT = 0.02;
const TP_R_MULTIPLE = 2;
const COOLDOWN_BARS = 12;     // 3 hours cooldown
const VWAP_TOUCH_ZONE_PCT = 0.004; // 0.4% zone around EMA20/VWAP
const PULLBACK_LOOKBACK = 10;  // look back N bars for pullback

// ── Load cached data ──
function loadKlines(symbol: string, tf: string): Kline[] {
  const suffix = tf === "Min15" ? "Min15" : tf === "Min60" ? "Min60" : tf;
  const cacheFile = `/tmp/cand-${symbol}-${suffix}.json`;
  if (!fs.existsSync(cacheFile)) throw new Error(`No cached ${tf} data for ${symbol}`);
  const cached = JSON.parse(fs.readFileSync(cacheFile, "utf-8"));
  return cached.map((k: any) => ({
    openTime: k.openTime,
    closeTime: k.closeTime || k.openTime + 900_000,
    open: k.open, high: k.high, low: k.low, close: k.close,
    volume: k.volume,
  }));
}

// ── EMA helper ──
function ema(data: number[], period: number): number[] {
  const result: number[] = [];
  const k = 2 / (period + 1);
  let prev = data[0];
  for (let i = 0; i < data.length; i++) {
    if (i === 0) result.push(data[0]);
    else { prev = data[i] * k + prev * (1 - k); result.push(prev); }
  }
  return result;
}

// ── Rolling daily VWAP ──
function computeVwap(klines: Kline[]): number[] {
  const vwap: number[] = [];
  let cumPV = 0, cumVol = 0, lastDay = -1;
  for (const bar of klines) {
    const day = new Date(bar.openTime).getUTCDate();
    if (day !== lastDay) { cumPV = 0; cumVol = 0; lastDay = day; }
    const tp = (bar.high + bar.low + bar.close) / 3;
    cumPV += tp * bar.volume;
    cumVol += bar.volume;
    vwap.push(cumVol > 0 ? cumPV / cumVol : bar.close);
  }
  return vwap;
}

// ── Build 1H EMA 200 from 15m data (aggregate 4 bars into 1H) ──
function buildHtfEma200(klines15m: Kline[]): number[] {
  // Aggregate 15m bars into 1H bars (every 4th bar)
  const closes1h: number[] = [];
  for (let i = 0; i < klines15m.length; i += 4) {
    if (i + 3 < klines15m.length) {
      closes1h.push(klines15m[i + 3].close); // close of 4th bar = 1H close
    }
  }
  // Compute EMA 200 on 1H closes
  const ema200h = ema(closes1h, 200);
  // Map back: for each 15m bar index, what's the current 1H EMA 200?
  // Every 4 bars in 15m = 1 bar in 1H, so the EMA value repeats for 4 bars
  const result: number[] = [];
  let htfIdx = 0;
  for (let i = 0; i < klines15m.length; i++) {
    htfIdx = Math.min(Math.floor(i / 4), ema200h.length - 1);
    result.push(htfIdx >= 0 && htfIdx < ema200h.length ? ema200h[htfIdx] : 0);
  }
  return result;
}

// ── Get the HTF EMA 200 for a 15m bar ──
function getHtfEma200(idx: number, htfArr: number[]): number {
  return htfArr[idx] ?? 0;
}

// ── Detect VWAP pullback v2 signal ──
function detectSignal(
  klines: Kline[],
  idx: number,
  ema9Arr: number[],
  ema20Arr: number[],
  ema50Arr: number[],
  vwapArr: number[],
  htfArr: number[],
): {
  type: "LONG" | "SHORT"; entryPrice: number; slPrice: number;
  ema9: number; ema20: number; ema50: number; vwap: number; htfEma200: number;
  volIncrease: number;
} | null {
  if (idx < 800) return null; // need 1H EMA 200 warmup (200 × 4 bars)

  const bar = klines[idx];
  const prevBar = klines[idx - 1];
  const e9 = ema9Arr[idx];
  const e20 = ema20Arr[idx];
  const e50 = ema50Arr[idx];
  const vwap = vwapArr[idx];
  const htfEma200 = getHtfEma200(idx, htfArr);

  if (!e9 || !e20 || !e50 || !vwap || !htfEma200 || htfEma200 === 0 || e50 === 0) return null;

  // Volume must increase on entry candle (momentum confirmation)
  if (bar.volume <= 0 || prevBar.volume <= 0) return null;
  const volIncrease = bar.volume / prevBar.volume;

  // ── LONG ──
  // Step 1: 1H trend filter — price > 1H EMA 200
  if (bar.close > htfEma200) {
    // Step 2: Triple EMA alignment — 9 > 20 > 50
    if (e9 <= e20 || e20 <= e50) return null;

    // Step 2b: Price > VWAP (was above before pullback)
    // Check that at some point in recent bars, price was above VWAP
    let wasAboveVwap = false;
    for (let j = Math.max(0, idx - PULLBACK_LOOKBACK); j < idx; j++) {
      if (klines[j].close > vwapArr[j]) { wasAboveVwap = true; break; }
    }
    if (!wasAboveVwap) return null;

    // Step 3: Pullback toward EMA20 / VWAP zone
    // The value area = average of EMA20 and VWAP
    const valueArea = (e20 + vwap) / 2;

    // Find the pullback low in recent bars
    let pullbackLow = bar.close;
    for (let j = Math.max(0, idx - PULLBACK_LOOKBACK); j <= idx; j++) {
      pullbackLow = Math.min(pullbackLow, klines[j].low);
    }

    // Pullback must have entered the zone (within 0.4% of value area)
    const distToZone = Math.abs(pullbackLow - valueArea) / valueArea;
    if (distToZone > VWAP_TOUCH_ZONE_PCT) return null;

    // Step 4: Confirmation
    // a) Bullish candle (close > open)
    if (bar.close <= bar.open) return null;

    // b) Close back above value area
    if (bar.close < valueArea) return null;

    // c) EMA 9 remains above EMA 20 (no crossover during pullback)
    for (let j = Math.max(0, idx - PULLBACK_LOOKBACK); j <= idx; j++) {
      if (ema9Arr[j] <= ema20Arr[j]) return null; // EMA 9 crossed below during pullback — invalid
    }

    // d) Volume increases on reversal candle
    if (volIncrease < 1.0) return null;

    // SL below pullback swing low
    const slPrice = pullbackLow * 0.998;

    return {
      type: "LONG",
      entryPrice: bar.close,
      slPrice,
      ema9: e9, ema20: e20, ema50: e50, vwap,
      htfEma200,
      volIncrease,
    };
  }

  // ── SHORT ──
  // Step 1: 1H trend filter — price < 1H EMA 200
  if (bar.close < htfEma200) {
    // Step 2: Triple EMA alignment — 9 < 20 < 50
    if (e9 >= e20 || e20 >= e50) return null;

    // Step 2b: Price < VWAP (was below before pullback)
    let wasBelowVwap = false;
    for (let j = Math.max(0, idx - PULLBACK_LOOKBACK); j < idx; j++) {
      if (klines[j].close < vwapArr[j]) { wasBelowVwap = true; break; }
    }
    if (!wasBelowVwap) return null;

    // Step 3: Pullback toward EMA20 / VWAP zone
    const valueArea = (e20 + vwap) / 2;

    let pullbackHigh = bar.close;
    for (let j = Math.max(0, idx - PULLBACK_LOOKBACK); j <= idx; j++) {
      pullbackHigh = Math.max(pullbackHigh, klines[j].high);
    }

    const distToZone = Math.abs(pullbackHigh - valueArea) / valueArea;
    if (distToZone > VWAP_TOUCH_ZONE_PCT) return null;

    // Step 4: Confirmation
    // a) Bearish candle (close < open)
    if (bar.close >= bar.open) return null;

    // b) Close back below value area
    if (bar.close > valueArea) return null;

    // c) EMA 9 remains below EMA 20 (no crossover during pullback)
    for (let j = Math.max(0, idx - PULLBACK_LOOKBACK); j <= idx; j++) {
      if (ema9Arr[j] >= ema20Arr[j]) return null;
    }

    // d) Volume increases on reversal candle
    if (volIncrease < 1.0) return null;

    // SL above pullback swing high
    const slPrice = pullbackHigh * 1.002;

    return {
      type: "SHORT",
      entryPrice: bar.close,
      slPrice,
      ema9: e9, ema20: e20, ema50: e50, vwap,
      htfEma200,
      volIncrease,
    };
  }

  return null;
}

// ── Run backtest ──
function runBacktest(klines: Kline[], coin: string, htfArr: number[]): Trade[] {
  const trades: Trade[] = [];
  let balance = STARTING_CAPITAL;
  let inPosition = false;
  let currentTrade: Partial<Trade> = {};
  let lastTradeBar = -COOLDOWN_BARS;

  const closes = klines.map(k => k.close);
  const ema9Arr = ema(closes, 9);
  const ema20Arr = ema(closes, 20);
  const ema50Arr = ema(closes, 50);
  const vwapArr = computeVwap(klines);

  for (let i = 200 * 4; i < klines.length; i++) { // need 1H EMA 200 warmup
    const bar = klines[i];

    // ── Check exit ──
    if (inPosition && currentTrade.entryPrice) {
      const riskDist = Math.abs(currentTrade.entryPrice! - currentTrade.slPrice!);
      if (riskDist === 0) { inPosition = false; continue; }

      const isLong = currentTrade.type === "LONG";
      const tpPrice = isLong
        ? currentTrade.entryPrice! + TP_R_MULTIPLE * riskDist
        : currentTrade.entryPrice! - TP_R_MULTIPLE * riskDist;

      let exitPrice = 0;
      let exitReason = "";

      if (isLong && bar.low <= currentTrade.slPrice!) {
        exitPrice = currentTrade.slPrice!; exitReason = "Stop Loss";
      } else if (!isLong && bar.high >= currentTrade.slPrice!) {
        exitPrice = currentTrade.slPrice!; exitReason = "Stop Loss";
      } else if (isLong && bar.high >= tpPrice) {
        exitPrice = tpPrice; exitReason = "Take Profit";
      } else if (!isLong && bar.low <= tpPrice) {
        exitPrice = tpPrice; exitReason = "Take Profit";
      }

      if (exitReason) {
        const riskUsd = balance * RISK_PCT;
        const rMult = (exitPrice - currentTrade.entryPrice!) / (isLong ? 1 : -1) / riskDist;
        const pnlUsd = riskUsd * rMult;
        balance += pnlUsd;
        trades.push({
          coin, type: currentTrade.type!,
          entryPrice: currentTrade.entryPrice!, slPrice: currentTrade.slPrice!,
          entryTime: currentTrade.entryTime!, exitTime: bar.closeTime, exitPrice,
          pnlUsd, rMultiple: rMult, reason: exitReason,
          ema9: currentTrade.ema9 || 0, ema20: currentTrade.ema20 || 0,
          ema50: currentTrade.ema50 || 0, vwap: currentTrade.vwap || 0,
          htfEma200: currentTrade.htfEma200 || 0,
          volIncrease: currentTrade.volIncrease || 0,
        });
        inPosition = false;
        lastTradeBar = i;
        continue;
      }
      continue;
    }

    // ── Look for entry ──
    if (!inPosition && (i - lastTradeBar) >= COOLDOWN_BARS) {
      const sig = detectSignal(klines, i, ema9Arr, ema20Arr, ema50Arr, vwapArr, htfArr);
      if (sig) {
        inPosition = true;
        currentTrade = {
          type: sig.type, entryPrice: sig.entryPrice, slPrice: sig.slPrice,
          entryTime: bar.closeTime,
          ema9: sig.ema9, ema20: sig.ema20, ema50: sig.ema50,
          vwap: sig.vwap, htfEma200: sig.htfEma200,
          volIncrease: sig.volIncrease,
        };
      }
    }
  }

  // Force close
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
        coin, type: currentTrade.type!,
        entryPrice: currentTrade.entryPrice!, slPrice: currentTrade.slPrice!,
        entryTime: currentTrade.entryTime!, exitTime: lastBar.closeTime,
        exitPrice: lastBar.close, pnlUsd, rMultiple: fav, reason: "Force Close",
        ema9: currentTrade.ema9 || 0, ema20: currentTrade.ema20 || 0,
        ema50: currentTrade.ema50 || 0, vwap: currentTrade.vwap || 0,
        htfEma200: currentTrade.htfEma200 || 0,
        volIncrease: currentTrade.volIncrease || 0,
      });
    }
  }

  return trades;
}

// ── Main ──
async function main() {
  const pairs = ["SOL", "ADA", "NEAR", "INJ", "FARTCOIN", "ARB", "OP", "PEPE"];
  console.log("═══ VWAP PULLBACK v2 LAB ═══");
  console.log(`1H EMA 200 HTF filter + Triple EMA (9>20>50) + VWAP + Volume ↑`);
  console.log(`Pairs: ${pairs.length} | Capital: $${STARTING_CAPITAL} | Risk: ${RISK_PCT * 100}%`);
  console.log(`TP: ${TP_R_MULTIPLE}R | SL: pullback swing + 0.2% buffer`);
  console.log(`Cooldown: ${COOLDOWN_BARS * 15}min | Leverage: ${LEVERAGE}x`);
  console.log(`Pullback zone: ${VWAP_TOUCH_ZONE_PCT * 100}% | Lookback: ${PULLBACK_LOOKBACK} bars`);
  console.log("");

  const allTrades: Trade[] = [];
  let totalPnl = 0;

  for (const pair of pairs) {
    try {
      process.stdout.write(`Loading ${pair}...`);
      const klines15m = loadKlines(pair, "Min15");
      const recent = klines15m.slice(-3000); // ~31 days
      const htfArr = buildHtfEma200(recent);
      console.log(` ${recent.length} bars (15m) + 1H EMA200 derived`);

      const trades = runBacktest(recent, pair, htfArr);
      allTrades.push(...trades);

      const wins = trades.filter(t => t.pnlUsd > 0).length;
      const losses = trades.filter(t => t.pnlUsd <= 0).length;
      const pnl = trades.reduce((sum, t) => sum + t.pnlUsd, 0);
      totalPnl += pnl;

      console.log(`  ${pair}: ${trades.length} trades, ${wins}W/${losses}L, PnL: $${pnl.toFixed(2)}`);
    } catch (e: any) {
      console.log(`  ${pair}: ERROR - ${e.message}`);
    }
  }

  // Summary
  console.log("\n═══ RESULTS ═══");
  const wins = allTrades.filter(t => t.pnlUsd > 0).length;
  const losses = allTrades.filter(t => t.pnlUsd <= 0).length;
  console.log(`Total trades: ${allTrades.length}`);
  console.log(`Wins: ${wins} | Losses: ${losses}`);
  console.log(`Win Rate: ${allTrades.length > 0 ? (wins / allTrades.length * 100).toFixed(1) : 0}%`);
  console.log(`Total PnL: $${totalPnl.toFixed(2)}`);
  console.log(`Final Capital: $${(STARTING_CAPITAL + totalPnl).toFixed(2)}`);

  if (allTrades.length > 0) {
    const avgR = allTrades.reduce((s, t) => s + t.rMultiple, 0) / allTrades.length;
    const avgWinR = allTrades.filter(t => t.rMultiple > 0).reduce((s, t) => s + t.rMultiple, 0) / (wins || 1);
    const avgLossR = allTrades.filter(t => t.rMultiple <= 0).reduce((s, t) => s + Math.abs(t.rMultiple), 0) / (losses || 1);
    console.log(`Avg R: ${avgR.toFixed(2)} | Avg Win R: ${avgWinR.toFixed(2)} | Avg Loss R: ${avgLossR.toFixed(2)}`);

    let peak = STARTING_CAPITAL, maxDD = 0, equity = STARTING_CAPITAL;
    for (const t of allTrades) {
      equity += t.pnlUsd;
      peak = Math.max(peak, equity);
      maxDD = Math.max(maxDD, (peak - equity) / peak);
    }
    console.log(`Max Drawdown: ${(maxDD * 100).toFixed(1)}%`);
  }

  // Per coin
  console.log("\n═══ PER COIN ═══");
  const byCoin = new Map<string, Trade[]>();
  for (const t of allTrades) {
    if (!byCoin.has(t.coin)) byCoin.set(t.coin, []);
    byCoin.get(t.coin)!.push(t);
  }
  for (const [coin, trades] of Array.from(byCoin.entries()).sort((a, b) => {
    return b[1].reduce((s, t) => s + t.pnlUsd, 0) - a[1].reduce((s, t) => s + t.pnlUsd, 0);
  })) {
    const w = trades.filter(t => t.pnlUsd > 0).length;
    const pnl = trades.reduce((sum, t) => sum + t.pnlUsd, 0);
    const avgR = trades.reduce((s, t) => s + t.rMultiple, 0) / trades.length;
    console.log(`  ${coin.padEnd(10)}: ${trades.length} trades, ${w}/${trades.length - w} W/L, PnL: $${pnl.toFixed(2)}, Avg R: ${avgR.toFixed(2)}`);
  }

  // Direction
  console.log("\n═══ DIRECTION ═══");
  const dirs: Record<string, { w: number; l: number; pnl: number; trades: Trade[] }> = {};
  for (const t of allTrades) {
    if (!dirs[t.type]) dirs[t.type] = { w: 0, l: 0, pnl: 0, trades: [] };
    if (t.pnlUsd > 0) dirs[t.type].w++;
    else dirs[t.type].l++;
    dirs[t.type].pnl += t.pnlUsd;
    dirs[t.type].trades.push(t);
  }
  for (const [d, v] of Object.entries(dirs)) {
    const total = v.w + v.l;
    const wr = total > 0 ? (v.w / total * 100).toFixed(0) : "0";
    const avgR = v.trades.reduce((s, t) => s + t.rMultiple, 0) / v.trades.length;
    console.log(`  ${d.padEnd(6)}: ${v.w}W/${v.l}L (${wr}%) PnL: $${v.pnl.toFixed(2)}, Avg R: ${avgR.toFixed(2)}`);
  }

  // Exit reasons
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

  // Volume increase analysis
  console.log("\n═══ VOLUME INCREASE ANALYSIS ═══");
  const volBuckets: Record<string, { wins: number; losses: number; pnl: number }> = {};
  for (const t of allTrades) {
    let bucket: string;
    if (t.volIncrease > 2.0) bucket = "strong>2x";
    else if (t.volIncrease > 1.5) bucket = "moderate1.5-2x";
    else bucket = "mild1-1.5x";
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

  // Trade details for inspection
  console.log("\n═══ ALL TRADES (for audit) ═══");
  for (const t of allTrades) {
    const entryDate = new Date(t.entryTime).toISOString().slice(0, 16);
    const rStr = t.rMultiple >= 0 ? `+${t.rMultiple.toFixed(2)}R` : `${t.rMultiple.toFixed(2)}R`;
    const pnlStr = t.pnlUsd >= 0 ? `+$${t.pnlUsd.toFixed(2)}` : `-$${Math.abs(t.pnlUsd).toFixed(2)}`;
    const volStr = `${t.volIncrease.toFixed(1)}x`;
    console.log(`  ${t.coin.padEnd(10)} ${t.type.padEnd(5)} ${entryDate} ${rStr.padEnd(8)} ${pnlStr.padEnd(10)} ${t.reason.padEnd(14)} vol:${volStr}`);
  }

  fs.writeFileSync("/tmp/vwap-pullback-v2-trades.json", JSON.stringify(allTrades, null, 2));
  console.log("\nTrades saved to /tmp/vwap-pullback-v2-trades.json");
}

main().catch(console.error);
