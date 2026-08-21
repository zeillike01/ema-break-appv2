/**
 * Full 5m MACD optimization — ALL settings, cross anywhere.
 * 4H MACD fixed at (8,17,9). Only 5m changes.
 * Bullish cross anywhere → LONG. Bearish cross anywhere → SHORT.
 * Includes rate limit protection for Hyperliquid API.
 */
import type { Kline } from "./types";
import { scanForSignals } from "./strategy";

const HL_API = "https://api.hyperliquid-testnet.xyz/info";

async function sleep(ms: number) { return new Promise((r) => setTimeout(r, ms)); }

async function fetchHLCandles(coin: string, interval: string, startTime: number, endTime: number): Promise<Kline[]> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch(HL_API, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "candleSnapshot", req: { coin, interval, startTime, endTime } }),
    });
    if (res.status === 429) { console.log(`    Rate limited, waiting 5s...`); await sleep(5000); continue; }
    if (!res.ok) throw new Error(`HL API error: ${res.status}`);
    const data = (await res.json()) as any[];
    return data.map((r: any) => ({
      openTime: r.t, open: parseFloat(r.o), high: parseFloat(r.h),
      low: parseFloat(r.l), close: parseFloat(r.c), volume: parseFloat(r.v),
      closeTime: r.T, quoteVolume: 0, trades: r.n, isClosed: true,
    }));
  }
  throw new Error("HL API: too many retries");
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

function findCross(klines: Kline[], macdLine: number[], signalLine: number[], signalTime: number, lookback: number): { type: "bullish" | "bearish" | "none"; barsAgo: number } | null {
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
  const last = klines[klines.length - 1];
  const raw = sigType === "LONG" ? ((last.close - entryPrice) / entryPrice) * 100 : ((entryPrice - last.close) / entryPrice) * 100;
  return { won: raw > 0, pnl: raw * 50, reason: "timeout" };
}

type Result = { trades: number; wins: number; pnl: number; eq: number; dd: number; pf: number; wr: number };

function runFilter(signals: any[], klines15m: Kline[], klines5m: Kline[], macd5m: { macdLine: number[]; signalLine: number[] }, lookback: number, sl: number, tp: number): Result {
  let wins = 0, losses = 0, pnl = 0, eq = 300, peak = 300, dd = 0;
  for (const sig of signals) {
    if (sig.time < klines5m[0]?.openTime) continue;
    const cross = findCross(klines5m, macd5m.macdLine, macd5m.signalLine, sig.time, lookback);
    if (!cross || cross.type === "none") continue;
    if (!((sig.type === "LONG" && cross.type === "bullish") || (sig.type === "SHORT" && cross.type === "bearish"))) continue;
    const idx = klines15m.findIndex((k) => k.openTime >= sig.time);
    if (idx < 0 || idx + 1 >= klines15m.length) continue;
    const t = simulateTrade(sig.type as "LONG" | "SHORT", klines15m[idx + 1].open, klines15m, idx + 1, sl, tp);
    if (t.won) wins++; else losses++;
    pnl += t.pnl;
    eq += eq * (t.pnl / 100);
    peak = Math.max(peak, eq);
    dd = Math.max(dd, ((peak - eq) / peak) * 100);
  }
  const total = wins + losses;
  return { trades: total, wins, pnl, eq, dd, pf: losses > 0 ? (wins * tp) / (losses * sl) : wins > 0 ? Infinity : 0, wr: total > 0 ? (wins / total) * 100 : 0 };
}

