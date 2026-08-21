/**
 * Manual check: how many signals fired in the last 19h 40m?
 * Uses the exact same scanForSignals + pair config as the live bot.
 * Run: bun scripts/signal-count-check.ts
 */
import { scanForSignals } from "../src/lib/strategy";
import { getPairConfig } from "../src/lib/pair-config";
import type { Kline } from "../src/lib/types";

const WINDOW_MS = (19 * 60 + 40) * 60_000; // 19h 40m = 70,800,000 ms
const PAIRS = ["BTC", "ETH", "HYPE"];
const API = "https://api.hyperliquid-testnet.xyz/info";

async function fetchCandles(coin: string, interval: string, totalBars: number): Promise<Kline[]> {
  const now = Date.now();
  const ms = interval === "15m" ? 15 * 60_000 : 4 * 3_600_000;
  const res = await fetch(API, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      type: "candleSnapshot",
      req: { coin, interval, startTime: now - totalBars * ms, endTime: now },
    }),
  });
  if (!res.ok) throw new Error(`HL candles ${coin} ${interval}: ${res.status}`);
  const data = (await res.json()) as any[];
  return data.map((r) => ({
    openTime: r.t,
    open: parseFloat(r.o),
    high: parseFloat(r.h),
    low: parseFloat(r.l),
    close: parseFloat(r.c),
    volume: parseFloat(r.v),
    closeTime: r.T,
    quoteVolume: 0,
    trades: r.n,
    isClosed: true,
  }));
}

async function main() {
  const windowStart = Date.now() - WINDOW_MS;
  console.log(`\n=== Signal count for the last 19h 40m ===`);
  console.log(`Window: ${new Date(windowStart).toISOString()} → ${new Date().toISOString()} UTC\n`);

  let grandTotal = 0;

  for (const pair of PAIRS) {
    try {
      const [k15, k4h] = await Promise.all([
        fetchCandles(pair, "15m", 400),
        fetchCandles(pair, "4h", 200),
      ]);
      const cfg = getPairConfig(pair);
      // Same call as src/convex/bot.ts botScan
      const signals = scanForSignals(k15, k4h, 5, "macd", cfg.ema15m);
      const inWindow = signals.filter((s) => s.time >= windowStart);

      console.log(`── ${pair} (EMA${cfg.ema15m}/15m, MACD 4H filter) ──`);
      if (inWindow.length === 0) {
        console.log(`   0 signals in window`);
      } else {
        for (const s of inWindow) {
          console.log(
            `   ${s.type.padEnd(5)} @ ${new Date(s.time).toISOString()}  price=$${s.price?.toFixed?.(2) ?? s.price}`,
          );
        }
      }
      console.log(`   Total: ${inWindow.length}\n`);
      grandTotal += inWindow.length;
    } catch (err: any) {
      console.log(`── ${pair} ── ERROR: ${err.message}\n`);
    }
  }

  console.log(`=== GRAND TOTAL across BTC/ETH/HYPE: ${grandTotal} signals in 19h 40m ===`);
}

main();
