/**
 * EMA Period Optimization Test
 * Tests EMA 11, 21, 31, 41, 50 on BTC/ETH/HYPE over 90 days
 * Uses MACD filter, 50x leverage, $300 starting capital
 */

interface Kline {
  openTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  closeTime: number;
}

interface BacktestTrade {
  entry: number;
  exit: number;
  direction: "LONG" | "SHORT";
  pnl: number;
  result: "win" | "loss";
}

// ── Indicators ────────────────────────────────────────────────

function ema(closes: number[], period: number): number[] {
  if (closes.length === 0) return [];
  const result = new Array(closes.length).fill(NaN);
  if (closes.length < period) return result;
  let sum = 0;
  for (let i = 0; i < period; i++) sum += closes[i];
  result[period - 1] = sum / period;
  const k = 2 / (period + 1);
  for (let i = period; i < closes.length; i++) {
    result[i] = (closes[i] - result[i - 1]) * k + result[i - 1];
  }
  return result;
}

function calculateMACD(closes: number[]): { histogram: number[] } {
  const ema12 = ema(closes, 12);
  const ema26 = ema(closes, 26);
  const macdLine = closes.map((_, i) => {
    if (isNaN(ema12[i]) || isNaN(ema26[i])) return NaN;
    return ema12[i] - ema26[i];
  });
  const validMacd = macdLine.filter((v) => !isNaN(v));
  const signalOfValid = ema(validMacd, 9);
  const signalLine = new Array(closes.length).fill(NaN);
  let vi = 0;
  for (let i = 0; i < closes.length; i++) {
    if (!isNaN(macdLine[i])) {
      if (vi < signalOfValid.length) signalLine[i] = signalOfValid[vi];
      vi++;
    }
  }
  const histogram = closes.map((_, i) => {
    if (isNaN(macdLine[i]) || isNaN(signalLine[i])) return NaN;
    return macdLine[i] - signalLine[i];
  });
  return { histogram };
}

function detectPivots(klines: Kline[], lookback: number = 5): Array<{ index: number; price: number; type: "high" | "low" }> {
  const pivots: Array<{ index: number; price: number; type: "high" | "low" }> = [];
  for (let i = lookback; i < klines.length - lookback; i++) {
    let isHigh = true;
    let isLow = true;
    for (let j = 1; j <= lookback; j++) {
      if (klines[i - j].high >= klines[i].high || klines[i + j].high >= klines[i].high) isHigh = false;
      if (klines[i - j].low <= klines[i].low || klines[i + j].low <= klines[i].low) isLow = false;
    }
    if (isHigh) pivots.push({ index: i, price: klines[i].high, type: "high" });
    if (isLow) pivots.push({ index: i, price: klines[i].low, type: "low" });
  }
  return pivots;
}

// ── Backtest ──────────────────────────────────────────────────

function runBacktest(klines15m: Kline[], klines4h: Kline[], emaPeriod: number): {
  trades: BacktestTrade[];
  winRate: number;
  pnl: number;
  finalBalance: number;
} {
  const closes15 = klines15m.map((k) => k.close);
  const highs15 = klines15m.map((k) => k.high);
  const lows15 = klines15m.map((k) => k.low);
  const closes4h = klines4h.map((k) => k.close);

  const emaValues = ema(closes15, emaPeriod);
  const macdData = calculateMACD(closes4h);

  const slPct = 0.003; // 0.3%
  const tpPct = 0.012; // 1.2%
  const leverage = 50;

  const trades: BacktestTrade[] = [];
  let lastSignalTime = 0;

  for (let i = emaPeriod + 5; i < klines15m.length - 1; i++) {
    if (isNaN(emaValues[i]) || isNaN(emaValues[i - 1])) continue;
    if (klines15m[i].closeTime <= lastSignalTime) continue;

    const prevClose = closes15[i - 1];
    const currClose = closes15[i];
    const prevEma = emaValues[i - 1];
    const currEma = emaValues[i];

    // Find current 4H bar
    let h4Idx = -1;
    for (let j = klines4h.length - 1; j >= 0; j--) {
      if (klines4h[j].openTime <= klines15m[i].openTime) { h4Idx = j; break; }
    }
    if (h4Idx < 0) continue;
    const h4Hist = macdData.histogram[h4Idx];
    if (isNaN(h4Hist)) continue;

    // LONG: break above EMA + MACD histogram > 0
    if (prevClose <= prevEma && currClose > currEma && h4Hist > 0) {
      // Look for Higher Low
      let prevSL: number | null = null;
      for (let j = i - 5; j < i; j++) {
        if (j > 0 && j < klines15m.length - 1 && lows15[j] < lows15[j - 1] && lows15[j] < lows15[j + 1]) {
          prevSL = lows15[j];
          break;
        }
      }
      for (let j = i + 1; j < Math.min(i + 30, klines15m.length - 1); j++) {
        if (lows15[j] < lows15[j - 1] && lows15[j] < lows15[j + 1]) {
          if (prevSL !== null && lows15[j] > prevSL) {
            const entry = currClose;
            const sl = entry * (1 - slPct);
            const tp = entry * (1 + tpPct);
            for (let k = j + 1; k < klines15m.length; k++) {
              if (lows15[k] <= sl) {
                trades.push({ entry, exit: sl, direction: "LONG", pnl: -slPct * leverage, result: "loss" });
                lastSignalTime = klines15m[k].closeTime;
                break;
              }
              if (highs15[k] >= tp) {
                trades.push({ entry, exit: tp, direction: "LONG", pnl: tpPct * leverage, result: "win" });
                lastSignalTime = klines15m[k].closeTime;
                break;
              }
            }
            break;
          }
          if (prevSL === null) prevSL = lows15[j];
        }
      }
    }

    // SHORT: break below EMA + MACD histogram < 0
    if (prevClose >= prevEma && currClose < currEma && h4Hist < 0) {
      let prevSH: number | null = null;
      for (let j = i - 5; j < i; j++) {
        if (j > 0 && j < klines15m.length - 1 && highs15[j] > highs15[j - 1] && highs15[j] > highs15[j + 1]) {
          prevSH = highs15[j];
          break;
        }
      }
      for (let j = i + 1; j < Math.min(i + 30, klines15m.length - 1); j++) {
        if (highs15[j] > highs15[j - 1] && highs15[j] > highs15[j + 1]) {
          if (prevSH !== null && highs15[j] < prevSH) {
            const entry = currClose;
            const sl = entry * (1 + slPct);
            const tp = entry * (1 - tpPct);
            for (let k = j + 1; k < klines15m.length; k++) {
              if (highs15[k] >= sl) {
                trades.push({ entry, exit: sl, direction: "SHORT", pnl: -slPct * leverage, result: "loss" });
                lastSignalTime = klines15m[k].closeTime;
                break;
              }
              if (lows15[k] <= tp) {
                trades.push({ entry, exit: tp, direction: "SHORT", pnl: tpPct * leverage, result: "win" });
                lastSignalTime = klines15m[k].closeTime;
                break;
              }
            }
            break;
          }
          if (prevSH === null) prevSH = highs15[j];
        }
      }
    }
  }

  // Calculate stats
  let balance = 300;
  for (const t of trades) {
    balance *= 1 + t.pnl;
  }

  const wins = trades.filter((t) => t.result === "win").length;
  const winRate = trades.length > 0 ? (wins / trades.length) * 100 : 0;

  return {
    trades,
    winRate,
    pnl: balance - 300,
    finalBalance: balance,
  };
}

