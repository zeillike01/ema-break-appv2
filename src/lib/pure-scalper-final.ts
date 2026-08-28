/**
 * FINAL BEST CONFIG — detailed breakdown
 * TP=3.5R, 2h cooldown, next-bar entry, vol+session+adx
 */
import * as fs from "fs";
import * as path from "path";

const PAIRS = ["SOL", "ADA", "PEPE", "OP", "NEAR", "INJ", "ARB"];
const STARTING_CAPITAL = 150;
const FEE_BPS: Record<string, number> = {
  SOL: 18, ADA: 20, PEPE: 24, OP: 20,
  NEAR: 20, INJ: 22, DOGE: 24, ARB: 24,
};

interface Bar {
  time: number; openTime: number; closeTime: number;
  open: number; high: number; low: number; close: number; volume: number;
}

function loadBars(pair: string, tf: "Min1" | "Min5" | "Min15"): Bar[] {
  const fp = path.join("/tmp", `cand-${pair}-${tf}.json`);
  if (!fs.existsSync(fp)) return [];
  const raw = JSON.parse(fs.readFileSync(fp, "utf8"));
  if (!raw.time || !Array.isArray(raw.time)) return [];
  const isSeconds = tf === "Min15" && raw.time[0] < 1e12;
  return raw.time.map((t: number, i: number) => {
    const ms = isSeconds ? t * 1000 : t;
    return { time: ms, openTime: ms, closeTime: ms + (tf === "Min1" ? 60000 : tf === "Min5" ? 300000 : 900000),
      open: raw.open[i], high: raw.high[i], low: raw.low[i], close: raw.close[i], volume: raw.vol[i] };
  });
}

function ema(values: number[], period: number): number {
  if (values.length < period) return NaN;
  const mult = 2 / (period + 1);
  let r = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < values.length; i++) r = (values[i] - r) * mult + r;
  return r;
}

function sma(values: number[], period: number): number {
  if (values.length < period) return NaN;
  return values.slice(-period).reduce((a, b) => a + b, 0) / period;
}

function adxCalc(k5: Bar[], endIdx: number, period: number): number {
  if (endIdx < period + 2) return NaN;
  const dms: { plus: number; minus: number; tr: number }[] = [];
  for (let i = Math.max(1, endIdx - period * 3); i <= endIdx; i++) {
    const high = k5[i].high, low = k5[i].low;
    const prevHigh = k5[i-1].high, prevLow = k5[i-1].low, prevClose = k5[i-1].close;
    const tr = Math.max(high - low, Math.abs(high - prevClose), Math.abs(low - prevClose));
    const plusDM = high - prevHigh > prevLow - low ? Math.max(high - prevHigh, 0) : 0;
    const minusDM = prevLow - low > high - prevHigh ? Math.max(prevLow - low, 0) : 0;
    dms.push({ plus: plusDM, minus: minusDM, tr });
  }
  if (dms.length < period) return NaN;
  let smoothTR = dms.slice(0, period).reduce((s, d) => s + d.tr, 0);
  let smoothPlus = dms.slice(0, period).reduce((s, d) => s + d.plus, 0);
  let smoothMinus = dms.slice(0, period).reduce((s, d) => s + d.minus, 0);
  const dxArr: number[] = [];
  for (let i = period; i < dms.length; i++) {
    smoothTR = smoothTR - smoothTR / period + dms[i].tr;
    smoothPlus = smoothPlus - smoothPlus / period + dms[i].plus;
    smoothMinus = smoothMinus - smoothMinus / period + dms[i].minus;
    const diP = smoothPlus / smoothTR * 100;
    const diM = smoothMinus / smoothTR * 100;
    dxArr.push(Math.abs(diP - diM) / (diP + diM + 1e-10) * 100);
  }
  return sma(dxArr, period);
}

function isLondonOrNY(ts: number): boolean {
  const h = new Date(ts).getUTCHours();
  return (h >= 7 && h < 12) || (h >= 17 && h < 21);
}

