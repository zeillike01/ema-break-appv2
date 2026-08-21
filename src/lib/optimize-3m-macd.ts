/**
 * 3m MACD optimization — same configs, 3-minute candles.
 * 4H MACD stays (8,17,9). Only the confirmation TF changes from 5m to 3m.
 */
import type { Kline } from "./types";
import { scanForSignals } from "./strategy";

const HL_API = "https://api.hyperliquid-testnet.xyz/info";
async function sleep(ms: number) { return new Promise((r) => setTimeout(r, ms)); }

async function fetchHL(coin: string, interval: string, startTime: number, endTime: number): Promise<Kline[]> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch(HL_API, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "candleSnapshot", req: { coin, interval, startTime, endTime } }),
    });
    if (res.status === 429) { await sleep(5000); continue; }
    if (!res.ok) throw new Error(`HL: ${res.status}`);
    const data = (await res.json()) as any[];
    return data.map((r: any) => ({
      openTime: r.t, open: parseFloat(r.o), high: parseFloat(r.h), low: parseFloat(r.l),
      close: parseFloat(r.c), volume: parseFloat(r.v), closeTime: r.T, quoteVolume: 0, trades: r.n, isClosed: true,
    }));
  }
  throw new Error("HL: retries exhausted");
}

function calcEMA(v: number[], p: number) {
  const ema: number[] = []; const k = 2 / (p + 1);
  for (let i = 0; i < v.length; i++) ema[i] = i === 0 ? v[i] : v[i] * k + ema[i - 1] * (1 - k);
  return ema;
}

function calcMACD(closes: number[], f: number, s: number, g: number) {
  const emaF = calcEMA(closes, f); const emaS = calcEMA(closes, s);
  const macd = emaF.map((v, i) => v - emaS[i]); const sig = calcEMA(macd, g);
  return { macdLine: macd, signalLine: sig, histogram: macd.map((m, i) => m - sig[i]) };
}

function findCross(klines: Kline[], macd: number[], sig: number[], time: number, lb: number) {
  let idx = -1;
  for (let i = klines.length - 1; i >= 0; i--) { if (klines[i].openTime <= time) { idx = i; break; } }
  if (idx < 1) return null;
  for (let i = idx; i >= Math.max(1, idx - lb); i--) {
    const pd = macd[i - 1] - sig[i - 1]; const cd = macd[i] - sig[i];
    if (pd <= 0 && cd > 0) return { type: "bullish" as const, barsAgo: idx - i };
    if (pd >= 0 && cd < 0) return { type: "bearish" as const, barsAgo: idx - i };
  }
  return { type: "none" as const, barsAgo: -1 };
}

function simulate(sigType: "LONG" | "SHORT", entry: number, klines: Kline[], start: number, sl: number, tp: number) {
  for (let j = start; j < klines.length; j++) {
    const bar = klines[j];
    const s = sigType === "LONG" ? entry * (1 - sl / 100) : entry * (1 + sl / 100);
    const t = sigType === "LONG" ? entry * (1 + tp / 100) : entry * (1 - tp / 100);
    if (sigType === "LONG") { if (bar.low <= s) return { won: false, pnl: -sl * 50 }; if (bar.high >= t) return { won: true, pnl: tp * 50 }; }
    else { if (bar.high >= s) return { won: false, pnl: -sl * 50 }; if (bar.low <= t) return { won: true, pnl: tp * 50 }; }
  }
  const last = klines[klines.length - 1];
  const raw = sigType === "LONG" ? ((last.close - entry) / entry) * 100 : ((entry - last.close) / entry) * 100;
  return { won: raw > 0, pnl: raw * 50 };
}