// ── Fetch Data ────────────────────────────────────────────────

async function fetchKlines(coin: string, interval: string, startTime: number, endTime: number): Promise<Kline[]> {
  const body = { type: "candleSnapshot", req: { coin, interval, startTime, endTime } };
  const res = await fetch("https://api.hyperliquid-testnet.xyz/info", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error("HL candles: " + res.status);
  const data = (await res.json()) as any[];
  return data.map((r) => ({
    openTime: r.t, open: parseFloat(r.o), high: parseFloat(r.h), low: parseFloat(r.l),
    close: parseFloat(r.c), volume: parseFloat(r.v), closeTime: r.T,
  }));
}

// ── Main ──────────────────────────────────────────────────────

const EMA_PERIODS = [11, 21, 31, 41, 50];

(async () => {
  const now = Date.now();
  const lookback = 90 * 24 * 60 * 60 * 1000; // 90 days

  for (const coin of ["BTC", "ETH", "HYPE"]) {
    console.log(`\n${"=".repeat(60)}`);
    console.log(`${coin}`);
    console.log(`${"=".repeat(60)}`);

    const [k15, k4h] = await Promise.all([
      fetchKlines(coin, "15m", now - lookback, now),
      fetchKlines(coin, "4h", now - lookback, now),
    ]);

    console.log(`Data: ${k15.length} 15m candles, ${k4h.length} 4H candles`);
    console.log(`Price: $${k15[0].close.toFixed(2)} → $${k15[k15.length - 1].close.toFixed(2)} (${((k15[k15.length - 1].close / k15[0].close - 1) * 100).toFixed(1)}%)`);

    const results: Array<{
      ema: number;
      trades: number;
      winRate: number;
      pnl: number;
      finalBalance: number;
    }> = [];

    for (const emaPeriod of EMA_PERIODS) {
      const { trades, winRate, finalBalance } = runBacktest(k15, k4h, emaPeriod);
      results.push({
        ema: emaPeriod,
        trades: trades.length,
        winRate,
        pnl: finalBalance - 300,
        finalBalance,
      });
    }

    // Print results
    console.log(`\nEMA | Trades | Win Rate | Final $ | Return`);
    console.log(`${"-".repeat(50)}`);
    for (const r of results) {
      const returnPct = ((r.finalBalance / 300 - 1) * 100).toFixed(1);
      console.log(
        `EMA ${String(r.ema).padStart(2)} | ${String(r.trades).padStart(6)} | ${r.winRate.toFixed(1).padStart(6)}% | $${r.finalBalance.toFixed(0).padStart(7)} | ${returnPct}%`
      );
    }

    // Find best
    const best = results.reduce((a, b) => (a.finalBalance > b.finalBalance ? a : b));
    console.log(`\n🏆 Best: EMA ${best.ema} → $${best.finalBalance.toFixed(0)} (${best.winRate.toFixed(1)}% WR, ${best.trades} trades)`);
  }
})();
