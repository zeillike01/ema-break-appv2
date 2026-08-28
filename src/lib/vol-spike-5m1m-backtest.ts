/**
 * 5M + 1M VOLUME SPIKE SCALPER BACKTEST
 *
 * All 17 rules from the spec, including:
 * - 15m trend filter + chop detection
 * - 5m volume spike (2× SMA20)
 * - 5m volatility filter (0.4-0.8% ATR)
 * - Key-level proximity filter
 * - VWAP filter
 * - ADX filter (20-40)
 * - 1m entry trigger (swing break + volume confirmation)
 * - Signal expiration (15 min)
 * - Conservative intrabar ordering (SL wins ties)
 * - Fees, slippage, funding
 * - Cooldown sweep (30m/1h/2h/3h)
 *
 * Usage: bun run src/lib/vol-spike-5m1m-backtest.ts
 */

import * as fs from "fs";

// ── Pairs & Config ──
const PAIRS = ["SOL", "ADA", "PEPE", "OP", "NEAR", "INJ", "DOGE", "ARB"];

// ── Fees & Slippage Model ──
const SLIPPAGE_BPS: Record<string, number> = {
  SOL: 5, ADA: 8, PEPE: 12, OP: 8,
  NEAR: 8, INJ: 10, DOGE: 8, ARB: 8,
};
const TAKER_FEE_PCT = 0.06; // 0.06% per side
const FUNDING_RATE = 0.01;  // ~0.01% per 8h (conservative)

// ── OKX Data Fetcher ──
const OKX_BASE = "https://www.okx.com/api/v5/market";
const FETCH_DELAY_MS = 150;

async function fetchOKXCandles(instId: string, bar: string, totalCandles: number): Promise<any[]> {
  const allRows: any[] = [];
  let after = 0; // no after = latest
  const pageSize = 100; // history endpoint max
  const maxBatches = Math.ceil(totalCandles / pageSize);

  // Use history endpoint for deep data, market endpoint for recent
  const historyUrl = `${OKX_BASE}/history-candles`;
  const marketUrl = `${OKX_BASE}/candles`;

  for (let batch = 0; batch < maxBatches; batch++) {
    // First 5 batches from market (most recent), rest from history
    const baseUrl = batch < 5 ? marketUrl : historyUrl;
    let url = `${baseUrl}?instId=${instId}&bar=${bar}&limit=${pageSize}`;
    if (after > 0) url += `&after=${after}`;

    const res = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" } });
    if (!res.ok) {
      console.log(`    Batch ${batch} HTTP ${res.status}`);
      break;
    }
    const json = await res.json() as any;
    const rows = json?.data ?? [];
    if (rows.length === 0) break;

    allRows.push(...rows);
    after = parseInt(rows[rows.length - 1][0]) - 1;

    if (rows.length < pageSize) break;
    await new Promise(r => setTimeout(r, FETCH_DELAY_MS));
  }

  return allRows;
}

function okxToKlines(raw: any[]): any[] {
  return raw
    .map((r: any) => ({
      time: parseInt(r[0]),
      open: parseFloat(r[1]),
      high: parseFloat(r[2]),
      low: parseFloat(r[3]),
      close: parseFloat(r[4]),
      vol: parseFloat(r[5]),
    }))
    .sort((a: any, b: any) => a.time - b.time)
    .filter((v: any, i: number, arr: any[]) =>
      i === 0 || v.time !== arr[i - 1].time
    );
}

// ── Technical Indicators ──
function ema(data: number[], period: number): number[] {
  const k = 2 / (period + 1);
  const out: number[] = [data[0]];
  for (let i = 1; i < data.length; i++) {
    out.push(data[i] * k + out[i - 1] * (1 - k));
  }
  return out;
}

function sma(data: number[], period: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < data.length; i++) {
    if (i < period - 1) { out.push(NaN); continue; }
    let sum = 0;
    for (let j = i - period + 1; j <= i; j++) sum += data[j];
    out.push(sum / period);
  }
  return out;
}

function atr(klines: any[], period: number): number[] {
  const trs: number[] = [];
  for (let i = 0; i < klines.length; i++) {
    if (i === 0) {
      trs.push(klines[i].high - klines[i].low);
    } else {
      const hl = klines[i].high - klines[i].low;
      const hc = Math.abs(klines[i].high - klines[i - 1].close);
      const lc = Math.abs(klines[i].low - klines[i - 1].close);
      trs.push(Math.max(hl, hc, lc));
    }
  }
  return ema(trs, period);
}

