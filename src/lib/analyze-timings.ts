/**
 * Analyze signal timings and 5m MACD histogram colors at entry.
 * Shows when the strategy fires and what the 5m histogram looks like at that moment.
 */
import type { Kline } from "./types";
import { scanForSignals } from "./strategy";
import { calculateMACD } from "./strategy";

const HL_API = "https://api.hyperliquid-testnet.xyz/info";

async function fetchHLCandles(
  coin: string,
  interval: string,
  startTime: number,
  endTime: number,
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

async function main() {
  const pairs = ["BTC", "ETH", "HYPE", "SOL", "DOGE"];
  const now = Date.now();
  const days60 = 60 * 86_400_000;
  const days90 = 90 * 86_400_000;
  const days20 = 20 * 86_400_000;

  console.log("═══════════════════════════════════════════════════════════════════");
  console.log("  SIGNAL TIMING & 5m HISTOGRAM ANALYSIS");
  console.log("═══════════════════════════════════════════════════════════════════\n");

  for (const coin of pairs) {
    console.log(`\n  ──── ${coin}USDT ────`);

    const [klines15m, klines4h, klines5m] = await Promise.all([
      fetchHLCandles(coin, "15m", now - days60, now),
      fetchHLCandles(coin, "4h", now - days90, now),
      fetchHLCandles(coin, "5m", now - days20, now),
    ]);

    const signals = scanForSignals(klines15m, klines4h, 4, "macd");
    if (signals.length === 0) {
      console.log("  No signals found.");
      continue;
    }

    // Compute 5m MACD for histogram lookup
    const closes5m = klines5m.map((k) => k.close);
    const macdResult = calculateMACD(closes5m, 8, 17, 9);
    const histogram5m = macdResult.histogram;

    console.log(`  Total signals: ${signals.length}`);
    console.log(`  Date range: ${new Date(klines15m[0].openTime).toISOString().slice(0,10)} → ${new Date(klines15m[klines15m.length-1].openTime).toISOString().slice(0,10)}\n`);

    // Track timings
    const hourCounts: Record<number, { long: number; short: number }> = {};
    const dayOfWeekCounts: Record<string, { long: number; short: number }> = {};
    const histogramAtEntry: { green: number; red: number; neutral: number; noData: number } = { green: 0, red: 0, neutral: 0, noData: 0 };
    const histogramValues: number[] = [];

    for (const sig of signals) {
      const date = new Date(sig.time);
      const hour = date.getUTCHours();
      const utcDate = date.toISOString().slice(0, 10);
      const dayOfWeek = date.toLocaleDateString("en-US", { weekday: "short", timeZone: "UTC" });

      if (!hourCounts[hour]) hourCounts[hour] = { long: 0, short: 0 };
      hourCounts[hour][sig.type === "LONG" ? "long" : "short"]++;

      if (!dayOfWeekCounts[dayOfWeek]) dayOfWeekCounts[dayOfWeek] = { long: 0, short: 0 };
      dayOfWeekCounts[dayOfWeek][sig.type === "LONG" ? "long" : "short"]++;

      // Find 5m MACD histogram at signal time
      // Find the last 5m bar that closed before or at the signal time
      let histVal: number | null = null;
      for (let i = histogram5m.length - 1; i >= 0; i--) {
        const bar5m = klines5m[i];
        if (bar5m && bar5m.openTime <= sig.time) {
          histVal = histogram5m[i];
          break;
        }
      }

      if (histVal !== null && !isNaN(histVal)) {
        histogramValues.push(histVal);
        if (histVal > 0) histogramAtEntry.green++;
        else if (histVal < 0) histogramAtEntry.red++;
        else histogramAtEntry.neutral++;
      } else {
        histogramAtEntry.noData++;
      }

      const h = String(hour).padStart(2, "0");
      const histLabel = histVal !== null && !isNaN(histVal)
        ? (histVal > 0 ? "GREEN" : histVal < 0 ? "RED" : "ZERO")
        : "N/A";
      const histColor = histVal !== null && !isNaN(histVal)
        ? (histVal > 0 ? "🟢" : histVal < 0 ? "🔴" : "⚪")
        : "❓";

      console.log(
        `  ${utcDate} ${h}:00 UTC | ${sig.type.padEnd(5)} @ $${sig.price.toFixed(sig.price > 100 ? 0 : 4).padStart(8)} | 5m hist: ${histColor} ${histVal !== null ? histVal.toFixed(4) : "N/A".padEnd(8)} (${histLabel}) | reason: ${sig.reason}`,
      );
    }

    // Summary for this pair
    console.log(`\n  ── Hourly Distribution (UTC) ──`);
    const sortedHours = Object.entries(hourCounts).sort(([a], [b]) => Number(a) - Number(b));
    for (const [h, counts] of sortedHours) {
      const total = counts.long + counts.short;
      const bar = "█".repeat(Math.min(total * 2, 30));
      console.log(`    ${h.padStart(2)}:00 | L:${String(counts.long).padStart(2)} S:${String(counts.short).padStart(2)} | ${bar}`);
    }

    console.log(`\n  ── Day of Week Distribution ──`);
    const dayOrder = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
    for (const day of dayOrder) {
      const counts = dayOfWeekCounts[day];
      if (!counts) continue;
      const total = counts.long + counts.short;
      const bar = "█".repeat(Math.min(total * 2, 30));
      console.log(`    ${day} | L:${String(counts.long).padStart(2)} S:${String(counts.short).padStart(2)} | ${bar}`);
    }

    console.log(`\n  ── 5m Histogram Color at Entry ──`);
    console.log(`    🟢 GREEN (positive): ${histogramAtEntry.green} signals`);
    console.log(`    🔴 RED   (negative): ${histogramAtEntry.red} signals`);
    console.log(`    ⚪ ZERO  (neutral):  ${histogramAtEntry.neutral} signals`);
    console.log(`    ❓ N/A   (no data):  ${histogramAtEntry.noData} signals`);
    if (histogramValues.length > 0) {
      const avg = histogramValues.reduce((a, b) => a + b, 0) / histogramValues.length;
      const min = Math.min(...histogramValues);
      const max = Math.max(...histogramValues);
      console.log(`    Avg histogram: ${avg.toFixed(4)} | Min: ${min.toFixed(4)} | Max: ${max.toFixed(4)}`);
    }

    // Win rate by histogram color
    console.log(`\n  ── Win Rate by Histogram Color ──`);
    for (const [color, label] of [["green", "🟢 GREEN"], ["red", "🔴 RED"], ["neutral", "⚪ ZERO"]] as const) {
      const sigsOfColor = signals.filter((sig) => {
        for (let i = histogram5m.length - 1; i >= 0; i--) {
          const bar5m = klines5m[i];
          if (bar5m && bar5m.openTime <= sig.time) {
            const h = histogram5m[i];
            if (color === "green") return !isNaN(h) && h > 0;
            if (color === "red") return !isNaN(h) && h < 0;
            return !isNaN(h) && h === 0;
          }
        }
        return false;
      });
      if (sigsOfColor.length === 0) continue;

      // Simulate each trade
      let wins = 0;
      let losses = 0;
      for (const sig of sigsOfColor) {
        const sigIdx = klines15m.findIndex((k) => k.openTime >= sig.time);
        if (sigIdx === -1 || sigIdx + 1 >= klines15m.length) continue;
        const entry = klines15m[sigIdx + 1].open;
        let hitTP = false;
        let hitSL = false;
        for (let j = sigIdx + 1; j < klines15m.length; j++) {
          const bar = klines15m[j];
          const slPct = sig.type === "LONG" ? entry * 0.997 : entry * 1.003;
          const tpPct = sig.type === "LONG" ? entry * 1.012 : entry * 0.988;
          if (sig.type === "LONG") {
            if (bar.low <= slPct) { hitSL = true; break; }
            if (bar.high >= tpPct) { hitTP = true; break; }
          } else {
            if (bar.high >= slPct) { hitSL = true; break; }
            if (bar.low <= tpPct) { hitTP = true; break; }
          }
        }
        if (hitTP) wins++;
        else losses++;
      }
      const wr = sigsOfColor.length > 0 ? ((wins / sigsOfColor.length) * 100).toFixed(1) : "0.0";
      console.log(`    ${label}: ${sigsOfColor.length} trades → ${wins}W/${losses}L (${wr}%)`);
    }
  }
}

main().catch(console.error);
