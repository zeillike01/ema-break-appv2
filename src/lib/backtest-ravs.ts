/**
 * RAVS — Regime-Aligned Volume Spike backtest
 *
 * Strategy:
 *   1. 4H regime: EMA20 slope over 4 bars → BULLISH / BEARISH / NEUTRAL
 *   2. 15m volume spike: vol >= 2.5x 20-bar SMA (sweet spot from mining data)
 *   3. Body ratio 0.3–0.7, close in direction of spike
 *   4. Session gate: NY (13:30–21:00 UTC) or London (07:00–15:00 UTC)
 *   5. Direction aligned with 4H regime
 *   6. SL: wick extreme + buffer, TP: 2R, trailing floor 0.7R at 1.2R peak
 *   7. Max hold: 48 bars (12h)
 *
 * Uses real MEXC kline data.
 */

import type { Kline } from "../lib/types";
import * as fs from "fs";

// ── Pairs ──
const PAIRS = [
  "SOL","ADA","PEPE","OP","NEAR","INJ","FARTCOIN","ARB","JTO","GRASS",
  "JASMY","PYTH","WIF","PENDLE","AVAX","DOT","ENA","DOGE","LINK","SUI",
  "HYPE","XRP","FET","FLOKI","RENDER","TIA","APT","SEI","WLD",
];

// ── Strategy params ──
const VOL_SPIKE_MIN = 2.5;   // min volume ratio (sweet spot from data)
const VOL_SPIKE_MAX = 5.0;   // max volume ratio (diminishing returns above this)
const BODY_MIN = 0.3;
const BODY_MAX = 0.7;
const TP_R = 0; // 0 = no fixed TP, let trailing stop manage exits
const TRAIL_FLOOR_R = 0.7;   // lock at 0.7R when peak >= 1.2R
const TRAIL_FLOOR_TRIGGER = 1.2;
const MAX_HOLD_BARS = 48;    // 12h on 15m
const COOLDOWN_BARS = 12;    // 3h between signals per pair
const RISK_PCT = 0.025;      // 2.5% risk per trade
const LEV = 50;
const START_BALANCE = 150;
const FEE_ENTRY = 0.0006;    // taker 0.06%
const FEE_EXIT_SL = 0.0006;  // taker for SL
const FEE_EXIT_TP = 0.0002;  // maker for TP
const SLIP_BPS = 3;          // 0.03% slippage
const FUNDING_PER_8H = 0.0001; // 0.01%
const DAYS = 20; // 2000 15m bars ≈ 20 days

// ── Session windows (UTC hours) ──
function sessionOf(hour: number): string {
  if (hour >= 0 && hour < 7) return "asia";
  if (hour >= 7 && hour < 13) return "london";
  if (hour >= 13 && hour < 17) return "ldn-ny";
  if (hour >= 17 && hour < 21) return "ny";
  return "late";
}

function isInSession(hour: number): boolean {
  // NY (13:30-21:00 UTC) or London (07:00-15:00 UTC)
  return (hour >= 7 && hour < 15) || (hour >= 13 && hour < 21);
}

// ── 4H regime detection ──
function computeEMA20(closes: number[]): number[] {
  const k = 2 / 21;
  const out: number[] = [closes[0]];
  for (let i = 1; i < closes.length; i++) {
    out.push(closes[i] * k + out[i - 1] * (1 - k));
  }
  return out;
}

function computeATR14(klines: Kline[], endIdx: number): number {
  if (endIdx < 14) return 0;
  let sum = 0;
  for (let i = endIdx - 13; i <= endIdx; i++) {
    const prev = i > 0 ? klines[i - 1] : klines[i];
    sum += Math.max(
      klines[i].high - klines[i].low,
      Math.abs(klines[i].high - prev.close),
      Math.abs(klines[i].low - prev.close),
    );
  }
  return sum / 14;
}

type Regime = "bullish" | "bearish" | "neutral";