async function main() {
  const pairs = ["BTC", "ETH", "HYPE", "SOL", "DOGE"];
  const now = Date.now();
  const days60 = 60 * 86_400_000;
  const days90 = 90 * 86_400_000;
  const days20 = 20 * 86_400_000;
  const slMap: Record<string, number> = { BTC: 0.30, ETH: 0.32, HYPE: 0.45, SOL: 0.30, DOGE: 0.30 };
  const tpMap: Record<string, number> = { BTC: 1.20, ETH: 1.28, HYPE: 1.80, SOL: 1.20, DOGE: 1.20 };

  const configs5m = [
    { label: "Current (8,17,9)", f: 8, s: 17, g: 9 },
    { label: "Scalp (3,10,2)", f: 3, s: 10, g: 2 },
    { label: "Snappy (4,10,3)", f: 4, s: 10, g: 3 },
    { label: "Ultra (3,8,3)", f: 3, s: 8, g: 3 },
    { label: "Fast (5,13,4)", f: 5, s: 13, g: 4 },
    { label: "Default (12,26,9)", f: 12, s: 26, g: 9 },
    { label: "Micro (2,5,2)", f: 2, s: 5, g: 2 },
    { label: "Tight (3,7,2)", f: 3, s: 7, g: 2 },
    { label: "Turbo (2,6,2)", f: 2, s: 6, g: 2 },
    { label: "Quick (4,8,3)", f: 4, s: 8, g: 3 },
  ];

  const lookbacks = [3, 5, 10, 15, 20];

  console.log("═══════════════════════════════════════════════════════════════════");
  console.log("  FULL 5m MACD OPTIMIZATION — Cross Anywhere");
  console.log("  4H MACD: fixed (8,17,9) | 5m MACD: all combos tested");
  console.log("  Rule: bullish cross anywhere → LONG | bearish cross anywhere → SHORT");
  console.log("═══════════════════════════════════════════════════════════════════\n");

  // Fetch all data once
  const data: Record<string, { k15m: Kline[]; k4h: Kline[]; k5m: Kline[]; signals: any[] }> = {};
  for (const coin of pairs) {
    console.log(`Fetching ${coin}...`);
    const k15m = await fetchHLCandles(coin, "15m", now - days60, now);
    await sleep(300);
    const k4h = await fetchHLCandles(coin, "4h", now - days90, now);
    await sleep(300);
    const k5m = await fetchHLCandles(coin, "5m", now - days20, now);
    await sleep(300);
    const signals = scanForSignals(k15m, k4h, 5, "macd");
    data[coin] = { k15m, k4h, k5m, signals };
    console.log(`  ${coin}: ${k15m.length}×15m, ${k4h.length}×4h, ${k5m.length}×5m, ${signals.length} signals`);
  }

  // Baseline
  console.log("\n\nBASELINE (no 5m filter):");
  console.log("─".repeat(90));
  console.log(`  ${"Pair".padEnd(5)} | ${"Trades".padEnd(7)} | ${"Win%".padEnd(6)} | ${"PnL%".padEnd(10)} | ${"PF".padEnd(5)} | ${"MaxDD".padEnd(7)} | ${"Final$".padEnd(8)}`);
  console.log("  " + "─".repeat(85));
  for (const coin of pairs) {
    const { k15m, k4h, signals } = data[coin];
    const sl = slMap[coin]; const tp = tpMap[coin];
    const r = runFilter(signals, k15m, [], { macdLine: [], signalLine: [] }, 0, sl, tp);
    // Actually run without filter
    let wins = 0, losses = 0, pnl = 0, eq = 300, peak = 300, dd = 0;
    for (const sig of signals) {
      const idx = k15m.findIndex((k) => k.openTime >= sig.time);
      if (idx < 0 || idx + 1 >= k15m.length) continue;
      const t = simulateTrade(sig.type as "LONG" | "SHORT", k15m[idx + 1].open, k15m, idx + 1, sl, tp);
      if (t.won) wins++; else losses++;
      pnl += t.pnl; eq += eq * (t.pnl / 100); peak = Math.max(peak, eq); dd = Math.max(dd, ((peak - eq) / peak) * 100);
    }
    const total = wins + losses;
    const pf = losses > 0 ? ((wins * tp) / (losses * sl)).toFixed(2) : "∞";
    console.log(`  ${coin.padEnd(5)} | ${String(total).padEnd(7)} | ${((total > 0 ? (wins / total) * 100 : 0).toFixed(1) + "%").padEnd(6)} | ${(pnl >= 0 ? "+" : "") + pnl.toFixed(1) + "%"} | ${pf.padEnd(5)} | ${("-" + dd.toFixed(1) + "%").padEnd(7)} | $${eq.toFixed(0).padStart(6)}`);
  }

  // Full 5m MACD test matrix
  console.log("\n\n═══════════════════════════════════════════════════════════════════");
  console.log("  5m MACD CROSS FILTER — ALL SETTINGS");
  console.log("═══════════════════════════════════════════════════════════════════\n");

  // Collect all results for final ranking
  const allResults: Array<{
    config: string; pair: string; lookback: number;
    trades: number; wr: number; pnl: number; pf: number; dd: number; eq: number;
  }> = [];

  for (const cfg of configs5m) {
    console.log(`\n── 5m MACD ${cfg.label} ──`);
    for (const coin of pairs) {
      const { k15m, k5m, signals } = data[coin];
      const sl = slMap[coin]; const tp = tpMap[coin];
      const closes5m = k5m.map((k) => k.close);
      const macd5m = calcMACD(closes5m, cfg.f, cfg.s, cfg.g);

      const results: string[] = [];
      for (const lb of lookbacks) {
        const r = runFilter(signals, k15m, k5m, macd5m, lb, sl, tp);
        if (r.trades === 0) continue;
        allResults.push({ config: cfg.label, pair: coin, lookback: lb, ...r });
        const pf = r.pf === Infinity ? "∞" : r.pf.toFixed(2);
        results.push(`lb${lb}:${r.trades}t ${r.wr.toFixed(0)}%W ${r.pnl >= 0 ? "+" : ""}${r.pnl.toFixed(0)}% PF${pf}`);
      }
      console.log(`  ${coin.padEnd(5)} | ${results.join(" | ") || "no trades"}`);
    }
  }

  // Final ranking — top 15 across all pairs
  console.log("\n\n═══════════════════════════════════════════════════════════════════");
  console.log("  TOP 15 COMBOS (ranked by PnL, then win rate)");
  console.log("═══════════════════════════════════════════════════════════════════\n");

  allResults.sort((a, b) => b.pnl - a.pnl || b.wr - a.wr);
  console.log(`  ${"#".padStart(3)} | ${"Config".padEnd(20)} | ${"Pair".padEnd(5)} | ${"LB".padEnd(3)} | ${"Trades".padEnd(6)} | ${"Win%".padEnd(6)} | ${"PnL%".padEnd(10)} | ${"PF".padEnd(5)} | ${"MaxDD".padEnd(7)}`);
  console.log("  " + "─".repeat(95));
  for (let i = 0; i < Math.min(15, allResults.length); i++) {
    const r = allResults[i];
    const pf = r.pf === Infinity ? "∞" : r.pf.toFixed(2);
    console.log(`  ${String(i + 1).padStart(3)} | ${r.config.padEnd(20)} | ${r.pair.padEnd(5)} | ${String(r.lookback).padStart(3)} | ${String(r.trades).padStart(6)} | ${(r.wr.toFixed(1) + "%").padEnd(6)} | ${(r.pnl >= 0 ? "+" : "") + r.pnl.toFixed(1) + "%"} | ${pf.padEnd(5)} | ${("-" + r.dd.toFixed(1) + "%").padEnd(7)}`);
  }

  // Aggregated by config (avg across all pairs)
  console.log("\n═══════════════════════════════════════════════════════════════════");
  console.log("  AGGREGATED BY CONFIG (sum PnL across all pairs)");
  console.log("═══════════════════════════════════════════════════════════════════\n");

  const byConfig: Record<string, { totalPnl: number; totalTrades: number; totalWins: number; configs: typeof allResults }> = {};
  for (const r of allResults) {
    const key = r.config;
    if (!byConfig[key]) byConfig[key] = { totalPnl: 0, totalTrades: 0, totalWins: 0, configs: [] };
    byConfig[key].totalPnl += r.pnl;
    byConfig[key].totalTrades += r.trades;
    byConfig[key].totalWins += r.wins;
    byConfig[key].configs.push(r);
  }

  const aggResults = Object.entries(byConfig)
    .map(([config, data]) => ({
      config,
      totalPnl: data.totalPnl,
      totalTrades: data.totalTrades,
      wr: data.totalTrades > 0 ? (data.totalWins / data.totalTrades) * 100 : 0,
    }))
    .sort((a, b) => b.totalPnl - a.totalPnl);

  console.log(`  ${"Rank".padStart(4)} | ${"5m Config".padEnd(20)} | ${"Total Trades".padEnd(12)} | ${"Avg Win%".padEnd(9)} | ${"Total PnL%".padEnd(12)} | ${"Verdict"}`);
  console.log("  " + "─".repeat(90));
  for (let i = 0; i < aggResults.length; i++) {
    const r = aggResults[i];
    const verdict = i === 0 ? "🏆 BEST" : r.totalPnl > 0 ? "✅" : "❌";
    console.log(`  ${String(i + 1).padStart(4)} | ${r.config.padEnd(20)} | ${String(r.totalTrades).padStart(12)} | ${(r.wr.toFixed(1) + "%").padStart(9)} | ${(r.totalPnl >= 0 ? "+" : "") + r.totalPnl.toFixed(0) + "%"} | ${verdict}`);
  }
}

main().catch(console.error);