function detectSignal(k5: Bar[], k15: Bar[], idx5: number) {
  if (idx5 < 30) return null;
  const c15 = k15.map(b => b.close);
  const ema50_15 = ema(c15, 50);
  if (isNaN(ema50_15)) return null;
  const lastPrice15 = c15[c15.length - 1];
  const trendUp = lastPrice15 > ema50_15;
  const trendDown = lastPrice15 < ema50_15;
  if (!trendUp && !trendDown) return null;

  const vols = k5.slice(Math.max(0, idx5 - 20), idx5 + 1).map(b => b.volume);
  const volSma = sma(vols, 20);
  if (isNaN(volSma) || k5[idx5].volume < volSma * 1.5) return null;
  if (!isLondonOrNY(k5[idx5].closeTime)) return null;
  const adxVal = adxCalc(k5, idx5, 14);
  if (isNaN(adxVal) || adxVal < 15 || adxVal > 45) return null;

  const c5 = k5.slice(0, idx5 + 1).map(b => b.close);
  const ema8_5 = ema(c5, 8);
  const ema21_5 = ema(c5, 21);
  if (isNaN(ema8_5) || isNaN(ema21_5)) return null;

  const last = k5[idx5];
  const lookback = k5.slice(Math.max(0, idx5 - 4), idx5 + 1);
  const zoneHigh = Math.max(ema8_5, ema21_5) * 1.001;
  const zoneLow = Math.min(ema8_5, ema21_5) * 0.999;
  if (!lookback.some(b => b.low <= zoneHigh && b.high >= zoneLow)) return null;

  if (trendUp) {
    if (last.close <= last.open) return null;
    if (last.close < ema8_5 * 0.998) return null;
    const range = last.high - last.low;
    if (range <= 0) return null;
    if ((last.close - last.low) / range < 0.5) return null;
    const recentLow = Math.min(...lookback.map(b => b.low));
    const sl = recentLow - last.close * 0.0005;
    const stopDist = last.close - sl;
    if (stopDist / last.close < 0.001 || stopDist / last.close > 0.012) return null;
    return { type: "LONG" as const, sl, stopDist, time: last.closeTime };
  } else {
    if (last.close >= last.open) return null;
    if (last.close > ema8_5 * 1.002) return null;
    const range = last.high - last.low;
    if (range <= 0) return null;
    if ((last.close - last.low) / range > 0.5) return null;
    const recentHigh = Math.max(...lookback.map(b => b.high));
    const sl = recentHigh + last.close * 0.0005;
    const stopDist = sl - last.close;
    if (stopDist / last.close < 0.001 || stopDist / last.close > 0.012) return null;
    return { type: "SHORT" as const, sl, stopDist, time: last.closeTime };
  }
}

function backtest(pair: string, tpR: number) {
  const k1 = loadBars(pair, "Min1");
  const k5 = loadBars(pair, "Min5");
  const k15 = loadBars(pair, "Min15");
  if (!k1.length || !k5.length || !k15.length) return { trades: [], balance: STARTING_CAPITAL };

  const startMs = k1[0].time;
  const k15f = k15.filter(b => b.time >= startMs - 900000);
  let balance = STARTING_CAPITAL;
  const trades: any[] = [];
  let current: any = null;
  let lastCloseTime = 0;
  let lastSignalBarTime = 0;
  const feeBps = FEE_BPS[pair] || 20;
  const COOLDOWN = 7200000;
  let fiveMinIdx = 0;
  let pendingSignal: any = null;

  for (let i = 0; i < k1.length; i++) {
    const bar = k1[i];
    while (fiveMinIdx < k5.length - 1 && k5[fiveMinIdx + 1].openTime <= bar.time) fiveMinIdx++;
    const k15Window = k15f.filter(b => b.closeTime <= bar.time).slice(-55);

    if (current) {
      let closed = false;
      if (current.side === "LONG") {
        if (bar.low <= current.sl) { current.exitPrice = current.sl; current.result = "LOSS"; closed = true; }
        else if (bar.high >= current.tp) { current.exitPrice = current.tp; current.result = "WIN"; closed = true; }
      } else {
        if (bar.high >= current.sl) { current.exitPrice = current.sl; current.result = "LOSS"; closed = true; }
        else if (bar.low <= current.tp) { current.exitPrice = current.tp; current.result = "WIN"; closed = true; }
      }
      if (closed) {
        current.exitTime = bar.time;
        const stopDist = current.side === "LONG" ? current.entry - current.sl : current.sl - current.entry;
        const riskUsd = balance * 0.005;
        current.pnlUsd = current.result === "WIN" ? riskUsd * tpR : -riskUsd;
        const notional = riskUsd / (stopDist / current.entry);
        current.feesUsd = notional * feeBps / 10000;
        current.pnlUsd -= current.feesUsd;
        balance += current.pnlUsd;
        trades.push({ ...current });
        lastCloseTime = current.exitTime;
        current = null;
      }
    }

    if (!current && pendingSignal && bar.time >= pendingSignal.entryTime) {
      const sig = pendingSignal;
      const slipEntry = sig.side === "LONG"
        ? bar.open * (1 + feeBps / 20000)
        : bar.open * (1 - feeBps / 20000);
      current = {
        side: sig.side, entry: slipEntry, sl: sig.sl,
        tp: sig.side === "LONG" ? slipEntry + sig.stopDist * tpR : slipEntry - sig.stopDist * tpR,
        entryTime: bar.time,
      };
      pendingSignal = null;
    }

    if (!current && !pendingSignal && bar.time - lastCloseTime >= COOLDOWN) {
      const prev5 = fiveMinIdx > 0 ? k5[fiveMinIdx - 1] : null;
      if (prev5 && prev5.closeTime === bar.time && prev5.time !== lastSignalBarTime) {
        const sig = detectSignal(k5, k15Window, fiveMinIdx - 1);
        if (sig) {
          lastSignalBarTime = prev5.time;
          pendingSignal = { ...sig, entryTime: bar.time + 60000 };
        }
      }
    }
  }

  if (current) {
    const lastBar = k1[k1.length - 1];
    current.exitPrice = lastBar.close;
    current.exitTime = lastBar.time;
    current.result = "FORCE";
    const stopDist = current.side === "LONG" ? current.entry - current.sl : current.sl - current.entry;
    const riskUsd = balance * 0.005;
    const fav = current.side === "LONG"
      ? (current.exitPrice - current.entry) / stopDist
      : (current.entry - current.exitPrice) / stopDist;
    current.pnlUsd = riskUsd * fav;
    const notional = riskUsd / (stopDist / current.entry);
    current.feesUsd = notional * feeBps / 10000;
    current.pnlUsd -= current.feesUsd;
    balance += current.pnlUsd;
    trades.push({ ...current });
  }

  return { trades, balance };
}