function getRegime(klines4h: Kline[], atTime: number): Regime {
  const closed = klines4h.filter(k => k.closeTime <= atTime);
  if (closed.length < 30) return "neutral";
  const closes = closed.map(k => k.close);
  const ema = computeEMA20(closes);
  // Slope over last 4 bars
  if (ema.length < 5) return "neutral";
  const slope = (ema[ema.length - 1] - ema[ema.length - 5]) / ema[ema.length - 5];
  // ATR-normalized slope
  const atr = computeATR14(closed, closed.length - 1);
  const atrPct = atr / closes[closes.length - 1];
  const slopeRatio = atrPct > 0 ? slope / atrPct : 0;
  if (slopeRatio > 0.1) return "bullish";
  if (slopeRatio < -0.1) return "bearish";
  return "neutral";
}

// ── Volume spike detection ──
interface Signal {
  type: "LONG" | "SHORT";
  entryPrice: number;
  slPrice: number;
  tpPrice: number;
  signalTime: number;
  volRatio: number;
  session: string;
}

function detectSignal(klines: Kline[], lastBarCloseTime: number): Signal | null {
  const closed = klines;
  if (closed.length < 25) return null;

  const i = closed.length - 1;
  const bar = closed[i];

  // Volume ratio
  let volSum = 0;
  for (let j = i - 19; j <= i; j++) volSum += closed[j].volume;
  const volSma = volSum / 20;
  if (volSma <= 0) return null;
  const volRatio = bar.volume / volSma;
  if (volRatio < VOL_SPIKE_MIN || volRatio > VOL_SPIKE_MAX) return null;

  // Body ratio
  const body = Math.abs(bar.close - bar.open);
  const range = bar.high - bar.low;
  if (range <= 0) return null;
  const bodyRatio = body / range;
  if (bodyRatio < BODY_MIN || bodyRatio > BODY_MAX) return null;

  // Direction
  const isLong = bar.close > bar.open;
  const isShort = bar.close < bar.open;
  if (!isLong && !isShort) return null;

  // SL: wick extreme + buffer
  const buffer = range * 0.001;
  const slPrice = isLong ? bar.low - buffer : bar.high + buffer;
  const entryPrice = bar.close;
  const stopDist = Math.abs(entryPrice - slPrice);
  if (stopDist <= 0) return null;
  const stopPct = stopDist / entryPrice;
  if (stopPct < 0.001 || stopPct > 0.03) return null;

  const tpPrice = isLong
    ? entryPrice + TP_R * stopDist
    : entryPrice - TP_R * stopDist;

  const hour = new Date(bar.closeTime).getUTCHours();
  const session = sessionOf(hour);

  return {
    type: isLong ? "LONG" : "SHORT",
    entryPrice,
    slPrice,
    tpPrice,
    signalTime: bar.closeTime,
    volRatio,
    session,
  };
}

// ── Backtest engine ──
interface Trade {
  coin: string;
  type: "LONG" | "SHORT";
  entryPrice: number;
  slPrice: number;
  tpPrice: number;
  entryTime: number;
  exitPrice: number;
  exitTime: number;
  reason: string;
  pnlUsd: number;
  mfeR: number;
  maeR: number;
  volRatio: number;
  session: string;
  regime: Regime;
}

