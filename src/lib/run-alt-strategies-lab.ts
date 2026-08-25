/**
 * ALTERNATIVE STRATEGIES LAB — 3 genuinely different architectures.
 *
 * None use EMA breaks, pivots, or sweeps. Each targets a different
 * market microstructure inefficiency in crypto 15m:
 *
 * S1  LIQUIDATION FADE — fade extreme wicks where forced sellers/buyers
 *     are exhausted. Enter on reclaim. Tight stop, 3R target.
 *
 * S2  BB SQUEEZE BREAKOUT — enter when volatility expands after a
 *     contraction. Direction from higher-TF momentum.
 *
 * S3  VOLUME CLIMAX REVERSAL — huge volume spike with small price move
 *     = exhaustion. Enter counter-trend.
 *
 * Usage: bun run src/lib/run-alt-strategies-lab.ts [days]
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
    if (i < period) {
      avgGain += gain;
      avgLoss += loss;
      out.push(50);
      continue;
    }
    if (i === period) {
      avgGain = (avgGain + gain) / period;
      avgLoss = (avgLoss + loss) / period;
    } else {
      avgGain = (avgGain * (period - 1) + gain) / period;
      avgLoss = (avgLoss * (period - 1) + loss) / period;
    }
    const rs = avgLoss > 0 ? avgGain / avgLoss : 100;
    out.push(100 - 100 / (1 + rs));
  }
  return out;
}

function atr(klines: Kline[], period: number): number[] {
  const out: number[] = [];
  let sum = 0;
  for (let i = 0; i < klines.length; i++) {
    if (i === 0) { out.push(klines[i].high - klines[i].low); continue; }
    const tr = Math.max(
      klines[i].high - klines[i].low,
      Math.abs(klines[i].high - klines[i - 1].close),
      Math.abs(klines[i].low - klines[i - 1].close),
    );
    if (i < period) { sum += tr; out.push(NaN); continue; }
    if (i === period) { sum = (sum + tr) / period; out.push(sum); continue; }
    sum = (sum * (period - 1) + tr) / period;
    out.push(sum);
  }
  return out;
}

function bollingerBands(closes: number[], period: number, stdMult: number) {
  const mid = sma(closes, period);
  const upper: number[] = [];
  const lower: number[] = [];
  const bandwidth: number[] = [];
  for (let i = 0; i < closes.length; i++) {
    if (isNaN(mid[i])) { upper.push(NaN); lower.push(NaN); bandwidth.push(NaN); continue; }
    let ssq = 0;
    for (let j = i - period + 1; j <= i; j++) ssq += (closes[j] - mid[i]) ** 2;
    const std = Math.sqrt(ssq / period);
    upper.push(mid[i] + stdMult * std);
    lower.push(mid[i] - stdMult * std);
    bandwidth.push(mid[i] > 0 ? (upper[i] - lower[i]) / mid[i] : NaN);
  }
  return { mid, upper, lower, bandwidth };
}

// ── Strategy 1: Liquidation Fade ──
// Extreme wick (>2× ATR) + RSI extreme → fade the move
function liqFadeSignals(k15: Kline[]) {
  const closes = k15.map((k) => k.close);
  const atrVals = atr(k15, 14);
  const rsiVals = rsi(closes, 14);
  const out: { type: "LONG" | "SHORT"; entry: number; sl: number; sd: number; idx: number }[] = [];

  for (let i = 20; i < k15.length; i++) {
    if (isNaN(atrVals[i]) || atrVals[i] <= 0) continue;
    const bar = k15[i];
    const prev = k15[i - 1];
    const range = bar.high - bar.low;
    if (range <= 0) continue;

    // LONG: huge lower wick (>1.5× ATR) + RSI < 35 + close near high of bar
    const lowerWick = Math.min(bar.open, bar.close) - bar.low;
    if (lowerWick > 1.5 * atrVals[i] && rsiVals[i] < 35) {
      const bodyMid = (bar.open + bar.close) / 2;
      if (bar.close > bodyMid) {
        // Reclaim: close is in upper half of bar = buyers stepped in
        const sl = bar.low - 0.001 * bar.low; // 0.1% below wick
        const entry = bar.close * (1 + SLIP_BPS / 10_000);
        const sd = entry - sl;
        if (sd / entry > 0.001 && sd / entry < 0.04) {
          out.push({ type: "LONG", entry, sl, sd, idx: i });
          continue;
        }
      }
    }

    // SHORT: huge upper wick (>1.5× ATR) + RSI > 65 + close near low of bar
    const upperWick = bar.high - Math.max(bar.open, bar.close);
    if (upperWick > 1.5 * atrVals[i] && rsiVals[i] > 65) {
      const bodyMid = (bar.open + bar.close) / 2;
      if (bar.close < bodyMid) {
        const sl = bar.high + 0.001 * bar.high;
        const entry = bar.close * (1 - SLIP_BPS / 10_000);
        const sd = sl - entry;
        if (sd / entry > 0.001 && sd / entry < 0.04) {
          out.push({ type: "SHORT", entry, sl, sd, idx: i });
        }
      }
    }
  }
  return out;
}

// ── Strategy 2: BB Squeeze Breakout ──
// Bandwidth < 20th percentile (squeeze) → price closes outside bands → enter
function bbSqueezeSignals(k15: Kline[]) {
  const closes = k15.map((k) => k.close);
  const { upper, lower, bandwidth } = bollingerBands(closes, 20, 2);
  // Also compute 4H EMA for direction (we approximate from 15m: 16 × 15m = 4h)
  const ema50 = ema(closes, 50);
  const out: { type: "LONG" | "SHORT"; entry: number; sl: number; sd: number; idx: number }[] = [];

  // Find bandwidth percentile over last 200 bars
  for (let i = 60; i < k15.length; i++) {
    if (isNaN(bandwidth[i]) || isNaN(ema50[i])) continue;

    // Squeeze: bandwidth below 25th percentile of last 100 bars
    const lookback = bandwidth.slice(Math.max(0, i - 100), i).filter((v) => !isNaN(v));
    if (lookback.length < 10) continue;
    const sorted = [...lookback].sort((a, b) => a - b);
    const p25 = sorted[Math.floor(sorted.length * 0.25)];

    // Recent bandwidth was low (in squeeze), now expanding
    const recentBw = bandwidth.slice(Math.max(0, i - 10), i + 1).filter((v) => !isNaN(v));
    const wasInSqueeze = bandwidth[i - 5] !== undefined && !isNaN(bandwidth[i - 5]) && bandwidth[i - 5] <= p25 * 1.2;
    if (!wasInSqueeze) continue;

    const bar = k15[i];

    // LONG: close above upper band + price > EMA50 (uptrend)
    if (bar.close > upper[i] && bar.close > ema50[i]) {
      const sl = lower[i]; // stop at lower band
      const entry = bar.close * (1 + SLIP_BPS / 10_000);
      const sd = entry - sl;
      if (sd / entry > 0.002 && sd / entry < 0.05) {
        out.push({ type: "LONG", entry, sl, sd, idx: i });
        continue;
      }
    }

    // SHORT: close below lower band + price < EMA50 (downtrend)
    if (bar.close < lower[i] && bar.close < ema50[i]) {
      const sl = upper[i]; // stop at upper band
      const entry = bar.close * (1 - SLIP_BPS / 10_000);
      const sd = sl - entry;
      if (sd / entry > 0.002 && sd / entry < 0.05) {
        out.push({ type: "SHORT", entry, sl, sd, idx: i });
      }
    }
  }
  return out;
}

// ── Strategy 3: Volume Climax Reversal ──
// Volume > 3× 20-bar average + small body (<30% of range) = exhaustion
// Enter counter-trend with RSI confirmation
function volClimaxSignals(k15: Kline[]) {
  const closes = k15.map((k) => k.close);
  const volumes = k15.map((k) => k.volume);
  const volSma = sma(volumes, 20);
  const rsiVals = rsi(closes, 14);
  const ema21 = ema(closes, 21);
  const out: { type: "LONG" | "SHORT"; entry: number; sl: number; sd: number; idx: number }[] = [];

  for (let i = 25; i < k15.length; i++) {
    if (isNaN(volSma[i]) || volSma[i] <= 0 || isNaN(ema21[i])) continue;
    const bar = k15[i];
    const range = bar.high - bar.low;
    if (range <= 0) continue;

    const body = Math.abs(bar.close - bar.open);
    const volRatio = bar.volume / volSma[i];

    // Climax: volume > 2× average + small body (<40% of range)
    if (volRatio < 2 || body / range > 0.4) continue;

    // LONG: climax at bottom (RSI < 40) → exhaustion of sellers
    if (rsiVals[i] < 40 && bar.close > (bar.open + bar.low) / 2) {
      const sl = bar.low - 0.001 * bar.low;
      const entry = bar.close * (1 + SLIP_BPS / 10_000);
      const sd = entry - sl;
      if (sd / entry > 0.001 && sd / entry < 0.04) {
        out.push({ type: "LONG", entry, sl, sd, idx: i });
        continue;
      }
    }

    // SHORT: climax at top (RSI > 60) → exhaustion of buyers
    if (rsiVals[i] > 60 && bar.close < (bar.open + bar.high) / 2) {
      const sl = bar.high + 0.001 * bar.high;
      const entry = bar.close * (1 - SLIP_BPS / 10_000);
      const sd = sl - entry;
      if (sd / entry > 0.001 && sd / entry < 0.04) {
        out.push({ type: "SHORT", entry, sl, sd, idx: i });
      }
    }
  }
  return out;
}

// ── Portfolio runner ──
type SignalFn = (k15: Kline[]) => { type: "LONG" | "SHORT"; entry: number; sl: number; sd: number; idx: number }[];

function runStrategy(
  label: string,
  signalFn: SignalFn,
  tpR: number,
) {
  const cutoff = Date.now() - DAYS * 86_400_000;
  let balance = 150;
  let trades = 0, wins = 0, totalR = 0;
  let peak = 150, maxDD = 0;

  type Sig = { coin: string; type: "LONG" | "SHORT"; entry: number; sl: number; sd: number; time: number; k15: Kline[]; idx: number };
  const allSigs: Sig[] = [];

  for (const coin of PAIRS) {
    const k15 = loadCache(coin);
    if (k15.length < 60) continue;
    for (const sig of signalFn(k15)) {
      const bar = k15[sig.idx];
      if (bar.closeTime < cutoff) continue;
      allSigs.push({ coin, ...sig, time: bar.closeTime, k15, idx: sig.idx });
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

    // Fixed TP/SL exit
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
    if (hitR === -1 && futureBars.length >= 200) {
      // EOD: force close at last bar
      const last = futureBars[futureBars.length - 1];
      const side = sig.type === "LONG" ? 1 : -1;
      hitR = ((last.close - sig.entry) * side) / sig.sd;
      exitTime = last.closeTime;
    }

    const notional = sig.entry * sizeCoin;
    const gross = hitR * sig.sd * sizeCoin;
    const exitFeePct = hitR > 0 ? MAKER_FEE : TAKER_FEE;
    const fees = notional * ((TAKER_FEE + exitFeePct) / 100);
    const pnl = gross - fees;

    balance += pnl;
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
  const grossW = winPct * tpR;
  const grossL = (1 - winPct) * 1;
  const pf = grossL > 0 ? (grossW / grossL).toFixed(2) : "∞";

  console.log(
    `  ${label.padEnd(55)} ${String(trades).padStart(4)} ${wr.padStart(5)}% ${pf.padStart(5)} ${avgR.padStart(5)}R ${ret.padStart(7)}% ${(maxDD * 100).toFixed(1).padStart(6)}%`
  );
}

// ── Main ──
console.log("╔══════════════════════════════════════════════════════════════════╗");
console.log("║       ALTERNATIVE STRATEGIES LAB — 3 new architectures          ║");
console.log("╚══════════════════════════════════════════════════════════════════╝");
console.log(`\nWindow: ${DAYS}d · Pairs: ${PAIRS.length} · Start: $150 · Leverage: ${LEVERAGE}x\n`);
console.log("  " + "Config".padEnd(55) + "N    WR     PF   AvgR   Return   MaxDD");
console.log("  " + "─".repeat(95));

// S1: Liquidation Fade at different TP levels
console.log("\n  ── S1: LIQUIDATION FADE (extreme wick + RSI extreme) ──");
runStrategy("LiQ Fade · TP 1.5R", liqFadeSignals, 1.5);
runStrategy("LiQ Fade · TP 2R", liqFadeSignals, 2);
runStrategy("LiQ Fade · TP 2.5R", liqFadeSignals, 2.5);
runStrategy("LiQ Fade · TP 3R", liqFadeSignals, 3);
runStrategy("LiQ Fade · TP 4R", liqFadeSignals, 4);

// S2: BB Squeeze at different TP levels
console.log("\n  ── S2: BB SQUEEZE BREAKOUT (volatility expansion + trend) ──");
runStrategy("BB Squeeze · TP 1.5R", bbSqueezeSignals, 1.5);
runStrategy("BB Squeeze · TP 2R", bbSqueezeSignals, 2);
runStrategy("BB Squeeze · TP 2.5R", bbSqueezeSignals, 2.5);
runStrategy("BB Squeeze · TP 3R", bbSqueezeSignals, 3);
runStrategy("BB Squeeze · TP 4R", bbSqueezeSignals, 4);

// S3: Volume Climax at different TP levels
console.log("\n  ── S3: VOLUME CLIMAX REVERSAL (exhaustion + counter-trend) ──");
runStrategy("Vol Climax · TP 1.5R", volClimaxSignals, 1.5);
runStrategy("Vol Climax · TP 2R", volClimaxSignals, 2);
runStrategy("Vol Climax · TP 2.5R", volClimaxSignals, 2.5);
runStrategy("Vol Climax · TP 3R", volClimaxSignals, 3);
runStrategy("Vol Climax · TP 4R", volClimaxSignals, 4);
