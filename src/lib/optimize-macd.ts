/**
 * MACD Parameter Optimization — find the least-laggy settings
 * Tests different fast/slow/signal periods on the 4H timeframe
 * which is the main MACD filter in our strategy.
 */
import type { Kline } from "./types";
import { scanForSignals } from "./strategy";

const HL_API = "https://api.hyperliquid-testnet.xyz/info";

async function fetchHLCandles(
  coin: string, interval: string, startTime: number, endTime: number,
): Promise<Kline[]> {
  const res = await fetch(HL_API, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ type: "candleSnapshot", req: { coin, interval, startTime, endTime } }),
  });
  if (!res.ok) throw new Error(`HL API error: ${res.status}`);
  const data = (await res.json()) as any[];
  return data.map((r: any) => ({
    openTime: r.t, open: parseFloat(r.o), high: parseFloat(r.h),
    low: parseFloat(r.l), close: parseFloat(r.c), volume: parseFloat(r.v),
    closeTime: r.T, quoteVolume: 0, trades: r.n, isClosed: true,
  }));
}

function calcEMA(values: number[], period: number): number[] {
  const ema: number[] = [];
  const k = 2 / (period + 1);
  for (let i = 0; i < values.length; i++) {
    ema[i] = i === 0 ? values[i] : values[i] * k + ema[i - 1] * (1 - k);
  }
  return ema;
}

function calcMACD(closes: number[], fast: number, slow: number, sig: number) {
  const emaFast = calcEMA(closes, fast);
  const emaSlow = calcEMA(closes, slow);
  const macdLine = emaFast.map((f, i) => f - emaSlow[i]);
  const signalLine = calcEMA(macdLine, sig);
  const histogram = macdLine.map((m, i) => m - signalLine[i]);
  return { macdLine, signalLine, histogram };
}

/** Measure lag: how many bars from histogram sign change to the actual trend reversal */
function measureLag(closes: number[], histogram: number[], lookback: number): { avgLag: number; reversals: number } {
  // Find local extrema in closes (simplified: where direction changes)
  const lags: number[] = [];
  for (let i = lookback + 1; i < closes.length; i++) {
    // Check if there's a trend reversal in closes
    const prev = closes[i - lookback];
    const curr = closes[i];
    const wasUp = closes[i - 1] > prev;
    const isUp = curr > closes[i - 1];

    if (wasUp !== isUp) {
      // Find when histogram last crossed zero before this reversal
      let crossIdx = -1;
      for (let j = i; j >= Math.max(0, i - lookback * 2); j--) {
        if (j > 0 && histogram[j - 1] <= 0 && histogram[j] > 0 && isUp) { crossIdx = j; break; }
        if (j > 0 && histogram[j - 1] >= 0 && histogram[j] < 0 && !isUp) { crossIdx = j; break; }
      }
      if (crossIdx >= 0) {
        lags.push(i - crossIdx);
      }
    }
  }
  const avg = lags.length > 0 ? lags.reduce((a, b) => a + b, 0) / lags.length : Infinity;
  return { avgLag: avg, reversals: lags.length };
}

/** Count how many times histogram crossed zero — more crosses = more responsive but more noise */
function countZeroCrosses(histogram: number[]): number {
  let crosses = 0;
  for (let i = 1; i < histogram.length; i++) {
    if ((histogram[i - 1] <= 0 && histogram[i] > 0) || (histogram[i - 1] >= 0 && histogram[i] < 0)) {
      crosses++;
    }
  }
  return crosses;
}

/** Calculate signal-to-noise ratio: meaningful histogram bars vs choppy bars */
function signalNoiseRatio(histogram: number[]): { ratio: number; strongBars: number; totalBars: number } {
  const absHist = histogram.map(Math.abs);
  const avgAbs = absHist.reduce((a, b) => a + b, 0) / absHist.length;
  const threshold = avgAbs * 0.3;
  const strongBars = absHist.filter((h) => h > threshold).length;
  return { ratio: strongBars / histogram.length, strongBars, totalBars: histogram.length };
}