function adx(klines: any[], period: number): number[] {
  if (klines.length < period * 2) return klines.map(() => NaN);

  const plusDM: number[] = [];
  const minusDM: number[] = [];
  const trs: number[] = [];

  for (let i = 1; i < klines.length; i++) {
    const upMove = klines[i].high - klines[i - 1].high;
    const downMove = klines[i - 1].low - klines[i].low;
    plusDM.push(upMove > downMove && upMove > 0 ? upMove : 0);
    minusDM.push(downMove > upMove && downMove > 0 ? downMove : 0);
    const hl = klines[i].high - klines[i].low;
    const hc = Math.abs(klines[i].high - klines[i - 1].close);
    const lc = Math.abs(klines[i].low - klines[i - 1].close);
    trs.push(Math.max(hl, hc, lc));
  }

  const smoothPlus = ema(plusDM, period);
  const smoothMinus = ema(minusDM, period);
  const smoothTR = ema(trs, period);

  const dx: number[] = [];
  for (let i = 0; i < smoothPlus.length; i++) {
    const diPlus = smoothTR[i] > 0 ? (smoothPlus[i] / smoothTR[i]) * 100 : 0;
    const diMinus = smoothTR[i] > 0 ? (smoothMinus[i] / smoothTR[i]) * 100 : 0;
    const diSum = diPlus + diMinus;
    dx.push(diSum > 0 ? (Math.abs(diPlus - diMinus) / diSum) * 100 : 0);
  }

  // ADX = EMA of DX
  const adxOut = ema(dx, period);
  // Prepend NaN for alignment
  return [NaN, ...adxOut];
}

function vwap(klines: any[], startIdx: number): number[] {
  const out: number[] = [];
  let cumPV = 0;
  let cumVol = 0;
  for (let i = 0; i < klines.length; i++) {
    const tp = (klines[i].high + klines[i].low + klines[i].close) / 3;
    cumPV += tp * klines[i].vol;
    cumVol += klines[i].vol;
    out.push(cumVol > 0 ? cumPV / cumVol : klines[i].close);
  }
  return out;
}

// ── Pivot Detection (for swing highs/lows) ──
function findSwingHighs(klines: any[], lookback: number = 5): { idx: number; price: number }[] {
  const swings: { idx: number; price: number }[] = [];
  for (let i = lookback; i < klines.length - lookback; i++) {
    let isHigh = true;
    for (let j = 1; j <= lookback; j++) {
      if (klines[i].high < klines[i - j].high || klines[i].high < klines[i + j].high) {
        isHigh = false;
        break;
      }
    }
    if (isHigh) swings.push({ idx: i, price: klines[i].high });
  }
  return swings;
}

function findSwingLows(klines: any[], lookback: number = 5): { idx: number; price: number }[] {
  const swings: { idx: number; price: number }[] = [];
  for (let i = lookback; i < klines.length - lookback; i++) {
    let isLow = true;
    for (let j = 1; j <= lookback; j++) {
      if (klines[i].low > klines[i - j].low || klines[i].low > klines[i + j].low) {
        isLow = false;
        break;
      }
    }
    if (isLow) swings.push({ idx: i, price: klines[i].low });
  }
  return swings;
}

// ── Chop Detection ──
function countEmaCrosses(closes: number[], ema50: number[], lookbackBars: number): number {
  let crosses = 0;
  for (let i = closes.length - lookbackBars; i < closes.length - 1; i++) {
    if (i < 0) continue;
    const aboveNow = closes[i] > ema50[i];
    const abovePrev = closes[i - 1] > ema50[i - 1];
    if (aboveNow !== abovePrev) crosses++;
  }
  return crosses;
}

// ── Key Level Detection ──
function getKeyLevels(k15: any[], k5: any[], k15Idx: number, k5Idx: number): number[] {
  const levels: number[] = [];
  
  // 1H highs/lows (last 4 15m bars = 1H)
  const h1Start = Math.max(0, k15Idx - 4);
  for (let i = h1Start; i < k15Idx; i++) {
    levels.push(k15[i].high);
    levels.push(k15[i].low);
  }

  // 4H highs/lows (last 16 15m bars = 4H)
  const h4Start = Math.max(0, k15Idx - 16);
  let h4High = -Infinity, h4Low = Infinity;
  for (let i = h4Start; i < k15Idx; i++) {
    if (k15[i].high > h4High) h4High = k15[i].high;
    if (k15[i].low < h4Low) h4Low = k15[i].low;
  }
  levels.push(h4High, h4Low);

  // 5m swing high/low (last 20 5m bars)
  const swStart = Math.max(0, k5Idx - 20);
  const swSlice = k5.slice(swStart, k5Idx + 1);
  const highs = findSwingHighs(swSlice, 3);
  const lows = findSwingLows(swSlice, 3);
  for (const h of highs) levels.push(h.price);
  for (const l of lows) levels.push(l.price);

  return levels;
}

