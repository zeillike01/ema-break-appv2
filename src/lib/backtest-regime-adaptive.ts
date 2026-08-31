/**
 * Backtest: Regime-Adaptive 15-Minute Strategy
 *
 * Fetches real 15m klines from MEXC for all 29 pairs,
 * runs detectRegimeAdaptiveBatch, then simulates each trade bar-by-bar.
 * Reports PnL, WR, PF, MAE/MFE, per-regime and per-pair breakdowns.
 */

const MEXC_BASE = "https://contract.mexc.com";
const LEV = 50;
const RISK_PCT = 0.025;
const START_BALANCE = 150;

// ── Kline type ──
interface Kline {
  openTime: number;
  closeTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

// ── MEXC kline fetcher ──
const IV: Record<string, string> = { "15m": "Min15" };
const IV_SEC: Record<string, number> = { "15m": 900 };

async function fetchKlines(coin: string, interval: string, bars: number): Promise<Kline[]> {
  const iv = IV[interval];
  const step = IV_SEC[interval];
  const collected: Kline[] = [];
  let end = Math.floor(Date.now() / 1000);
  while (collected.length < bars) {
    const start = end - 999 * step;
    const res = await fetch(`${MEXC_BASE}/api/v1/contract/kline/${coin}_USDT?interval=${iv}&start=${start}&end=${end}`);
    if (!res.ok) throw new Error(`MEXC HTTP ${res.status}`);
    const json = (await res.json()) as any;
    if (!json.success) throw new Error(`MEXC: ${json.message}`);
    const d = json.data as any;
    const n = d.time?.length ?? 0;
    if (n === 0) break;
    for (let i = 0; i < n; i++) {
      collected.push({
        openTime: d.time[i] * 1000, open: d.open[i], high: d.high[i],
        low: d.low[i], close: d.close[i], volume: d.vol[i],
        closeTime: d.time[i] * 1000 + step * 1000,
      });
    }
    end = start - 1;
    if (n < 900) break;
  }
  collected.sort((a, b) => a.openTime - b.openTime);
  return collected.slice(-bars);
}

// ── All 29 pairs ──
const PAIRS = [
  "SOL", "ADA", "PEPE", "OP", "NEAR", "INJ", "FARTCOIN", "ARB",
  "JTO", "GRASS", "JASMY", "PYTH", "WIF", "PENDLE", "AVAX", "DOT",
  "ENA", "DOGE", "LINK", "SUI", "HYPE", "XRP", "FET", "FLOKI",
  "RENDER", "TIA", "APT", "SEI", "WLD",
];

// ── Inline strategy (avoids importing from convex/ which has Node deps) ──
// Copied from regimeAdaptive.ts

type Regime = "trend" | "range";

interface RegimeBatchSignal {
  type: "LONG" | "SHORT";
  regime: Regime;
  entryPrice: number;
  slPrice: number;
  tpPrice: number;
  signalTime: number;
  stopPct: number;
  adx: number;
  idx: number;
}

function computeATR(klines: Kline[], endIdxExclusive: number, period: number): number | null {
  if (endIdxExclusive - period < 1) return null;
  let trSum = 0;
  for (let i = endIdxExclusive - period; i < endIdxExclusive; i++) {
    const cur = klines[i];
    const prev = klines[i - 1];
    const tr = Math.max(
      cur.high - cur.low,
      Math.abs(cur.high - prev.close),
      Math.abs(cur.low - prev.close),
    );
    trSum += tr;
  }
  return trSum / period;
}

function computeEMASeries(values: number[], period: number): number[] {
  const k = 2 / (period + 1);
  const out: number[] = [values[0]];
  for (let i = 1; i < values.length; i++) {
    out.push(values[i] * k + out[i - 1] * (1 - k));
  }
  return out;
}

function computeBB(klines: Kline[], idx: number, period: number, stdDevMult: number): { mid: number; upper: number; lower: number } | null {
  if (idx - period + 1 < 0) return null;
  let sum = 0;
  for (let i = idx - period + 1; i <= idx; i++) sum += klines[i].close;
  const mid = sum / period;
  let variance = 0;
  for (let i = idx - period + 1; i <= idx; i++) variance += (klines[i].close - mid) ** 2;
  const stdDev = Math.sqrt(variance / period);
  return { mid, upper: mid + stdDev * stdDevMult, lower: mid - stdDev * stdDevMult };
}

function computeADXSeries(klines: Kline[], period: number): ({ adx: number; plusDI: number; minusDI: number } | null)[] {
  const n = klines.length;
  const out: ({ adx: number; plusDI: number; minusDI: number } | null)[] = new Array(n).fill(null);
  if (n < period * 2 + 1) return out;

  const tr: number[] = new Array(n).fill(0);
  const plusDM: number[] = new Array(n).fill(0);
  const minusDM: number[] = new Array(n).fill(0);

  for (let i = 1; i < n; i++) {
    const upMove = klines[i].high - klines[i - 1].high;
    const downMove = klines[i - 1].low - klines[i].low;
    plusDM[i] = upMove > downMove && upMove > 0 ? upMove : 0;
    minusDM[i] = downMove > upMove && downMove > 0 ? downMove : 0;
    tr[i] = Math.max(
      klines[i].high - klines[i].low,
      Math.abs(klines[i].high - klines[i - 1].close),
      Math.abs(klines[i].low - klines[i - 1].close),
    );
  }

  let smoothedTR = 0, smoothedPlusDM = 0, smoothedMinusDM = 0;
  for (let i = 1; i <= period; i++) {
    smoothedTR += tr[i]; smoothedPlusDM += plusDM[i]; smoothedMinusDM += minusDM[i];
  }

  const plusDIArr: number[] = new Array(n).fill(0);
  const minusDIArr: number[] = new Array(n).fill(0);
  const dxArr: number[] = new Array(n).fill(0);

  const seedIdx = period;
  plusDIArr[seedIdx] = smoothedTR > 0 ? (100 * smoothedPlusDM) / smoothedTR : 0;
  minusDIArr[seedIdx] = smoothedTR > 0 ? (100 * smoothedMinusDM) / smoothedTR : 0;
  dxArr[seedIdx] = plusDIArr[seedIdx] + minusDIArr[seedIdx] > 0
    ? (100 * Math.abs(plusDIArr[seedIdx] - minusDIArr[seedIdx])) / (plusDIArr[seedIdx] + minusDIArr[seedIdx]) : 0;

  for (let i = seedIdx + 1; i < n; i++) {
    smoothedTR = smoothedTR - smoothedTR / period + tr[i];
    smoothedPlusDM = smoothedPlusDM - smoothedPlusDM / period + plusDM[i];
    smoothedMinusDM = smoothedMinusDM - smoothedMinusDM / period + minusDM[i];
    plusDIArr[i] = smoothedTR > 0 ? (100 * smoothedPlusDM) / smoothedTR : 0;
    minusDIArr[i] = smoothedTR > 0 ? (100 * smoothedMinusDM) / smoothedTR : 0;
    dxArr[i] = plusDIArr[i] + minusDIArr[i] > 0
      ? (100 * Math.abs(plusDIArr[i] - minusDIArr[i])) / (plusDIArr[i] + minusDIArr[i]) : 0;
  }

  const adxSeedIdx = seedIdx + period;
  if (adxSeedIdx >= n) return out;

  let adxSum = 0;
  for (let i = seedIdx; i < seedIdx + period; i++) adxSum += dxArr[i];
  let adx = adxSum / period;
  out[adxSeedIdx] = { adx, plusDI: plusDIArr[adxSeedIdx], minusDI: minusDIArr[adxSeedIdx] };

  for (let i = adxSeedIdx + 1; i < n; i++) {
    adx = (adx * (period - 1) + dxArr[i]) / period;
    out[i] = { adx, plusDI: plusDIArr[i], minusDI: minusDIArr[i] };
  }
  return out;
}

const ADX_PERIOD = 14;
const ADX_TREND_THRESHOLD = 20;
const EMA_FAST = 20;
const EMA_SLOW = 50;
const TREND_TP_R = 1.5;
const BB_PERIOD = 20;
const BB_STDDEV_MULT = 2;
const ATR_PERIOD = 14;
const SL_BUFFER_ATR_MULT = 0.25;
const MIN_STOP_PCT = 0.001;
const MAX_STOP_PCT = 0.03;
const COOLDOWN_BARS = 12;
const REQUIRE_NEXT_BAR_CONFIRM = true;
const TAKER_FEE_PCT = 0.0004;

function checkTrendPullback(bar: Kline, emaFastVal: number, emaSlowVal: number): "LONG" | "SHORT" | null {
  const uptrend = bar.close > emaSlowVal;
  const downtrend = bar.close < emaSlowVal;
  if (uptrend) {
    if (bar.low <= emaFastVal && bar.close > emaFastVal && bar.close > bar.open) return "LONG";
  } else if (downtrend) {
    if (bar.high >= emaFastVal && bar.close < emaFastVal && bar.close < bar.open) return "SHORT";
  }
  return null;
}

function checkRangeFade(bar: Kline, bb: { mid: number; upper: number; lower: number }): "LONG" | "SHORT" | null {
  if (bar.low <= bb.lower && bar.close > bb.lower && bar.close > bar.open) return "LONG";
  if (bar.high >= bb.upper && bar.close < bb.upper && bar.close < bar.open) return "SHORT";
  return null;
}

function buildEntry(
  bar: Kline, type: "LONG" | "SHORT", regime: Regime, klines: Kline[], idx: number,
  bb: { mid: number; upper: number; lower: number } | null, adx: number,
): RegimeBatchSignal | null {
  const atr = computeATR(klines, idx, ATR_PERIOD);
  if (atr === null) return null;
  const buffer = atr * SL_BUFFER_ATR_MULT;
  const isLong = type === "LONG";
  const slPrice = isLong ? bar.low - buffer : bar.high + buffer;
  const entryPrice = bar.close;
  const stopDist = Math.abs(entryPrice - slPrice);
  const stopPct = stopDist / entryPrice;
  if (stopPct < MIN_STOP_PCT || stopPct > MAX_STOP_PCT) return null;

  let tpPrice: number;
  if (regime === "trend") {
    tpPrice = isLong ? entryPrice + TREND_TP_R * stopDist : entryPrice - TREND_TP_R * stopDist;
  } else {
    if (!bb) return null;
    tpPrice = bb.mid;
    if (isLong && tpPrice <= entryPrice) return null;
    if (!isLong && tpPrice >= entryPrice) return null;
  }

  return { type, regime, entryPrice, slPrice, tpPrice, signalTime: bar.closeTime, stopPct, adx, idx };
}

function detectRegimeAdaptiveBatch(klines: Kline[]): RegimeBatchSignal[] {
  const out: RegimeBatchSignal[] = [];
  const minBars = Math.max(EMA_SLOW, BB_PERIOD, ADX_PERIOD * 2 + 1) + 1;
  if (klines.length < minBars) return out;

  const closes = klines.map((k) => k.close);
  const emaFastSeries = computeEMASeries(closes, EMA_FAST);
  const emaSlowSeries = computeEMASeries(closes, EMA_SLOW);
  const adxSeries = computeADXSeries(klines, ADX_PERIOD);

  let lastSig = -Infinity;
  let pendingConfirm: { idx: number; type: "LONG" | "SHORT"; regime: Regime; bb: { mid: number; upper: number; lower: number } | null; adx: number } | null = null;

  for (let idx = minBars - 1; idx < klines.length; idx++) {
    const bar = klines[idx];

    if (pendingConfirm && pendingConfirm.idx === idx - 1) {
      const { type, regime, bb, adx } = pendingConfirm;
      const priorBar = klines[pendingConfirm.idx];
      const stillHolds = type === "LONG" ? bar.close >= priorBar.open : bar.close <= priorBar.open;
      pendingConfirm = null;
      if (stillHolds && idx - lastSig >= COOLDOWN_BARS) {
        const entry = buildEntry(bar, type, regime, klines, idx, bb, adx);
        if (entry) { out.push(entry); lastSig = idx; }
      }
      continue;
    }

    const adxAtIdx = adxSeries[idx];
    if (!adxAtIdx) continue;
    const regime: Regime = adxAtIdx.adx >= ADX_TREND_THRESHOLD ? "trend" : "range";

    let type: "LONG" | "SHORT" | null = null;
    let bb: { mid: number; upper: number; lower: number } | null = null;

    if (regime === "trend") {
      type = checkTrendPullback(bar, emaFastSeries[idx], emaSlowSeries[idx]);
    } else {
      bb = computeBB(klines, idx, BB_PERIOD, BB_STDDEV_MULT);
      if (bb) type = checkRangeFade(bar, bb);
    }
    if (!type) continue;

    if (REQUIRE_NEXT_BAR_CONFIRM) {
      pendingConfirm = { idx, type, regime, bb, adx: adxAtIdx.adx };
    } else if (idx - lastSig >= COOLDOWN_BARS) {
      const entry = buildEntry(bar, type, regime, klines, idx, bb, adxAtIdx.adx);
      if (entry) { out.push(entry); lastSig = idx; }
    }
  }
  return out;
}

// ── Trade simulation ──
interface TradeResult {
  coin: string;
  type: string;
  regime: Regime;
  entryPrice: number;
  slPrice: number;
  tpPrice: number;
  exitPrice: number;
  exitReason: string;
  pnlUsd: number;
  pnlPct: number;
  rMultiple: number;
  mfeR: number;
  maeR: number;
  barsHeld: number;
  adx: number;
  entryTime: number;
  exitTime: number;
}

function simulateTrade(
  coin: string,
  signal: RegimeBatchSignal,
  klines: Kline[],
  entryIdx: number,
  balance: number,
): TradeResult | null {
  const entryPrice = signal.entryPrice;
  const slPrice = signal.slPrice;
  const tpPrice = signal.tpPrice;
  const isLong = signal.type === "LONG";
  const stopDist = Math.abs(entryPrice - slPrice);
  if (stopDist <= 0) return null;

  // Position sizing
  const riskUsd = balance * RISK_PCT;
  let sizeCoin = riskUsd / stopDist;
  const maxNotional = balance * 0.5 * LEV; // 50% margin max
  if (sizeCoin * entryPrice > maxNotional) sizeCoin = maxNotional / entryPrice;

  let exitPrice = 0;
  let exitReason = "";
  let mfeR = 0;
  let maeR = 0;

  for (let i = entryIdx; i < klines.length; i++) {
    const bar = klines[i];

    // Check TP/SL using high/low of bar
    if (isLong) {
      // MAE
      const distLow = (entryPrice - bar.low) / stopDist;
      if (distLow > maeR) maeR = distLow;
      // MFE
      const distHigh = (bar.high - entryPrice) / stopDist;
      if (distHigh > mfeR) mfeR = distHigh;

      if (bar.low <= slPrice) {
        exitPrice = slPrice; exitReason = "Stop Loss"; break;
      }
      if (bar.high >= tpPrice) {
        exitPrice = tpPrice; exitReason = "Take Profit"; break;
      }
    } else {
      // SHORT
      const distHigh = (bar.high - entryPrice) / stopDist;
      if (distHigh > maeR) maeR = distHigh;
      const distLow = (entryPrice - bar.low) / stopDist;
      if (distLow > mfeR) mfeR = distLow;

      if (bar.high >= slPrice) {
        exitPrice = slPrice; exitReason = "Stop Loss"; break;
      }
      if (bar.low <= tpPrice) {
        exitPrice = tpPrice; exitReason = "Take Profit"; break;
      }
    }

    // Max hold: 48 bars (12h on 15m)
    if (i - entryIdx >= 48) {
      exitPrice = bar.close; exitReason = "Max Hold"; break;
    }
  }

  // If no exit found, close at last bar
  if (!exitPrice) {
    exitPrice = klines[klines.length - 1].close;
    exitReason = "End of Data";
  }

  const side = isLong ? 1 : -1;
  const grossPnl = (exitPrice - entryPrice) * sizeCoin * side;
  const notional = entryPrice * sizeCoin;
  const fees = notional * TAKER_FEE_PCT * 2; // entry + exit
  const pnlUsd = grossPnl - fees;
  const margin = notional / LEV;
  const pnlPct = (pnlUsd / margin) * 100;
  const rMultiple = pnlUsd / riskUsd;

  const lastBarIdx = entryIdx + Math.min(
    klines.length - 1 - entryIdx,
    48,
  );

  return {
    coin, type: signal.type, regime: signal.regime,
    entryPrice, slPrice, tpPrice, exitPrice, exitReason,
    pnlUsd: +pnlUsd.toFixed(4), pnlPct: +pnlPct.toFixed(2),
    rMultiple: +rMultiple.toFixed(3),
    mfeR: +mfeR.toFixed(3), maeR: +maeR.toFixed(3),
    barsHeld: lastBarIdx - entryIdx + 1,
    adx: +signal.adx.toFixed(1),
    entryTime: signal.signalTime,
    exitTime: klines[Math.min(entryIdx + 48, klines.length - 1)].closeTime,
  };
}

// ── Main ──
async function main() {
  console.log("═══════════════════════════════════════════════════════════");
  console.log("  REGIME-ADAPTIVE 15M BACKTEST — 29 pairs · 90 days · 50x");
  console.log("═══════════════════════════════════════════════════════════\n");

  const allTrades: TradeResult[] = [];
  const pairStats: Record<string, { trades: number; wins: number; pnl: number; signals: number }> = {};

  for (const coin of PAIRS) {
    try {
      const klines = await fetchKlines(coin, "15m", 8640); // 90 days
      if (klines.length < 100) {
        console.log(`  ${coin}: insufficient data (${klines.length} bars), skipping`);
        continue;
      }

      const signals = detectRegimeAdaptiveBatch(klines);
      console.log(`  ${coin}: ${klines.length} bars, ${signals.length} signals (${signals.filter(s => s.regime === "trend").length} trend, ${signals.filter(s => s.regime === "range").length} range)`);

      pairStats[coin] = { trades: 0, wins: 0, pnl: 0, signals: signals.length };

      for (const sig of signals) {
        const result = simulateTrade(coin, sig, klines, sig.idx, START_BALANCE);
        if (result) {
          allTrades.push(result);
          pairStats[coin].trades++;
          if (result.pnlUsd > 0) pairStats[coin].wins++;
          pairStats[coin].pnl += result.pnlUsd;
        }
      }

      await new Promise(r => setTimeout(r, 100)); // rate limit
    } catch (e: any) {
      console.log(`  ${coin}: ERROR — ${e.message}`);
    }
  }

  // ── Aggregate stats ──
  console.log("\n═══════════════════════════════════════════════════════════");
  console.log("  RESULTS");
  console.log("═══════════════════════════════════════════════════════════\n");

  const totalTrades = allTrades.length;
  const winners = allTrades.filter(t => t.pnlUsd > 0);
  const losers = allTrades.filter(t => t.pnlUsd <= 0);
  const totalPnl = allTrades.reduce((s, t) => s + t.pnlUsd, 0);
  const avgWin = winners.length > 0 ? winners.reduce((s, t) => s + t.pnlUsd, 0) / winners.length : 0;
  const avgLoss = losers.length > 0 ? losers.reduce((s, t) => s + t.pnlUsd, 0) / losers.length : 0;
  const profitFactor = avgLoss !== 0 ? (winners.reduce((s, t) => s + t.pnlUsd, 0) / Math.abs(losers.reduce((s, t) => s + t.pnlUsd, 0))) : 0;
  const avgR = allTrades.reduce((s, t) => s + t.rMultiple, 0) / (totalTrades || 1);
  const avgMfe = allTrades.reduce((s, t) => s + t.mfeR, 0) / (totalTrades || 1);
  const avgMae = allTrades.reduce((s, t) => s + t.maeR, 0) / (totalTrades || 1);

  // Max drawdown
  let peak = START_BALANCE;
  let maxDd = 0;
  let running = START_BALANCE;
  for (const t of allTrades) {
    running += t.pnlUsd;
    if (running > peak) peak = running;
    const dd = (peak - running) / peak;
    if (dd > maxDd) maxDd = dd;
  }

  console.log(`  Total trades:    ${totalTrades}`);
  console.log(`  Winners:         ${winners.length} (${totalTrades > 0 ? ((winners.length / totalTrades) * 100).toFixed(1) : 0}%)`);
  console.log(`  Losers:          ${losers.length}`);
  console.log(`  Total PnL:       $${totalPnl.toFixed(2)}`);
  console.log(`  Final balance:   $${(START_BALANCE + totalPnl).toFixed(2)}`);
  console.log(`  Profit Factor:   ${profitFactor.toFixed(2)}`);
  console.log(`  Avg R-multiple:  ${avgR.toFixed(3)}R`);
  console.log(`  Avg win:         $${avgWin.toFixed(4)} (${winners.length} trades)`);
  console.log(`  Avg loss:        $${avgLoss.toFixed(4)} (${losers.length} trades)`);
  console.log(`  Avg MFE:         ${avgMfe.toFixed(3)}R`);
  console.log(`  Avg MAE:         ${avgMae.toFixed(3)}R`);
  console.log(`  Max drawdown:    ${(maxDd * 100).toFixed(1)}%`);

  // ── By regime ──
  const trendTrades = allTrades.filter(t => t.regime === "trend");
  const rangeTrades = allTrades.filter(t => t.regime === "range");

  console.log("\n── By Regime ──");
  for (const [name, trades] of [["TREND", trendTrades], ["RANGE", rangeTrades]] as const) {
    const w = trades.filter(t => t.pnlUsd > 0).length;
    const pnl = trades.reduce((s, t) => s + t.pnlUsd, 0);
    const avgR2 = trades.length > 0 ? trades.reduce((s, t) => s + t.rMultiple, 0) / trades.length : 0;
    console.log(`  ${name}: ${trades.length} trades, WR ${trades.length > 0 ? ((w / trades.length) * 100).toFixed(1) : 0}%, PnL $${pnl.toFixed(2)}, Avg R ${avgR2.toFixed(3)}`);
  }

  // ── By pair ──
  console.log("\n── By Pair ──");
  const sorted = Object.entries(pairStats).sort((a, b) => b[1].pnl - a[1].pnl);
  for (const [coin, s] of sorted) {
    if (s.trades === 0) continue;
    console.log(`  ${coin.padEnd(8)} ${s.trades.toString().padStart(3)} trades  WR ${((s.wins / s.trades) * 100).toFixed(0).padStart(3)}%  PnL $${s.pnl.toFixed(2).padStart(8)}`);
  }

  // ── Exit reasons ──
  console.log("\n── Exit Reasons ──");
  const reasons: Record<string, number> = {};
  for (const t of allTrades) reasons[t.exitReason] = (reasons[t.exitReason] || 0) + 1;
  for (const [r, c] of Object.entries(reasons).sort((a, b) => b[1] - a[1])) {
    console.log(`  ${r.padEnd(20)} ${c}`);
  }

  // ── ADX distribution ──
  console.log("\n── ADX at Entry ──");
  const adxBuckets: Record<string, { count: number; pnl: number; wins: number }> = {};
  for (const t of allTrades) {
    const bucket = t.adx < 15 ? "<15" : t.adx < 20 ? "15-20" : t.adx < 25 ? "20-25" : t.adx < 30 ? "25-30" : "30+";
    if (!adxBuckets[bucket]) adxBuckets[bucket] = { count: 0, pnl: 0, wins: 0 };
    adxBuckets[bucket].count++;
    adxBuckets[bucket].pnl += t.pnlUsd;
    if (t.pnlUsd > 0) adxBuckets[bucket].wins++;
  }
  for (const [b, s] of Object.entries(adxBuckets)) {
    console.log(`  ADX ${b.padEnd(5)} ${s.count.toString().padStart(3)} trades  WR ${((s.wins / s.count) * 100).toFixed(0).padStart(3)}%  PnL $${s.pnl.toFixed(2).padStart(8)}`);
  }

  console.log("\n═══════════════════════════════════════════════════════════");
  console.log(`  VERDICT: ${totalPnl > 0 ? "✅ PROFITABLE" : "❌ UNPROFITABLE"} — ${totalTrades} trades, PF ${profitFactor.toFixed(2)}, Avg R ${avgR.toFixed(3)}`);
  console.log("═══════════════════════════════════════════════════════════\n");
}

main().catch(console.error);