async function main() {
  const pairs = ["BTC", "ETH", "HYPE", "SOL", "DOGE"];
  const now = Date.now();
  const slM: Record<string, number> = { BTC: 0.30, ETH: 0.32, HYPE: 0.45, SOL: 0.30, DOGE: 0.30 };
  const tpM: Record<string, number> = { BTC: 1.20, ETH: 1.28, HYPE: 1.80, SOL: 1.20, DOGE: 1.20 };

  const configs = [
    { label: "Current (8,17,9)", f: 8, s: 17, g: 9 },
    { label: "Scalp (3,10,2)", f: 3, s: 10, g: 2 },
    { label: "Snappy (4,10,3)", f: 4, s: 10, g: 3 },
    { label: "Ultra (3,8,3)", f: 3, s: 8, g: 3 },
    { label: "Fast (5,13,4)", f: 5, s: 13, g: 4 },
    { label: "Micro (2,5,2)", f: 2, s: 5, g: 2 },
    { label: "Tight (3,7,2)", f: 3, s: 7, g: 2 },
    { label: "Turbo (2,6,2)", f: 2, s: 6, g: 2 },
    { label: "Quick (4,8,3)", f: 4, s: 8, g: 3 },
  ];

  console.log("═══════════════════════════════════════════════════════════════════");
  console.log("  3m MACD OPTIMIZATION — Cross Anywhere | 4H stays (8,17,9)");
  console.log("═══════════════════════════════════════════════════════════════════\n");

  // Fetch data
  const data: Record<string, { k15m: Kline[]; k3m: Kline[]; signals: any[] }> = {};
  for (const coin of pairs) {
    console.log(`Fetching ${coin}...`);
    const k15m = await fetchHL(coin, "15m", now - 60 * 86_400_000, now); await sleep(300);
    const k4h = await fetchHL(coin, "4h", now - 90 * 86_400_000, now); await sleep(300);
    const k3m = await fetchHL(coin, "3m", now - 20 * 86_400_000, now); await sleep(300);
    const signals = scanForSignals(k15m, k4h, 5, "macd");
    data[coin] = { k15m, k3m, signals };
    console.log(`  ${coin}: ${k15m.length}×15m, ${k3m.length}×3m, ${signals.length} signals`);
  }

  // Baseline
  console.log("\nBASELINE (no 3m filter):");
  console.log("─".repeat(90));
  for (const coin of pairs) {
    const { k15m, signals } = data[coin];
    const sl = slM[coin]; const tp = tpM[coin];
    let w = 0, l = 0, pnl = 0, eq = 300, peak = 300, dd = 0;
    for (const sig of signals) {
      const idx = k15m.findIndex((k) => k.openTime >= sig.time);
      if (idx < 0 || idx + 1 >= k15m.length) continue;
      const t = simulate(sig.type as "LONG" | "SHORT", k15m[idx + 1].open, k15m, idx + 1, sl, tp);
      if (t.won) w++; else l++; pnl += t.pnl; eq += eq * (t.pnl / 100); peak = Math.max(peak, eq); dd = Math.max(dd, ((peak - eq) / peak) * 100);
    }
    const total = w + l;
    const pf = l > 0 ? ((w * tp) / (l * sl)).toFixed(2) : "∞";
    console.log(`  ${coin.padEnd(5)} | ${total} trades | ${((total > 0 ? (w / total) * 100 : 0).toFixed(1) + "%").padEnd(6)} | ${pnl >= 0 ? "+" : ""}${pnl.toFixed(1)}% | PF ${pf} | -${dd.toFixed(1)}% | $${eq.toFixed(0)}`);
  }

  // 3m MACD test
  console.log("\n\n3m MACD CROSS FILTER RESULTS:");
  console.log("═".repeat(100));

  for (const cfg of configs) {
    console.log(`\n── 3m MACD ${cfg.label} ──`);
    for (const coin of pairs) {
      const { k15m, k3m, signals } = data[coin];
      const sl = slM[coin]; const tp = tpM[coin];
      const closes = k3m.map((k) => k.close);
      const macd = calcMACD(closes, cfg.f, cfg.s, cfg.g);
      const results: string[] = [];
      for (const lb of [3, 5, 10, 20]) {
        let w = 0, l = 0, pnl = 0, eq = 300, peak = 300, dd = 0, tc = 0;
        for (const sig of signals) {
          if (sig.time < k3m[0]?.openTime) continue;
          const cross = findCross(k3m, macd.macdLine, macd.signalLine, sig.time, lb);
          if (!cross || cross.type === "none") continue;
          if (!((sig.type === "LONG" && cross.type === "bullish") || (sig.type === "SHORT" && cross.type === "bearish"))) continue;
          const idx = k15m.findIndex((k) => k.openTime >= sig.time);
          if (idx < 0 || idx + 1 >= k15m.length) continue;
          const t = simulate(sig.type as "LONG" | "SHORT", k15m[idx + 1].open, k15m, idx + 1, sl, tp);
          tc++; if (t.won) w++; else l++; pnl += t.pnl; eq += eq * (t.pnl / 100); peak = Math.max(peak, eq); dd = Math.max(dd, ((peak - eq) / peak) * 100);
        }
        if (tc === 0) continue;
        const pf = l > 0 ? ((w * tp) / (l * sl)).toFixed(2) : "∞";
        results.push(`lb${lb}:${tc}t ${((w / tc) * 100).toFixed(0)}%W ${pnl >= 0 ? "+" : ""}${pnl.toFixed(0)}% PF${pf}`);
      }
      console.log(`  ${coin.padEnd(5)} | ${results.join(" | ") || "no trades"}`);
    }
  }
}

main().catch(console.error);
