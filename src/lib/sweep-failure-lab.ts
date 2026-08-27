/**
 * SWEEP FAILURE CONTINUATION LAB — reverses shadow's logic.
 *
 * Shadow detects sweeps and enters on reversal (expecting bounce).
 * This lab detects the same sweeps but enters on CONTINUATION
 * (expecting the sweep to fail and price to keep going).
 *
 * When a sweep fails, institutions have trapped retail traders.
 * The continuation is often strong and fast.
 *
 * Usage: bun run src/lib/sweep-failure-lab.ts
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
}

// ── Config ──
const RISK_PCT = 0.025;        // 2.5% risk per trade
const TP_R = 2.0;              // Fixed TP at 2R
const STOP_BUFFER = 0.0005;    // 0.05% beyond sweep extreme
const LEVERAGE = 50;
const STARTING_CAPITAL = 150;
const TAKER_FEE_PCT = 0.06;
const MAKER_FEE_PCT = 0.02;
const COOLDOWN_BARS = 4;       // Min bars between trades (1 hour)

// Sweep detection params
const LB = 3;
const RIGHT = 3;
const MAX_AGE_BARS = 24;
const FAIL_CONFIRM_BARS = 2;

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

// ── Detect pivot highs/lows ──
function detectPivots(closes: { low: number; high: number }[]) {
  const lows: { idx: number; price: number }[] = [];
  const highs: { idx: number; price: number }[] = [];
  for (let i = LB; i < closes.length - RIGHT; i++) {
    let isL = true, isH = true;
    for (let j = i - LB; j <= i + RIGHT; j++) {
      if (j === i) continue;
      if (closes[j].low <= closes[i].low) isL = false;
      if (closes[j].high >= closes[i].high) isH = false;
    }
    if (isL) lows.push({ idx: i, price: closes[i].low });
    if (isH) highs.push({ idx: i, price: closes[i].high });
  }
  return { lows, highs };
}

// ── Detect sweep failure signals (only on the LATEST bar) ──
function detectSweepFailure(
  k15: Kline[],
): { type: "LONG" | "SHORT"; entryPrice: number; slPrice: number; signalTime: number } | null {
  const closed = k15.filter(k => k.closeTime <= Date.now());
  if (closed.length < LB + RIGHT + FAIL_CONFIRM_BARS + 10) return null;

  const { lows, highs } = detectPivots(closed);

  // Only check the LATEST bar (i = last bar)
  const i = closed.length - 1;
  const confirmBar = closed[i];
  const sweepBar = closed[i - FAIL_CONFIRM_BARS];
  if (!sweepBar) return null;

  // ── LONG: sweep below support, then reclaim ──
  const recentLows = lows.filter(s => s.idx < i - FAIL_CONFIRM_BARS && s.idx >= i - MAX_AGE_BARS - RIGHT);
  const l4 = recentLows.slice(-4);
  const sigLow = l4.length ? l4.reduce((m, s) => s.price < m.price ? s : m, l4[0]) : null;

  if (sigLow) {
    const sweptBelow = sweepBar.low < sigLow.price;
    const reclaimed = confirmBar.close > sigLow.price;
    const bullishClose = confirmBar.close > confirmBar.open;
    const bodyRatio = Math.abs(confirmBar.close - confirmBar.open) / (confirmBar.high - confirmBar.low || 0.0001);

    if (sweptBelow && reclaimed && bullishClose && bodyRatio > 0.3) {
      const entryPrice = confirmBar.close;
      const slPrice = Math.min(sweepBar.low, sigLow.price) * (1 - STOP_BUFFER);
      const stopDist = entryPrice - slPrice;
      const rp = stopDist / entryPrice;
      if (rp > 0.001 && rp < 0.03) {
        return { type: "LONG", entryPrice, slPrice, signalTime: confirmBar.closeTime };
      }
    }
  }

  // ── SHORT: sweep above resistance, then rejection ──
  const recentHighs = highs.filter(s => s.idx < i - FAIL_CONFIRM_BARS && s.idx >= i - MAX_AGE_BARS - RIGHT);
  const h4 = recentHighs.slice(-4);
  const sigHigh = h4.length ? h4.reduce((m, s) => s.price > m.price ? s : m, h4[0]) : null;

  if (sigHigh) {
    const sweptAbove = sweepBar.high > sigHigh.price;
    const rejected = confirmBar.close < sigHigh.price;
    const bearishClose = confirmBar.close < confirmBar.open;
    const bodyRatio = Math.abs(confirmBar.close - confirmBar.open) / (confirmBar.high - confirmBar.low || 0.0001);

    if (sweptAbove && rejected && bearishClose && bodyRatio > 0.3) {
      const entryPrice = confirmBar.close;
      const slPrice = Math.max(sweepBar.high, sigHigh.price) * (1 + STOP_BUFFER);
      const stopDist = slPrice - entryPrice;
      const rp = stopDist / entryPrice;
      if (rp > 0.001 && rp < 0.03) {
        return { type: "SHORT", entryPrice, slPrice, signalTime: confirmBar.closeTime };
      }
    }
  }

  return null;
}

// ── Run backtest ──
function runBacktest(klines: Kline[], coin: string): Trade[] {
  const trades: Trade[] = [];
  let balance = STARTING_CAPITAL;
  let inPosition = false;
  let currentTrade: Partial<Trade> = {};
  let lastTradeBar = -COOLDOWN_BARS;

  for (let i = LB + RIGHT + FAIL_CONFIRM_BARS + 10; i < klines.length; i++) {
    const bar = klines[i];

    // Check exit for open position
    if (inPosition && currentTrade.entryPrice) {
      const riskDist = Math.abs(currentTrade.entryPrice! - currentTrade.slPrice!);
      const isLong = currentTrade.type === "LONG";

      let mfeR = currentTrade.mfeR || 0;
      let maeR = currentTrade.maeR || 0;

      // Update MFE/MAE
      const fav = isLong
        ? (bar.high - currentTrade.entryPrice!) / riskDist
        : (currentTrade.entryPrice! - bar.low) / riskDist;
      const adv = isLong
        ? (currentTrade.entryPrice! - bar.low) / riskDist
        : (bar.high - currentTrade.entryPrice!) / riskDist;
      if (fav > mfeR) mfeR = fav;
      if (adv > maeR) maeR = adv;

      // Check SL
      if (isLong && bar.low <= currentTrade.slPrice!) {
        const exitPrice = currentTrade.slPrice!;
        const riskUsd = balance * RISK_PCT;
        const pnlUsd = -riskUsd; // Full risk lost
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
          reason: "Stop Loss",
          mfeR,
          maeR,
        });
        inPosition = false;
        lastTradeBar = i;
        continue;
      }
      if (!isLong && bar.high >= currentTrade.slPrice!) {
        const exitPrice = currentTrade.slPrice!;
        const riskUsd = balance * RISK_PCT;
        const pnlUsd = -riskUsd; // Full risk lost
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
          reason: "Stop Loss",
          mfeR,
          maeR,
        });
        inPosition = false;
        lastTradeBar = i;
        continue;
      }

      // Check TP
      if (isLong && bar.high >= currentTrade.tpPrice!) {
        const exitPrice = currentTrade.tpPrice!;
        const riskUsd = balance * RISK_PCT;
        const pnlUsd = riskUsd * TP_R; // TP_R times the risk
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
          reason: "Take Profit",
          mfeR,
          maeR,
        });
        inPosition = false;
        lastTradeBar = i;
        continue;
      }
      if (!isLong && bar.low <= currentTrade.tpPrice!) {
        const exitPrice = currentTrade.tpPrice!;
        const riskUsd = balance * RISK_PCT;
        const pnlUsd = riskUsd * TP_R; // TP_R times the risk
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
          reason: "Take Profit",
          mfeR,
          maeR,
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
      const sig = detectSweepFailure(window);
      if (sig) {
        const riskDist = Math.abs(sig.entryPrice - sig.slPrice);
        const tpPrice = sig.type === "LONG"
          ? sig.entryPrice + TP_R * riskDist
          : sig.entryPrice - TP_R * riskDist;

        inPosition = true;
        currentTrade = {
          type: sig.type,
          entryPrice: sig.entryPrice,
          slPrice: sig.slPrice,
          tpPrice,
          entryTime: sig.signalTime,
          mfeR: 0,
          maeR: 0,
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
    const pnlUsd = riskUsd * fav - (riskUsd * TAKER_FEE_PCT);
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
    });
  }

  return trades;
}

// ── Main ──
async function main() {
  const pairs = ["SOL", "ADA", "PEPE", "AVAX", "NEAR", "INJ", "FARTCOIN", "ARB"];
  console.log("═══ SWEEP FAILURE CONTINUATION LAB ═══");
  console.log(`Strategy: Detect sweep → wait for failure → enter continuation`);
  console.log(`Pairs: ${pairs.length} | Capital: $${STARTING_CAPITAL} | Risk: ${RISK_PCT * 100}% | TP: ${TP_R}R`);
  console.log(`Leverage: ${LEVERAGE}x | Stop Buffer: ${STOP_BUFFER * 100}%`);
  console.log(`Fail Confirm Bars: ${FAIL_CONFIRM_BARS} | Pivot LB: ${LB} | Right: ${RIGHT}`);
  console.log(`Cooldown: ${COOLDOWN_BARS} bars (${COOLDOWN_BARS * 15} min)`);
  console.log("");

  const allTrades: Trade[] = [];
  let totalPnl = 0;
  let totalWins = 0;
  let totalLosses = 0;

  for (const pair of pairs) {
    try {
      process.stdout.write(`Loading ${pair}...`);
      const klines = loadKlines(pair);
      // Take last 3000 bars (~31 days)
      const recentKlines = klines.slice(-3000);
      console.log(` ${recentKlines.length} bars`);

      const trades = runBacktest(recentKlines, pair);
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

  // Save trades
  fs.writeFileSync("/tmp/sweep-failure-trades.json", JSON.stringify(allTrades, null, 2));
  console.log("\nTrades saved to /tmp/sweep-failure-trades.json");
}

main().catch(console.error);
