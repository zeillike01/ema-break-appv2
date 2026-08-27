/**
 * OPENING RANGE BREAKOUT (ORB) LAB
 *
 * Session-based entry: compute the range (high/low) of the first N bars
 * of each trading session, then enter when price breaks out.
 *
 * Timeframe: 15m
 * Sessions (UTC):
 *   Asian:  00:00–07:00  (first 7 bars)
 *   London: 07:00–12:00  (first 5 bars)
 *   NY:     12:00–21:00  (first 9 bars)
 * Entry: First 15m candle that CLOSES outside the session range
 * 4H filter: MACD histogram (computed from 15m closes on-the-fly)
 * SL: Opposite side of the range + 0.2% buffer
 * TP: Fixed 2R (data collection mode)
 * Risk: 2.5% per trade | Leverage: 50x
 * Cooldown: 4 hours between trades per pair
 *
 * Usage: bun run src/lib/orb-lab.ts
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
  session: string;
  rangeHigh: number;
  rangeLow: number;
  rangeSize: number;
  macdFilter: string;
}

// ── Config ──
const RISK_PCT = 0.025;
const LEVERAGE = 50;
const STARTING_CAPITAL = 150;
const TAKER_FEE_PCT = 0.06;
const MAKER_FEE_PCT = 0.02;
const TP_R_MULTIPLE = 2;     // Fixed 2R TP
const SL_BUFFER_PCT = 0.002; // 0.2% buffer beyond range
const COOLDOWN_BARS = 16;    // 4 hours cooldown

// Session definitions (UTC hours)
const SESSIONS = [
  { name: "Asia",  startHour: 0,  endHour: 7,  orbBars: 7 },  // 7 bars in 15m
  { name: "London", startHour: 7,  endHour: 12, orbBars: 5 },
  { name: "NY",    startHour: 12, endHour: 21, orbBars: 9 },
];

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

// ── MACD from 15m closes (simulates 4H filter using rolling 15m data) ──
// We use the 15m closes to compute MACD(8,17,9) — same as the live bot
// but using a 4x lookback to approximate 4H resolution
function computeMacdHistogram(closes15m: number[], idx: number): number {
  if (idx < 120) return 0; // Need enough data for MACD warmup
  // Use last 480 bars (~3 days) for MACD calculation
  const window = closes15m.slice(Math.max(0, idx - 480), idx + 1);
  const e12 = ema(window, 12);
  const e26 = ema(window, 26);
  const macdLine = e12.map((v, i) => v - e26[i]);
  const signalLine = ema(macdLine, 9);
  const hist = macdLine[macdLine.length - 1] - signalLine[signalLine.length - 1];
  return hist;
}

// ── Determine which session a bar belongs to ──
function getSession(bar: Kline): { session: string; sessionStartHour: number; sessionEndHour: number } | null {
  const hour = new Date(bar.openTime).getUTCHours();
  for (const s of SESSIONS) {
    if (hour >= s.startHour && hour < s.endHour) {
      return { session: s.name, sessionStartHour: s.startHour, sessionEndHour: s.endHour };
    }
  }
  return null; // Late session (21-00) — not trading
}

// ── Check if bar is the Nth bar of a session ──
function getSessionBarIndex(bar: Kline, session: { session: string; sessionStartHour: number; sessionEndHour: number }): number {
  // Count how many 15m bars have passed since session start today
  const barTime = new Date(bar.openTime);
  const sessionStart = new Date(bar.openTime);
  sessionStart.setUTCHours(session.sessionStartHour, 0, 0, 0);
  const barsSinceStart = Math.floor((barTime.getTime() - sessionStart.getTime()) / 900_000);
  return barsSinceStart;
}

// ── Detect ORB signal ──
function detectOrbSignal(
  klines: Kline[],
  idx: number,
  currentRange: { high: number; low: number; barIdx: number; session: string } | null,
  macdHist: number,
): { type: "LONG" | "SHORT"; entryPrice: number; slPrice: number; rangeHigh: number; rangeLow: number; session: string; macdDir: string } | null {
  if (!currentRange) return null;

  const bar = klines[idx];
  const rangeHigh = currentRange.high;
  const rangeLow = currentRange.low;
  const rangeSize = rangeHigh - rangeLow;

  // Minimum range size: 0.1% of price (avoid tiny ranges)
  if (rangeSize < bar.close * 0.001) return null;

  // Check 4H MACD filter
  const macdDir = macdHist > 0 ? "bullish" : macdHist < 0 ? "bearish" : "neutral";

  // LONG: close above range high + MACD bullish
  if (bar.close > rangeHigh && macdDir === "bullish") {
    const entryPrice = bar.close;
    const slPrice = rangeLow * (1 - SL_BUFFER_PCT);
    return { type: "LONG", entryPrice, slPrice, rangeHigh, rangeLow, session: currentRange.session, macdDir };
  }

  // SHORT: close below range low + MACD bearish
  if (bar.close < rangeLow && macdDir === "bearish") {
    const entryPrice = bar.close;
    const slPrice = rangeHigh * (1 + SL_BUFFER_PCT);
    return { type: "SHORT", entryPrice, slPrice, rangeHigh, rangeLow, session: currentRange.session, macdDir };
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
  let exitPrice = 0;
  let exitReason = "";

  // Track session ranges
  let currentRange: { high: number; low: number; barIdx: number; session: string } | null = null;
  let lastSessionStart = -1; // Track when we last started a new session range

  const closes = klines.map(k => k.close);

  for (let i = 30; i < klines.length; i++) {
    const bar = klines[i];
    const prevBar = klines[i - 1];
    const sessionInfo = getSession(bar);

    // ── Update session range ──
    if (sessionInfo) {
      const sessionBarIdx = getSessionBarIndex(bar, sessionInfo);
      const sessionStartTime = new Date(bar.openTime);
      sessionStartTime.setUTCHours(sessionInfo.sessionStartHour, 0, 0, 0);
      const sessionStartMs = sessionStartTime.getTime();

      // Detect new session start
      if (sessionStartMs !== lastSessionStart) {
        lastSessionStart = sessionStartMs;
        currentRange = { high: bar.high, low: bar.low, barIdx: i, session: sessionInfo.session };
      } else if (currentRange && currentRange.session === sessionInfo.session) {
        // Still in ORB formation period — update range
        if (sessionBarIdx < SESSIONS.find(s => s.name === sessionInfo.session)!.orbBars) {
          currentRange.high = Math.max(currentRange.high, bar.high);
          currentRange.low = Math.min(currentRange.low, bar.low);
        }
      }
    }

    // ── Check exit for open position ──
    if (inPosition && currentTrade.entryPrice) {
      const riskDist = Math.abs(currentTrade.entryPrice! - currentTrade.slPrice!);
      const isLong = currentTrade.type === "LONG";

      // Calculate current R
      const currentR = isLong
        ? (bar.high - currentTrade.entryPrice!) / riskDist
        : (currentTrade.entryPrice! - bar.low) / riskDist;
      const adverseR = isLong
        ? (currentTrade.entryPrice! - bar.low) / riskDist
        : (bar.high - currentTrade.entryPrice!) / riskDist;

      // TP at TP_R_MULTIPLE R
      const tpPrice = isLong
        ? currentTrade.entryPrice! + TP_R_MULTIPLE * riskDist
        : currentTrade.entryPrice! - TP_R_MULTIPLE * riskDist;

      exitPrice = 0;
      exitReason = "";

      // Check SL first (conservative)
      if (isLong && bar.low <= currentTrade.slPrice!) {
        exitPrice = currentTrade.slPrice!;
        exitReason = "Stop Loss";
      } else if (!isLong && bar.high >= currentTrade.slPrice!) {
        exitPrice = currentTrade.slPrice!;
        exitReason = "Stop Loss";
      }
      // Check TP
      else if (isLong && bar.high >= tpPrice) {
        exitPrice = tpPrice;
        exitReason = "Take Profit";
      } else if (!isLong && bar.low <= tpPrice) {
        exitPrice = tpPrice;
        exitReason = "Take Profit";
      }

      if (exitReason) {
        const rawPnl = isLong
          ? ((exitPrice - currentTrade.entryPrice!) / currentTrade.entryPrice!)
          : ((currentTrade.entryPrice! - exitPrice) / currentTrade.entryPrice!);
        const entryFee = TAKER_FEE_PCT / 100;
        const exitFee = exitReason === "Take Profit" ? MAKER_FEE_PCT / 100 : TAKER_FEE_PCT / 100;
        const netPnlPct = (rawPnl - entryFee - exitFee) * LEVERAGE;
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
          pnlPct: netPnlPct,
          rMultiple,
          reason: exitReason,
          session: currentTrade.session || "unknown",
          rangeHigh: currentTrade.rangeHigh || 0,
          rangeLow: currentTrade.rangeLow || 0,
          rangeSize: (currentTrade.rangeHigh || 0) - (currentTrade.rangeLow || 0),
          macdFilter: currentTrade.macdFilter || "unknown",
        });

        inPosition = false;
        lastTradeBar = i;
        continue;
      }
      continue;
    }

    // ── Look for new entry ──
    if (!inPosition && (i - lastTradeBar) >= COOLDOWN_BARS && currentRange && sessionInfo) {
      const macdHist = computeMacdHistogram(closes, i);
      const sig = detectOrbSignal(klines, i, currentRange, macdHist);
      if (sig) {
        const riskDist = Math.abs(sig.entryPrice - sig.slPrice);

        inPosition = true;
        currentTrade = {
          type: sig.type,
          entryPrice: sig.entryPrice,
          slPrice: sig.slPrice,
          entryTime: bar.closeTime,
          session: sig.session,
          rangeHigh: sig.rangeHigh,
          rangeLow: sig.rangeLow,
          macdFilter: sig.macdDir,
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
      tpPrice: 0,
      entryTime: currentTrade.entryTime!,
      exitTime: lastBar.closeTime,
      exitPrice: lastBar.close,
      pnlUsd,
      pnlPct: 0,
      rMultiple: fav,
      reason: "Force Close",
      session: currentTrade.session || "unknown",
      rangeHigh: currentTrade.rangeHigh || 0,
      rangeLow: currentTrade.rangeLow || 0,
      rangeSize: (currentTrade.rangeHigh || 0) - (currentTrade.rangeLow || 0),
      macdFilter: currentTrade.macdFilter || "unknown",
    });
  }

  return trades;
}

// ── Main ──
async function main() {
  const pairs = ["SOL", "ADA", "NEAR", "INJ", "FARTCOIN", "ARB", "OP", "PEPE"];
  console.log("═══ OPENING RANGE BREAKOUT (ORB) LAB ═══");
  console.log(`Strategy: Session range break + 4H MACD filter + Fixed 2R TP`);
  console.log(`Pairs: ${pairs.length} | Capital: $${STARTING_CAPITAL} | Risk: ${RISK_PCT * 100}%`);
  console.log(`Sessions: Asia(0-7h), London(7-12h), NY(12-21h) UTC`);
  console.log(`ORB bars: Asia=7, London=5, NY=9 | Cooldown: ${COOLDOWN_BARS * 15}min`);
  console.log(`TP: ${TP_R_MULTIPLE}R fixed | SL: range opposite + ${SL_BUFFER_PCT * 100}% buffer`);
  console.log(`4H MACD filter: ON (from 15m data) | Leverage: ${LEVERAGE}x`);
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

  // Average R
  if (allTrades.length > 0) {
    const avgR = allTrades.reduce((s, t) => s + t.rMultiple, 0) / allTrades.length;
    const avgWinR = allTrades.filter(t => t.rMultiple > 0).reduce((s, t) => s + t.rMultiple, 0) / (totalWins || 1);
    const avgLossR = allTrades.filter(t => t.rMultiple <= 0).reduce((s, t) => s + Math.abs(t.rMultiple), 0) / (totalLosses || 1);
    console.log(`Avg R: ${avgR.toFixed(2)} | Avg Win R: ${avgWinR.toFixed(2)} | Avg Loss R: ${avgLossR.toFixed(2)}`);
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
    console.log(`  ${coin.padEnd(10)}: ${trades.length} trades, ${wins}/${trades.length - wins} W/L, PnL: $${pnl.toFixed(2)}`);
  }

  // Session breakdown
  console.log("\n═══ SESSION BREAKDOWN ═══");
  const sessions: Record<string, { wins: number; losses: number; pnl: number }> = {};
  for (const t of allTrades) {
    const s = t.session;
    if (!sessions[s]) sessions[s] = { wins: 0, losses: 0, pnl: 0 };
    if (t.pnlUsd > 0) sessions[s].wins++;
    else sessions[s].losses++;
    sessions[s].pnl += t.pnlUsd;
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

  // Range size analysis
  console.log("\n═══ RANGE SIZE ANALYSIS ═══");
  const rangeBuckets: Record<string, { wins: number; losses: number; pnl: number }> = {};
  for (const t of allTrades) {
    const rangePct = (t.rangeSize / t.entryPrice) * 100;
    let bucket: string;
    if (rangePct < 0.3) bucket = "tight<0.3%";
    else if (rangePct < 0.6) bucket = "mid0.3-0.6%";
    else bucket = "wide>0.6%";
    if (!rangeBuckets[bucket]) rangeBuckets[bucket] = { wins: 0, losses: 0, pnl: 0 };
    if (t.pnlUsd > 0) rangeBuckets[bucket].wins++;
    else rangeBuckets[bucket].losses++;
    rangeBuckets[bucket].pnl += t.pnlUsd;
  }
  for (const [v, data] of Object.entries(rangeBuckets)) {
    const total = data.wins + data.losses;
    const wr = total > 0 ? (data.wins / total * 100).toFixed(0) : "0";
    console.log(`  ${v.padEnd(16)}: ${data.wins}W/${data.losses}L (${wr}%) PnL: $${data.pnl.toFixed(2)}`);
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

  // Save trades
  fs.writeFileSync("/tmp/orb-trades.json", JSON.stringify(allTrades, null, 2));
  console.log("\nTrades saved to /tmp/orb-trades.json");
}

main().catch(console.error);