function isNearKeyLevel(price: number, levels: number[], thresholdPct: number = 0.15): boolean {
  for (const level of levels) {
    const dist = Math.abs(price - level) / price * 100;
    if (dist <= thresholdPct) return true;
  }
  return false;
}

// ── Session Detection ──
function sessionHour(ms: number): number {
  return new Date(ms).getUTCHours();
}

// ── Trade Type ──
type Trade = {
  pair: string;
  type: "LONG" | "SHORT";
  entryPrice: number;
  slPrice: number;
  tpPrice: number;
  exitPrice: number;
  entryTime: number;
  exitTime: number;
  pnlUsd: number;
  pnlR: number;
  reason: string;
  mfeR: number;
  maeR: number;
  fees: number;
  slippage: number;
  fundingPaid: number;
  session: string;
};

// ── Position Sizing ──
function calcPositionSize(
  balance: number, entry: number, sl: number, leverage: number
): { sizeCoin: number; notional: number; margin: number } {
  const riskPct = 0.005;
  const riskUsd = balance * riskPct;
  const stopDistPct = Math.abs(entry - sl) / entry;
  if (stopDistPct <= 0) return { sizeCoin: 0, notional: 0, margin: 0 };
  const notional = riskUsd / stopDistPct;
  const sizeCoin = notional / entry;
  const margin = notional / leverage;
  return { sizeCoin, notional, margin };
}

