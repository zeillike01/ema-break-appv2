/**
 * PURE STRATEGIES LAB — minimal filters, maximum signal count.
 *
 * Tests 5 single-condition strategies on 15m crypto:
 *   S1  RSI Mean Reversion (RSI < 30 → long, > 70 → short)
 *   S2  Bollinger Band Touch + Reclaim (touch lower band + close above = long)
 *   S3  VWAP Cross (price crosses above VWAP → long, below → short)
 *   S4  Volume Spike + Direction (volume > 2× avg + bullish close → long)
 *   S5  Momentum Breakout (close above 20-bar high → long, below low → short)
 *
 * Each tested at TP 1.5R, 2R, 2.5R, 3R.
 *
 * Usage: bun run src/lib/run-pure-strategies-lab.ts [days]
 */

import * as fs from "fs";
import * as path from "path";

type Kline = {
  openTime: number; open: number; high: number; low: number;
  close: number; volume: number; closeTime: number;
};

const PAIRS = ["SOL", "ADA", "PEPE", "AVAX", "NEAR", "INJ", "FARTCOIN", "ARB"];
const LEVERAGE = 50;
const RISK_PCT = 0.025;
const MAX_MARGIN = 0.85;
const MAKER_FEE = 0.02;
const TAKER_FEE = 0.06;
const SLIP_BPS = 3;
const DAYS = parseInt(process.argv[2] || "30");

function loadCache(coin: string): Kline[] {
  const prefix = `revsweep-${coin}-15m-`;
  const c = fs.readdirSync("/tmp").filter((f) => f.startsWith(prefix) && f.endsWith(".json"));
  if (!c.length) return [];
  c.sort();
  return JSON.parse(fs.readFileSync(path.join("/tmp", c[c.length - 1]), "utf-8"));
}

// ── Indicators ──

function sma(values: number[], period: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < values.length; i++) {
    if (i < period - 1) { out.push(NaN); continue; }
    let sum = 0;
    for (let j = i - period + 1; j <= i; j++) sum += values[j];
    out.push(sum / period);
  }
  return out;
}

function ema(values: number[], period: number): number[] {
  const out: number[] = [];
  const k = 2 / (period + 1);
  let prev = NaN;
  for (let i = 0; i < values.length; i++) {
    if (i < period - 1) { out.push(NaN); continue; }
    if (i === period - 1) {
      let sum = 0;
      for (let j = 0; j < period; j++) sum += values[j];
      prev = sum / period;
      out.push(prev);
      continue;
    }
    prev = values[i] * k + prev * (1 - k);
    out.push(prev);
  }
  return out;
}

function rsi(closes: number[], period: number): number[] {
  const out: number[] = [];
  let avgGain = 0, avgLoss = 0;
  for (let i = 0; i < closes.length; i++) {
    if (i === 0) { out.push(50); continue; }
    const change = closes[i] - closes[i - 1];
    const gain = change > 0 ? change : 0;
    const loss = change < 0 ? -change : 0;
    if (i < period) { avgGain += gain; avgLoss += loss; out.push(50); continue; }
    if (i === period) { avgGain = (avgGain + gain) / period; avgLoss = (avgLoss + loss) / period; }
    else { avgGain = (avgGain * (period - 1) + gain) / period; avgLoss = (avgLoss * (period - 1) + loss) / period; }
    out.push(avgLoss > 0 ? 100 - 100 / (1 + avgGain / avgLoss) : 50);
  }
  return out;
}

function bollingerBands(closes: number[], period: number, stdMult: number) {
  const mid = sma(closes, period);
  const upper: number[] = [];
  const lower: number[] = [];
  for (let i = 0; i < closes.length; i++) {
    if (isNaN(mid[i])) { upper.push(NaN); lower.push(NaN); continue; }
    let ssq = 0;
    for (let j = i - period + 1; j <= i; j++) ssq += (closes[j] - mid[i]) ** 2;
    const std = Math.sqrt(ssq / period);
    upper.push(mid[i] + stdMult * std);
    lower.push(mid[i] - stdMult * std);
  }
  return { mid, upper, lower };
}