function backtest(
  coin: string,
  klines15: Kline[],
  klines4h: Kline[],
): Trade[] {
  const trades: Trade[] = [];
  let balance = START_BALANCE;
  let lastSignalIdx = -COOLDOWN_BARS;

  const startMs = Date.now() - DAYS * 86400_000;

  for (let i = 25; i < klines15.length; i++) {
    const bar = klines15[i];
    if (bar.closeTime < startMs) continue;

    // Cooldown
    if (i - lastSignalIdx < COOLDOWN_BARS) continue;

    // Session filter
    const hour = new Date(bar.closeTime).getUTCHours();
    if (!isInSession(hour)) continue;

    // Use all klines up to current index (historical data, no Date.now check)
    const closed = klines15.slice(0, i + 1);
    if (closed.length < 25) continue;

    // Volume ratio
    let volSum = 0;
    for (let j = closed.length - 20; j < closed.length; j++) volSum += closed[j].volume;
    const volSma = volSum / 20;
    if (volSma <= 0) continue;
    const volRatio = bar.volume / volSma;
    if (volRatio < VOL_SPIKE_MIN || volRatio > VOL_SPIKE_MAX) continue;

    // Body ratio
    const body = Math.abs(bar.close - bar.open);
    const range = bar.high - bar.low;
    if (range <= 0) continue;
    const bodyRatio = body / range;
    if (bodyRatio < BODY_MIN || bodyRatio > BODY_MAX) continue;

    // Direction
    const isLong = bar.close > bar.open;
    const isShort = bar.close < bar.open;
    if (!isLong && !isShort) continue;

    // SL
    const buffer = range * 0.001;
    const slPrice = isLong ? bar.low - buffer : bar.high + buffer;
    const entryPrice = bar.close;
    const stopDist = Math.abs(entryPrice - slPrice);
    if (stopDist <= 0) continue;
    const stopPct = stopDist / entryPrice;
    if (stopPct < 0.001 || stopPct > 0.03) continue;

    const tpPrice = TP_R > 0
      ? (isLong ? entryPrice + TP_R * stopDist : entryPrice - TP_R * stopDist)
      : (isLong ? Infinity : -Infinity); // no TP when TP_R = 0

    // 4H regime filter
    const regime = getRegime(klines4h, bar.closeTime);
    const direction: "LONG" | "SHORT" = isLong ? "LONG" : "SHORT";

    // Regime alignment
    if (regime === "bullish" && direction !== "LONG") continue;
    if (regime === "bearish" && direction !== "SHORT") continue;
    if (regime === "neutral") continue; // skip all neutral

    // Balance check
    const riskAmount = balance * RISK_PCT;
    const sizeCoin = riskAmount / stopDist;
    const notional = sizeCoin * entryPrice;
    const margin = notional / LEV;
    if (margin > balance) continue;

    // ── Enter trade ──
    const entryTime = bar.closeTime;
    lastSignalIdx = i;

    // Walk forward bars
    let mfeR = 0;
    let maeR = 0;
    let effectiveSl = slPrice;
    let trailLocked = false;
    let trailLockR = 0;
    let exitPrice = 0;
    let exitTime = entryTime;
    let reason = "max-hold";

    for (let j = i + 1; j < Math.min(i + MAX_HOLD_BARS + 1, klines15.length); j++) {
      const b = klines15[j];
      if (b.closeTime <= entryTime) continue;

      const rd = Math.abs(entryPrice - slPrice);
      if (rd > 0) {
        const fav = isLong
          ? (b.high - entryPrice) / rd
          : (entryPrice - b.low) / rd;
        const adv = isLong
          ? (entryPrice - b.low) / rd
          : (b.high - entryPrice) / rd;
        if (fav > mfeR) mfeR = fav;
        if (adv > maeR) maeR = adv;
      }

      // Trailing floor: at 1.2R peak, lock 0.7R
      if (mfeR >= TRAIL_FLOOR_TRIGGER && !trailLocked) {
        const floorPrice = isLong
          ? entryPrice + TRAIL_FLOOR_R * rd
          : entryPrice - TRAIL_FLOOR_R * rd;
        effectiveSl = isLong
          ? Math.max(effectiveSl, floorPrice)
          : Math.min(effectiveSl, floorPrice);
        trailLocked = true;
        trailLockR = TRAIL_FLOOR_R;
      }

      // SL check
      if (isLong && b.low <= effectiveSl) {
        exitPrice = effectiveSl * (1 - SLIP_BPS / 10000);
        exitTime = b.closeTime;
        reason = effectiveSl > slPrice ? "Trailing Stop" : "Stop Loss";
        break;
      }
      if (!isLong && b.high >= effectiveSl) {
        exitPrice = effectiveSl * (1 + SLIP_BPS / 10000);
        exitTime = b.closeTime;
        reason = effectiveSl < slPrice ? "Trailing Stop" : "Stop Loss";
        break;
      }

      // TP check (only if TP_R > 0)
      if (TP_R > 0) {
        if (isLong && b.high >= tpPrice) {
          exitPrice = tpPrice * (1 - SLIP_BPS / 10000);
          exitTime = b.closeTime;
          reason = "Take Profit";
          break;
        }
        if (!isLong && b.low <= tpPrice) {
          exitPrice = tpPrice * (1 + SLIP_BPS / 10000);
          exitTime = b.closeTime;
          reason = "Take Profit";
          break;
        }
      }
    }

    // If no exit hit, close at last bar
    if (exitPrice === 0) {
      const lastBar = klines15[Math.min(i + MAX_HOLD_BARS, klines15.length - 1)];
      exitPrice = lastBar.close;
      exitTime = lastBar.closeTime;
    }

    // Calculate PnL
    const side = isLong ? 1 : -1;
    const grossPnl = (exitPrice - entryPrice) * sizeCoin * side;
    const entryFee = notional * FEE_ENTRY;
    const exitFee = notional * (reason === "Take Profit" ? FEE_EXIT_TP : FEE_EXIT_SL);
    const fees = entryFee + exitFee;
    const barsHeld = Math.floor((exitTime - entryTime) / 900_000);
    const funding = Math.floor(barsHeld / 32) * FUNDING_PER_8H * notional;
    const pnlUsd = grossPnl - fees - funding;

    balance += pnlUsd;

    const rd = Math.abs(entryPrice - slPrice);
    const session = sessionOf(new Date(entryTime).getUTCHours());

    trades.push({
      coin,
      type: direction,
      entryPrice,
      slPrice,
      tpPrice,
      entryTime,
      exitPrice,
      exitTime,
      reason,
      pnlUsd,
      mfeR,
      maeR,
      volRatio,
      session,
      regime,
    });

    if (balance <= 0) break;
  }

  return trades;
}

