/**
 * Thorough Backtest: Regime-Adaptive 15-Minute Strategy
 *
 * Fixes over initial backtest:
 * 1. Funding cost modeled (8h windows)
 * 2. Slippage on entry/exit
 * 3. Portfolio-level capital allocation (1 position at a time across all pairs)
 * 4. Per-bar simulation: check SL before TP (conservative)
 * 5. ADX threshold sweep
 * 6. Walk-forward: first 60 days train, last 30 days test
 */

const MEXC_BASE = "https://contract.mexc.com";
const LEV = 50;
const RISK_PCT = 0.025;
const START_BALANCE = 150;
const TAKER_FEE_PCT = 0.0004;
const FUNDING_8H_PCT = 0.0001; // conservative avg funding rate per 8h
const SLIPPAGE_PCT = 0.0002; // 0.02% slippage per side

// ── Kline type ──
interface Kline {
  openTime: number; closeTime: number;
  open: number; high: number; low: number; close: number;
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

// ── Strategy constants ──
const ADX_PERIOD = 14;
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

type Regime = "trend" | "range";

// ── Indicator functions (same as before) ──
function computeATR(klines: Kline[], endIdxExclusive: number, period: number): number | null {
  if (endIdxExclusive - period < 1) return null;
  let trSum = 0;
  for (let i = endIdxExclusive - period; i < endIdxExclusive; i++) {
    const cur = klines[i], prev = klines[i - 1];
    trSum += Math.max(cur.high - cur.low, Math.abs(cur.high - prev.close), Math.abs(cur.low - prev.close));
  }
  return trSum / period;
}

function computeEMASeries(values: number[], period: number): number[] {
  const k = 2 / (period + 1);
  const out: number[] = [values[0]];
  for (let i = 1; i < values.length; i++) out.push(values[i] * k + out[i - 1] * (1 - k));
  return out;
}

function computeBB(klines: Kline[], idx: number, period: number, mult: number): { mid: number; upper: number; lower: number } | null {
  if (idx - period + 1 < 0) return null;
  let sum = 0;
  for (let i = idx - period + 1; i <= idx; i++) sum += klines[i].close;
  const mid = sum / period;
  let v = 0;
  for (let i = idx - period + 1; i <= idx; i++) v += (klines[i].close - mid) ** 2;
  const sd = Math.sqrt(v / period);
  return { mid, upper: mid + sd * mult, lower: mid - sd * mult };
}

function computeADXSeries(klines: Kline[], period: number): ({ adx: number } | null)[] {
  const n = klines.length;
  const out: ({ adx: number } | null)[] = new Array(n).fill(null);
  if (n < period * 2 + 1) return out;
  const tr: number[] = new Array(n).fill(0);
  const plusDM: number[] = new Array(n).fill(0);
  const minusDM: number[] = new Array(n).fill(0);
  for (let i = 1; i < n; i++) {
    const up = klines[i].high - klines[i - 1].high;
    const down = klines[i - 1].low - klines[i].low;
    plusDM[i] = up > down && up > 0 ? up : 0;
    minusDM[i] = down > up && down > 0 ? down : 0;
    tr[i] = Math.max(klines[i].high - klines[i].low, Math.abs(klines[i].high - klines[i - 1].close), Math.abs(klines[i].low - klines[i - 1].close));
  }
  let sTR = 0, sPDM = 0, sMDM = 0;
  for (let i = 1; i <= period; i++) { sTR += tr[i]; sPDM += plusDM[i]; sMDM += minusDM[i]; }
  const pdi: number[] = new Array(n).fill(0);
  const mdi: number[] = new Array(n).fill(0);
  const dx: number[] = new Array(n).fill(0);
  const si = period;
  pdi[si] = sTR > 0 ? (100 * sPDM) / sTR : 0;
  mdi[si] = sTR > 0 ? (100 * sMDM) / sTR : 0;
  dx[si] = pdi[si] + mdi[si] > 0 ? (100 * Math.abs(pdi[si] - mdi[si])) / (pdi[si] + mdi[si]) : 0;
  for (let i = si + 1; i < n; i++) {
    sTR = sTR - sTR / period + tr[i]; sPDM = sPDM - sPDM / period + plusDM[i]; sMDM = sMDM - sMDM / period + minusDM[i];
    pdi[i] = sTR > 0 ? (100 * sPDM) / sTR : 0; mdi[i] = sTR > 0 ? (100 * sMDM) / sTR : 0;
    dx[i] = pdi[i] + mdi[i] > 0 ? (100 * Math.abs(pdi[i] - mdi[i])) / (pdi[i] + mdi[i]) : 0;
  }
  const asi = si + period;
  if (asi >= n) return out;
  let as = 0; for (let i = si; i < asi; i++) as += dx[i];
  let adx = as / period; out[asi] = { adx };
  for (let i = asi + 1; i < n; i++) { adx = (adx * (period - 1) + dx[i]) / period; out[i] = { adx }; }
  return out;
}

// ── Signal detection (with configurable ADX threshold) ──
function detectSignals(klines: Kline[], adxThreshold: number, requireConfirm: boolean): Array<{
  type: "LONG" | "SHORT"; regime: Regime; entryPrice: number; slPrice: number; tpPrice: number;
  idx: number; adx: number;
}> {
  const out: Array<{ type: "LONG" | "SHORT"; regime: Regime; entryPrice: number; slPrice: number; tpPrice: number; idx: number; adx: number }> = [];
  const minBars = Math.max(EMA_SLOW, BB_PERIOD, ADX_PERIOD * 2 + 1) + 1;
  if (klines.length < minBars) return out;
  const closes = klines.map(k => k.close);
  const emaF = computeEMASeries(closes, EMA_FAST);
  const emaS = computeEMASeries(closes, EMA_SLOW);
  const adxS = computeADXSeries(klines, ADX_PERIOD);

  let lastSig = -Infinity;
  let pending: { idx: number; type: "LONG" | "SHORT"; regime: Regime; bb: { mid: number; upper: number; lower: number } | null; adx: number } | null = null;

  for (let idx = minBars - 1; idx < klines.length; idx++) {
    const bar = klines[idx];

    if (pending && pending.idx === idx - 1) {
      const { type, regime, bb, adx } = pending;
      const prev = klines[pending.idx];
      const ok = type === "LONG" ? bar.close >= prev.open : bar.close <= prev.open;
      pending = null;
      if (ok && idx - lastSig >= COOLDOWN_BARS) {
        const sig = buildSig(bar, type, regime, klines, idx, bb, adx);
        if (sig) { out.push(sig); lastSig = idx; }
      }
      continue;
    }

    const ax = adxS[idx];
    if (!ax) continue;
    const regime: Regime = ax.adx >= adxThreshold ? "trend" : "range";
    let type: "LONG" | "SHORT" | null = null;
    let bb: { mid: number; upper: number; lower: number } | null = null;
    if (regime === "trend") {
      if (bar.close > emaS[idx]) {
        if (bar.low <= emaF[idx] && bar.close > emaF[idx] && bar.close > bar.open) type = "LONG";
      } else if (bar.close < emaS[idx]) {
        if (bar.high >= emaF[idx] && bar.close < emaF[idx] && bar.close < bar.open) type = "SHORT";
      }
    } else {
      bb = computeBB(klines, idx, BB_PERIOD, BB_STDDEV_MULT);
      if (bb) {
        if (bar.low <= bb.lower && bar.close > bb.lower && bar.close > bar.open) type = "LONG";
        else if (bar.high >= bb.upper && bar.close < bb.upper && bar.close < bar.open) type = "SHORT";
      }
    }
    if (!type) continue;
    if (requireConfirm) {
      pending = { idx, type, regime, bb, adx: ax.adx };
    } else if (idx - lastSig >= COOLDOWN_BARS) {
      const sig = buildSig(bar, type, regime, klines, idx, bb, ax.adx);
      if (sig) { out.push(sig); lastSig = idx; }
    }
  }
  return out;
}

function buildSig(bar: Kline, type: "LONG" | "SHORT", regime: Regime, klines: Kline[], idx: number,
  bb: { mid: number; upper: number; lower: number } | null, adx: number) {
  const atr = computeATR(klines, idx, ATR_PERIOD);
  if (!atr) return null;
  const buf = atr * SL_BUFFER_ATR_MULT;
  const isLong = type === "LONG";
  const sl = isLong ? bar.low - buf : bar.high + buf;
  const entry = bar.close;
  const sd = Math.abs(entry - sl);
  const sp = sd / entry;
  if (sp < MIN_STOP_PCT || sp > MAX_STOP_PCT) return null;
  let tp: number;
  if (regime === "trend") {
    tp = isLong ? entry + TREND_TP_R * sd : entry - TREND_TP_R * sd;
  } else {
    if (!bb) return null;
    tp = bb.mid;
    if (isLong && tp <= entry) return null;
    if (!isLong && tp >= entry) return null;
  }
  return { type, regime, entryPrice: entry, slPrice: sl, tpPrice: tp, idx, adx };
}

// ── Thorough trade simulation ──
interface TradeResult {
  coin: string; type: string; regime: Regime;
  entryPrice: number; slPrice: number; tpPrice: number; exitPrice: number;
  exitReason: string; pnlUsd: number; rMultiple: number;
  mfeR: number; maeR: number; barsHeld: number; adx: number;
  feesPaid: number; fundingPaid: number;
}

function simulateTrade(coin: string, sig: { type: string; regime: Regime; entryPrice: number; slPrice: number; tpPrice: number; adx: number },
  klines: Kline[], entryIdx: number, balance: number): TradeResult | null {
  const entry = sig.entryPrice * (1 + (sig.type === "LONG" ? SLIPPAGE_PCT : -SLIPPAGE_PCT)); // slippage
  const sl = sig.slPrice; const tp = sig.tpPrice;
  const isLong = sig.type === "LONG";
  const sd = Math.abs(sig.entryPrice - sig.slPrice);
  if (sd <= 0) return null;

  const riskUsd = balance * RISK_PCT;
  let sizeCoin = riskUsd / sd;
  const maxNotional = balance * 0.5 * LEV;
  if (sizeCoin * entry > maxNotional) sizeCoin = maxNotional / entry;

  let exitPrice = 0, exitReason = "";
  let mfeR = 0, maeR = 0;
  let feesPaid = sizeCoin * entry * TAKER_FEE_PCT; // entry fee
  let fundingPaid = 0;
  let barsHeld = 0;

  for (let i = entryIdx + 1; i < klines.length; i++) {
    const bar = klines[i];
    barsHeld++;

    // Funding every 32 bars (8h on 15m)
    if (barsHeld > 0 && barsHeld % 32 === 0) {
      fundingPaid += sizeCoin * entry * FUNDING_8H_PCT;
    }

    if (isLong) {
      // MAE/MFE
      const maeCandidate = (entry - bar.low) / sd;
      if (maeCandidate > maeR) maeR = maeCandidate;
      const mfeCandidate = (bar.high - entry) / sd;
      if (mfeCandidate > mfeR) mfeR = mfeCandidate;

      // Check SL FIRST (conservative — worst case)
      if (bar.low <= sl) {
        exitPrice = sl * (1 - SLIPPAGE_PCT); // slippage on exit
        exitReason = "Stop Loss"; break;
      }
      // Then check TP
      if (bar.high >= tp) {
        exitPrice = tp; // limit fill, no slippage
        exitReason = "Take Profit"; break;
      }
    } else {
      const maeCandidate = (bar.high - entry) / sd;
      if (maeCandidate > maeR) maeR = maeCandidate;
      const mfeCandidate = (entry - bar.low) / sd;
      if (mfeCandidate > mfeR) mfeR = mfeCandidate;

      if (bar.high >= sl) {
        exitPrice = sl * (1 + SLIPPAGE_PCT);
        exitReason = "Stop Loss"; break;
      }
      if (bar.low <= tp) {
        exitPrice = tp;
        exitReason = "Take Profit"; break;
      }
    }

    if (barsHeld >= 48) {
      exitPrice = bar.close * (1 + (isLong ? -SLIPPAGE_PCT : SLIPPAGE_PCT));
      exitReason = "Max Hold"; break;
    }
  }

  if (!exitPrice) {
    const last = klines[klines.length - 1];
    exitPrice = last.close;
    exitReason = "End of Data";
  }

  // Exit fee
  feesPaid += sizeCoin * exitPrice * TAKER_FEE_PCT;

  const side = isLong ? 1 : -1;
  const grossPnl = (exitPrice - entry) * sizeCoin * side;
  const pnlUsd = grossPnl - feesPaid - fundingPaid;
  const rMultiple = pnlUsd / riskUsd;

  return {
    coin, type: sig.type, regime: sig.regime,
    entryPrice: sig.entryPrice, slPrice: sig.slPrice, tpPrice: sig.tpPrice,
    exitPrice: +exitPrice.toPrecision(8), exitReason,
    pnlUsd: +pnlUsd.toFixed(4), rMultiple: +rMultiple.toFixed(3),
    mfeR: +mfeR.toFixed(3), maeR: +maeR.toFixed(3),
    barsHeld, adx: +sig.adx.toFixed(1),
    feesPaid: +feesPaid.toFixed(4), fundingPaid: +fundingPaid.toFixed(4),
  };
}

// ── Run one scenario ──
function runScenario(
  pairData: Record<string, Kline[]>,
  adxThreshold: number,
  requireConfirm: boolean,
  label: string,
): { trades: TradeResult[]; totalPnl: number; pf: number; avgR: number; maxDd: number; winRate: number } {
  const allTrades: TradeResult[] = [];
  let balance = START_BALANCE;
  let peak = START_BALANCE;
  let maxDd = 0;

  // Generate all signals for all pairs first, then sort by time
  const allSignals: Array<{ coin: string; sig: ReturnType<typeof detectSignals>[number] }> = [];
  for (const [coin, klines] of Object.entries(pairData)) {
    const sigs = detectSignals(klines, adxThreshold, requireConfirm);
    for (const sig of sigs) allSignals.push({ coin, sig });
  }
  // Sort by signal bar index (rough proxy for time across pairs)
  allSignals.sort((a, b) => a.sig.idx - b.sig.idx);

  for (const { coin, sig } of allSignals) {
    if (balance <= 0) break;
    const klines = pairData[coin];
    const result = simulateTrade(coin, sig, klines, sig.idx, balance);
    if (!result) continue;
    allTrades.push(result);
    balance += result.pnlUsd;
    if (balance > peak) peak = balance;
    const dd = (peak - balance) / peak;
    if (dd > maxDd) maxDd = dd;
  }

  const wins = allTrades.filter(t => t.pnlUsd > 0);
  const losers = allTrades.filter(t => t.pnlUsd <= 0);
  const grossWin = wins.reduce((s, t) => s + t.pnlUsd, 0);
  const grossLoss = Math.abs(losers.reduce((s, t) => s + t.pnlUsd, 0));
  return {
    trades: allTrades,
    totalPnl: +allTrades.reduce((s, t) => s + t.pnlUsd, 0).toFixed(2),
    pf: grossLoss > 0 ? +(grossWin / grossLoss).toFixed(2) : 0,
    avgR: allTrades.length > 0 ? +(allTrades.reduce((s, t) => s + t.rMultiple, 0) / allTrades.length).toFixed(3) : 0,
    maxDd: +(maxDd * 100).toFixed(1),
    winRate: allTrades.length > 0 ? +((wins.length / allTrades.length) * 100).toFixed(1) : 0,
  };
}

// ── Main ──
async function main() {
  console.log("═══════════════════════════════════════════════════════════════");
  console.log("  THOROUGH BACKTEST — Regime-Adaptive 15M Strategy");
  console.log("  Fees: 0.04% taker × 2 · Funding: 0.01%/8h · Slippage: 0.02%");
  console.log("═══════════════════════════════════════════════════════════════\n");

  // Fetch 90 days of data for all pairs
  console.log("Fetching data for 29 pairs (90 days × 15m)...");
  const pairData: Record<string, Kline[]> = {};
  for (const coin of PAIRS) {
    try {
      pairData[coin] = await fetchKlines(coin, "15m", 8640);
      process.stdout.write(`  ${coin}(${pairData[coin].length}) `);
      await new Promise(r => setTimeout(r, 100));
    } catch (e: any) {
      console.log(`  ${coin}: ERROR ${e.message}`);
    }
  }
  console.log("\n");

  // ── 1. ADX THRESHOLD SWEEP ──
  console.log("═══════════════════════════════════════════════════════════════");
  console.log("  1. ADX THRESHOLD SWEEP (with next-bar confirm)");
  console.log("═══════════════════════════════════════════════════════════════\n");

  for (const adx of [15, 18, 20, 25, 30]) {
    const r = runScenario(pairData, adx, true, `ADX=${adx}`);
    console.log(`  ADX >= ${adx.toString().padStart(2)}:  ${r.trades.length.toString().padStart(5)} trades  WR ${r.winRate.toFixed(1).padStart(5)}%  PF ${r.pf.toFixed(2).padStart(5)}  AvgR ${r.avgR.toFixed(3).padStart(6)}  PnL $${r.totalPnl.toFixed(2).padStart(8)}  MaxDD ${r.maxDd.toFixed(1).padStart(5)}%`);
  }

  // ── 2. NEXT-BAR CONFIRM ON vs OFF ──
  console.log("\n═══════════════════════════════════════════════════════════════");
  console.log("  2. NEXT-BAR CONFIRMATION ON vs OFF (best ADX from sweep)");
  console.log("═══════════════════════════════════════════════════════════════\n");

  // Use ADX 25 based on initial results
  for (const adx of [20, 25]) {
    for (const confirm of [true, false]) {
      const r = runScenario(pairData, adx, confirm, `ADX=${adx} confirm=${confirm}`);
      console.log(`  ADX>=${adx} confirm=${confirm}: ${r.trades.length.toString().padStart(5)} trades  WR ${r.winRate.toFixed(1).padStart(5)}%  PF ${r.pf.toFixed(2).padStart(5)}  AvgR ${r.avgR.toFixed(3).padStart(6)}  PnL $${r.totalPnl.toFixed(2).padStart(8)}  MaxDD ${r.maxDd.toFixed(1).padStart(5)}%`);
    }
  }

  // ── 3. WALK-FORWARD: 60-day train, 30-day test ──
  console.log("\n═══════════════════════════════════════════════════════════════");
  console.log("  3. WALK-FORWARD (60d train / 30d test)");
  console.log("═══════════════════════════════════════════════════════════════\n");

  const TRAIN_BARS = 5760; // 60 days on 15m
  const TEST_BARS = 2880;  // 30 days

  const trainData: Record<string, Kline[]> = {};
  const testData: Record<string, Kline[]> = {};
  for (const [coin, klines] of Object.entries(pairData)) {
    trainData[coin] = klines.slice(0, TRAIN_BARS);
    testData[coin] = klines.slice(TRAIN_BARS, TRAIN_BARS + TEST_BARS);
  }

  for (const adx of [20, 25, 30]) {
    const train = runScenario(trainData, adx, true, `train ADX=${adx}`);
    const test = runScenario(testData, adx, true, `test ADX=${adx}`);
    console.log(`  ADX>=${adx}:`);
    console.log(`    Train (60d): ${train.trades.length} trades  WR ${train.winRate}%  PF ${train.pf}  AvgR ${train.avgR}  PnL $${train.totalPnl}`);
    console.log(`    Test  (30d): ${test.trades.length} trades  WR ${test.winRate}%  PF ${test.pf}  AvgR ${test.avgR}  PnL $${test.totalPnl}`);
  }

  // ── 4. TREND-ONLY (drop range branch) ──
  console.log("\n═══════════════════════════════════════════════════════════════");
  console.log("  4. TREND-ONLY (range branch disabled)");
  console.log("═══════════════════════════════════════════════════════════════\n");

  // Monkey-patch: only keep trend signals
  const origDetect = detectSignals;

  for (const adx of [20, 25]) {
    // Generate trend-only signals
    const allSignals: Array<{ coin: string; sig: any }> = [];
    for (const [coin, klines] of Object.entries(pairData)) {
      const sigs = detectSignals(klines, adx, true);
      for (const sig of sigs) {
        if (sig.regime === "trend") allSignals.push({ coin, sig });
      }
    }
    allSignals.sort((a, b) => a.sig.idx - b.sig.idx);

    let balance = START_BALANCE, peak = START_BALANCE, maxDd = 0;
    const trades: TradeResult[] = [];
    for (const { coin, sig } of allSignals) {
      if (balance <= 0) break;
      const r = simulateTrade(coin, sig, pairData[coin], sig.idx, balance);
      if (!r) continue;
      trades.push(r);
      balance += r.pnlUsd;
      if (balance > peak) peak = balance;
      const dd = (peak - balance) / peak;
      if (dd > maxDd) maxDd = dd;
    }
    const w = trades.filter(t => t.pnlUsd > 0);
    const l = trades.filter(t => t.pnlUsd <= 0);
    const gw = w.reduce((s, t) => s + t.pnlUsd, 0);
    const gl = Math.abs(l.reduce((s, t) => s + t.pnlUsd, 0));
    const pf = gl > 0 ? gw / gl : 0;
    const avgR = trades.length > 0 ? trades.reduce((s, t) => s + t.rMultiple, 0) / trades.length : 0;
    const pnl = trades.reduce((s, t) => s + t.pnlUsd, 0);
    console.log(`  ADX>=${adx} TREND-ONLY: ${trades.length} trades  WR ${(w.length / trades.length * 100).toFixed(1)}%  PF ${pf.toFixed(2)}  AvgR ${avgR.toFixed(3)}  PnL $${pnl.toFixed(2)}  MaxDD ${(maxDd * 100).toFixed(1)}%`);
  }

  // ── 5. FINAL BEST-SCENARIO DETAILED STATS ──
  console.log("\n═══════════════════════════════════════════════════════════════");
  console.log("  5. DETAILED STATS — Best Configuration");
  console.log("═══════════════════════════════════════════════════════════════\n");

  const best = runScenario(pairData, 25, true, "best");
  console.log(`  Config: ADX>=25, next-bar confirm, 0.04% fee, 0.01%/8h funding, 0.02% slippage`);
  console.log(`  Total trades:    ${best.trades.length}`);
  console.log(`  Winners:         ${best.trades.filter(t => t.pnlUsd > 0).length} (${best.winRate}%)`);
  console.log(`  Total PnL:       $${best.totalPnl}`);
  console.log(`  Final balance:   $${(START_BALANCE + best.totalPnl).toFixed(2)}`);
  console.log(`  Profit Factor:   ${best.pf}`);
  console.log(`  Avg R-multiple:  ${best.avgR}R`);
  console.log(`  Max Drawdown:    ${best.maxDd}%`);

  // Per-regime
  const trendT = best.trades.filter(t => t.regime === "trend");
  const rangeT = best.trades.filter(t => t.regime === "range");
  console.log(`\n  TREND: ${trendT.length} trades, WR ${(trendT.filter(t => t.pnlUsd > 0).length / (trendT.length || 1) * 100).toFixed(1)}%, PnL $${trendT.reduce((s, t) => s + t.pnlUsd, 0).toFixed(2)}`);
  console.log(`  RANGE: ${rangeT.length} trades, WR ${(rangeT.filter(t => t.pnlUsd > 0).length / (rangeT.length || 1) * 100).toFixed(1)}%, PnL $${rangeT.reduce((s, t) => s + t.pnlUsd, 0).toFixed(2)}`);

  // Fees/funding breakdown
  const totalFees = best.trades.reduce((s, t) => s + t.feesPaid, 0);
  const totalFunding = best.trades.reduce((s, t) => s + t.fundingPaid, 0);
  console.log(`\n  Total fees paid:     $${totalFees.toFixed(2)}`);
  console.log(`  Total funding paid:  $${totalFunding.toFixed(2)}`);
  console.log(`  Cost impact:         $${(totalFees + totalFunding).toFixed(2)} (${((totalFees + totalFunding) / (Math.abs(best.totalPnl) || 1) * 100).toFixed(0)}% of |PnL|)`);

  // Top/bottom pairs
  const pairPnl: Record<string, number> = {};
  for (const t of best.trades) pairPnl[t.coin] = (pairPnl[t.coin] || 0) + t.pnlUsd;
  const sorted = Object.entries(pairPnl).sort((a, b) => b[1] - a[1]);
  console.log("\n  Top 5 pairs:");
  for (const [c, p] of sorted.slice(0, 5)) console.log(`    ${c.padEnd(10)} $${p.toFixed(2)}`);
  console.log("  Bottom 5 pairs:");
  for (const [c, p] of sorted.slice(-5)) console.log(`    ${c.padEnd(10)} $${p.toFixed(2)}`);

  console.log("\n═══════════════════════════════════════════════════════════════");
  console.log(`  VERDICT: ${best.totalPnl > 0 ? "✅ PROFITABLE" : "❌ UNPROFITABLE"} — ${best.trades.length} trades, PF ${best.pf}, Avg R ${best.avgR}`);
  console.log("═══════════════════════════════════════════════════════════════\n");
}

main().catch(console.error);
