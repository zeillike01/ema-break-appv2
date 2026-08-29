/**
 * Backtest: 5-Minute Fibonacci Retracement Pullback Detector (fib-v1, 5m)
 *
 * Fetches real 5m + 4H klines from MEXC, runs detectFibPullbackBatch,
 * then simulates each trade bar-by-bar with ratchet stage transitions.
 * Reports PnL, WR, PF, MAE/MFE, per-session and per-pair breakdowns.
 */

const MEXC_BASE = "https://contract.mexc.com";
const LEV = 50;
const RISK_PCT = 0.025; // 2.5% risk per trade
const START_BALANCE = 150;

// ── Strategy constants (matching fibonacciStrategy.ts) ──

const LOOKBACK_BARS = 144;
const MIN_SWING_SIZE_PCT = 0.008;
const FIB_LEVELS = [0.382, 0.5, 0.618];
const FIB_ZONE_HALF_WIDTH_PCT = 0.0015;
const ATR_PERIOD = 14;
const SL_BUFFER_ATR_MULT = 0.15;
const MIN_STOP_PCT = 0.003;
const MAX_STOP_PCT = 0.02;
const COOLDOWN_BARS = 12; // 1h cooldown per pair on 5m bars
const RATCHET_STAGES = [
  { triggerR: 1.0, newTpR: 2.0, newSlR: 0.0 },
  { triggerR: 2.0, newTpR: 3.0, newSlR: 1.0 },
];
const INITIAL_TP_R = 1.0;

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

const IV: Record<string, string> = { "5m": "Min5", "4h": "Hour4" };
const IV_SEC: Record<string, number> = { "5m": 300, "4h": 14400 };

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

// ── EMA ──

function ema(values: number[], period: number): number[] {
  const k = 2 / (period + 1);
  const out: number[] = [values[0]];
  for (let i = 1; i < values.length; i++) {
    out.push(values[i] * k + out[i - 1] * (1 - k));
  }
  return out;
}

// ── ATR (Wilder's) ──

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

// ── Swing detection ──

function findSwing(klines: Kline[], endIdxExclusive: number): { highIdx: number; lowIdx: number; swingHigh: number; swingLow: number; direction: "up" | "down" } | null {
  const start = Math.max(0, endIdxExclusive - LOOKBACK_BARS);
  if (endIdxExclusive - start < LOOKBACK_BARS) return null;
  let highIdx = start, lowIdx = start;
  for (let i = start; i < endIdxExclusive; i++) {
    if (klines[i].high > klines[highIdx].high) highIdx = i;
    if (klines[i].low < klines[lowIdx].low) lowIdx = i;
  }
  const swingHigh = klines[highIdx].high;
  const swingLow = klines[lowIdx].low;
  const swingSizePct = (swingHigh - swingLow) / swingLow;
  if (swingSizePct < MIN_SWING_SIZE_PCT) return null;
  const direction = lowIdx < highIdx ? "up" : "down";
  return { highIdx, lowIdx, swingHigh, swingLow, direction };
}

// ── 4H MACD ──

function get4hMacdDirection(klines4h: Kline[]): "up" | "down" | null {
  if (klines4h.length < 35) return null;
  const closes = klines4h.map((k) => k.close);
  const ema12 = ema(closes, 12);
  const ema26 = ema(closes, 26);
  const macdLine = ema12.map((v, i) => v - ema26[i]);
  const signalLine = ema(macdLine.slice(-Math.max(9, macdLine.length - 26)), 9);
  const lastMacd = macdLine[macdLine.length - 1];
  const lastSignal = signalLine[signalLine.length - 1];
  const histogram = lastMacd - lastSignal;
  const atr = computeATR(klines4h, klines4h.length - 1, ATR_PERIOD);
  if (atr === null) return null;
  const deadzone = atr * 0.1;
  if (histogram > deadzone) return "up";
  if (histogram < -deadzone) return "down";
  return null;
}

// ── Fib rejection check ──