// ── Signal generators ──

type Sig = { type: "LONG" | "SHORT"; entry: number; sl: number; sd: number; idx: number };

function s1_rsiRevert(k15: Kline[]): Sig[] {
  const closes = k15.map((k) => k.close);
  const rsiVals = rsi(closes, 14);
  const out: Sig[] = [];
  for (let i = 15; i < k15.length; i++) {
    const bar = k15[i];
    if (rsiVals[i - 1] < 30 && bar.close > bar.open) {
      // RSI was oversold, current bar is bullish → mean reversion long
      const sl = bar.low - 0.001 * bar.low;
      const entry = bar.close * (1 + SLIP_BPS / 10_000);
      const sd = entry - sl;
      if (sd / entry > 0.001 && sd / entry < 0.04) out.push({ type: "LONG", entry, sl, sd, idx: i });
    }
    if (rsiVals[i - 1] > 70 && bar.close < bar.open) {
      const sl = bar.high + 0.001 * bar.high;
      const entry = bar.close * (1 - SLIP_BPS / 10_000);
      const sd = sl - entry;
      if (sd / entry > 0.001 && sd / entry < 0.04) out.push({ type: "SHORT", entry, sl, sd, idx: i });
    }
  }
  return out;
}

function s2_bbTouch(k15: Kline[]): Sig[] {
  const closes = k15.map((k) => k.close);
  const { upper, lower } = bollingerBands(closes, 20, 2);
  const out: Sig[] = [];
  for (let i = 20; i < k15.length; i++) {
    if (isNaN(lower[i])) continue;
    const bar = k15[i];
    const prev = k15[i - 1];
    // LONG: prev touched lower band, current bar closes above it → reclaim
    if (prev.low <= lower[i - 1] && bar.close > lower[i]) {
      const sl = bar.low - 0.001 * bar.low;
      const entry = bar.close * (1 + SLIP_BPS / 10_000);
      const sd = entry - sl;
      if (sd / entry > 0.001 && sd / entry < 0.04) out.push({ type: "LONG", entry, sl, sd, idx: i });
    }
    // SHORT: prev touched upper band, current bar closes below it
    if (prev.high >= upper[i - 1] && bar.close < upper[i]) {
      const sl = bar.high + 0.001 * bar.high;
      const entry = bar.close * (1 - SLIP_BPS / 10_000);
      const sd = sl - entry;
      if (sd / entry > 0.001 && sd / entry < 0.04) out.push({ type: "SHORT", entry, sl, sd, idx: i });
    }
  }
  return out;
}

function s3_vwapCross(k15: Kline[]): Sig[] {
  // Approximate VWAP as cumulative (price × volume) / cumulative volume within each day
  const out: Sig[] = [];
  let cumPV = 0, cumVol = 0, lastDay = -1;

  for (let i = 0; i < k15.length; i++) {
    const bar = k15[i];
    const day = Math.floor(bar.openTime / 86_400_000);
    if (day !== lastDay) { cumPV = 0; cumVol = 0; lastDay = day; }
    const tp = (bar.high + bar.low + bar.close) / 3;
    cumPV += tp * bar.volume;
    cumVol += bar.volume;
    const vwap = cumVol > 0 ? cumPV / cumVol : bar.close;

    if (i < 10) continue;
    const prev = k15[i - 1];
    const prevVwap = cumVol > bar.volume ? (cumPV - tp * bar.volume) / (cumVol - bar.volume) : vwap;

    // LONG: price crosses above VWAP
    if (prev.close <= prevVwap && bar.close > vwap) {
      const sl = bar.low - 0.001 * bar.low;
      const entry = bar.close * (1 + SLIP_BPS / 10_000);
      const sd = entry - sl;
      if (sd / entry > 0.001 && sd / entry < 0.04) out.push({ type: "LONG", entry, sl, sd, idx: i });
    }
    // SHORT: price crosses below VWAP
    if (prev.close >= prevVwap && bar.close < vwap) {
      const sl = bar.high + 0.001 * bar.high;
      const entry = bar.close * (1 - SLIP_BPS / 10_000);
      const sd = sl - entry;
      if (sd / entry > 0.001 && sd / entry < 0.04) out.push({ type: "SHORT", entry, sl, sd, idx: i });
    }
  }
  return out;
}