// ── Main Backtest Engine ──
function runBacktest(
  k1: any[], k5: any[], k15: any[],
  pair: string, cooldownMinutes: number
): Trade[] {
  const trades: Trade[] = [];
  let balance = 150;
  const leverage = 100;
  const slipBps = SLIPPAGE_BPS[pair] ?? 10;

  // Build indicators on 5m
  const closes5 = k5.map(k => k.close);
  const volSma5 = sma(k5.map(k => k.vol), 20);
  const atr5 = atr(k5, 14);
  const adx5 = adx(k5, 14);
  const vwap5 = vwap(k5, 0);

  // Build indicators on 15m
  const closes15 = k15.map(k => k.close);
  const ema50_15 = ema(closes15, 50);

  // Build indicators on 1m
  const volSma1 = sma(k1.map(k => k.vol), 20);

  // Time maps for fast lookup
  const k5TimeMap = new Map<number, number>(); // time -> index
  for (let i = 0; i < k5.length; i++) k5TimeMap.set(k5[i].time, i);
  const k15TimeMap = new Map<number, number>();
  for (let i = 0; i < k15.length; i++) k15TimeMap.set(k15[i].time, i);
  const k1TimeMap = new Map<number, number>();
  for (let i = 0; i < k1.length; i++) k1TimeMap.set(k1[i].time, i);

  let inPosition = false;
  let cur: Partial<Trade> & { riskDist?: number; sizeCoin?: number; notional?: number } = {};
  let lastTradeTime = 0;
  let setupTime = 0; // when 5m signal appeared
  let setupData: any = null;

  // We iterate 1m candles
  for (let i = 60; i < k1.length; i++) {
    const bar1 = k1[i];
    const now = bar1.time;

    // ── Resolve open trade ──
    if (inPosition && cur.entryPrice) {
      const riskDist = cur.riskDist!;
      const isLong = cur.type === "LONG";
      const sizeCoin = cur.sizeCoin!;

      let mfeR = cur.mfeR ?? 0;
      let maeR = cur.maeR ?? 0;

      // Update MFE/MAE
      const fav = isLong
        ? (bar1.high - cur.entryPrice!) / riskDist
        : (cur.entryPrice! - bar1.low) / riskDist;
      const adv = isLong
        ? (cur.entryPrice! - bar1.low) / riskDist
        : (bar1.high - cur.entryPrice!) / riskDist;
      if (fav > mfeR) mfeR = fav;
      if (adv > maeR) maeR = adv;

      // Check SL/TP — conservative: SL wins if both touched
      const slHit = isLong ? bar1.low <= cur.slPrice! : bar1.high >= cur.slPrice!;
      const tpHit = isLong ? bar1.high >= cur.tpPrice! : bar1.low <= cur.tpPrice!;

      if (slHit) {
        const exitPrice = isLong
          ? cur.slPrice! * (1 - slipBps / 10000)
          : cur.slPrice! * (1 + slipBps / 10000);
        const pnlR = -1;
        const entrySlip = cur.entryPrice! * slipBps / 10000;
        const exitSlip = Math.abs(exitPrice - cur.slPrice!);
        const fees = (cur.notional! * TAKER_FEE_PCT * 2) / 100;
        const holdBars = Math.floor((now - cur.entryTime!) / 300000);
        const funding = cur.notional! * (FUNDING_RATE / 100) * Math.ceil(holdBars / 96);
        const pnlUsd = balance * 0.005 * pnlR - fees - entrySlip * sizeCoin - exitSlip * sizeCoin - funding;
        balance += pnlUsd;
        trades.push({
          pair, type: cur.type!, entryPrice: cur.entryPrice!, slPrice: cur.slPrice!,
          tpPrice: cur.tpPrice!, exitPrice, entryTime: cur.entryTime!, exitTime: now,
          pnlUsd, pnlR, reason: tpHit ? "SL wins tie" : "Stop Loss",
          mfeR, maeR, fees, slippage: (entrySlip + exitSlip) * sizeCoin, fundingPaid: funding,
          session: cur.session!,
        });
        inPosition = false;
        lastTradeTime = now;
        continue;
      }

      if (tpHit) {
        const exitPrice = isLong
          ? cur.tpPrice! * (1 + slipBps / 10000)
          : cur.tpPrice! * (1 - slipBps / 10000);
        const pnlR = 2;
        const entrySlip = cur.entryPrice! * slipBps / 10000;
        const exitSlip = Math.abs(exitPrice - cur.tpPrice!);
        const fees = (cur.notional! * TAKER_FEE_PCT * 2) / 100;
        const holdBars = Math.floor((now - cur.entryTime!) / 300000);
        const funding = cur.notional! * (FUNDING_RATE / 100) * Math.ceil(holdBars / 96);
        const pnlUsd = balance * 0.005 * pnlR - fees - entrySlip * sizeCoin - exitSlip * sizeCoin - funding;
        balance += pnlUsd;
        trades.push({
          pair, type: cur.type!, entryPrice: cur.entryPrice!, slPrice: cur.slPrice!,
          tpPrice: cur.tpPrice!, exitPrice, entryTime: cur.entryTime!, exitTime: now,
          pnlUsd, pnlR, reason: "Take Profit",
          mfeR, maeR, fees, slippage: (entrySlip + exitSlip) * sizeCoin, fundingPaid: funding,
          session: cur.session!,
        });
        inPosition = false;
        lastTradeTime = now;
        continue;
      }

      cur.mfeR = mfeR;
      cur.maeR = maeR;

      // Check signal expiration
      if (setupTime > 0 && now - setupTime > 15 * 60000) {
        setupTime = 0;
        setupData = null;
      }
      continue;
    }

    // ── Check 5m setup ──
    // Find the latest closed 5m bar
    let k5Idx = -1;
    for (let j = k5.length - 1; j >= 0; j--) {
      if (k5[j].time + 300000 <= now) { k5Idx = j; break; }
    }
    if (k5Idx < 25) continue;

    // Find latest closed 15m bar
    let k15Idx = -1;
    for (let j = k15.length - 1; j >= 0; j--) {
      if (k15[j].time + 900000 <= now) { k15Idx = j; break; }
    }
    if (k15Idx < 50) continue;

    const bar5 = k5[k5Idx];
    const bar15 = k15[k15Idx];

    // ── Rule 3: 15m Trend Filter ──
    const trend15 = bar15.close > ema50_15[k15Idx] ? "LONG" : "SHORT";
    // Chop detection: 3+ crosses in last 8 bars
    const crosses = countEmaCrosses(closes15, ema50_15, 8);
    if (crosses >= 3) continue;

    // ── Rule 4: 5m Volume Spike ──
    if (k5Idx < 20) continue;
    const volRatio = bar5.vol / volSma5[k5Idx];
    if (volRatio < 2.0) continue;

    const range5 = bar5.high - bar5.low;
    if (range5 <= 0) continue;
    const body5 = Math.abs(bar5.close - bar5.open);
    const bodyRatio = body5 / range5;
    if (bodyRatio < 0.30 || bodyRatio > 0.70) continue;

    // ── Rule 5: 5m Volatility Filter ──
    const atrPct = (atr5[k5Idx] / bar5.close) * 100;
    if (atrPct < 0.40 || atrPct > 0.80) continue;

    // ── Rule 7: VWAP Filter ──
    const vwapVal = vwap5[k5Idx];
    const vwapDist = Math.abs(bar5.close - vwapVal) / bar5.close * 100;
    if (vwapDist < 0.05) continue; // too close to VWAP — skip
    const aboveVwap = bar5.close > vwapVal;

    // ── Rule 6: Key-Level Filter ──
    const levels = getKeyLevels(k15, k5, k15Idx, k5Idx);
    if (!isNearKeyLevel(bar5.close, levels, 0.15)) continue;

    // ── Rule 8: ADX Filter ──
    const adxVal = adx5[k5Idx];
    if (isNaN(adxVal) || adxVal < 20 || adxVal > 40) continue;

    // ── Rule 9: Direction ──
    const bar5Bullish = bar5.close > bar5.open;
    let direction: "LONG" | "SHORT" | null = null;

    if (trend15 === "LONG" && bar5Bullish && aboveVwap) {
      direction = "LONG";
    } else if (trend15 === "SHORT" && !bar5Bullish && !aboveVwap) {
      direction = "SHORT";
    }
    if (!direction) continue;

    // Store setup — now wait for 1m trigger
    if (setupTime === 0 || now - setupTime > 15 * 60000) {
      setupTime = now;
      setupData = { direction, bar5, k5Idx, k15Idx, vwapVal, levels, adxVal, atrPct, volRatio };
    }

    if (!setupData || setupData.direction !== direction) continue;

    // ── Rule 10: 1m Entry Trigger ──
    // Find the 1m bar index
    let k1Idx = -1;
    for (let j = k1.length - 1; j >= 0; j--) {
      if (k1[j].time <= now) { k1Idx = j; break; }
    }
    if (k1Idx < 25) continue;

    // Find most recent 1m swing high/low
    const recent1m = k1.slice(Math.max(0, k1Idx - 20), k1Idx + 1);
    const swingHighs = findSwingHighs(recent1m, 3);
    const swingLows = findSwingLows(recent1m, 3);

    let trigger = false;
    if (direction === "LONG" && swingHighs.length > 0) {
      const lastSwingHigh = swingHighs[swingHighs.length - 1].price;
      if (bar1.close > lastSwingHigh && volSma1[k1Idx] > 0 && bar1.vol > volSma1[k1Idx]) {
        trigger = true;
      }
    } else if (direction === "SHORT" && swingLows.length > 0) {
      const lastSwingLow = swingLows[swingLows.length - 1].price;
      if (bar1.close < lastSwingLow && volSma1[k1Idx] > 0 && bar1.vol > volSma1[k1Idx]) {
        trigger = true;
      }
    }

    if (!trigger) continue;

    // ── Rule 12: Stop Loss ──
    let slPrice: number;
    if (direction === "LONG") {
      const recentLow = Math.min(...recent1m.map(k => k.low));
      slPrice = recentLow * (1 - 0.0005); // 0.05% buffer
    } else {
      const recentHigh = Math.max(...recent1m.map(k => k.high));
      slPrice = recentHigh * (1 + 0.0005);
    }

    const entryPrice = direction === "LONG"
      ? bar1.close * (1 + slipBps / 10000)
      : bar1.close * (1 - slipBps / 10000);

    const stopDistPct = Math.abs(entryPrice - slPrice) / entryPrice * 100;
    if (stopDistPct < 0.10 || stopDistPct > 1.00) continue;

    // ── Rule 13: Take Profit ──
    const riskDist = Math.abs(entryPrice - slPrice);
    const tpPrice = direction === "LONG"
      ? entryPrice + 2 * riskDist
      : entryPrice - 2 * riskDist;

    // Cooldown check
    if (now - lastTradeTime < cooldownMinutes * 60000) continue;

    // ── Rule 2: Position Sizing ──
    const { sizeCoin, notional, margin } = calcPositionSize(balance, entryPrice, slPrice, leverage);
    if (sizeCoin <= 0 || margin > balance) continue;

    // Enter trade
    inPosition = true;
    cur = {
      type: direction,
      entryPrice,
      slPrice,
      tpPrice,
      entryTime: now,
      riskDist,
      sizeCoin,
      notional,
      mfeR: 0,
      maeR: 0,
      session: `${sessionHour(now)}h`,
    };
    setupTime = 0;
    setupData = null;
  }

  // Force close at end
  if (inPosition && cur.entryPrice) {
    const lastBar = k1[k1.length - 1];
    const riskDist = cur.riskDist!;
    const isLong = cur.type === "LONG";
    const fav = isLong
      ? (lastBar.close - cur.entryPrice!) / riskDist
      : (cur.entryPrice! - lastBar.close) / riskDist;
    const pnlR = fav;
    const fees = (cur.notional! * TAKER_FEE_PCT * 2) / 100;
    const pnlUsd = balance * 0.005 * pnlR - fees;
    trades.push({
      pair, type: cur.type!, entryPrice: cur.entryPrice!, slPrice: cur.slPrice!,
      tpPrice: cur.tpPrice!, exitPrice: lastBar.close, entryTime: cur.entryTime!,
      exitTime: lastBar.time, pnlUsd, pnlR, reason: "Force Close",
      mfeR: cur.mfeR ?? 0, maeR: cur.maeR ?? 0, fees, slippage: 0, fundingPaid: 0,
      session: cur.session!,
    });
  }

  return trades;
}