function checkFibRejection(
  bar: Kline,
  swing: { swingHigh: number; swingLow: number; direction: "up" | "down" },
): { level: number; type: "LONG" | "SHORT" } | null {
  const range = swing.swingHigh - swing.swingLow;
  if (range <= 0) return null;

  // Check deepest level first (0.618 before 0.5 before 0.382) so a bounce
  // is attributed to the level it actually reached, not the shallowest
  // level whose zone happens to be wide enough to catch it.
  const levelsDeepFirst = [...FIB_LEVELS].sort((a, b) => b - a);

  for (const fib of levelsDeepFirst) {
    if (swing.direction === "up") {
      const levelPrice = swing.swingHigh - range * fib;
      const zoneLo = levelPrice * (1 - FIB_ZONE_HALF_WIDTH_PCT);
      const zoneHi = levelPrice * (1 + FIB_ZONE_HALF_WIDTH_PCT);
      // Must actually reach INTO the zone band
      const pokedIntoZone = bar.low <= zoneHi && bar.low >= zoneLo;
      const rejectedUp = bar.close > levelPrice && bar.close > bar.open;
      if (pokedIntoZone && rejectedUp && bar.low >= swing.swingLow) {
        return { level: fib, type: "LONG" };
      }
    } else {
      const levelPrice = swing.swingLow + range * fib;
      const zoneLo = levelPrice * (1 - FIB_ZONE_HALF_WIDTH_PCT);
      const zoneHi = levelPrice * (1 + FIB_ZONE_HALF_WIDTH_PCT);
      const pokedIntoZone = bar.high >= zoneLo && bar.high <= zoneHi;
      const rejectedDown = bar.close < levelPrice && bar.close < bar.open;
      if (pokedIntoZone && rejectedDown && bar.high <= swing.swingHigh) {
        return { level: fib, type: "SHORT" };
      }
    }
  }
  return null;
}

// ── Batch signal detection ──

interface FibSignal {
  type: "LONG" | "SHORT";
  entryPrice: number;
  slPrice: number;
  tpPrice: number;
  fibLevel: number;
  signalTime: number;
  stopPct: number;
  originalRiskDistance: number;
  idx: number;
}

function detectFibPullbackBatch(klines5m: Kline[], klines4h: Kline[]): FibSignal[] {
  const out: FibSignal[] = [];
  if (klines5m.length < LOOKBACK_BARS + ATR_PERIOD + 1) return out;
  let lastSig = -Infinity;
  for (let idx = LOOKBACK_BARS + ATR_PERIOD; idx < klines5m.length; idx++) {
    if (idx - lastSig < COOLDOWN_BARS) continue;
    const bar = klines5m[idx];
    const swing = findSwing(klines5m, idx);
    if (!swing) continue;
    const rejection = checkFibRejection(bar, swing);
    if (!rejection) continue;
    const relevant4h = klines4h.filter((k) => k.closeTime <= bar.closeTime);
    const macdDir = get4hMacdDirection(relevant4h);
    if (macdDir === null) continue;
    if (rejection.type === "LONG" && macdDir !== "up") continue;
    if (rejection.type === "SHORT" && macdDir !== "down") continue;
    const atr = computeATR(klines5m, idx, ATR_PERIOD);
    if (atr === null) continue;
    const buffer = atr * SL_BUFFER_ATR_MULT;
    const isLong = rejection.type === "LONG";
    const slPrice = isLong ? swing.swingLow - buffer : swing.swingHigh + buffer;
    const entryPrice = bar.close;
    const stopDist = Math.abs(entryPrice - slPrice);
    const stopPct = stopDist / entryPrice;
    if (stopPct < MIN_STOP_PCT || stopPct > MAX_STOP_PCT) continue;
    const tpPrice = isLong
      ? entryPrice + INITIAL_TP_R * stopDist
      : entryPrice - INITIAL_TP_R * stopDist;
    out.push({
      type: rejection.type, entryPrice, slPrice, tpPrice,
      fibLevel: rejection.level, signalTime: bar.closeTime,
      stopPct, originalRiskDistance: stopDist, idx,
    });
    lastSig = idx;
  }
  return out;
}

// ── Trade simulator with ratchet ──

interface TradeResult {
  coin: string;
  type: "LONG" | "SHORT";
  entryPrice: number;
  slPrice: number;
  exitPrice: number;
  exitTime: number;
  reason: string;
  pnlUsd: number;
  pnlPercent: number;
  mfeR: number;
  maeR: number;
  holdBars: number;
  signalTime: number;
  fibLevel: number;
  finalStage: number;
}