// ── Data loading ──
function loadKlines(coin: string, interval: string): Kline[] | null {
  const suffix = interval === "15m" ? "Min15" : "Hour4";
  const count = interval === "15m" ? 18060 : 1160;
  const path = `/tmp/mexc-${coin}_USDT-${suffix}-${count}.json`;
  if (!fs.existsSync(path)) return null;
  try {
    return JSON.parse(fs.readFileSync(path, "utf8")) as Kline[];
  } catch {
    return null;
  }
}

// ── Main ──
console.log("═".repeat(80));
console.log(`  RAVS — Regime-Aligned Volume Spike · 90-day · $150 start · 2.5% risk`);
console.log(`  Filters: vol 2.5-5x + 4H regime + NY/London session + 0.7R trail floor`);
console.log("═".repeat(80));

const allTrades: Trade[] = [];
let pairsWithData = 0;
let pairsWithoutData: string[] = [];

for (const coin of PAIRS) {
  const k15 = loadKlines(coin, "15m");
  const k4h = loadKlines(coin, "4h");
  if (!k15 || !k4h) {
    pairsWithoutData.push(coin);
    continue;
  }
  pairsWithData++;
  const trades = backtest(coin, k15, k4h);
  allTrades.push(...trades);
}

if (pairsWithoutData.length > 0) {
  console.log(`\nMissing data: ${pairsWithoutData.join(", ")}`);
}

if (allTrades.length === 0) {
  console.log("\nNo trades generated. Check kline data availability.");
  process.exit(0);
}

// ── Stats ──
const wins = allTrades.filter(t => t.pnlUsd > 0);
const losses = allTrades.filter(t => t.pnlUsd <= 0);
const totalPnl = allTrades.reduce((s, t) => s + t.pnlUsd, 0);
const avgMfe = allTrades.reduce((s, t) => s + t.mfeR, 0) / allTrades.length;
const avgMae = allTrades.reduce((s, t) => s + t.maeR, 0) / allTrades.length;
const grossWins = wins.reduce((s, t) => s + t.pnlUsd, 0);
const grossLosses = Math.abs(losses.reduce((s, t) => s + t.pnlUsd, 0));
const pf = grossLosses > 0 ? grossWins / grossLosses : Infinity;

console.log(`\nPairs with data: ${pairsWithData}/${PAIRS.length}`);
console.log(`Total trades: ${allTrades.length}`);
console.log(`Win rate: ${(wins.length / allTrades.length * 100).toFixed(1)}%`);
console.log(`Total PnL: $${totalPnl.toFixed(2)}`);
console.log(`Profit factor: ${pf.toFixed(2)}`);
console.log(`Avg MFE: ${avgMfe.toFixed(2)}R | Avg MAE: ${avgMae.toFixed(2)}R`);
console.log(`Avg win: $${wins.length ? (grossWins / wins.length).toFixed(2) : 0} | Avg loss: $${losses.length ? (grossLosses / losses.length).toFixed(2) : 0}`);