// ── Metrics ──
function calcMetrics(trades: Trade[], startBalance: number) {
  const closed = trades.filter(t => t.reason !== "Force Close");
  if (closed.length === 0) return null;

  const wins = closed.filter(t => t.pnlUsd > 0);
  const losses = closed.filter(t => t.pnlUsd <= 0);
  const totalPnl = closed.reduce((s, t) => s + t.pnlUsd, 0);
  const grossWin = wins.reduce((s, t) => s + t.pnlUsd, 0);
  const grossLoss = Math.abs(losses.reduce((s, t) => s + t.pnlUsd, 0));
  const totalFees = closed.reduce((s, t) => s + t.fees, 0);
  const totalSlippage = closed.reduce((s, t) => s + t.slippage, 0);
  const totalFunding = closed.reduce((s, t) => s + t.fundingPaid, 0);

  // Expectancy
  const avgWin = wins.length ? grossWin / wins.length : 0;
  const avgLoss = losses.length ? grossLoss / losses.length : 0;
  const expectancy = (wins.length / closed.length) * avgWin - (losses.length / closed.length) * avgLoss;

  // Max drawdown
  let peak = startBalance;
  let maxDD = 0;
  let bal = startBalance;
  for (const t of closed) {
    bal += t.pnlUsd;
    if (bal > peak) peak = bal;
    const dd = (peak - bal) / peak * 100;
    if (dd > maxDD) maxDD = dd;
  }

  // Longest losing streak
  let maxStreak = 0, streak = 0;
  for (const t of closed) {
    if (t.pnlUsd <= 0) { streak++; if (streak > maxStreak) maxStreak = streak; }
    else streak = 0;
  }

  // Sharpe & Sortino (simplified: daily returns)
  const returns = closed.map(t => t.pnlUsd / startBalance);
  const avgReturn = returns.reduce((s, r) => s + r, 0) / returns.length;
  const stdDev = Math.sqrt(returns.reduce((s, r) => s + (r - avgReturn) ** 2, 0) / returns.length);
  const downside = returns.filter(r => r < 0);
  const downsideDev = downside.length
    ? Math.sqrt(downside.reduce((s, r) => s + r ** 2, 0) / downside.length)
    : 0.001;
  const sharpe = stdDev > 0 ? (avgReturn / stdDev) * Math.sqrt(252) : 0;
  const sortino = downsideDev > 0 ? (avgReturn / downsideDev) * Math.sqrt(252) : 0;

  return {
    trades: closed.length,
    wins: wins.length,
    losses: losses.length,
    winRate: (wins.length / closed.length * 100),
    totalPnl,
    finalCapital: startBalance + totalPnl,
    profitFactor: grossLoss > 0 ? grossWin / grossLoss : 999,
    expectancy,
    avgR: closed.reduce((s, t) => s + t.pnlR, 0) / closed.length,
    maxDrawdown: maxDD,
    longestLosingStreak: maxStreak,
    sharpe,
    sortino,
    totalFees,
    totalSlippage,
    totalFunding,
    feesAsPctGross: grossWin > 0 ? (totalFees / grossWin * 100) : 0,
    avgMfeR: closed.reduce((s, t) => s + t.mfeR, 0) / closed.length,
    avgMaeR: closed.reduce((s, t) => s + t.maeR, 0) / closed.length,
  };
}

