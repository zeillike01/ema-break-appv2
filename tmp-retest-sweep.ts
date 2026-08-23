/**
 * Retest vs chase — 90d friction sweep under honest (confirmLag) timing.
 *   A) honest-market : enter at next bar open after confirmability (current live behavior)
 *   B) retest-16     : rest limit at HL/LH, expire after 4h
 *   C) retest-32     : same, 8h window
 */
import { runBacktest } from "./src/lib/backtest";
import { getPairConfig } from "./src/lib/pair-config";
import type { Kline } from "./src/lib/types";
import * as fs from "fs";

const COINS = ["SOL", "NEAR", "INJ", "ENA", "DOT", "PUMPFUN", "FARTCOIN", "AAVE", "ARB", "HYPE"];
const DAYS = 90;
function load(coin: string) {
  const rd = (f: string) => JSON.parse(fs.readFileSync(f, "utf8")) as Kline[];
  return { k15: rd(`/tmp/mexc-${coin}_USDT-Min15-18060.json`), k4h: rd(`/tmp/mexc-${coin}_USDT-Hour4-1160.json`) };
}
function loadAny(coin: string) {
  try { return load(coin); } catch {
    const rd = (f: string) => JSON.parse(fs.readFileSync(f, "utf8")) as Kline[];
    return { k15: rd(`/tmp/cand-${coin}-Min15.json`), k4h: rd(`/tmp/cand-${coin}-Hour4.json`) };
  }
}

interface Row { coin: string; trades: number; wr: number; pf: number; finalEq: number; dd: number }
const MODES = ["market", "retest-16", "retest-32"] as const;
type Mode = typeof MODES[number];
const results: Record<string, Row[]> = {};
for (const m of MODES) results[m] = [];

for (const coin of COINS) {
  const cfg = getPairConfig(coin);
  const data = loadAny(coin); if (!data) continue;
  const startMs = Date.now() - DAYS * 86400_000;
  const t15 = data.k15.filter((k) => k.closeTime >= startMs);
  const t4h = data.k4h.filter((k) => k.closeTime >= startMs - 30 * 86400_000);
  if (t15.length < 100) continue;
  const pump = coin === "PUMPFUN";
  for (const m of MODES) {
    const r = runBacktest(t15, t4h, {
      ...cfg, pivotLookback: cfg.pivotLookback,
      stopLossPercent: cfg.slPct * 100, takeProfitPercent: cfg.tpPct * 100,
      filterType: "macd", ema15m: cfg.ema15m, leverage: 50, startingCapital: 150, riskPct: cfg.riskPct,
      tpMode: "rlock", lockStartR: 3, maxTargetR: 8,
      entrySlipPct: pump ? 0.08 : 0.03, exitSlipPct: pump ? 0.10 : 0.05, fundingPctPer8h: 0.01,
      confirmLag: true,
      entryStyle: m === "market" ? "market" : "retest",
      retestWindowBars: m === "retest-32" ? 32 : 16,
    });
    results[m].push({ coin, trades: r.totalTrades, wr: r.winRate, pf: r.profitFactor, finalEq: r.finalEquity, dd: r.maxDrawdown });
  }
}

for (const m of MODES) {
  const rows = results[m];
  console.log("\n" + "═".repeat(92));
  console.log(`  MODE: ${m.toUpperCase()}${m === "market" ? "  (chase at market after confirmation)" : `  (limit at structure, ${m.split("-")[1]} bar window)`}`);
  console.log("═".repeat(92));
  for (const x of rows) {
    console.log(`  ${x.coin.padEnd(9)} trades ${String(x.trades).padStart(3)} | WR ${x.wr.toFixed(1).padStart(5)}% | PF ${(x.pf === Infinity ? 99 : x.pf).toFixed(2).padStart(5)} | final $${x.finalEq.toFixed(0).padStart(6)} | MaxDD -${x.dd.toFixed(1)}%`);
  }
  const tot = rows.reduce((s, x) => s + x.finalEq, 0);
  const tr = rows.reduce((s, x) => s + x.trades, 0);
  const wdd = Math.max(...rows.map((x) => x.dd));
  console.log(`  COMBINED: trades ${tr} | total $${tot.toFixed(0)} from $1500 | worst DD -${wdd.toFixed(1)}%`);
}
