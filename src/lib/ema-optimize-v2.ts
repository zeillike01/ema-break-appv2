/**
 * EMA Period Optimization — with R:R metrics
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

interface Trade {
  direction: "LONG" | "SHORT";
  entry: number;
  exit: number;
  rMultiple: number; // R-multiple: +4R for win, -1R for loss
  result: "win" | "loss";
  bars: number; // how many bars to resolve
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

// ── Backtest ──────────────────────────────────────────────────

function runBacktest(klines15m: Kline[], klines4h: Kline[], emaPeriod: number): {
  trades: Trade[];
  stats: {
    winRate: number;
    avgR: number;
    maxR: number;
    profitFactor: number;
    expectancy: number;
    avgBars: number;
    finalBalance: number;
  };
} {
  const closes15 = klines15m.map((k) => k.close);
  const highs15 = klines15m.map((k) => k.high);
  const lows15 = klines15m.map((k) => k.low);
  const closes4h = klines4h.map((k) => k.close);

  const emaValues = ema(closes15, emaPeriod);
  const macdData = calculateMACD(closes4h);

  const slPct = 0.003; // 0.3% raw risk
  const tpPct = 0.012; // 1.2% raw reward
  const leverage = 50;

  const trades: Trade[] = [];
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

    // LONG
    if (prevClose <= prevEma && currClose > currEma && h4Hist > 0) {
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
                trades.push({ direction: "LONG", entry, exit: sl, rMultiple: -1, result: "loss", bars: k - j });
                lastSignalTime = klines15m[k].closeTime;
                break;
              }
              if (highs15[k] >= tp) {
                trades.push({ direction: "LONG", entry, exit: tp, rMultiple: 4, result: "win", bars: k - j });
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

    // SHORT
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
                trades.push({ direction: "SHORT", entry, exit: sl, rMultiple: -1, result: "loss", bars: k - j });
                lastSignalTime = klines15m[k].closeTime;
                break;
              }
              if (lows15[k] <= tp) {
                trades.push({ direction: "SHORT", entry, exit: tp, rMultiple: 4, result: "win", bars: k - j });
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
  const wins = trades.filter((t) => t.result === "win");
  const losses = trades.filter((t) => t.result === "loss");
  const winRate = trades.length > 0 ? (wins.length / trades.length) * 100 : 0;

  const avgR = trades.length > 0 ? trades.reduce((s, t) => s + t.rMultiple, 0) / trades.length : 0;
  const maxR = trades.length > 0 ? Math.max(...trades.map((t) => t.rMultiple)) : 0;
  const avgBars = trades.length > 0 ? trades.reduce((s, t) => s + t.bars, 0) / trades.length : 0;

  const totalWinR = wins.reduce((s, t) => s + t.rMultiple, 0);
  const totalLossR = Math.abs(losses.reduce((s, t) => s + t.rMultiple, 0));
  const profitFactor = totalLossR > 0 ? totalWinR / totalLossR : totalWinR > 0 ? Infinity : 0;

  // Expectancy = (Win% × Avg Win R) - (Loss% × Avg Loss R)
  const avgWinR = wins.length > 0 ? wins.reduce((s, t) => s + t.rMultiple, 0) / wins.length : 0;
  const avgLossR = losses.length > 0 ? Math.abs(losses.reduce((s, t) => s + t.rMultiple, 0) / losses.length) : 0;
  const expectancy = (winRate / 100) * avgWinR - (1 - winRate / 100) * avgLossR;

  // Final balance with compounding
  let balance = 300;
  for (const t of trades) {
    balance *= 1 + (t.rMultiple * 0.01 * leverage); // risk per trade = 1% of balance
  }

  return {
    trades,
    stats: { winRate, avgR, maxR, profitFactor, expectancy, avgBars, finalBalance: balance },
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
  const lookback = 90 * 24 * 60 * 60 * 1000;

  for (const coin of ["BTC", "ETH", "HYPE"]) {
    console.log(`\n${"=".repeat(70)}`);
    console.log(`${coin}`);
    console.log(`${"=".repeat(70)}`);

    const [k15, k4h] = await Promise.all([
      fetchKlines(coin, "15m", now - lookback, now),
      fetchKlines(coin, "4h", now - lookback, now),
    ]);

    console.log(`Data: ${k15.length} 15m, ${k4h.length} 4H | Price: $${k15[0].close.toFixed(2)} → $${k15[k15.length - 1].close.toFixed(2)} (${((k15[k15.length - 1].close / k15[0].close - 1) * 100).toFixed(1)}%)`);

    console.log(`\nEMA | Trades | WR%  | Avg R | Max R | ProfitF | Expect | Avg Bars | Final $`);
    console.log(`${"-".repeat(85)}`);

    let bestEMA = 0;
    let bestBalance = 0;

    for (const emaPeriod of EMA_PERIODS) {
      const { stats } = runBacktest(k15, k4h, emaPeriod);
      
      if (stats.finalBalance > bestBalance) {
        bestBalance = stats.finalBalance;
        bestEMA = emaPeriod;
      }

      console.log(
        `EMA ${String(emaPeriod).padStart(2)} | ${String(stats.winRate.toFixed(1)).padStart(5)}% | ${String(stats.avgR.toFixed(3)).padStart(5)} | ${String(stats.maxR.toFixed(1)).padStart(5)} | ${String(stats.profitFactor.toFixed(2)).padStart(7)} | ${String(stats.expectancy.toFixed(3)).padStart(6)} | ${String(stats.avgBars.toFixed(1)).padStart(8)} | $${stats.finalBalance.toFixed(0).padStart(7)}`
      );
    }

    console.log(`\n🏆 Best: EMA ${bestEMA} → $${bestBalance.toFixed(0)}`);

    // Show trade breakdown for best EMA
    const { trades, stats } = runBacktest(k15, k4h, bestEMA);
    const longs = trades.filter((t) => t.direction === "LONG");
    const shorts = trades.filter((t) => t.direction === "SHORT");
    const longWins = longs.filter((t) => t.result === "win").length;
    const shortWins = shorts.filter((t) => t.result === "win").length;

    console.log(`\nDirection breakdown (EMA ${bestEMA}):`);
    console.log(`  LONG:  ${longs.length} trades, ${longWins} wins (${(longWins / longs.length * 100).toFixed(1)}% WR)`);
    console.log(`  SHORT: ${shorts.length} trades, ${shortWins} wins (${(shortWins / shorts.length * 100).toFixed(1)}% WR)`);
    console.log(`\nR:R breakdown:`);
    console.log(`  Every win: +4R (1.2% × 50x = +56%)`);
    console.log(`  Every loss: -1R (0.3% × 50x = -15%)`);
    console.log(`  Avg R per trade: ${stats.avgR.toFixed(3)}R`);
    console.log(`  Break-even WR needed: ${(1 / (4 + 1) * 100).toFixed(1)}%`);
    console.log(`  Actual WR: ${stats.winRate.toFixed(1)}% → Edge: +${(stats.winRate - 20).toFixed(1)}%`);
  }
})();
