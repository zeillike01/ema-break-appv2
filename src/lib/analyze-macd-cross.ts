/**
 * Analyze 5m MACD cross approach — does MACD line crossing signal line
 * at entry time predict better outcomes than histogram color?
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

/** Calculate MACD returning all components */
function calcMACD(closes: number[], fast = 12, slow = 26, signal = 9) {
  const emaFast: number[] = [];
  const emaSlow: number[] = [];
  const macdLine: number[] = [];
  const signalLine: number[] = [];
  const histogram: number[] = [];

  const kF = 2 / (fast + 1);
  const kS = 2 / (slow + 1);
  const kSig = 2 / (signal + 1);

  for (let i = 0; i < closes.length; i++) {
    emaFast[i] = i === 0 ? closes[i] : closes[i] * kF + emaFast[i - 1] * (1 - kF);
    emaSlow[i] = i === 0 ? closes[i] : closes[i] * kS + emaSlow[i - 1] * (1 - kS);
    macdLine[i] = emaFast[i] - emaSlow[i];
    signalLine[i] = i === 0 ? macdLine[i] : macdLine[i] * kSig + signalLine[i - 1] * (1 - kSig);
    histogram[i] = macdLine[i] - signalLine[i];
  }

  return { macdLine, signalLine, histogram };
}

/** Check if there was a MACD cross within N bars of signal time */
function findCross(klines: Kline[], macd: number[], signal: number[], signalTime: number, lookback: number): { type: "bullish" | "bearish" | "none"; barsAgo: number } | null {
  // Find the bar index at signal time
  let signalIdx = -1;
  for (let i = klines.length - 1; i >= 0; i--) {
    if (klines[i].openTime <= signalTime) { signalIdx = i; break; }
  }
  if (signalIdx < 1) return null;

  // Check for cross in the last N bars before and including signal bar
  const start = Math.max(1, signalIdx - lookback);
  for (let i = signalIdx; i >= start; i--) {
    const prevDiff = macd[i - 1] - signal[i - 1];
    const currDiff = macd[i] - signal[i];
    if (prevDiff <= 0 && currDiff > 0) {
      return { type: "bullish", barsAgo: signalIdx - i };
    }
    if (prevDiff >= 0 && currDiff < 0) {
      return { type: "bearish", barsAgo: signalIdx - i };
    }
  }
  return { type: "none", barsAgo: -1 };
}

/** Simulate a trade and return result */
function simulateTrade(sigType: "LONG" | "SHORT", entryPrice: number, klines: Kline[], startIdx: number, slPct: number, tpPct: number) {
  for (let j = startIdx; j < klines.length; j++) {
    const bar = klines[j];
    const sl = sigType === "LONG" ? entryPrice * (1 - slPct / 100) : entryPrice * (1 + slPct / 100);
    const tp = sigType === "LONG" ? entryPrice * (1 + tpPct / 100) : entryPrice * (1 - tpPct / 100);
    if (sigType === "LONG") {
      if (bar.low <= sl) return { won: false, reason: "SL" };
      if (bar.high >= tp) return { won: true, reason: "TP" };
    } else {
      if (bar.high >= sl) return { won: false, reason: "SL" };
      if (bar.low <= tp) return { won: true, reason: "TP" };
    }
  }
  return { won: false, reason: "timeout" };
}

