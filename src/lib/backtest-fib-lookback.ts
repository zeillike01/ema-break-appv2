/**
 * Fibonacci Lookback Optimization Backtest
 *
 * Tests SWING_LOOKBACK values: 5, 10, 15, 20, 30, 40, 50
 * over 60 days of 15m + 4h data across all 14 pairs.
 *
 * Same logic as fibonacciStrategy.ts but parameterized by lookback.
 */

const MEXC_BASE = "https://contract.mexc.com";
const FIB_LEVELS = [0.382, 0.5, 0.618];
const FIB_STOP_BUFFER = 0.002;
const MAX_TARGET_R = 8;
const MIN_BODY_RATIO = 0.3;
const MIN_WICK_RATIO = 0.5;
const RISK_PCT = 0.025;
const LEVERAGE = 50;
const START_BALANCE = 150;
const COOLDOWN_MS = 4 * 900_000; // 1 hour
const STALE_MS = 2 * 900_000; // 30 min

const PAIRS = [
  "SOL", "ADA", "PEPE", "OP", "NEAR", "INJ", "FARTCOIN", "ARB",
  "JTO", "GRASS", "JASMY", "PYTH", "WIF", "PENDLE",
];

interface Kline {
  openTime: number;
  closeTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

// ── Fetch klines from MEXC ──
const IV: Record<string, string> = {
  "15m": "Min15", "4h": "Hour4",
};
const IV_SEC: Record<string, number> = {
  "15m": 900, "4h": 14400,
};

async function fetchKlines(coin: string, interval: string, bars: number): Promise<Kline[]> {
  const iv = IV[interval];
  if (!iv) throw new Error(`Unsupported: ${interval}`);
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

// ── EMA + MACD ──
function ema(data: number[], period: number): number[] {
  const result: number[] = [];
  const k = 2 / (period + 1);
  let prev = data[0];
  for (let i = 0; i < data.length; i++) {
    if (i === 0) { result.push(data[0]); }
    else { prev = data[i] * k + prev * (1 - k); result.push(prev); }
  }
  return result;
}

function calculateMACD(closes: number[]) {
  const ema12 = ema(closes, 12);
  const ema26 = ema(closes, 26);
  const macdLine = ema12.map((v, i) => v - ema26[i]);
  const signalLine = ema(macdLine, 9);
  return macdLine.map((m, i) => ({ macd: m, signal: signalLine[i], histogram: m - signalLine[i] }));
}

function get4hMacdDirection(klines4h: Kline[], time: number): "bullish" | "bearish" | "neutral" {
  const bar = klines4h.find(k => k.openTime <= time && k.closeTime > time);
  if (!bar) return "neutral";
  const idx = klines4h.indexOf(bar);
  if (idx < 30) return "neutral";
  const closes = klines4h.slice(0, idx + 1).map(k => k.close);
  const macd = calculateMACD(closes);
  const last = macd[macd.length - 1];
  if (last.histogram > 0) return "bullish";
  if (last.histogram < 0) return "bearish";
  return "neutral";
}

// ── Swing detection (parameterized) ──
function detectSwings(klines: Kline[], lookback: number) {
  const swingHighs: { idx: number; price: number }[] = [];
  const swingLows: { idx: number; price: number }[] = [];
  for (let i = lookback; i < klines.length - lookback; i++) {
    let isHigh = true;
    let isLow = true;
    for (let j = i - lookback; j <= i + lookback; j++) {
      if (j === i) continue;
      if (klines[j].high >= klines[i].high) isHigh = false;
      if (klines[j].low <= klines[i].low) isLow = false;
    }
    if (isHigh) swingHighs.push({ idx: i, price: klines[i].high });
    if (isLow) swingLows.push({ idx: i, price: klines[i].low });
  }
  return { swingHighs, swingLows };
}

// ── Rejection candle check ──
function isRejectionCandle(bar: Kline, direction: "bullish" | "bearish"): boolean {
  const body = Math.abs(bar.close - bar.open);
  const range = bar.high - bar.low;
  if (range === 0) return false;
  if (body / range < MIN_BODY_RATIO) return false;
  if (direction === "bullish") {
    const wick = Math.min(bar.open, bar.close) - bar.low;
    return wick / range >= MIN_WICK_RATIO && bar.close > bar.open;
  } else {
    const wick = bar.high - Math.max(bar.open, bar.close);
    return wick / range >= MIN_WICK_RATIO && bar.close < bar.open;
  }
}

// ── Signal detector (parameterized lookback) ──
function detectFibSignal(
  k15: Kline[],
  klines4h: Kline[],
  lookback: number,
): { type: string; entryPrice: number; slPrice: number; tpPrice: number; signalTime: number; stopDist: number; fibLevel: number } | null {
  if (k15.length < lookback * 2 + 10) return null;
  const { swingHighs, swingLows } = detectSwings(k15, lookback);
  const i = k15.length - 1;
  const bar = k15[i];
  const macdDir = get4hMacdDirection(klines4h, bar.closeTime);

  if (macdDir === "bullish") {
    const recentLows = swingLows.filter(s => s.idx < i - lookback && s.idx >= i - 100);
    const recentHighs = swingHighs.filter(s => s.idx < i - lookback && s.idx >= i - 100);
    if (recentLows.length > 0 && recentHighs.length > 0) {
      const swingLow = recentLows[recentLows.length - 1];
      const swingHigh = recentHighs.find(h => h.idx > swingLow.idx) || recentHighs[recentHighs.length - 1];
      if (swingHigh.idx > swingLow.idx) {
        const range = swingHigh.price - swingLow.price;
        for (const fib of FIB_LEVELS) {
          const fibPrice = swingHigh.price - range * fib;
          const distPct = Math.abs(bar.low - fibPrice) / fibPrice;
          if (distPct < 0.003) {
            if (isRejectionCandle(bar, "bullish") && bar.close > fibPrice) {
              const entryPrice = bar.close;
              const slPrice = swingLow.price * (1 - FIB_STOP_BUFFER);
              const stopDist = entryPrice - slPrice;
              const rp = stopDist / entryPrice;
              if (rp > 0.001 && rp < 0.03) {
                return { type: "LONG", entryPrice, slPrice, tpPrice: entryPrice + MAX_TARGET_R * stopDist, signalTime: bar.closeTime, stopDist, fibLevel: fib };
              }
            }
          }
        }
      }
    }
  }

  if (macdDir === "bearish") {
    const recentLows = swingLows.filter(s => s.idx < i - lookback && s.idx >= i - 100);
    const recentHighs = swingHighs.filter(s => s.idx < i - lookback && s.idx >= i - 100);
    if (recentLows.length > 0 && recentHighs.length > 0) {
      const swingHigh = recentHighs[recentHighs.length - 1];
      const swingLow = recentLows.find(l => l.idx > swingHigh.idx) || recentLows[recentLows.length - 1];
      if (swingLow.idx > swingHigh.idx) {
        const range = swingLow.price - swingHigh.price;
        for (const fib of FIB_LEVELS) {
          const fibPrice = swingHigh.price + range * fib;
          const distPct = Math.abs(bar.high - fibPrice) / fibPrice;
          if (distPct < 0.003) {
            if (isRejectionCandle(bar, "bearish") && bar.close < fibPrice) {
              const entryPrice = bar.close;
              const slPrice = swingHigh.price * (1 + FIB_STOP_BUFFER);
              const stopDist = slPrice - entryPrice;
              const rp = stopDist / entryPrice;
              if (rp > 0.001 && rp < 0.03) {
                return { type: "SHORT", entryPrice, slPrice, tpPrice: entryPrice - MAX_TARGET_R * stopDist, signalTime: bar.closeTime, stopDist, fibLevel: fib };
              }
            }
          }
        }
      }
    }
  }

  return null;
}

// ── Ratchet exit ──
function ratchetExit(entry: number, sl: number, type: string, peakR: number, price: number) {
  const rd = Math.abs(entry - sl);
  const isLong = type === "LONG";
  const currentR = isLong ? (price - entry) / rd : (entry - price) / rd;
  const newPeak = Math.max(peakR, currentR);
  let lock = 0;
  if (newPeak >= 2) {
    const lockR = 2 + Math.floor((newPeak - 2) / 1) * 1;
    lock = isLong ? entry + lockR * rd : entry - lockR * rd;
  }
  let shouldExit = false;
  let exitPrice = 0;
  if (lock > 0) {
    if (isLong && price <= lock) { shouldExit = true; exitPrice = lock; }
    else if (!isLong && price >= lock) { shouldExit = true; exitPrice = lock; }
  }
  return { shouldExit, exitPrice, lockPrice: lock };
}

// ── Trade simulation ──
interface Trade {
  coin: string;
  type: string;
  entryPrice: number;
  slPrice: number;
  tpPrice: number;
  entryTime: number;
  fibLevel: number;
  exitPrice: number;
  exitTime: number;
  pnlUsd: number;
  pnlPct: number;
  reason: string;
  mfeR: number;
  maeR: number;
  holdBars: number;
}

function simulateTrades(
  pair: string,
  klines: Kline[],
  klines4h: Kline[],
  lookback: number,
): Trade[] {
  const trades: Trade[] = [];
  let lastEntryTime = 0;
  let balance = START_BALANCE;
  const candleWindow = lookback * 2 + 10;

  for (let i = candleWindow; i < klines.length; i++) {
    const window = klines.slice(i - candleWindow, i + 1);
    const sig = detectFibSignal(window, klines4h, lookback);
    if (!sig) continue;

    // Cooldown
    if (sig.signalTime - lastEntryTime < COOLDOWN_MS) continue;
    // Stale
    if (Date.now() - sig.signalTime > 60 * 24 * 3600_000) continue; // within 60 days

    lastEntryTime = sig.signalTime;
    const rd = Math.abs(sig.entryPrice - sig.slPrice);
    let sizeCoin = (balance * RISK_PCT) / rd;
    const maxNotional = balance * 0.85 * LEVERAGE;
    if (sizeCoin * sig.entryPrice > maxNotional) sizeCoin = maxNotional / sig.entryPrice;

    // Simulate bar-by-bar exit
    let exitPrice = 0;
    let exitTime = 0;
    let reason = "";
    let mfeR = 0;
    let maeR = 0;
    let peakR = 0;
    let lockPrice = 0;

    for (let j = i + 1; j < Math.min(i + 201, klines.length); j++) {
      const bar = klines[j];
      const highR = sig.type === "LONG" ? (bar.high - sig.entryPrice) / rd : (sig.entryPrice - bar.low) / rd;
      const lowR = sig.type === "LONG" ? (sig.entryPrice - bar.low) / rd : (bar.high - sig.entryPrice) / rd;
      if (highR > mfeR) mfeR = highR;
      if (lowR > maeR) maeR = lowR;

      // Ratchet check
      const ratchet = ratchetExit(sig.entryPrice, sig.slPrice, sig.type, peakR, sig.type === "LONG" ? bar.low : bar.high);
      if (ratchet.lockPrice > 0) lockPrice = ratchet.lockPrice;
      if (ratchet.shouldExit) {
        exitPrice = ratchet.exitPrice;
        exitTime = bar.closeTime;
        reason = "Ratchet Exit";
        break;
      }
      peakR = Math.max(peakR, highR);

      // Fixed TP
      if (sig.type === "LONG" && bar.high >= sig.tpPrice) {
        exitPrice = sig.tpPrice; exitTime = bar.closeTime; reason = "Take Profit"; break;
      }
      if (sig.type === "SHORT" && bar.low <= sig.tpPrice) {
        exitPrice = sig.tpPrice; exitTime = bar.closeTime; reason = "Take Profit"; break;
      }
      // SL
      if (sig.type === "LONG" && bar.low <= sig.slPrice) {
        exitPrice = sig.slPrice; exitTime = bar.closeTime; reason = "Stop Loss"; break;
      }
      if (sig.type === "SHORT" && bar.high >= sig.slPrice) {
        exitPrice = sig.slPrice; exitTime = bar.closeTime; reason = "Stop Loss"; break;
      }
    }

    if (exitPrice === 0) {
      // Timeout — close at last bar
      const lastBar = klines[Math.min(i + 200, klines.length - 1)];
      exitPrice = lastBar.close;
      exitTime = lastBar.closeTime;
      reason = "Timeout";
    }

    const side = sig.type === "LONG" ? 1 : -1;
    const notional = sig.entryPrice * sizeCoin;
    const fees = notional * 0.0012; // 0.06% per side
    const pnl = (exitPrice - sig.entryPrice) * sizeCoin * side - fees;
    const margin = notional / LEVERAGE;
    balance += pnl;

    trades.push({
      coin: pair,
      type: sig.type,
      entryPrice: sig.entryPrice,
      slPrice: sig.slPrice,
      tpPrice: sig.tpPrice,
      entryTime: sig.signalTime,
      fibLevel: sig.fibLevel,
      exitPrice,
      exitTime,
      pnlUsd: +pnl.toFixed(2),
      pnlPct: +((pnl / margin) * 100).toFixed(1),
      reason,
      mfeR: +mfeR.toFixed(2),
      maeR: +maeR.toFixed(2),
      holdBars: Math.round((exitTime - sig.signalTime) / 900_000),
    });
  }

  return trades;
}

// ── Main ──
async function main() {
  const LOOKBACKS = [5, 10, 12, 15, 20, 30, 40, 50];
  const BARS_15M = 60 * 24 * 4; // 60 days × 96 bars/day
  const BARS_4H = 60 * 6; // 60 days × 6 bars/day

  console.log("Fetching 60 days of data for all pairs...\n");

  // Fetch data once (shared across all lookbacks)
  const pairData: Map<string, { k15: Kline[]; k4h: Kline[] }> = new Map();
  for (const pair of PAIRS) {
    try {
      const [k15, k4h] = await Promise.all([
        fetchKlines(pair, "15m", BARS_15M),
        fetchKlines(pair, "4h", BARS_4H),
      ]);
      pairData.set(pair, { k15, k4h });
      console.log(`  ${pair}: ${k15.length} × 15m, ${k4h.length} × 4h`);
    } catch (e: any) {
      console.log(`  ${pair}: FAILED (${e.message})`);
    }
  }

  console.log(`\nRunning backtest across ${LOOKBACKS.length} lookback values...\n`);

  const results: any[] = [];

  for (const lookback of LOOKBACKS) {
    let allTrades: Trade[] = [];

    for (const [pair, data] of pairData) {
      const trades = simulateTrades(pair, data.k15, data.k4h, lookback);
      allTrades.push(...trades);
    }

    // Sort by entry time
    allTrades.sort((a, b) => a.entryTime - b.entryTime);

    const closed = allTrades;
    const wins = closed.filter(t => t.pnlUsd > 0);
    const losses = closed.filter(t => t.pnlUsd <= 0);
    const grossWin = wins.reduce((s, t) => s + t.pnlUsd, 0);
    const grossLoss = Math.abs(losses.reduce((s, t) => s + t.pnlUsd, 0));
    const totalPnl = closed.reduce((s, t) => s + t.pnlUsd, 0);
    const avgMfe = closed.length ? closed.reduce((s, t) => s + t.mfeR, 0) / closed.length : 0;
    const avgMae = closed.length ? closed.reduce((s, t) => s + t.maeR, 0) / closed.length : 0;
    const avgHold = closed.length ? closed.reduce((s, t) => s + t.holdBars, 0) / closed.length : 0;

    // By fib level
    const byFib: Record<number, { trades: number; wr: number; pnl: number }> = {};
    for (const fib of FIB_LEVELS) {
      const ft = closed.filter(t => t.fibLevel === fib);
      const fw = ft.filter(t => t.pnlUsd > 0);
      byFib[fib] = {
        trades: ft.length,
        wr: ft.length ? +((fw.length / ft.length) * 100).toFixed(0) : 0,
        pnl: +ft.reduce((s, t) => s + t.pnlUsd, 0).toFixed(2),
      };
    }

    const r: any = {
      lookback,
      trades: closed.length,
      wins: wins.length,
      losses: losses.length,
      wr: closed.length ? +((wins.length / closed.length) * 100).toFixed(1) : 0,
      pf: grossLoss > 0 ? +(grossWin / grossLoss).toFixed(2) : grossWin > 0 ? 999 : 0,
      totalPnl: +totalPnl.toFixed(2),
      avgWin: wins.length ? +(grossWin / wins.length).toFixed(2) : 0,
      avgLoss: losses.length ? +(-grossLoss / losses.length).toFixed(2) : 0,
      avgMfe: +avgMfe.toFixed(2),
      avgMae: +avgMae.toFixed(2),
      avgHold: +avgHold.toFixed(0),
      byFib,
    };
    results.push(r);

    // Per-pair breakdown
    const byPair: Record<string, { trades: number; pnl: number; wr: number }> = {};
    for (const t of closed) {
      if (!byPair[t.coin]) byPair[t.coin] = { trades: 0, pnl: 0, wr: 0 };
      byPair[t.coin].trades++;
      byPair[t.coin].pnl += t.pnlUsd;
      if (t.pnlUsd > 0) byPair[t.coin].wr++;
    }
    for (const p of Object.values(byPair)) {
      p.pnl = +p.pnl.toFixed(2);
      p.wr = p.trades ? +((p.wr / p.trades) * 100).toFixed(0) : 0;
    }
    r.byPair = byPair;
  }

  // ── Print results ──
  console.log("═".repeat(120));
  console.log("FIBONACCI LOOKBACK OPTIMIZATION — 60 DAYS, 14 PAIRS");
  console.log("═".repeat(120));

  // Summary table
  console.log("\n┌────────┬────────┬──────┬──────┬────────┬────────┬────────┬────────┬────────┬────────┐");
  console.log("│ LB     │ Trades │  WR  │  PF  │ PnL $  │ AvgWin │ AvgLos │ AvgMFE │ AvgMAE │ AvgHold│");
  console.log("├────────┼────────┼──────┼──────┼────────┼────────┼────────┼────────┼────────┼────────┤");

  for (const r of results) {
    const pnlStr = r.totalPnl >= 0 ? `+$${r.totalPnl.toFixed(2)}` : `-$${Math.abs(r.totalPnl).toFixed(2)}`;
    console.log(
      `│ ${String(r.lookback).padEnd(6)} │ ${String(r.trades).padEnd(6)} │ ${String(r.wr + "%").padEnd(4)} │ ${String(r.pf).padEnd(4)} │ ${pnlStr.padEnd(6)} │ +$${String(r.avgWin).padEnd(4)} │ -$${String(Math.abs(r.avgLoss)).padEnd(4)} │ ${String(r.avgMfe + "R").padEnd(6)} │ ${String(r.avgMae + "R").padEnd(6)} │ ${String(r.avgHold + "b").padEnd(6)} │`
    );
  }

  console.log("└────────┴────────┴──────┴──────┴────────┴────────┴────────┴────────┴────────┴────────┘");

  // Best by PnL
  const best = [...results].sort((a, b) => b.totalPnl - a.totalPnl)[0];
  console.log(`\n🏆 Best by PnL: Lookback ${best.lookback} → $${best.totalPnl} (${best.wr}% WR, PF ${best.pf})`);

  // Best by PF
  const bestPf = [...results].filter(r => r.trades >= 5).sort((a, b) => b.pf - a.pf)[0];
  if (bestPf) console.log(`🏆 Best by PF:  Lookback ${bestPf.lookback} → PF ${bestPf.pf} ($${bestPf.totalPnl}, ${bestPf.wr}% WR)`);

  // Best by WR (min 10 trades)
  const bestWr = [...results].filter(r => r.trades >= 10).sort((a, b) => b.wr - a.wr)[0];
  if (bestWr) console.log(`🏆 Best by WR:  Lookback ${bestWr.lookback} → ${bestWr.wr}% (${bestWr.trades} trades, $${bestWr.totalPnl})`);

  // Fib level breakdown for each lookback
  console.log("\n── Fib Level Breakdown per Lookback ──\n");
  console.log("  LB    38.2% (t/WR/PnL)     50% (t/WR/PnL)       61.8% (t/WR/PnL)");
  console.log("  ───── ──────────────────── ──────────────────── ────────────────────");
  for (const r of results) {
    const d38 = r.byFib[0.382];
    const d50 = r.byFib[0.5];
    const d61 = r.byFib[0.618];
    const fmt = (d: any) => `${d.trades}t/${d.wr}%/$${d.pnl}`;
    console.log(`  ${String(r.lookback).padEnd(5)} ${fmt(d38).padEnd(18)} ${fmt(d50).padEnd(18)} ${fmt(d61)}`);
  }

  // Per-pair breakdown for best lookback
  console.log(`\n── Per-Pair Breakdown (Best LB ${best.lookback}) ──\n`);
  const bestResult = results.find(r => r.lookback === best.lookback)!;
  const pairs = Object.entries(bestResult.byPair as Record<string, { trades: number; pnl: number; wr: number }>).sort((a, b) => b[1].pnl - a[1].pnl);
  console.log("  Pair          Trades   WR     PnL");
  console.log("  ────────────  ───────  ─────  ────────");
  for (const [pair, d] of pairs) {
    const pnlStr = d.pnl >= 0 ? `+$${d.pnl.toFixed(2)}` : `-$${Math.abs(d.pnl).toFixed(2)}`;
    console.log(`  ${pair.padEnd(12)}  ${String(d.trades).padEnd(6)}  ${String(d.wr + "%").padEnd(4)}  ${pnlStr}`);
  }
}

main().catch(console.error);