function simulateTrade(
  coin: string,
  klines: Kline[],
  signalIdx: number,
  entryPrice: number,
  slPrice: number,
  type: "LONG" | "SHORT",
  signalTime: number,
  fibLevel: number,
  originalRiskDistance: number,
): TradeResult {
  const rd = originalRiskDistance;
  const sizeCoin = (START_BALANCE * RISK_PCT) / rd;
  const notional = entryPrice * sizeCoin;
  const margin = notional / LEV;

  let mfeR = 0, maeR = 0, peakR = 0;
  let exitPrice = entryPrice;
  let reason = "timeout";
  let holdBars = 0;
  let effectiveSl = slPrice;
  let currentTp = entryPrice + INITIAL_TP_R * rd * (type === "LONG" ? 1 : -1);
  let finalStage = 0;

  for (let i = signalIdx + 1; i < klines.length; i++) {
    const bar = klines[i];
    holdBars++;

    // Compute excursion
    if (rd > 0) {
      const fav = type === "LONG"
        ? (bar.high - entryPrice) / rd
        : (entryPrice - bar.low) / rd;
      const adv = type === "LONG"
        ? (entryPrice - bar.low) / rd
        : (bar.high - entryPrice) / rd;
      if (fav > mfeR) mfeR = fav;
      if (adv > maeR) maeR = adv;
    }

    // Ratchet check
    const highR = type === "LONG"
      ? (bar.high - entryPrice) / rd
      : (entryPrice - bar.low) / rd;
    const barPeakR = Math.max(peakR, mfeR, highR);
    peakR = barPeakR;

    let applicable = null;
    let stage = 0;
    for (let j = 0; j < RATCHET_STAGES.length; j++) {
      if (barPeakR >= RATCHET_STAGES[j].triggerR) {
        applicable = RATCHET_STAGES[j];
        stage = j + 1;
      }
    }
    if (applicable) {
      finalStage = stage;
      const newSl = type === "LONG"
        ? entryPrice + applicable.newSlR * rd
        : entryPrice - applicable.newSlR * rd;
      effectiveSl = type === "LONG"
        ? Math.max(effectiveSl, newSl)
        : Math.min(effectiveSl, newSl);
      currentTp = type === "LONG"
        ? entryPrice + applicable.newTpR * rd
        : entryPrice - applicable.newTpR * rd;
    }

    // Check SL (adverse first)
    if (type === "LONG") {
      if (bar.low <= effectiveSl) {
        exitPrice = effectiveSl;
        reason = effectiveSl > slPrice ? "Breakeven Stop" : "Stop Loss";
        break;
      }
    } else {
      if (bar.high >= effectiveSl) {
        exitPrice = effectiveSl;
        reason = effectiveSl < slPrice ? "Breakeven Stop" : "Stop Loss";
        break;
      }
    }

    // Check TP
    if (type === "LONG" && bar.high >= currentTp) {
      exitPrice = currentTp;
      reason = finalStage > 0 ? `Ratchet TP (${finalStage}R)` : "Take Profit";
      break;
    }
    if (type === "SHORT" && bar.low <= currentTp) {
      exitPrice = currentTp;
      reason = finalStage > 0 ? `Ratchet TP (${finalStage}R)` : "Take Profit";
      break;
    }

    // Timeout: 200 bars (≈16.7 hours on 5m)
    if (holdBars >= 200) {
      exitPrice = bar.close;
      reason = "timeout";
      break;
    }
  }

  const side = type === "LONG" ? 1 : -1;
  const fees = notional * 0.0012; // 0.06% per side
  const pnl = (exitPrice - entryPrice) * sizeCoin * side - fees;
  const pnlPercent = (pnl / margin) * 100;

  return {
    coin, type, entryPrice, slPrice, exitPrice,
    exitTime: klines[Math.min(signalIdx + holdBars, klines.length - 1)]?.closeTime ?? 0,
    reason, pnlUsd: pnl, pnlPercent, mfeR, maeR,
    holdBars, signalTime, fibLevel, finalStage,
  };
}

// ── Metrics ──

