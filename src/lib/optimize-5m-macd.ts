/**
 * Optimize 5m MACD settings ONLY.
 * 4H MACD stays at (8,17,9) — do not touch.
 *
 * Tests: which 5m MACD params give the best cross confirmation?
 * Rule: bullish cross anywhere → LONG, bearish cross anywhere → SHORT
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

function findCross(
  klines: Kline[], macdLine: number[], signalLine: number[],
  signalTime: number, lookback: number
): { type: "bullish" | "bearish" | "none"; barsAgo: number } | null {
  let signalIdx = -1;
  for (let i = klines.length - 1; i >= 0; i--) {
    if (klines[i].openTime <= signalTime) { signalIdx = i; break; }
  }
  if (signalIdx < 1) return null;
  const start = Math.max(1, signalIdx - lookback);
  for (let i = signalIdx; i >= start; i--) {
    const prevDiff = macdLine[i - 1] - signalLine[i - 1];
    const currDiff = macdLine[i] - signalLine[i];
    if (prevDiff <= 0 && currDiff > 0) return { type: "bullish", barsAgo: signalIdx - i };
    if (prevDiff >= 0 && currDiff < 0) return { type: "bearish", barsAgo: signalIdx - i };
  }
  return { type: "none", barsAgo: -1 };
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

  // 5m MACD configs to test (4H stays at 8,17,9)
  const configs5m = [
    { label: "Current (8,17,9)", fast: 8, slow: 17, sig: 9 },
    { label: "Scalp (3,10,2)", fast: 3, slow: 10, sig: 2 },
    { label: "Snappy (4,10,3)", fast: 4, slow: 10, sig: 3 },
    { label: "Ultra (3,8,3)", fast: 3, slow: 8, sig: 3 },
    { label: "Fast (5,13,4)", fast: 5, slow: 13, sig: 4 },
    { label: "Default (12,26,9)", fast: 12, slow: 26, sig: 9 },
    { label: "Micro (2,5,2)", fast: 2, slow: 5, sig: 2 },
    { label: "Tight (3,7,2)", fast: 3, slow: 7, sig: 2 },
  ];

  console.log("═══════════════════════════════════════════════════════════════════");
  console.log("  5m MACD OPTIMIZATION — 4H MACD stays at (8,17,9)");
  console.log("  Cross filter: bullish cross anywhere → LONG, bearish → SHORT");
  console.log("═══════════════════════════════════════════════════════════════════\n");

  // First: baseline (no 5m filter)
  console.log("BASELINE (no 5m filter, 4H MACD only):");
  console.log("─".repeat(80));
  for (const coin of pairs) {
    const [klines15m, klines4h] = await Promise.all([
      fetchHLCandles(coin, "15m", now - days60, now),
      fetchHLCandles(coin, "4h", now - days90, now),
    ]);
    const sl = slMap[coin]; const tp = tpMap[coin];
    const signals = scanForSignals(klines15m, klines4h, 5, "macd");
    let wins = 0, losses = 0, totalPnl = 0, eq = 300, peak = 300, maxDD = 0;
    for (const sig of signals) {
      const idx = klines15m.findIndex((k) => k.openTime >= sig.time);
      if (idx < 0 || idx + 1 >= klines15m.length) continue;
      const entry = klines15m[idx + 1].open;
      const t = simulateTrade(sig.type as "LONG" | "SHORT", entry, klines15m, idx + 1, sl, tp);
      if (t.won) wins++; else losses++;
      totalPnl += t.pnl;
      eq += eq * (t.pnl / 100);
      peak = Math.max(peak, eq);
      maxDD = Math.max(maxDD, ((peak - eq) / peak) * 100);
    }
    const total = wins + losses;
    const wr = total > 0 ? ((wins / total) * 100).toFixed(1) : "0";
    const pf = losses > 0 ? ((wins * tp) / (losses * sl)).toFixed(2) : "∞";
    console.log(`  ${coin.padEnd(5)} | ${total} trades | ${wr}% win | ${totalPnl >= 0 ? "+" : ""}${totalPnl.toFixed(1)}% PnL | PF ${pf} | -${maxDD.toFixed(1)}% DD | $${eq.toFixed(0)}`);
  }

  console.log("\n\n5m MACD CROSS FILTER RESULTS (4H stays at 8,17,9):");
  console.log("═".repeat(100));

  for (const cfg of configs5m) {
    console.log(`\n  ── 5m MACD ${cfg.label} ──`);
    console.log(`  ${"Pair".padEnd(5)} | ${"Lookback".padEnd(9)} | ${"Trades".padEnd(7)} | ${"Win%".padEnd(6)} | ${"PnL%".padEnd(8)} | ${"PF".padEnd(5)} | ${"MaxDD".padEnd(6)} | ${"Final$".padEnd(8)}`);
    console.log("  " + "─".repeat(80));

    for (const coin of pairs) {
      const [klines15m, klines4h, klines5m] = await Promise.all([
        fetchHLCandles(coin, "15m", now - days60, now),
        fetchHLCandles(coin, "4h", now - days90, now),
        fetchHLCandles(coin, "5m", now - days20, now),
      ]);

      const sl = slMap[coin]; const tp = tpMap[coin];
      const signals = scanForSignals(klines15m, klines4h, 5, "macd");
      const closes5m = klines5m.map((k) => k.close);
      const macd5m = calcMACD(closes5m, cfg.fast, cfg.slow, cfg.sig);

      for (const lookback of [5, 10, 20]) {
        let wins = 0, losses = 0, totalPnl = 0, eq = 300, peak = 300, maxDD = 0;
        let tradeCount = 0;

        for (const sig of signals) {
          if (sig.time < klines5m[0]?.openTime) continue;
          const cross = findCross(klines5m, macd5m.macdLine, macd5m.signalLine, sig.time, lookback);
          if (!cross || cross.type === "none") continue;
          const isMatching = (sig.type === "LONG" && cross.type === "bullish") || (sig.type === "SHORT" && cross.type === "bearish");
          if (!isMatching) continue;

          const idx = klines15m.findIndex((k) => k.openTime >= sig.time);
          if (idx < 0 || idx + 1 >= klines15m.length) continue;
          const entry = klines15m[idx + 1].open;
          const t = simulateTrade(sig.type as "LONG" | "SHORT", entry, klines15m, idx + 1, sl, tp);
          tradeCount++;
          if (t.won) wins++; else losses++;
          totalPnl += t.pnl;
          eq += eq * (t.pnl / 100);
          peak = Math.max(peak, eq);
          maxDD = Math.max(maxDD, ((peak - eq) / peak) * 100);
        }

        if (tradeCount === 0) continue;
        const wr = ((wins / tradeCount) * 100).toFixed(1);
        const pf = losses > 0 ? ((wins * tp) / (losses * sl)).toFixed(2) : "∞";
        console.log(
          `  ${coin.padEnd(5)} | ${(lookback + " bars").padEnd(9)} | ${String(tradeCount).padEnd(7)} | ${(wr + "%").padEnd(6)} | ${(totalPnl >= 0 ? "+" : "") + totalPnl.toFixed(1) + "%"} | ${pf.padEnd(5)} | ${("-" + maxDD.toFixed(1) + "%").padEnd(6)} | $${eq.toFixed(0).padStart(6)}`,
        );
      }
    }
  }
}

main().catch(console.error);
