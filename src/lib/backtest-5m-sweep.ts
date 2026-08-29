/**
 * Comprehensive 5m Fibonacci Optimization Sweep
 *
 * Base: next-bar confirmation (always on, proven improvement)
 * Sweeps:
 *   A) Ratchet trigger: 0.4R, 0.6R, 0.8R, 1.0R, 1.2R, none
 *   B) Fib levels: all (0.382/0.5/0.618) vs 0.618 only
 *
 * Reports a matrix of WR × PF × PnL for each combination.
 */

const MEXC_BASE = "https://contract.mexc.com";
const LEV = 50;
const RISK_PCT = 0.025;
const START_BALANCE = 150;

const FIB_LEVELS_ALL = [0.382, 0.5, 0.618];
const ATR_PERIOD = 14;
const SL_BUFFER_ATR_MULT = 0.15;
const MIN_STOP_PCT = 0.003;
const MAX_STOP_PCT = 0.02;
const FIB_ZONE_HALF_WIDTH_PCT = 0.0015;
const MIN_SWING_SIZE_PCT = 0.008;
const INITIAL_TP_R = 1.0;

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

function checkFibRejection(bar: Kline, swing: { swingHigh: number; swingLow: number; direction: "up" | "down" }, fibLevels: readonly number[]) {
  const range = swing.swingHigh - swing.swingLow;
  if (range <= 0) return null;
  const levelsDeepFirst = [...fibLevels].sort((a, b) => b - a);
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

function detectBatch(klines: Kline[], klines4h: Kline[], lookback: number, cooldown: number, fibLevels: readonly number[]): Signal[] {
  const out: Signal[] = [];
  const minBars = lookback + ATR_PERIOD + 2;
  if (klines.length < minBars) return out;
  let lastSig = -Infinity;
  for (let idx = lookback + ATR_PERIOD; idx < klines.length - 1; idx++) {
    if (idx - lastSig < cooldown) continue;
    const bar = klines[idx];
    const nextBar = klines[idx + 1];
    const swing = findSwing(klines, idx, lookback);
    if (!swing) continue;
    const rej = checkFibRejection(bar, swing, fibLevels);
    if (!rej) continue;
    const rel4h = klines4h.filter(k => k.closeTime <= bar.closeTime);
    const dir = get4hMacdDirection(rel4h);
    if (dir === null) continue;
    if (rej.type === "LONG" && dir !== "up") continue;
    if (rej.type === "SHORT" && dir !== "down") continue;
    if (rej.type === "LONG" && nextBar.low < rej.signalLow) continue;
    if (rej.type === "SHORT" && nextBar.high > rej.signalHigh) continue;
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
  coin: string; type: "LONG" | "SHORT"; pnlUsd: number;
  mfeR: number; maeR: number; reason: string; finalStage: number;
}

function simulateTrade(klines: Kline[], sigIdx: number, sig: Signal & { coin: string }, ratchetStages: { triggerR: number; newTpR: number; newSlR: number }[]): TradeResult {
  const { entryPrice, slPrice, type, originalRiskDistance: rd, coin } = sig;
  const sizeCoin = (START_BALANCE * RISK_PCT) / rd;
  const notional = entryPrice * sizeCoin;
  let mfeR = 0, maeR = 0, peakR = 0, effSl = slPrice;
  let currentTp = entryPrice + INITIAL_TP_R * rd * (type === "LONG" ? 1 : -1);
  let exitPrice = entryPrice, reason = "timeout", finalStage = 0;

  for (let i = sigIdx + 1; i < klines.length; i++) {
    const bar = klines[i];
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
      if (bar.low <= effSl) { exitPrice = effSl; reason = effSl > slPrice ? "BE" : "SL"; break; }
      if (bar.high >= currentTp) { exitPrice = currentTp; reason = finalStage > 0 ? `R${finalStage}` : "TP"; break; }
    } else {
      if (bar.high >= effSl) { exitPrice = effSl; reason = effSl < slPrice ? "BE" : "SL"; break; }
      if (bar.low <= currentTp) { exitPrice = currentTp; reason = finalStage > 0 ? `R${finalStage}` : "TP"; break; }
    }
    if (i - sigIdx >= 200) { exitPrice = bar.close; reason = "TO"; break; }
  }

  const side = type === "LONG" ? 1 : -1;
  const fees = notional * 0.0012;
  const pnl = (exitPrice - entryPrice) * sizeCoin * side - fees;
  return { coin, type, pnlUsd: pnl, mfeR, maeR, reason, finalStage };
}

const PAIRS = ["SOL", "ADA", "PEPE", "OP", "NEAR", "INJ", "FARTCOIN", "ARB", "JTO", "GRASS", "JASMY", "PYTH", "WIF", "PENDLE"];

async function main() {
  const BARS_5M = 90 * 24 * 12;
  const BARS_4H = 90 * 6;
  const LOOKBACK = 60;
  const COOLDOWN = 12;

  console.log(`\n5m Fibonacci — Ratchet × Fib Level Sweep`);
  console.log(`==========================================`);
  console.log(`90 days | 14 pairs | LB=${LOOKBACK} (5h) | Next-bar confirm ON\n`);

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

  // Sweep parameters
  const ratchetTriggers = [0, 0.4, 0.6, 0.8, 1.0, 1.2]; // 0 = no ratchet
  const fibConfigs: [string, readonly number[]][] = [
    ["All levels", FIB_LEVELS_ALL],
    ["0.618 only", [0.618]],
  ];

  type RatchetStage = { triggerR: number; newTpR: number; newSlR: number };

  function buildRatchet(triggerR: number): RatchetStage[] {
    if (triggerR === 0) return []; // no ratchet
    // Dynamic: first trigger at X, then +1R steps, cap at 3R
    const stages: RatchetStage[] = [];
    stages.push({ triggerR, newTpR: triggerR + 1.0, newSlR: 0.0 }); // at trigger: lock BE, extend TP
    const second = triggerR + 0.4;
    if (second <= 2.0) stages.push({ triggerR: second, newTpR: second + 1.0, newSlR: second * 0.5 });
    const third = triggerR + 1.0;
    if (third <= 3.0) stages.push({ triggerR: third, newTpR: third + 1.0, newSlR: third * 0.6 });
    return stages;
  }

  // Results matrix
  const results: { fibLabel: string; trigger: number; trades: number; closed: number; wins: number; losses: number; wr: number; pf: number; pnl: number; avgWin: number; avgLoss: number; avgMfe: number; avgMae: number; timeouts: number }[] = [];

  for (const [fibLabel, fibLevels] of fibConfigs) {
    // Pre-compute signals for this fib config (signals don't change with ratchet)
    const signalsByPair = new Map<string, Signal[]>();
    for (const pair of PAIRS) {
      const data = dataCache.get(pair);
      if (!data) continue;
      signalsByPair.set(pair, detectBatch(data.k5m, data.k4h, LOOKBACK, COOLDOWN, fibLevels));
    }

    for (const trigger of ratchetTriggers) {
      const ratchetStages = buildRatchet(trigger);
      const allTrades: TradeResult[] = [];

      for (const pair of PAIRS) {
        const data = dataCache.get(pair);
        const sigs = signalsByPair.get(pair);
        if (!data || !sigs) continue;
        for (const sig of sigs) {
          allTrades.push(simulateTrade(data.k5m, sig.idx, { ...sig, coin: pair }, ratchetStages));
        }
      }

      const closed = allTrades.filter(t => t.reason !== "TO");
      const timeouts = allTrades.filter(t => t.reason === "TO");
      const wins = closed.filter(t => t.pnlUsd > 0);
      const losses = closed.filter(t => t.pnlUsd <= 0);
      const totalPnl = closed.reduce((s, t) => s + t.pnlUsd, 0);
      const gw = wins.reduce((s, t) => s + t.pnlUsd, 0);
      const gl = Math.abs(losses.reduce((s, t) => s + t.pnlUsd, 0));
      const pf = gl > 0 ? gw / gl : gw > 0 ? 999 : 0;
      const avgWin = wins.length ? gw / wins.length : 0;
      const avgLoss = losses.length ? -gl / losses.length : 0;
      const avgMfe = closed.length ? closed.reduce((s, t) => s + t.mfeR, 0) / closed.length : 0;
      const avgMae = closed.length ? closed.reduce((s, t) => s + t.maeR, 0) / closed.length : 0;
      const wr = closed.length ? (wins.length / closed.length) * 100 : 0;

      results.push({
        fibLabel, trigger, trades: allTrades.length, closed: closed.length,
        wins: wins.length, losses: losses.length, wr, pf, pnl: totalPnl,
        avgWin, avgLoss, avgMfe, avgMae, timeouts: timeouts.length,
      });
    }
  }

  // Print matrix
  console.log(`\n${"═".repeat(120)}`);
  console.log(`RESULTS MATRIX — WR% / PF / PnL`);
  console.log(`${"═".repeat(120)}`);

  for (const [fibLabel] of fibConfigs) {
    console.log(`\n── ${fibLabel} ──`);
    console.log(`${"Trigger".padEnd(10)} ${"Trades".padStart(7)} ${"WR%".padStart(7)} ${"PF".padStart(6)} ${"PnL".padStart(10)} ${"AvgWin".padStart(8)} ${"AvgLoss".padStart(8)} ${"MFE".padStart(6)} ${"MAE".padStart(6)} ${"TO".padStart(5)}`);
    console.log(`${"─".repeat(10)} ${"─".repeat(7)} ${"─".repeat(7)} ${"─".repeat(6)} ${"─".repeat(10)} ${"─".repeat(8)} ${"─".repeat(8)} ${"─".repeat(6)} ${"─".repeat(6)} ${"─".repeat(5)}`);

    for (const r of results.filter(r => r.fibLabel === fibLabel)) {
      const trigLabel = r.trigger === 0 ? "none" : `${r.trigger}R`;
      const pnlStr = r.pnl >= 0 ? `+$${r.pnl.toFixed(2)}` : `-$${Math.abs(r.pnl).toFixed(2)}`;
      console.log(`${trigLabel.padEnd(10)} ${String(r.trades).padStart(7)} ${r.wr.toFixed(1).padStart(6)}% ${r.pf.toFixed(2).padStart(6)} ${pnlStr.padStart(10)} $${r.avgWin.toFixed(2).padStart(6)} $${r.avgLoss.toFixed(2).padStart(6)} ${r.avgMfe.toFixed(2).padStart(5)}R ${r.avgMae.toFixed(2).padStart(5)}R ${String(r.timeouts).padStart(5)}`);
    }
  }

  // Find best by PF (min 50 closed trades)
  const viable = results.filter(r => r.closed >= 50);
  if (viable.length) {
    const bestPf = [...viable].sort((a, b) => b.pf - a.pf)[0];
    const bestPnl = [...viable].sort((a, b) => b.pnl - a.pnl)[0];
    console.log(`\n${"═".repeat(60)}`);
    console.log(`BEST BY PF:     ${bestPf.fibLabel} + trigger ${bestPf.trigger}R → PF ${bestPf.pf.toFixed(2)}, WR ${bestPf.wr.toFixed(1)}%, PnL $${bestPf.pnl.toFixed(2)}`);
    console.log(`BEST BY PNL:    ${bestPnl.fibLabel} + trigger ${bestPnl.trigger}R → PnL $${bestPnl.pnl.toFixed(2)}, PF ${bestPnl.pf.toFixed(2)}, WR ${bestPnl.wr.toFixed(1)}%`);
    console.log(`${"═".repeat(60)}`);
  }
}

main().catch(console.error);