function printMetrics(trades: TradeResult[], label: string) {
  if (trades.length === 0) {
    console.log(`\n=== ${label}: NO TRADES ===`);
    return;
  }
  const closed = trades.filter(t => t.reason !== "timeout");
  const timeouts = trades.filter(t => t.reason === "timeout");
  const wins = closed.filter(t => t.pnlUsd > 0);
  const losses = closed.filter(t => t.pnlUsd <= 0);
  const totalPnl = closed.reduce((s, t) => s + t.pnlUsd, 0);
  const grossWin = wins.reduce((s, t) => s + t.pnlUsd, 0);
  const grossLoss = Math.abs(losses.reduce((s, t) => s + t.pnlUsd, 0));
  const pf = grossLoss > 0 ? grossWin / grossLoss : Infinity;
  const avgMfe = closed.reduce((s, t) => s + t.mfeR, 0) / closed.length;
  const avgMae = closed.reduce((s, t) => s + t.maeR, 0) / closed.length;
  const avgHold = closed.reduce((s, t) => s + t.holdBars, 0) / closed.length;

  console.log(`\n=== ${label} ===`);
  console.log(`Trades: ${trades.length} | Closed: ${closed.length} | Timeouts: ${timeouts.length}`);
  console.log(`PnL: $${totalPnl.toFixed(2)} | WR: ${((wins.length / closed.length) * 100).toFixed(1)}% (${wins.length}W / ${losses.length}L)`);
  console.log(`PF: ${pf.toFixed(2)} | Avg Win: $${wins.length ? (grossWin / wins.length).toFixed(2) : "N/A"} | Avg Loss: $${losses.length ? (-grossLoss / losses.length).toFixed(2) : "N/A"}`);
  console.log(`Avg MFE: ${avgMfe.toFixed(2)}R | Avg MAE: ${avgMae.toFixed(2)}R | Avg Hold: ${avgHold.toFixed(0)} bars (${(avgHold * 5 / 60).toFixed(1)}h)`);

  // Exit reasons
  const reasons: Record<string, number> = {};
  for (const t of closed) reasons[t.reason] = (reasons[t.reason] || 0) + 1;
  console.log(`Exit reasons: ${Object.entries(reasons).map(([k, v]) => `${k} ${v}`).join(" | ")}`);

  // Ratchet stage distribution
  const stages: Record<number, number> = {};
  for (const t of closed) stages[t.finalStage] = (stages[t.finalStage] || 0) + 1;
  console.log(`Ratchet stages: ${Object.entries(stages).sort((a, b) => Number(a[0]) - Number(b[0])).map(([k, v]) => `Stage ${k}: ${v}`).join(" | ")}`);

  // By fib level
  const byFib: Record<number, { trades: number; wins: number; pnl: number }> = {};
  for (const fib of FIB_LEVELS) {
    const ft = closed.filter(t => t.fibLevel === fib);
    const fw = ft.filter(t => t.pnlUsd > 0);
    byFib[fib] = { trades: ft.length, wins: fw.length, pnl: ft.reduce((s, t) => s + t.pnlUsd, 0) };
  }
  console.log(`\n  By Fib Level:`);
  for (const [fib, d] of Object.entries(byFib).sort((a, b) => Number(a[0]) - Number(b[0]))) {
    const wr = d.trades ? ((d.wins / d.trades) * 100).toFixed(0) : "N/A";
    console.log(`    ${fib} → ${d.trades}T  WR:${wr}%  PnL:$${d.pnl.toFixed(2)}`);
  }

  // By pair
  const byPair: Record<string, { trades: number; wins: number; pnl: number }> = {};
  for (const t of closed) {
    if (!byPair[t.coin]) byPair[t.coin] = { trades: 0, wins: 0, pnl: 0 };
    byPair[t.coin].trades++;
    byPair[t.coin].pnl += t.pnlUsd;
    if (t.pnlUsd > 0) byPair[t.coin].wins++;
  }
  console.log(`\n  By Pair:`);
  for (const [p, d] of Object.entries(byPair).sort((a, b) => b[1].pnl - a[1].pnl)) {
    const wr = d.trades ? ((d.wins / d.trades) * 100).toFixed(0) : "N/A";
    console.log(`    ${p.padEnd(10)} ${d.trades}T  WR:${wr}%  PnL:$${d.pnl.toFixed(2)}`);
  }

  // By direction
  const longs = closed.filter(t => t.type === "LONG");
  const shorts = closed.filter(t => t.type === "SHORT");
  console.log(`\n  By Direction:`);
  if (longs.length) {
    const lw = longs.filter(t => t.pnlUsd > 0).length;
    console.log(`    LONG   ${longs.length}T  WR:${((lw / longs.length) * 100).toFixed(0)}%  PnL:$${longs.reduce((s, t) => s + t.pnlUsd, 0).toFixed(2)}`);
  }
  if (shorts.length) {
    const sw = shorts.filter(t => t.pnlUsd > 0).length;
    console.log(`    SHORT  ${shorts.length}T  WR:${((sw / shorts.length) * 100).toFixed(0)}%  PnL:$${shorts.reduce((s, t) => s + t.pnlUsd, 0).toFixed(2)}`);
  }

  // Individual trades (last 15)
  console.log(`\n  Last 15 trades (newest first):`);
  console.log(`  ${"Date".padEnd(17)} ${"Pair".padEnd(8)} ${"Type".padEnd(6)} ${"PnL".padStart(8)} ${"MFE".padStart(7)} ${"MAE".padStart(7)} ${"Reason".padEnd(20)} ${"Hold".padStart(5)} ${"Fib".padEnd(5)} ${"Stage"}`);
  for (const t of trades.slice(-15).reverse()) {
    const d = new Date(t.signalTime).toISOString().slice(0, 16).replace("T", " ");
    console.log(`  ${d} ${t.coin.padEnd(8)} ${t.type.padEnd(6)} $${t.pnlUsd.toFixed(2).padStart(7)} ${t.mfeR.toFixed(2).padStart(5)}R ${t.maeR.toFixed(2).padStart(5)}R ${t.reason.padEnd(20)} ${String(t.holdBars).padStart(4)}b  ${t.fibLevel}  ${t.finalStage}`);
  }
}