// By regime
console.log("\n--- By Regime ---");
const regimes: Record<string, { trades: number; wins: number; pnl: number }> = {};
for (const t of allTrades) {
  const r = t.regime;
  if (!regimes[r]) regimes[r] = { trades: 0, wins: 0, pnl: 0 };
  regimes[r].trades++;
  regimes[r].pnl += t.pnlUsd;
  if (t.pnlUsd > 0) regimes[r].wins++;
}
for (const [r, d] of Object.entries(regimes).sort((a, b) => b[1].pnl - a[1].pnl)) {
  console.log(`  ${r}: ${d.trades}t WR:${(d.wins / d.trades * 100).toFixed(0)}% PNL:$${d.pnl.toFixed(2)}`);
}

// By session
console.log("\n--- By Session ---");
const sessions: Record<string, { trades: number; wins: number; pnl: number }> = {};
for (const t of allTrades) {
  const s = t.session;
  if (!sessions[s]) sessions[s] = { trades: 0, wins: 0, pnl: 0 };
  sessions[s].trades++;
  sessions[s].pnl += t.pnlUsd;
  if (t.pnlUsd > 0) sessions[s].wins++;
}
for (const [s, d] of Object.entries(sessions).sort((a, b) => b[1].pnl - a[1].pnl)) {
  console.log(`  ${s}: ${d.trades}t WR:${(d.wins / d.trades * 100).toFixed(0)}% PNL:$${d.pnl.toFixed(2)}`);
}

// By direction
console.log("\n--- By Direction ---");
const dirs: Record<string, { trades: number; wins: number; pnl: number }> = {};
for (const t of allTrades) {
  if (!dirs[t.type]) dirs[t.type] = { trades: 0, wins: 0, pnl: 0 };
  dirs[t.type].trades++;
  dirs[t.type].pnl += t.pnlUsd;
  if (t.pnlUsd > 0) dirs[t.type].wins++;
}
for (const [d, v] of Object.entries(dirs)) {
  console.log(`  ${d}: ${v.trades}t WR:${(v.wins / v.trades * 100).toFixed(0)}% PNL:$${v.pnl.toFixed(2)}`);
}

// By pair
console.log("\n--- By Pair ---");
const pairs: Record<string, { trades: number; wins: number; pnl: number }> = {};
for (const t of allTrades) {
  if (!pairs[t.coin]) pairs[t.coin] = { trades: 0, wins: 0, pnl: 0 };
  pairs[t.coin].trades++;
  pairs[t.coin].pnl += t.pnlUsd;
  if (t.pnlUsd > 0) pairs[t.coin].wins++;
}
for (const [c, d] of Object.entries(pairs).sort((a, b) => b[1].pnl - a[1].pnl)) {
  console.log(`  ${c}: ${d.trades}t WR:${(d.wins / d.trades * 100).toFixed(0)}% PNL:$${d.pnl.toFixed(2)}`);
}

// By exit reason
console.log("\n--- By Exit Reason ---");
const reasons: Record<string, { trades: number; pnl: number }> = {};
for (const t of allTrades) {
  if (!reasons[t.reason]) reasons[t.reason] = { trades: 0, pnl: 0 };
  reasons[t.reason].trades++;
  reasons[t.reason].pnl += t.pnlUsd;
}
for (const [r, d] of Object.entries(reasons).sort((a, b) => b[1].pnl - a[1].pnl)) {
  console.log(`  ${r}: ${d.trades}t PNL:$${d.pnl.toFixed(2)}`);
}

// Regime x Session
console.log("\n--- Regime x Session ---");
const rs: Record<string, { trades: number; wins: number; pnl: number }> = {};
for (const t of allTrades) {
  const key = `${t.regime}_${t.session}`;
  if (!rs[key]) rs[key] = { trades: 0, wins: 0, pnl: 0 };
  rs[key].trades++;
  rs[key].pnl += t.pnlUsd;
  if (t.pnlUsd > 0) rs[key].wins++;
}
for (const [k, d] of Object.entries(rs).sort((a, b) => b[1].pnl - a[1].pnl)) {
  console.log(`  ${k}: ${d.trades}t WR:${(d.wins / d.trades * 100).toFixed(0)}% PNL:$${d.pnl.toFixed(2)}`);
}

console.log("\n" + "═".repeat(80));