/** Simulate backtest with custom MACD params on 4H */
function simulateWithMACD(
  klines15m: Kline[], klines4h: Kline[],
  macdFast: number, macdSlow: number, macdSig: number,
  slPct: number, tpPct: number,
) {
  // Compute 4H MACD
  const closes4h = klines4h.map((k) => k.close);
  const macd = calcMACD(closes4h, macdFast, macdSlow, macdSig);

  // Scan signals with custom MACD histogram as filter
  const signals = scanForSignals(klines15m, klines4h, 5, "macd");

  let wins = 0;
  let losses = 0;
  let totalPnl = 0;
  let equity = 300;
  let peak = 300;
  let maxDD = 0;

  for (const sig of signals) {
    // Check if 4H histogram agrees
    let histIdx = -1;
    for (let i = klines4h.length - 1; i >= 0; i--) {
      if (klines4h[i].openTime <= sig.time) { histIdx = i; break; }
    }
    if (histIdx < 0) continue;

    const hist = macd.histogram[histIdx];
    if (sig.type === "LONG" && hist <= 0) continue;
    if (sig.type === "SHORT" && hist >= 0) continue;

    // Simulate trade
    const sigIdx = klines15m.findIndex((k) => k.openTime >= sig.time);
    if (sigIdx < 0 || sigIdx + 1 >= klines15m.length) continue;
    const entry = klines15m[sigIdx + 1].open;
    let hitTP = false;

    for (let j = sigIdx + 1; j < Math.min(sigIdx + 200, klines15m.length); j++) {
      const bar = klines15m[j];
      const sl = sig.type === "LONG" ? entry * (1 - slPct / 100) : entry * (1 + slPct / 100);
      const tp = sig.type === "LONG" ? entry * (1 + tpPct / 100) : entry * (1 - tpPct / 100);
      if (sig.type === "LONG") {
        if (bar.low <= sl) break;
        if (bar.high >= tp) { hitTP = true; break; }
      } else {
        if (bar.high >= sl) break;
        if (bar.low <= tp) { hitTP = true; break; }
      }
    }

    const pnl = hitTP ? tpPct * 50 : -slPct * 50;
    totalPnl += pnl;
    equity += equity * (pnl / 100);
    if (hitTP) wins++; else losses++;
    peak = Math.max(peak, equity);
    maxDD = Math.max(maxDD, ((peak - equity) / peak) * 100);
  }

  const total = wins + losses;
  return {
    trades: total,
    wins,
    losses,
    winRate: total > 0 ? (wins / total) * 100 : 0,
    totalPnl,
    finalEquity: equity,
    maxDD,
    profitFactor: losses > 0 ? (wins * tpPct) / (losses * slPct) : wins > 0 ? Infinity : 0,
  };
}