// ── Run best config ──
const TP_R = 3.5;

console.log("╔══════════════════════════════════════════════════════════╗");
console.log("║   PURE SCALPER v3 — BEST CONFIG BREAKDOWN              ║");
console.log(`║   TP: ${TP_R}R | Next-bar entry | Vol+Session+ADX | 2h CD  ║`);
console.log("╚══════════════════════════════════════════════════════════╝\n");

let totalPnl = 0;
let totalTrades = 0;
let totalWins = 0;
let totalFees = 0;

for (const pair of PAIRS) {
  const { trades, balance } = backtest(pair, TP_R);
  const pnl = balance - STARTING_CAPITAL;
  totalPnl += pnl;
  totalTrades += trades.length;
  totalWins += trades.filter((t: any) => t.result === "WIN").length;
  totalFees += trades.reduce((s: number, t: any) => s + (t.feesUsd || 0), 0);

  const wins = trades.filter((t: any) => t.result === "WIN").length;
  const losses = trades.filter((t: any) => t.result === "LOSS").length;
  const forced = trades.filter((t: any) => t.result === "FORCE").length;
  const wr = trades.length ? (wins / trades.length * 100).toFixed(1) : "0";

  // Avg R for winners
  const winR = trades.filter((t: any) => t.result === "WIN").map((t: any) => {
    const sd = t.side === "LONG" ? t.entry - t.sl : t.sl - t.entry;
    return ((t.exitPrice - t.entry) / (t.side === "LONG" ? 1 : -1)) / sd;
  });
  const avgWinR = winR.length ? (winR.reduce((a: number, b: number) => a + b, 0) / winR.length).toFixed(2) : "0";

  console.log(`${pair.padEnd(6)} ${trades.length}t  ${wins}W/${losses}L/${forced}F  ${wr}% WR  AvgWinR=${avgWinR}  PnL=$${pnl.toFixed(2).padStart(8)}  Fees=$${trades.reduce((s: number, t: any) => s + (t.feesUsd || 0), 0).toFixed(2)}`);
}

console.log("\n" + "─".repeat(65));
const overallWR = totalTrades ? (totalWins / totalTrades * 100).toFixed(1) : "0";
console.log(`TOTAL: ${totalTrades} trades  ${totalWins}W  ${overallWR}% WR  PnL=$${totalPnl.toFixed(2)}  Fees=$${totalFees.toFixed(2)}`);

// Max drawdown
let peak = STARTING_CAPITAL * PAIRS.length, maxDD = 0;
let bal = STARTING_CAPITAL * PAIRS.length;
// Approximate: aggregate all trades sorted by time
const allTrades: any[] = [];
for (const pair of PAIRS) {
  const { trades } = backtest(pair, TP_R);
  allTrades.push(...trades);
}
allTrades.sort((a: any, b: any) => a.entryTime - b.entryTime);
bal = STARTING_CAPITAL * PAIRS.length;
peak = bal;
for (const t of allTrades) {
  bal += t.pnlUsd || 0;
  if (bal > peak) peak = bal;
  const dd = (peak - bal) / peak * 100;
  if (dd > maxDD) maxDD = dd;
}

console.log(`\nMax Drawdown: ${maxDD.toFixed(1)}%`);
console.log(`Capital: $${(STARTING_CAPITAL * PAIRS.length)} → $${(STARTING_CAPITAL * PAIRS.length + totalPnl).toFixed(2)}`);
console.log(`Monthly Return: ${(totalPnl / (STARTING_CAPITAL * PAIRS.length) * 100).toFixed(1)}%`);
