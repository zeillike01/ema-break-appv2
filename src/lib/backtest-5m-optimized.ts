/**
 * Optimized 5m Fibonacci Backtest
 *
 * Two changes from the baseline:
 * 1. Early ratchet: trigger at 0.6R (BE lock) instead of 1.0R
 * 2. Next-bar confirmation: signal bar must be confirmed by the next bar
 *    (LONG: next bar low doesn't undercut signal low; SHORT: next bar high doesn't exceed signal high)
 */

const MEXC_BASE = "https://contract.mexc.com";
const LEV = 50;
const RISK_PCT = 0.025;
const START_BALANCE = 150;

const FIB_LEVELS = [0.382, 0.5, 0.618];
const ATR_PERIOD = 14;
const SL_BUFFER_ATR_MULT = 0.15;
const MIN_STOP_PCT = 0.003;
const MAX_STOP_PCT = 0.02;
const FIB_ZONE_HALF_WIDTH_PCT = 0.0015;
const MIN_SWING_SIZE_PCT = 0.008;
const INITIAL_TP_R = 1.0;

// Optimized ratchet: early trigger at 0.6R
const RATCHET_OPTIMIZED = [
  { triggerR: 0.6, newTpR: 1.5, newSlR: 0.0 },  // at +0.6R, lock BE, extend TP to 1.5R
  { triggerR: 1.0, newTpR: 2.0, newSlR: 0.3 },  // at +1R, lock +0.3R, extend TP to 2R
  { triggerR: 1.5, newTpR: 3.0, newSlR: 0.8 },  // at +1.5R, lock +0.8R, extend TP to 3R
];

// Original ratchet for comparison
const RATCHET_ORIGINAL = [
  { triggerR: 1.0, newTpR: 2.0, newSlR: 0.0 },
  { triggerR: 2.0, newTpR: 3.0, newSlR: 1.0 },
];

interface Kline {
  openTime: number; closeTime: number;
  open: number; high: number; low: number; close: number; volume: number;
}

