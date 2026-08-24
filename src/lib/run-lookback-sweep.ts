/**
 * PIVOT LOOKBACK SWEEP — does a wider left-side pivot change anything?
 *
 * Runs the single-account backtest ($150 pool, 8 pairs, one position at a
 * time) at left-pivot lookbacks 5 (current) / 7 / 10 / 15. Same config as
 * live: Reversal | EMA 41 | 4H MACD | 3m EMA 31 | ratchet 3R → 1.5R → 20R.
 *
 * Fetches missing 3m data from MEXC (1m aggregated) before sweeping.
 *
 * Usage: bun run src/lib/run-lookback-sweep.ts
 */

import { runSingleAccount } from "./run-single-account-backtest";
import * as fs from "fs";
import * as path from "path";

type Kline = {
  openTime: number; open: number; high: number; low: number; close: number;
  volume: number; closeTime: number; quoteVolume: number; trades: number; isClosed: boolean;
};

const PAIRS = ["SOL", "ADA", "PEPE", "AVAX", "NEAR", "INJ", "FARTCOIN", "ARB"];
const LOOKBACKS = [5, 7, 10, 15];
const MEXC_BASE = "https://contract.mexc.com";
const CACHE_TAG = new Date().toISOString().slice(0, 10);

function loadCache(coin: string, tf: string): Kline[] | null {
  const p = path.join("/tmp", `revsweep-${coin}-${tf}-${CACHE_TAG}.json`);
  if (fs.existsSync(p)) {
    try { return JSON.parse(fs.readFileSync(p, "utf-8")) as Kline[]; } catch { return null; }
  }
  const sp = path.join("/tmp", `screen-${CACHE_TAG}-${coin}-${tf === "4h" ? "4h" : "15m"}.json`);
  if (fs.existsSync(sp)) {
    try { return JSON.parse(fs.readFileSync(sp, "utf-8")) as Kline[]; } catch { return null; }
  }
  return null;
}

async function fetchMexc1m(coin: string, bars: number): Promise<Kline[]> {
  const symbol = `${coin}_USDT`;
  const end = Date.now();
  const start = end - bars * 60_000;
  const url = `${MEXC_BASE}/api/v1/contract/kline/${symbol}?interval=Min1&start=${start}&end=${end}`;
  const res = await fetch(url);
  const json = (await res.json()) as any;
  if (!json.data?.klines) throw new Error(`No 1m data for ${coin}`);
  return json.data.klines.map((k: any) => ({
    openTime: k.openTime, open: +k.open, high: +k.high, low: +k.low, close: +k.close,
    volume: +k.volume, closeTime: k.closeTime, quoteVolume: +k.quoteVolume,
    trades: +k.trades, isClosed: k.isClosed,
  }));
}

function aggregate1mTo3m(klines: Kline[]): Kline[] {
  const result: Kline[] = [];
  for (let i = 0; i < klines.length; i += 3) {
    const batch = klines.slice(i, i + 3);
    if (batch.length < 3) break;
    result.push({
      openTime: batch[0].openTime,
      open: batch[0].open, high: Math.max(...batch.map((k) => k.high)),
      low: Math.min(...batch.map((k) => k.low)), close: batch[batch.length - 1].close,
      volume: batch.reduce((s, k) => s + k.volume, 0),
      closeTime: batch[batch.length - 1].closeTime,
      quoteVolume: batch.reduce((s, k) => s + k.quoteVolume, 0),
      trades: batch.reduce((s, k) => s + k.trades, 0), isClosed: true,
    });
  }
  return result;
}

async function ensureData() {
  console.log("  Checking cached data for all 8 pairs...");
  for (const coin of PAIRS) {
    const k15 = loadCache(coin, "15m");
    const k4h = loadCache(coin, "4h");
    const k3m = loadCache(coin, "3m");
    if (k15 && k4h && k3m) {
      console.log(`    ${coin.padEnd(10)} cached ✓`);
      continue;
    }
    if (!k3m) {
      process.stdout.write(`    ${coin.padEnd(10)} fetching 3m (1m agg)... `);
      const raw1m = await fetchMexc1m(coin, 14_400); // 10 days of 1m
      const k3mNew = aggregate1mTo3m(raw1m);
      fs.writeFileSync(path.join("/tmp", `revsweep-${coin}-3m-${CACHE_TAG}.json`), JSON.stringify(k3mNew));
      console.log(`${k3mNew.length} bars ✓`);
    }
    if (!k15 || !k4h) {
      console.log(`    ${coin.padEnd(10)} ⚠️  missing 15m/4h cache — will be skipped in backtest`);
    }
  }
}

async function main() {
  console.log("═══════════════════════════════════════════════════════════════════");
  console.log("  PIVOT LOOKBACK SWEEP — left-side pivots 5 / 7 / 10 / 15");
  console.log("  Single account · $150 · 8 pairs · 30d · friction-inclusive");
  console.log("═══════════════════════════════════════════════════════════════════\n");

  await ensureData();

  const results = [];
  for (const lb of LOOKBACKS) {
    console.log(`\n▶ Running LB${lb}...`);
    const r = runSingleAccount(lb, true);
    results.push(r);
  }

  console.log("\n═══════════════════════════════════════════════════════════════════");
  console.log("  LOOKBACK COMPARISON — 30 days, $150 single account");
  console.log("═══════════════════════════════════════════════════════════════════");
  console.log(
    `  ${"LB".padEnd(4)} ${"Trades".padStart(7)} ${"WR%".padStart(7)} ${"PF".padStart(6)} ${"AvgR".padStart(8)} ${"Final".padStart(9)} ${"Return".padStart(8)} ${"MaxDD".padStart(7)} ${"SigProc".padStart(8)} ${"Skipped".padStart(8)}`
  );
  for (const r of results) {
    console.log(
      `  ${String(r.lb).padEnd(4)} ${String(r.trades).padStart(7)} ${r.winRate.toFixed(1).padStart(7)} ${(r.pf === Infinity ? "∞" : r.pf.toFixed(2)).padStart(6)} ${(r.avgR >= 0 ? "+" : "") + r.avgR.toFixed(2)}R`.padEnd(52) +
      ` $${r.finalBalance.toFixed(0).padStart(6)} ${(r.returnPct >= 0 ? "+" : "") + r.returnPct.toFixed(1)}%`.padStart(10) +
      ` -${r.maxDrawdown.toFixed(1)}%`.padStart(8) +
      ` ${String(r.signalsProcessed).padStart(8)} ${String(r.signalsSkipped).padStart(8)}`
    );
  }

  const base = results[0];
  console.log("\n  vs current LB5:");
  for (const r of results.slice(1)) {
    console.log(
      `    LB${r.lb}: ${r.returnPct - base.returnPct >= 0 ? "+" : ""}${(r.returnPct - base.returnPct).toFixed(1)}% return · ${r.trades - base.trades >= 0 ? "+" : ""}${r.trades - base.trades} trades · ${r.winRate - base.winRate >= 0 ? "+" : ""}${(r.winRate - base.winRate).toFixed(1)}% WR`
    );
  }
  console.log("═══════════════════════════════════════════════════════════════════");
}

main();