function s4_volSpike(k15: Kline[]): Sig[] {
  const volumes = k15.map((k) => k.volume);
  const volSma = sma(volumes, 20);
  const out: Sig[] = [];
  for (let i = 20; i < k15.length; i++) {
    if (isNaN(volSma[i]) || volSma[i] <= 0) continue;
    const bar = k15[i];
    const volRatio = bar.volume / volSma[i];
    if (volRatio < 2) continue;

    // LONG: volume spike + bullish close
    if (bar.close > bar.open && bar.close > (bar.high + bar.low) / 2) {
      const sl = bar.low - 0.001 * bar.low;
      const entry = bar.close * (1 + SLIP_BPS / 10_000);
      const sd = entry - sl;
      if (sd / entry > 0.001 && sd / entry < 0.04) out.push({ type: "LONG", entry, sl, sd, idx: i });
    }
    // SHORT: volume spike + bearish close
    if (bar.close < bar.open && bar.close < (bar.high + bar.low) / 2) {
      const sl = bar.high + 0.001 * bar.high;
      const entry = bar.close * (1 - SLIP_BPS / 10_000);
      const sd = sl - entry;
      if (sd / entry > 0.001 && sd / entry < 0.04) out.push({ type: "SHORT", entry, sl, sd, idx: i });
    }
  }
  return out;
}

function s5_momentum(k15: Kline[]): Sig[] {
  const out: Sig[] = [];
  const LB = 20;
  for (let i = LB + 1; i < k15.length; i++) {
    const bar = k15[i];
    // 20-bar high/low
    let hh = -Infinity, ll = Infinity;
    for (let j = i - LB; j < i; j++) {
      if (k15[j].high > hh) hh = k15[j].high;
      if (k15[j].low < ll) ll = k15[j].low;
    }
    // LONG: close above 20-bar high
    if (bar.close > hh) {
      const sl = hh - 0.001 * hh;
      const entry = bar.close * (1 + SLIP_BPS / 10_000);
      const sd = entry - sl;
      if (sd / entry > 0.001 && sd / entry < 0.04) out.push({ type: "LONG", entry, sl, sd, idx: i });
    }
    // SHORT: close below 20-bar low
    if (bar.close < ll) {
      const sl = ll + 0.001 * ll;
      const entry = bar.close * (1 - SLIP_BPS / 10_000);
      const sd = sl - entry;
      if (sd / entry > 0.001 && sd / entry < 0.04) out.push({ type: "SHORT", entry, sl, sd, idx: i });
    }
  }
  return out;
}

// ── Portfolio runner ──