const IV: Record<string, string> = { "5m": "Min5", "4h": "Hour4" };
const IV_SEC: Record<string, number> = { "5m": 300, "4h": 14400 };
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function fetchKlines(coin: string, interval: string, bars: number): Promise<Kline[]> {
  const iv = IV[interval]; const step = IV_SEC[interval];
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

function ema(values: number[], period: number): number[] {
  const k = 2 / (period + 1);
  const out: number[] = [values[0]];
  for (let i = 1; i < values.length; i++) out.push(values[i] * k + out[i - 1] * (1 - k));
  return out;
}

function computeATR(klines: Kline[], endIdx: number, period: number): number | null {
  if (endIdx - period < 1) return null;
  let s = 0;
  for (let i = endIdx - period; i < endIdx; i++) {
    s += Math.max(klines[i].high - klines[i].low, Math.abs(klines[i].high - klines[i - 1].close), Math.abs(klines[i].low - klines[i - 1].close));
  }
  return s / period;
}

function get4hMacdDirection(klines4h: Kline[]): "up" | "down" | null {
  if (klines4h.length < 35) return null;
  const closes = klines4h.map(k => k.close);
  const e12 = ema(closes, 12), e26 = ema(closes, 26);
  const macd = e12.map((v, i) => v - e26[i]);
  const sig = ema(macd.slice(-Math.max(9, macd.length - 26)), 9);
  const hist = macd[macd.length - 1] - sig[sig.length - 1];
  const atr = computeATR(klines4h, klines4h.length - 1, ATR_PERIOD);
  if (atr === null) return null;
  const dz = atr * 0.1;
  if (hist > dz) return "up";
  if (hist < -dz) return "down";
  return null;
}

function findSwing(klines: Kline[], endIdx: number, lookback: number) {
  const start = Math.max(0, endIdx - lookback);
  if (endIdx - start < lookback) return null;
  let hIdx = start, lIdx = start;
  for (let i = start; i < endIdx; i++) {
    if (klines[i].high > klines[hIdx].high) hIdx = i;
    if (klines[i].low < klines[lIdx].low) lIdx = i;
  }
  const sH = klines[hIdx].high, sL = klines[lIdx].low;
  if ((sH - sL) / sL < MIN_SWING_SIZE_PCT) return null;
  return { swingHigh: sH, swingLow: sL, direction: lIdx < hIdx ? "up" as const : "down" as const };
}

function checkFibRejection(bar: Kline, swing: { swingHigh: number; swingLow: number; direction: "up" | "down" }) {
  const range = swing.swingHigh - swing.swingLow;
  if (range <= 0) return null;
  const levelsDeepFirst = [...FIB_LEVELS].sort((a, b) => b - a);
  for (const fib of levelsDeepFirst) {
    if (swing.direction === "up") {
      const lp = swing.swingHigh - range * fib;
      const zLo = lp * (1 - FIB_ZONE_HALF_WIDTH_PCT), zHi = lp * (1 + FIB_ZONE_HALF_WIDTH_PCT);
      if (bar.low <= zHi && bar.low >= zLo && bar.close > lp && bar.close > bar.open && bar.low >= swing.swingLow) {
        return { level: fib, type: "LONG" as const, signalLow: bar.low, signalHigh: bar.high };
      }
    } else {
      const lp = swing.swingLow + range * fib;
      const zLo = lp * (1 - FIB_ZONE_HALF_WIDTH_PCT), zHi = lp * (1 + FIB_ZONE_HALF_WIDTH_PCT);
      if (bar.high >= zLo && bar.high <= zHi && bar.close < lp && bar.close < bar.open && bar.high <= swing.swingHigh) {
        return { level: fib, type: "SHORT" as const, signalLow: bar.low, signalHigh: bar.high };
      }
    }
  }
  return null;
}

interface Signal {
  type: "LONG" | "SHORT"; entryPrice: number; slPrice: number;
  fibLevel: number; signalTime: number; originalRiskDistance: number; idx: number;
}

// Batch with next-bar confirmation
function detectBatchConfirmed(klines: Kline[], klines4h: Kline[], lookback: number, cooldown: number): Signal[] {
  const out: Signal[] = [];
  const minBars = lookback + ATR_PERIOD + 2; // +2 for next-bar confirmation
  if (klines.length < minBars) return out;
  let lastSig = -Infinity;
  for (let idx = lookback + ATR_PERIOD; idx < klines.length - 1; idx++) { // -1: need next bar
    if (idx - lastSig < cooldown) continue;
    const bar = klines[idx];
    const nextBar = klines[idx + 1];
    const swing = findSwing(klines, idx, lookback);
    if (!swing) continue;
    const rej = checkFibRejection(bar, swing);
    if (!rej) continue;
    const rel4h = klines4h.filter(k => k.closeTime <= bar.closeTime);
    const dir = get4hMacdDirection(rel4h);
    if (dir === null) continue;
    if (rej.type === "LONG" && dir !== "up") continue;
    if (rej.type === "SHORT" && dir !== "down") continue;

    // Next-bar confirmation
    if (rej.type === "LONG" && nextBar.low < rej.signalLow) continue; // next bar undercut the signal low
    if (rej.type === "SHORT" && nextBar.high > rej.signalHigh) continue; // next bar exceeded the signal high

    const atr = computeATR(klines, idx, ATR_PERIOD);
    if (atr === null) continue;
    const buf = atr * SL_BUFFER_ATR_MULT;
    const isL = rej.type === "LONG";
    const sl = isL ? swing.swingLow - buf : swing.swingHigh + buf;
    const ep = bar.close;
    const rd = Math.abs(ep - sl);
    const sp = rd / ep;
    if (sp < MIN_STOP_PCT || sp > MAX_STOP_PCT) continue;
    out.push({ type: rej.type, entryPrice: ep, slPrice: sl, fibLevel: rej.level, signalTime: bar.closeTime, originalRiskDistance: rd, idx });
    lastSig = idx;
  }
  return out;
}

// Batch WITHOUT next-bar confirmation (baseline)
function detectBatchBaseline(klines: Kline[], klines4h: Kline[], lookback: number, cooldown: number): Signal[] {
  const out: Signal[] = [];
  const minBars = lookback + ATR_PERIOD + 1;
  if (klines.length < minBars) return out;
  let lastSig = -Infinity;
  for (let idx = lookback + ATR_PERIOD; idx < klines.length; idx++) {
    if (idx - lastSig < cooldown) continue;
    const bar = klines[idx];
    const swing = findSwing(klines, idx, lookback);
    if (!swing) continue;
    const rej = checkFibRejection(bar, swing);
    if (!rej) continue;
    const rel4h = klines4h.filter(k => k.closeTime <= bar.closeTime);
    const dir = get4hMacdDirection(rel4h);
    if (dir === null) continue;
    if (rej.type === "LONG" && dir !== "up") continue;
    if (rej.type === "SHORT" && dir !== "down") continue;
    const atr = computeATR(klines, idx, ATR_PERIOD);
    if (atr === null) continue;
    const buf = atr * SL_BUFFER_ATR_MULT;
    const isL = rej.type === "LONG";
    const sl = isL ? swing.swingLow - buf : swing.swingHigh + buf;
    const ep = bar.close;
    const rd = Math.abs(ep - sl);
    const sp = rd / ep;
    if (sp < MIN_STOP_PCT || sp > MAX_STOP_PCT) continue;
    out.push({ type: rej.type, entryPrice: ep, slPrice: sl, fibLevel: rej.level, signalTime: bar.closeTime, originalRiskDistance: rd, idx });
    lastSig = idx;
  }
  return out;
}

interface TradeResult {
  coin: string; type: "LONG" | "SHORT"; entryPrice: number; slPrice: number;
  exitPrice: number; reason: string; pnlUsd: number;
  mfeR: number; maeR: number; holdBars: number; signalTime: number;
  fibLevel: number; finalStage: number; label: string;
}

function simulateTrade(coin: string, klines: Kline[], sigIdx: number, sig: Signal, ratchetStages: typeof RATCHET_ORIGINAL, label: string): TradeResult {
  const { entryPrice, slPrice, type, signalTime, fibLevel, originalRiskDistance: rd } = sig;
  const sizeCoin = (START_BALANCE * RISK_PCT) / rd;
  const notional = entryPrice * sizeCoin;
  const margin = notional / LEV;
  let mfeR = 0, maeR = 0, peakR = 0, effSl = slPrice;
  let currentTp = entryPrice + INITIAL_TP_R * rd * (type === "LONG" ? 1 : -1);
  let exitPrice = entryPrice, reason = "timeout", holdBars = 0, finalStage = 0;

  for (let i = sigIdx + 1; i < klines.length; i++) {
    const bar = klines[i]; holdBars++;
    if (rd > 0) {
      const fav = type === "LONG" ? (bar.high - entryPrice) / rd : (entryPrice - bar.low) / rd;
      const adv = type === "LONG" ? (entryPrice - bar.low) / rd : (bar.high - entryPrice) / rd;
      if (fav > mfeR) mfeR = fav; if (adv > maeR) maeR = adv;
    }
    const highR = type === "LONG" ? (bar.high - entryPrice) / rd : (entryPrice - bar.low) / rd;
    peakR = Math.max(peakR, mfeR, highR);
    let applicable = null, stage = 0;
    for (let j = 0; j < ratchetStages.length; j++) {
      if (peakR >= ratchetStages[j].triggerR) { applicable = ratchetStages[j]; stage = j + 1; }
    }
    if (applicable) {
      finalStage = stage;
      const nSl = type === "LONG" ? entryPrice + applicable.newSlR * rd : entryPrice - applicable.newSlR * rd;
      effSl = type === "LONG" ? Math.max(effSl, nSl) : Math.min(effSl, nSl);
      currentTp = type === "LONG" ? entryPrice + applicable.newTpR * rd : entryPrice - applicable.newTpR * rd;
    }
    if (type === "LONG") {
      if (bar.low <= effSl) { exitPrice = effSl; reason = effSl > slPrice ? "BE Stop" : "Stop Loss"; break; }
      if (bar.high >= currentTp) { exitPrice = currentTp; reason = finalStage > 0 ? `Ratchet ${finalStage}R` : "TP"; break; }
    } else {
      if (bar.high >= effSl) { exitPrice = effSl; reason = effSl < slPrice ? "BE Stop" : "Stop Loss"; break; }
      if (bar.low <= currentTp) { exitPrice = currentTp; reason = finalStage > 0 ? `Ratchet ${finalStage}R` : "TP"; break; }
    }
    if (holdBars >= 200) { exitPrice = bar.close; reason = "timeout"; break; }
  }

  const side = type === "LONG" ? 1 : -1;
  const fees = notional * 0.0012;
  const pnl = (exitPrice - entryPrice) * sizeCoin * side - fees;
  return { coin, type, entryPrice, slPrice, exitPrice, reason, pnlUsd: pnl, mfeR, maeR, holdBars, signalTime, fibLevel, finalStage, label };
}

function printMetrics(trades: TradeResult[], label: string) {
  const closed = trades.filter(t => t.reason !== "timeout");
  const timeouts = trades.filter(t => t.reason === "timeout");
  const wins = closed.filter(t => t.pnlUsd > 0);
  const losses = closed.filter(t => t.pnlUsd <= 0);
  const totalPnl = closed.reduce((s, t) => s + t.pnlUsd, 0);
  const gw = wins.reduce((s, t) => s + t.pnlUsd, 0);
  const gl = Math.abs(losses.reduce((s, t) => s + t.pnlUsd, 0));
  const pf = gl > 0 ? gw / gl : Infinity;
  const avgMfe = closed.length ? closed.reduce((s, t) => s + t.mfeR, 0) / closed.length : 0;
  const avgMae = closed.length ? closed.reduce((s, t) => s + t.maeR, 0) / closed.length : 0;
  const wr = closed.length ? ((wins.length / closed.length) * 100).toFixed(1) : "N/A";

  console.log(`\n=== ${label} ===`);
  console.log(`Trades: ${trades.length} | Closed: ${closed.length} | Timeouts: ${timeouts.length}`);
  console.log(`PnL: $${totalPnl.toFixed(2)} | WR: ${wr}% (${wins.length}W / ${losses.length}L)`);
  console.log(`PF: ${pf.toFixed(2)} | Avg Win: $${wins.length ? (gw / wins.length).toFixed(2) : "N/A"} | Avg Loss: $${losses.length ? (-gl / losses.length).toFixed(2) : "N/A"}`);
  console.log(`Avg MFE: ${avgMfe.toFixed(2)}R | Avg MAE: ${avgMae.toFixed(2)}R`);

  const reasons: Record<string, number> = {};
  for (const t of closed) reasons[t.reason] = (reasons[t.reason] || 0) + 1;
  console.log(`Exit reasons: ${Object.entries(reasons).map(([k, v]) => `${k} ${v}`).join(" | ")}`);

  const stages: Record<number, number> = {};
  for (const t of closed) stages[t.finalStage] = (stages[t.finalStage] || 0) + 1;
  console.log(`Ratchet stages: ${Object.entries(stages).sort((a, b) => Number(a[0]) - Number(b[0])).map(([k, v]) => `S${k}: ${v}`).join(" | ")}`);
}

const PAIRS = ["SOL", "ADA", "PEPE", "OP", "NEAR", "INJ", "FARTCOIN", "ARB", "JTO", "GRASS", "JASMY", "PYTH", "WIF", "PENDLE"];

async function main() {
  const BARS_5M = 90 * 24 * 12;
  const BARS_4H = 90 * 6;
  const LOOKBACK = 60;
  const COOLDOWN = 12;

  console.log(`\n5m Fibonacci — Optimization Comparison`);
  console.log(`========================================`);
  console.log(`90 days | 14 pairs | LB=${LOOKBACK} (5h) | CD=${COOLDOWN} (1h)\n`);

  // Fetch data
  const dataCache: Map<string, { k5m: Kline[]; k4h: Kline[] }> = new Map();
  for (const pair of PAIRS) {
    try {
      const k5m = await fetchKlines(pair, "5m", BARS_5M);
      await sleep(500);
      const k4h = await fetchKlines(pair, "4h", BARS_4H);
      dataCache.set(pair, { k5m, k4h });
      console.error(`  ${pair}: ${k5m.length}×5m, ${k4h.length}×4h`);
      await sleep(300);
    } catch (e: any) {
      console.error(`  ${pair}: ERROR ${e.message}`);
      await sleep(1000);
    }
  }

  // 4 scenarios
  const scenarios: [string, boolean, typeof RATCHET_ORIGINAL][] = [
    ["Baseline (no confirm, orig ratchet)", false, RATCHET_ORIGINAL],
    ["+Next-bar confirm only", true, RATCHET_ORIGINAL],
    ["+Early ratchet only", false, RATCHET_OPTIMIZED],
    ["+Both (confirm + early ratchet)", true, RATCHET_OPTIMIZED],
  ];

  for (const [label, useConfirm, ratchetStages] of scenarios) {
    console.log(`\n${"═".repeat(60)}`);
    console.log(`${label}`);
    console.log(`${"═".repeat(60)}`);

    const allTrades: TradeResult[] = [];
    for (const pair of PAIRS) {
      const data = dataCache.get(pair);
      if (!data) continue;
      const signals = useConfirm
        ? detectBatchConfirmed(data.k5m, data.k4h, LOOKBACK, COOLDOWN)
        : detectBatchBaseline(data.k5m, data.k4h, LOOKBACK, COOLDOWN);
      for (const sig of signals) {
        allTrades.push(simulateTrade(pair, data.k5m, sig.idx, sig, ratchetStages, label));
      }
    }
    allTrades.sort((a, b) => a.signalTime - b.signalTime);
    printMetrics(allTrades, label);
  }
}

main().catch(console.error);
