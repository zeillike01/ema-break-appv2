/**
 * Test: MACD cross as entry confirmation — cross can happen ANYWHERE
 * (not just above/below zero line).
 *
 * Long entry: 15m break above + Higher Low + 4H MACD positive + 5m bullish cross
 * Short entry: 15m break below + Lower High + 4H MACD negative + 5m bearish cross
 *
 * Key difference: cross doesn't need to be above zero for bullish,
 * or below zero for bearish. Any bullish cross = long confirmed.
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

/** Find if there's a bullish or bearish cross within N bars of signal time */
function findCross(
  klines: Kline[], macdLine: number[], signalLine: number[],
  signalTime: number, lookback: number
): { type: "bullish" | "bearish" | "none"; barsAgo: number; macdVal: number } | null {
  let signalIdx = -1;
  for (let i = klines.length - 1; i >= 0; i--) {
    if (klines[i].openTime <= signalTime) { signalIdx = i; break; }
  }
  if (signalIdx < 1) return null;

  const start = Math.max(1, signalIdx - lookback);
  for (let i = signalIdx; i >= start; i--) {
    const prevDiff = macdLine[i - 1] - signalLine[i - 1];
    const currDiff = macdLine[i] - signalLine[i];
    if (prevDiff <= 0 && currDiff > 0) {
      return { type: "bullish", barsAgo: signalIdx - i, macdVal: macdLine[i] };
    }
    if (prevDiff >= 0 && currDiff < 0) {
      return { type: "bearish", barsAgo: signalIdx - i, macdVal: macdLine[i] };
    }
  }
  return { type: "none", barsAgo: -1, macdVal: 0 };
}

function simulateTrade(sigType: "LONG" | "SHORT", entryPrice: number, klines: Kline[], startIdx: number, slPct: number, tpPct: number) {
  for (let j = startIdx; j < klines.length; j++) {
    const bar = klines[j];
    const sl = sigType === "LONG" ? entryPrice * (1 - slPct / 100) : entryPrice * (1 + slPct / 100);
    const tp = sigType === "LONG" ? entryPrice * (1 + tpPct / 100) : entryPrice * (1 - tpPct / 100);
    if (sigType === "LONG") {
      if (bar.low <= sl) return { won: false, pnl: -slPct * 50, reason: "SL" };
      if (bar.high >= tp) return { won: true, pnl: tpPct * 50, reason: "TP" };
    } else {
      if (bar.high >= sl) return { won: false, pnl: -slPct * 50, reason: "SL" };
      if (bar.low <= tp) return { won: true, pnl: tpPct * 50, reason: "TP" };
    }
  }
  // Force close at last bar
  const lastBar = klines[klines.length - 1];
  const rawPnl = sigType === "LONG"
    ? ((lastBar.close - entryPrice) / entryPrice) * 100
    : ((entryPrice - lastBar.close) / entryPrice) * 100;
  return { won: rawPnl > 0, pnl: rawPnl * 50, reason: "timeout" };
}