function runStrategy(label: string, signalFn: (k15: Kline[]) => Sig[], tpR: number) {
  const cutoff = Date.now() - DAYS * 86_400_000;
  let balance = 150;
  let trades = 0, wins = 0, totalR = 0;
  let peak = 150, maxDD = 0;

  type FullSig = Sig & { coin: string; time: number; k15: Kline[] };
  const allSigs: FullSig[] = [];

  for (const coin of PAIRS) {
    const k15 = loadCache(coin);
    if (k15.length < 60) continue;
    for (const sig of signalFn(k15)) {
      const bar = k15[sig.idx];
      if (bar.closeTime < cutoff) continue;
      allSigs.push({ coin, ...sig, time: bar.closeTime, k15 });
    }
  }
  allSigs.sort((a, b) => a.time - b.time);

  let busyUntil = 0;
  for (const sig of allSigs) {
    if (sig.time < busyUntil || balance <= 0) continue;

    let sizeCoin = (balance * RISK_PCT) / sig.sd;
    const maxNotional = balance * MAX_MARGIN * LEVERAGE;
    if (sig.entry * sizeCoin > maxNotional) sizeCoin = maxNotional / sig.entry;

    const futureBars = sig.k15.slice(sig.idx + 1);
    if (futureBars.length === 0) continue;

    const tp = sig.type === "LONG" ? sig.entry + tpR * sig.sd : sig.entry - tpR * sig.sd;
    let hitR = -1;
    let exitTime = sig.time;
    for (const bar of futureBars) {
      if (sig.type === "LONG") {
        if (bar.low <= sig.sl) { hitR = -1; exitTime = bar.closeTime; break; }
        if (bar.high >= tp) { hitR = tpR; exitTime = bar.closeTime; break; }
      } else {
        if (bar.high >= sig.sl) { hitR = -1; exitTime = bar.closeTime; break; }
        if (bar.low <= tp) { hitR = tpR; exitTime = bar.closeTime; break; }
      }
    }
    if (hitR === -1 && futureBars.length >= 100) {
      const last = futureBars[Math.min(99, futureBars.length - 1)];
      const side = sig.type === "LONG" ? 1 : -1;
      hitR = ((last.close - sig.entry) * side) / sig.sd;
      exitTime = last.closeTime;
    }

    const notional = sig.entry * sizeCoin;
    const gross = hitR * sig.sd * sizeCoin;
    const exitFeePct = hitR > 0 ? MAKER_FEE : TAKER_FEE;
    const fees = notional * ((TAKER_FEE + exitFeePct) / 100);
    balance += gross - fees;
    trades++;
    if (hitR > 0) wins++;
    totalR += hitR;
    if (balance > peak) peak = balance;
    const dd = (peak - balance) / peak;
    if (dd > maxDD) maxDD = dd;
    busyUntil = exitTime;
  }

  const wr = trades > 0 ? ((wins / trades) * 100).toFixed(1) : "0";
  const avgR = trades > 0 ? (totalR / trades).toFixed(2) : "0";
  const ret = (((balance - 150) / 150) * 100).toFixed(1);
  const winPct = trades > 0 ? wins / trades : 0;
  const pf = (1 - winPct) > 0 ? ((winPct * tpR) / (1 - winPct)).toFixed(2) : "∞";

  console.log(
    `  ${label.padEnd(45)} ${String(trades).padStart(4)} ${wr.padStart(5)}% ${pf.padStart(5)} ${avgR.padStart(5)}R ${ret.padStart(7)}% ${(maxDD * 100).toFixed(1).padStart(6)}%`
  );
}

// ── Main ──
console.log("╔══════════════════════════════════════════════════════════════╗");
console.log("║       PURE STRATEGIES LAB — single-condition edges          ║");
console.log("╚══════════════════════════════════════════════════════════════╝");
console.log(`\nWindow: ${DAYS}d · Pairs: ${PAIRS.length} · Start: $150\n`);
console.log("  " + "Strategy".padEnd(45) + "N    WR     PF   AvgR   Return   MaxDD");
console.log("  " + "─".repeat(85));

for (const tpR of [1.5, 2, 2.5, 3]) {
  console.log(`\n  ── TP ${tpR}R ──`);
  runStrategy(`S1: RSI Mean Reversion (14)`, s1_rsiRevert, tpR);
  runStrategy(`S2: BB Touch + Reclaim (20,2σ)`, s2_bbTouch, tpR);
  runStrategy(`S3: VWAP Cross (intraday)`, s3_vwapCross, tpR);
  runStrategy(`S4: Volume Spike (2× avg)`, s4_volSpike, tpR);
  runStrategy(`S5: Momentum Breakout (20-bar)`, s5_momentum, tpR);
}