// ── Main ──
async function main() {
  console.log("═══════════════════════════════════════════════════════════════");
  console.log("  5M + 1M VOLUME SPIKE SCALPER — 30 DAY BACKTEST");
  console.log("═══════════════════════════════════════════════════════════════");
  console.log("  Risk: 0.5% | Leverage: 100x | TP: 2R | Fees: 0.06% + slippage");
  console.log("  Filters: 15m trend | 5m vol≥2× | ATR 0.4-0.8% | ADX 20-40");
  console.log("           Key levels | VWAP | 1m trigger + volume");
  console.log("");

  // ── Fetch data ──
  const data: Record<string, { k1: any[]; k5: any[]; k15: any[] }> = {};

  for (const pair of PAIRS) {
    const instId = `${pair}-USDT`;
    console.log(`Fetching ${pair}...`);

    const k1Path = `/tmp/cand-${pair}-Min1.json`;
    const k5Path = `/tmp/cand-${pair}-Min5.json`;
    const k15Path = `/tmp/cand-${pair}-Min15.json`;

    let k1: any[], k5: any[], k15: any[];

    // 1m data (~45000 candles for 30d)
    if (fs.existsSync(k1Path)) {
      const raw = JSON.parse(fs.readFileSync(k1Path, "utf8"));
      k1 = raw.time ? raw.time.map((t: number, i: number) => ({
        time: t, open: raw.open[i], high: raw.high[i],
        low: raw.low[i], close: raw.close[i], vol: raw.vol[i],
      })) : raw;
      console.log(`  1m: cached (${k1.length} candles)`);
    } else {
      console.log(`  1m: fetching...`);
      const raw = await fetchOKXCandles(instId, "1m", 45000);
      k1 = okxToKlines(raw);
      fs.writeFileSync(k1Path, JSON.stringify(k1));
      console.log(`  1m: ${k1.length} candles`);
    }

    // 5m data (~9000 candles for 30d)
    if (fs.existsSync(k5Path)) {
      const raw = JSON.parse(fs.readFileSync(k5Path, "utf8"));
      k5 = raw.time ? raw.time.map((t: number, i: number) => ({
        time: t, open: raw.open[i], high: raw.high[i],
        low: raw.low[i], close: raw.close[i], vol: raw.vol[i],
      })) : raw;
      console.log(`  5m: cached (${k5.length} candles)`);
    } else {
      console.log(`  5m: fetching...`);
      const raw = await fetchOKXCandles(instId, "5m", 9000);
      k5 = okxToKlines(raw);
      fs.writeFileSync(k5Path, JSON.stringify(k5));
      console.log(`  5m: ${k5.length} candles`);
    }

    // 15m data
    if (!fs.existsSync(k15Path)) {
      console.log(`  15m: MISSING — skipping ${pair}`);
      continue;
    }
    const k15Raw = JSON.parse(fs.readFileSync(k15Path, "utf8"));
    if (k15Raw.time) {
      k15 = k15Raw.time.map((t: number, i: number) => ({
        // Normalize: 15m cached data may be in seconds, convert to ms
        time: t < 1e12 ? t * 1000 : t,
        open: k15Raw.open[i], high: k15Raw.high[i],
        low: k15Raw.low[i], close: k15Raw.close[i], vol: k15Raw.vol[i],
      }));
    } else {
      k15 = k15Raw;
    }
    console.log(`  15m: ${k15.length} candles`);

    if (k1.length < 100 || k5.length < 100) {
      console.log(`  SKIPPING ${pair} — insufficient 1m/5m data`);
      continue;
    }

    data[pair] = { k1, k5, k15 };
  }

  // ── Run backtest with different cooldowns ──
  const cooldowns = [30, 60, 120, 180]; // minutes

  for (const cooldown of cooldowns) {
    console.log(`\n═══════════════════════════════════════════════════════════════`);
    console.log(`  COOLDOWN: ${cooldown} minutes`);
    console.log(`═══════════════════════════════════════════════════════════════`);

    const allTrades: Trade[] = [];
    for (const pair of PAIRS) {
      const d = data[pair];
      if (!d) continue;
      const trades = runBacktest(d.k1, d.k5, d.k15, pair, cooldown);
      allTrades.push(...trades);
    }

    const metrics = calcMetrics(allTrades, 150);
    if (!metrics) {
      console.log("  No trades generated");
      continue;
    }

    console.log(`\n  ── OVERALL ──`);
    console.log(`  Trades: ${metrics.trades} (${metrics.wins}W/${metrics.losses}L)`);
    console.log(`  Win Rate: ${metrics.winRate.toFixed(1)}%`);
    console.log(`  PnL: $${metrics.totalPnl.toFixed(2)} → $${metrics.finalCapital.toFixed(2)}`);
    console.log(`  Profit Factor: ${metrics.profitFactor.toFixed(2)}`);
    console.log(`  Expectancy: $${metrics.expectancy.toFixed(2)}/trade`);
    console.log(`  Avg R: ${metrics.avgR.toFixed(2)}R`);
    console.log(`  Max Drawdown: ${metrics.maxDrawdown.toFixed(1)}%`);
    console.log(`  Longest Losing Streak: ${metrics.longestLosingStreak}`);
    console.log(`  Sharpe: ${metrics.sharpe.toFixed(2)} | Sortino: ${metrics.sortino.toFixed(2)}`);
    console.log(`  Fees: $${metrics.totalFees.toFixed(2)} (${metrics.feesAsPctGross.toFixed(1)}% of gross wins)`);
    console.log(`  Slippage: $${metrics.totalSlippage.toFixed(2)}`);
    console.log(`  Funding: $${metrics.totalFunding.toFixed(2)}`);
    console.log(`  Avg MFE: ${metrics.avgMfeR.toFixed(2)}R | Avg MAE: ${metrics.avgMaeR.toFixed(2)}R`);

    // Per pair
    console.log(`\n  ── PER PAIR ──`);
    const byPair = new Map<string, Trade[]>();
    for (const t of allTrades) {
      if (!byPair.has(t.pair)) byPair.set(t.pair, []);
      byPair.get(t.pair)!.push(t);
    }
    for (const [pair, trades] of Array.from(byPair.entries()).sort((a, b) =>
      b[1].reduce((s, t) => s + t.pnlUsd, 0) - a[1].reduce((s, t) => s + t.pnlUsd, 0)
    )) {
      const w = trades.filter(t => t.pnlUsd > 0).length;
      const pnl = trades.reduce((s, t) => s + t.pnlUsd, 0);
      const wr = (w / trades.length * 100).toFixed(0);
      console.log(`    ${pair.padEnd(10)}: ${trades.length} trades, ${w}W/${trades.length - w}L (${wr}%) $${pnl.toFixed(2)}`);
    }

    // Session breakdown
    console.log(`\n  ── SESSION ──`);
    const bySession: Record<string, { w: number; l: number; pnl: number }> = {};
    for (const t of allTrades) {
      const s = t.session;
      if (!bySession[s]) bySession[s] = { w: 0, l: 0, pnl: 0 };
      if (t.pnlUsd > 0) bySession[s].w++;
      else bySession[s].l++;
      bySession[s].pnl += t.pnlUsd;
    }
    for (const [s, v] of Object.entries(bySession).sort((a, b) => b[1].pnl - a[1].pnl)) {
      const tot = v.w + v.l;
      const wr = tot > 0 ? (v.w / tot * 100).toFixed(0) : "0";
      console.log(`    ${s.padEnd(8)}: ${v.w}W/${v.l}L (${wr}%) $${v.pnl.toFixed(2)}`);
    }

    // Direction
    console.log(`\n  ── DIRECTION ──`);
    const byDir: Record<string, { w: number; l: number; pnl: number }> = {};
    for (const t of allTrades) {
      if (!byDir[t.type]) byDir[t.type] = { w: 0, l: 0, pnl: 0 };
      if (t.pnlUsd > 0) byDir[t.type].w++;
      else byDir[t.type].l++;
      byDir[t.type].pnl += t.pnlUsd;
    }
    for (const [d, v] of Object.entries(byDir)) {
      const tot = v.w + v.l;
      const wr = tot > 0 ? (v.w / tot * 100).toFixed(0) : "0";
      console.log(`    ${d.padEnd(6)}: ${v.w}W/${v.l}L (${wr}%) $${v.pnl.toFixed(2)}`);
    }

    // Save full dump
    fs.writeFileSync(`/tmp/vol-spike-5m1m-${cooldown}m.json`, JSON.stringify(allTrades, null, 2));
  }

  console.log("\n═══════════════════════════════════════════════════════════════");
  console.log("  DONE — all cooldown variants saved to /tmp/");
  console.log("═══════════════════════════════════════════════════════════════");
}

main().catch(console.error);