// ── Main ──

const PAIRS = [
  "SOL", "ADA", "PEPE", "OP", "NEAR", "INJ", "FARTCOIN", "ARB",
  "JTO", "GRASS", "JASMY", "PYTH", "WIF", "PENDLE",
];

async function main() {
  const BARS_5M = 60 * 24 * 12; // 60 days × 12 bars/hour × 24 hours = 17,280
  const BARS_4H = 60 * 6; // 60 days × 6 bars/day = 360

  console.log(`\n5-Minute Fibonacci Retracement Pullback — Backtest`);
  console.log(`===================================================`);
  console.log(`Pairs: ${PAIRS.join(", ")}`);
  console.log(`Risk: ${RISK_PCT * 100}% | Leverage: ${LEV}x | Fee: 0.12% round-trip`);
  console.log(`Lookback: ${LOOKBACK_BARS} bars (12h) | Cooldown: ${COOLDOWN_BARS} bars (1h)`);
  console.log(`Ratchet: 1R→2R (BE) → 2R→3R (+1R lock) | Initial TP: ${INITIAL_TP_R}R`);
  console.log(`SL: ATR(14)×${SL_BUFFER_ATR_MULT} buffer | Min stop: ${MIN_STOP_PCT*100}% | Max stop: ${MAX_STOP_PCT*100}%`);
  console.log(`\nFetching 60 days of 5m + 4H data...\n`);

  const allTrades: TradeResult[] = [];

  for (const pair of PAIRS) {
    try {
      console.error(`  Fetching ${pair}...`);
      const [k5m, k4h] = await Promise.all([
        fetchKlines(pair, "5m", BARS_5M),
        fetchKlines(pair, "4h", BARS_4H),
      ]);
      console.error(`  Got ${k5m.length} × 5m, ${k4h.length} × 4H`);

      const signals = detectFibPullbackBatch(k5m, k4h);
      console.error(`  Found ${signals.length} signals`);

      for (const sig of signals) {
        const trade = simulateTrade(
          pair, k5m, sig.idx,
          sig.entryPrice, sig.slPrice, sig.type,
          sig.signalTime, sig.fibLevel, sig.originalRiskDistance,
        );
        allTrades.push(trade);
      }
    } catch (e: any) {
      console.error(`  ERROR ${pair}: ${e.message}`);
    }
  }

  // Sort by entry time
  allTrades.sort((a, b) => a.signalTime - b.signalTime);

  // Print per-pair summary
  console.log(`\n── Per-Pair Summary ──`);
  for (const pair of PAIRS) {
    const pt = allTrades.filter(t => t.coin === pair && t.reason !== "timeout");
    if (pt.length === 0) continue;
    const w = pt.filter(t => t.pnlUsd > 0).length;
    const pnl = pt.reduce((s, t) => s + t.pnlUsd, 0);
    console.log(`  ${pair.padEnd(10)} ${pt.length}T  WR:${((w / pt.length) * 100).toFixed(0)}%  PnL:$${pnl.toFixed(2)}`);
  }

  // Print aggregate metrics
  printMetrics(allTrades, "AGGREGATE (all pairs)");
}

main().catch(console.error);