async function main() {
  const pairs = ["BTC", "ETH", "HYPE", "SOL", "DOGE"];
  const now = Date.now();
  const days60 = 60 * 86_400_000;
  const days90 = 90 * 86_400_000;
  const days20 = 20 * 86_400_000;

  console.log("═══════════════════════════════════════════════════════════════════");
  console.log("  5m MACD CROSS ANALYSIS — Should we use cross instead of histogram?");
  console.log("═══════════════════════════════════════════════════════════════════\n");

  for (const coin of pairs) {
    const [klines15m, klines4h, klines5m] = await Promise.all([
      fetchHLCandles(coin, "15m", now - days60, now),
      fetchHLCandles(coin, "4h", now - days90, now),
      fetchHLCandles(coin, "5m", now - days20, now),
    ]);

    const signals = scanForSignals(klines15m, klines4h, 4, "macd");
    const closes5m = klines5m.map((k) => k.close);
    const macd5m = calcMACD(closes5m, 8, 17, 9);

    // SL/TP from pair config (manual for now)
    const slMap: Record<string, number> = { BTC: 0.30, ETH: 0.32, HYPE: 0.45, SOL: 0.30, DOGE: 0.30 };
    const tpMap: Record<string, number> = { BTC: 1.20, ETH: 1.28, HYPE: 1.80, SOL: 1.20, DOGE: 1.20 };
    const sl = slMap[coin] ?? 0.30;
    const tp = tpMap[coin] ?? 1.20;

    console.log(`\n─── ${coin}USDT (SL=${sl}% TP=${tp}%) ───`);
    console.log(`  Signals: ${signals.length} | 5m bars: ${klines5m.length}`);

    if (signals.length === 0 || klines5m.length < 30) {
      console.log("  Insufficient data.\n");
      continue;
    }

    // Analyze each signal
    type SignalAnalysis = {
      time: string;
      type: string;
      price: number;
      histAtEntry: number;
      crossWithin5: ReturnType<typeof findCross>;
      crossWithin10: ReturnType<typeof findCross>;
      crossWithin20: ReturnType<typeof findCross>;
      tradeResult: { won: boolean; reason: string };
    };

    const analyses: SignalAnalysis[] = [];

    for (const sig of signals) {
      // Skip signals before 5m data starts
      if (sig.time < klines5m[0].openTime) continue;

      const date = new Date(sig.time);
      const timeStr = date.toISOString().slice(0, 16).replace("T", " ");

      // Find histogram at entry
      let histVal = NaN;
      let histIdx = -1;
      for (let i = klines5m.length - 1; i >= 0; i--) {
        if (klines5m[i].openTime <= sig.time) {
          histVal = macd5m.histogram[i];
          histIdx = i;
          break;
        }
      }

      // Find MACD crosses at different lookbacks
      const cross5 = findCross(klines5m, macd5m.macdLine, macd5m.signalLine, sig.time, 5);
      const cross10 = findCross(klines5m, macd5m.macdLine, macd5m.signalLine, sig.time, 10);
      const cross20 = findCross(klines5m, macd5m.macdLine, macd5m.signalLine, sig.time, 20);

      // Simulate trade
      const sigIdx = klines15m.findIndex((k) => k.openTime >= sig.time);
      const trade = sigIdx >= 0 && sigIdx + 1 < klines15m.length
        ? simulateTrade(sig.type as "LONG" | "SHORT", klines15m[sigIdx + 1].open, klines15m, sigIdx + 1, sl, tp)
        : { won: false, reason: "no-data" };

      analyses.push({
        time: timeStr,
        type: sig.type,
        price: sig.price,
        histAtEntry: histVal,
        crossWithin5: cross5,
        crossWithin10: cross10,
        crossWithin20: cross20,
        tradeResult: trade,
      });
    }

    console.log(`  Analyzable signals (with 5m data): ${analyses.length}\n`);

    // ── Histogram Analysis ──
    console.log(`  ── Histogram at Entry ──`);
    const greenTrades = analyses.filter((a) => !isNaN(a.histAtEntry) && a.histAtEntry > 0);
    const redTrades = analyses.filter((a) => !isNaN(a.histAtEntry) && a.histAtEntry < 0);
    const nearZero = analyses.filter((a) => !isNaN(a.histAtEntry) && Math.abs(a.histAtEntry) < 0.5);

    for (const [label, group] of [["GREEN hist (>0)", greenTrades], ["RED hist (<0)", redTrades], ["NEAR ZERO (|h|<0.5)", nearZero]] as const) {
      if (group.length === 0) continue;
      const wins = group.filter((a) => a.tradeResult.won).length;
      const wr = ((wins / group.length) * 100).toFixed(1);
      console.log(`    ${label.padEnd(22)} ${group.length} trades → ${wins}W/${group.length - wins}L (${wr}%)`);
    }

    // ── MACD Cross Analysis ──
    for (const [lookback, crossKey] of [[5, "crossWithin5"], [10, "crossWithin10"], [20, "crossWithin20"]] as const) {
      console.log(`\n  ── MACD Cross within ${lookback} bars of entry ──`);

      const bullishCross = analyses.filter((a) => a[crossKey]?.type === "bullish");
      const bearishCross = analyses.filter((a) => a[crossKey]?.type === "bearish");
      const noCross = analyses.filter((a) => a[crossKey]?.type === "none");
      const anyCross = analyses.filter((a) => a[crossKey]?.type !== "none");

      // Match: bullish cross + LONG signal, or bearish cross + SHORT signal
      const matchingCross = analyses.filter((a) => {
        const c = a[crossKey];
        if (!c || c.type === "none") return false;
        return (a.type === "LONG" && c.type === "bullish") || (a.type === "SHORT" && c.type === "bearish");
      });
      const opposingCross = analyses.filter((a) => {
        const c = a[crossKey];
        if (!c || c.type === "none") return false;
        return (a.type === "LONG" && c.type === "bearish") || (a.type === "SHORT" && c.type === "bullish");
      });

      for (const [label, group] of [
        ["Bullish cross", bullishCross],
        ["Bearish cross", bearishCross],
        ["No cross", noCross],
        ["Any cross (bull+bear)", anyCross],
        ["MATCHING cross (bull+LONG or bear+SHORT)", matchingCross],
        ["OPPOSING cross", opposingCross],
      ] as const) {
        if (group.length === 0) continue;
        const wins = group.filter((a) => a.tradeResult.won).length;
        const wr = ((wins / group.length) * 100).toFixed(1);
        console.log(`    ${label.padEnd(42)} ${group.length} trades → ${wins}W/${group.length - wins}L (${wr}%)`);
      }
    }

    // ── Combined: Cross + Histogram ──
    console.log(`\n  ── Combined Filters ──`);
    const filterTests = [
      { name: "GREEN hist + any cross", fn: (a: SignalAnalysis) => a.histAtEntry > 0 && a.crossWithin5?.type !== "none" },
      { name: "GREEN hist + matching cross", fn: (a: SignalAnalysis) => a.histAtEntry > 0 && ((a.type === "LONG" && a.crossWithin5?.type === "bullish") || (a.type === "SHORT" && a.crossWithin5?.type === "bearish")) },
      { name: "Any cross (5 bar lookback)", fn: (a: SignalAnalysis) => a.crossWithin5?.type !== "none" },
      { name: "Matching cross (5 bar)", fn: (a: SignalAnalysis) => (a.type === "LONG" && a.crossWithin5?.type === "bullish") || (a.type === "SHORT" && a.crossWithin5?.type === "bearish") },
      { name: "Matching cross (10 bar)", fn: (a: SignalAnalysis) => (a.type === "LONG" && a.crossWithin10?.type === "bullish") || (a.type === "SHORT" && a.crossWithin10?.type === "bearish") },
      { name: "Matching cross (20 bar)", fn: (a: SignalAnalysis) => (a.type === "LONG" && a.crossWithin20?.type === "bullish") || (a.type === "SHORT" && a.crossWithin20?.type === "bearish") },
      { name: "NO opposing cross (10 bar)", fn: (a: SignalAnalysis) => !((a.type === "LONG" && a.crossWithin10?.type === "bearish") || (a.type === "SHORT" && a.crossWithin10?.type === "bullish")) },
    ];

    for (const { name, fn } of filterTests) {
      const filtered = analyses.filter(fn);
      if (filtered.length === 0) { console.log(`    ${name.padEnd(42)} 0 trades`); continue; }
      const wins = filtered.filter((a) => a.tradeResult.won).length;
      const wr = ((wins / filtered.length) * 100).toFixed(1);
      console.log(`    ${name.padEnd(42)} ${filtered.length} trades → ${wins}W/${filtered.length - wins}L (${wr}%)`);
    }

    // ── Avg bars between cross and entry ──
    console.log(`\n  ── Timing: How recent was the cross at entry? ──`);
    for (const crossKey of ["crossWithin5", "crossWithin10", "crossWithin20"] as const) {
      const withCross = analyses.filter((a) => a[crossKey] && a[crossKey]!.type !== "none");
      if (withCross.length === 0) continue;
      const avgBars = withCross.reduce((s, a) => s + a[crossKey]!.barsAgo, 0) / withCross.length;
      console.log(`    ${crossKey.padEnd(18)} avg ${avgBars.toFixed(1)} bars ago (${(avgBars * 5).toFixed(0)} min)`);
    }

    // Print all signals with cross info for manual inspection
    console.log(`\n  ── Signal Details ──`);
    for (const a of analyses) {
      const h = isNaN(a.histAtEntry) ? "N/A" : a.histAtEntry > 0 ? "🟢" : a.histAtEntry < 0 ? "🔴" : "⚪";
      const c5 = a.crossWithin5?.type === "bullish" ? "↗BULL" : a.crossWithin5?.type === "bearish" ? "↘BEAR" : "—";
      const c10 = a.crossWithin10?.type === "bullish" ? "↗BULL" : a.crossWithin10?.type === "bearish" ? "↘BEAR" : "—";
      const result = a.tradeResult.won ? "✅WIN" : "❌LOSS";
      const match = (a.type === "LONG" && (a.crossWithin5?.type === "bullish" || a.crossWithin5?.type === "none"))
        || (a.type === "SHORT" && (a.crossWithin5?.type === "bearish" || a.crossWithin5?.type === "none"))
        ? "  " : " ⚠️";
      console.log(`    ${a.time} ${a.type.padEnd(5)} $${a.price.toFixed(a.price > 100 ? 0 : 4).padStart(8)} | h:${h} c5:${c5} c10:${c10} | ${result}${match}`);
    }
  }
}

main().catch(console.error);