async function main() {
  const pairs = ["BTC", "ETH", "HYPE", "SOL", "DOGE"];
  const now = Date.now();
  const days60 = 60 * 86_400_000;
  const days90 = 90 * 86_400_000;

  const slMap: Record<string, number> = { BTC: 0.30, ETH: 0.32, HYPE: 0.45, SOL: 0.30, DOGE: 0.30 };
  const tpMap: Record<string, number> = { BTC: 1.20, ETH: 1.28, HYPE: 1.80, SOL: 1.20, DOGE: 1.20 };

  console.log("═══════════════════════════════════════════════════════════════════");
  console.log("  MACD PARAMETER OPTIMIZATION — Finding the Least-Laggy Settings");
  console.log("═══════════════════════════════════════════════════════════════════\n");

  // ── Part 1: Pure MACD lag analysis (no trading) ──
  console.log("PART 1: MACD Responsiveness Analysis (on 4H candles)\n");

  const configs = [
    { label: "Default (12,26,9)", fast: 12, slow: 26, sig: 9 },
    { label: "Current (8,17,9)", fast: 8, slow: 17, sig: 9 },
    { label: "Fast (5,13,4)", fast: 5, slow: 13, sig: 4 },
    { label: "Ultra-Fast (3,8,3)", fast: 3, slow: 8, sig: 3 },
    { label: "Algo (5,35,5)", fast: 5, slow: 35, sig: 5 },
    { label: "Trend (19,39,9)", fast: 19, slow: 39, sig: 9 },
    { label: "Snappy (4,10,3)", fast: 4, slow: 10, sig: 3 },
    { label: "Smooth (8,21,5)", fast: 8, slow: 21, sig: 5 },
    { label: "Scalp (3,10,2)", fast: 3, slow: 10, sig: 2 },
    { label: "Custom (6,19,6)", fast: 6, slow: 19, sig: 6 },
  ];

  for (const coin of pairs) {
    const [klines4h] = await Promise.all([
      fetchHLCandles(coin, "4h", now - days90, now),
    ]);
    const closes4h = klines4h.map((k) => k.close);

    console.log(`  ─── ${coin}USDT (${klines4h.length} bars) ───`);
    console.log(`  ${"Config".padEnd(22)} | ${"Lag(bars)".padEnd(10)} | ${"Zero X".padEnd(8)} | ${"S/N Ratio".padEnd(10)} | ${"Responsive?"}`);
    console.log("  " + "─".repeat(80));

    for (const cfg of configs) {
      const macd = calcMACD(closes4h, cfg.fast, cfg.slow, cfg.sig);
      const lag = measureLag(closes4h, macd.histogram, 5);
      const crosses = countZeroCrosses(macd.histogram);
      const snr = signalNoiseRatio(macd.histogram);

      const responsive = lag.avgLag < 3 ? "🟢 FAST" : lag.avgLag < 5 ? "🟡 OK" : "🔴 SLOW";
      const crossesPerMonth = ((crosses / klines4h.length) * 30 * 6).toFixed(1);

      console.log(
        `  ${cfg.label.padEnd(22)} | ${(lag.avgLag === Infinity ? "∞" : lag.avgLag.toFixed(1)).padStart(6)} bars | ${(crosses + " (" + crossesPerMonth + "/mo)").padEnd(8)} | ${(snr.ratio.toFixed(2)).padEnd(10)} | ${responsive}`,
      );
    }
    console.log();
  }

  // ── Part 2: Backtest with different MACD params ──
  console.log("\n═══════════════════════════════════════════════════════════════════");
  console.log("PART 2: Backtest Performance with Different MACD Settings (4H filter)");
  console.log("═══════════════════════════════════════════════════════════════════\n");

  for (const coin of pairs) {
    const [klines15m, klines4h] = await Promise.all([
      fetchHLCandles(coin, "15m", now - days60, now),
      fetchHLCandles(coin, "4h", now - days90, now),
    ]);

    const sl = slMap[coin] ?? 0.30;
    const tp = tpMap[coin] ?? 1.20;

    console.log(`  ─── ${coin}USDT (SL=${sl}% TP=${tp}%) ───`);
    console.log(`  ${"Config".padEnd(22)} | ${"Trades".padEnd(7)} | ${"Win%".padEnd(6)} | ${"PnL%".padEnd(8)} | ${"PF".padEnd(5)} | ${"MaxDD".padEnd(6)} | ${"Final$".padEnd(8)}`);
    console.log("  " + "─".repeat(80));

    for (const cfg of configs) {
      const r = simulateWithMACD(klines15m, klines4h, cfg.fast, cfg.slow, cfg.sig, sl, tp);
      const pf = r.profitFactor === Infinity ? "∞" : r.profitFactor.toFixed(2);
      console.log(
        `  ${cfg.label.padEnd(22)} | ${(String(r.trades)).padEnd(7)} | ${(r.winRate.toFixed(1) + "%").padEnd(6)} | ${(r.totalPnl >= 0 ? "+" : "") + r.totalPnl.toFixed(1) + "%"} | ${pf.padEnd(5)} | ${("-" + r.maxDD.toFixed(1) + "%").padEnd(6)} | $${r.finalEquity.toFixed(0).padStart(6)}`,
      );
    }
    console.log();
  }
}

main().catch(console.error);