async function main() {
  const pairs = ["BTC", "ETH", "HYPE", "SOL", "DOGE"];
  const now = Date.now();
  const days60 = 60 * 86_400_000;
  const days90 = 90 * 86_400_000;
  const days20 = 20 * 86_400_000;

  const slMap: Record<string, number> = { BTC: 0.30, ETH: 0.32, HYPE: 0.45, SOL: 0.30, DOGE: 0.30 };
  const tpMap: Record<string, number> = { BTC: 1.20, ETH: 1.28, HYPE: 1.80, SOL: 1.20, DOGE: 1.20 };

  // MACD configs to test
  const macdConfigs = [
    { label: "Current (8,17,9)", fast: 8, slow: 17, sig: 9 },
    { label: "Scalp (3,10,2)", fast: 3, slow: 10, sig: 2 },
    { label: "Snappy (4,10,3)", fast: 4, slow: 10, sig: 3 },
    { label: "Ultra (3,8,3)", fast: 3, slow: 8, sig: 3 },
  ];

  console.log("═══════════════════════════════════════════════════════════════════");
  console.log("  5m MACD CROSS FILTER — Cross Anywhere (Not Just Above/Below Zero)");
  console.log("═══════════════════════════════════════════════════════════════════");
  console.log("  Rule: Bullish cross anywhere → LONG confirmed");
  console.log("        Bearish cross anywhere → SHORT confirmed");
  console.log("        No cross → skip trade");
  console.log("═══════════════════════════════════════════════════════════════════\n");

  for (const coin of pairs) {
    const [klines15m, klines4h, klines5m] = await Promise.all([
      fetchHLCandles(coin, "15m", now - days60, now),
      fetchHLCandles(coin, "4h", now - days90, now),
      fetchHLCandles(coin, "5m", now - days20, now),
    ]);

    const sl = slMap[coin] ?? 0.30;
    const tp = tpMap[coin] ?? 1.20;
    const signals = scanForSignals(klines15m, klines4h, 5, "macd");

    console.log(`\n─── ${coin}USDT (SL=${sl}% TP=${tp}%) ───`);
    console.log(`  15m bars: ${klines15m.length} | 5m bars: ${klines5m.length}`);
    console.log(`  Total signals (no 4H filter): ${signals.length}`);

    const closes5m = klines5m.map((k) => k.close);

    for (const macdCfg of macdConfigs) {
      const macd5m = calcMACD(closes5m, macdCfg.fast, macdCfg.slow, macdCfg.sig);

      console.log(`\n  ── MACD ${macdCfg.label} on 5m ──`);

      // Test different lookback windows
      for (const lookback of [5, 10, 15, 20]) {
        const results = { trades: 0, wins: 0, losses: 0, totalPnl: 0, equity: 300, peak: 300, maxDD: 0, pf: 0 };
        const tradeLog: string[] = [];

        for (const sig of signals) {
          if (sig.time < klines5m[0]?.openTime) continue;

          const cross = findCross(klines5m, macd5m.macdLine, macd5m.signalLine, sig.time, lookback);
          if (!cross || cross.type === "none") continue;

          // KEY RULE: Any bullish cross → allow LONG, any bearish cross → allow SHORT
          const isMatching = (sig.type === "LONG" && cross.type === "bullish") || (sig.type === "SHORT" && cross.type === "bearish");
          if (!isMatching) continue;

          const sigIdx = klines15m.findIndex((k) => k.openTime >= sig.time);
          if (sigIdx < 0 || sigIdx + 1 >= klines15m.length) continue;

          const entry = klines15m[sigIdx + 1].open;
          const trade = simulateTrade(sig.type as "LONG" | "SHORT", entry, klines15m, sigIdx + 1, sl, tp);

          results.trades++;
          if (trade.won) results.wins++; else results.losses++;
          results.totalPnl += trade.pnl;
          results.equity += results.equity * (trade.pnl / 100);
          results.peak = Math.max(results.peak, results.equity);
          results.maxDD = Math.max(results.maxDD, ((results.peak - results.equity) / results.peak) * 100);

          const d = new Date(sig.time).toISOString().slice(0, 10);
          const mark = trade.won ? "✅" : "❌";
          tradeLog.push(`    ${mark} ${d} ${sig.type.padEnd(5)} cross=${cross.type.padEnd(7)} ${cross.barsAgo}bars ago | ${trade.pnl >= 0 ? "+" : ""}${trade.pnl.toFixed(1)}% | ${trade.reason}`);
        }

        if (results.trades === 0) {
          console.log(`  Lookback ${lookback.toString().padStart(2)} bars: 0 trades`);
          continue;
        }

        const wr = ((results.wins / results.trades) * 100).toFixed(1);
        const pf = results.losses > 0 ? (results.wins * tp) / (results.losses * sl) : "∞";
        console.log(`  Lookback ${lookback.toString().padStart(2)} bars: ${results.trades} trades | ${results.wins}W/${results.losses}L (${wr}%) | PnL: ${results.totalPnl >= 0 ? "+" : ""}${results.totalPnl.toFixed(1)}% | PF: ${typeof pf === "string" ? pf : pf.toFixed(2)} | MaxDD: -${results.maxDD.toFixed(1)}%`);

        // Print trade details
        for (const log of tradeLog) {
          console.log(log);
        }
      }
    }
  }

  // ── Summary: No-filter vs cross-filter comparison ──
  console.log("\n\n═══════════════════════════════════════════════════════════════════");
  console.log("  BASELINE: What the strategy does WITHOUT any 5m filter");
  console.log("═══════════════════════════════════════════════════════════════════\n");

  for (const coin of pairs) {
    const [klines15m, klines4h] = await Promise.all([
      fetchHLCandles(coin, "15m", now - days60, now),
      fetchHLCandles(coin, "4h", now - days90, now),
    ]);
    const signals = scanForSignals(klines15m, klines4h, 5, "macd");
    const sl = slMap[coin] ?? 0.30;
    const tp = tpMap[coin] ?? 1.20;

    let wins = 0;
    let losses = 0;
    let totalPnl = 0;

    for (const sig of signals) {
      const sigIdx = klines15m.findIndex((k) => k.openTime >= sig.time);
      if (sigIdx < 0 || sigIdx + 1 >= klines15m.length) continue;
      const entry = klines15m[sigIdx + 1].open;
      const trade = simulateTrade(sig.type as "LONG" | "SHORT", entry, klines15m, sigIdx + 1, sl, tp);
      if (trade.won) wins++; else losses++;
      totalPnl += trade.pnl;
    }
    const total = wins + losses;
    const wr = total > 0 ? ((wins / total) * 100).toFixed(1) : "0.0";
    console.log(`  ${coin.padEnd(5)} | ${total} trades | ${wins}W/${losses}L (${wr}%) | PnL: ${totalPnl >= 0 ? "+" : ""}${totalPnl.toFixed(1)}%`);
  }
}

main().catch(console.error);
