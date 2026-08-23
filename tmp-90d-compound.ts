/**
 * 90-day compounding backtest — current live strategy, $150 start.
 *   - Pairs: SOL NEAR ONDO DOT PUMPFUN (MEXC real data)
 *   - Signals: 15m EMA50 break + pivot HL/LH (lookback 4) + 4H MACD filter
 *   - No confirmation gate (matches bots since gate removal)
 *   - Exits: SL 0.3% → trailing lock from 3R (whole-R steps) → max target 8R
 *   - Compounding: risk 2.5% of current equity per trade
 */
import { runBacktest } from "./src/lib/backtest";
import { getPairConfig } from "./src/lib/pair-config";
import type { Kline } from "./src/lib/types";
import * as fs from "fs";

const COINS = ["SOL", "NEAR", "INJ", "ENA", "DOT", "PUMPFUN"];
const DAYS = 90;
const START = 150;

function load(coin: string): { k15: Kline[]; k4h: Kline[] } {
  const rd = (f: string) => JSON.parse(fs.readFileSync(f, "utf8")) as Kline[];
  return {
    k15: rd(`/tmp/mexc-${coin}_USDT-Min15-18060.json`),
    k4h: rd(`/tmp/mexc-${coin}_USDT-Hour4-1160.json`),
  };
}

// INJ & ENA were cached by the candidate-eval fetcher under a different name
function loadAny(coin: string): { k15: Kline[]; k4h: Kline[] } | null {
  try {
    return load(coin);
  } catch {
    const f15 = `/tmp/cand-${coin}-Min15.json`;
    const f4h = `/tmp/cand-${coin}-Hour4.json`;
    if (!fs.existsSync(f15) || !fs.existsSync(f4h)) return null;
    const rd = (f: string) => JSON.parse(fs.readFileSync(f, "utf8")) as Kline[];
    return { k15: rd(f15), k4h: rd(f4h) };
  }
}

console.log("═".repeat(100));
console.log(`  6-PAIR BOOK · 90-DAY COMPOUNDING — $150 start · risk 2.5%/trade · MEXC real data · WITH FRICTION`);
console.log(`  Strategy: 15m EMA break + HL/LH (LB4) + 4H MACD · SL 0.3% · trail-lock 3R · max 8R · no confirm gate`);
console.log(`  Friction: fees (taker/maker) + entry slip 3bps (8 PUMPFUN) + exit slip 5bps (10 PUMPFUN) + funding 1bp/8h`);
console.log("═".repeat(100));

const rows: Array<{ coin: string; r: ReturnType<typeof runBacktest> }> = [];

for (const coin of COINS) {
  const cfg = getPairConfig(coin);
  const data = loadAny(coin);
  if (!data) { console.log(`\n${coin}: NO DATA — skipped`); continue; }
  const { k15, k4h } = data;

  // trim to last `DAYS` days
  const startMs = Date.now() - DAYS * 86400_000;
  const t15 = k15.filter((k) => k.closeTime >= startMs);
  const t4h = k4h.filter((k) => k.closeTime >= startMs - 30 * 86400_000); // warmup for EMA/MACD

  const pump = coin === "PUMPFUN";
  const r = runBacktest(t15, t4h, {
    ...cfg,
    pivotLookback: 4,
    stopLossPercent: cfg.slPct * 100,
    takeProfitPercent: cfg.tpPct * 100,
    filterType: "macd",
    ema15m: cfg.ema15m,
    leverage: 50,
    startingCapital: START,
    riskPct: cfg.riskPct,
    tpMode: "rlock",
    lockStartR: 3,
    maxTargetR: 8,
    entrySlipPct: pump ? 0.08 : 0.03,
    exitSlipPct: pump ? 0.10 : 0.05,
    fundingPctPer8h: 0.01,
  });
  rows.push({ coin, r });

  console.log(`\n${coin} (${t15.length} bars):`);
  console.log(`  Trades: ${r.totalTrades} | WR: ${r.winRate.toFixed(1)}% | PF: ${r.profitFactor.toFixed(2)} | Sharpe: ${r.sharpeRatio.toFixed(2)}`);
  console.log(`  Final: $${r.finalEquity.toFixed(2)} | MaxDD: -${r.maxDrawdown.toFixed(1)}%`);
}

// Combined view: sum of independent per-pair accounts
const totalFinal = rows.reduce((s, x) => s + x.r.finalEquity, 0);
const totalTrades = rows.reduce((s, x) => s + x.r.totalTrades, 0);
const totalWins = rows.reduce((s, x) => s + Math.round((x.r.winRate / 100) * x.r.totalTrades), 0);
const worstDD = Math.max(...rows.map((x) => x.r.maxDrawdown));

console.log("\n" + "═".repeat(100));
console.log(`COMBINED (6 pairs × $150 each = $${6 * START} deployed):`);
console.log(`  Total trades: ${totalTrades} | WR: ${(totalWins / totalTrades * 100).toFixed(1)}%`);
console.log(`  Final equity: $${totalFinal.toFixed(2)} (from $${6 * START}) → ${((totalFinal / (6 * START) - 1) * 100).toFixed(0)}% total return in 90 days`);
console.log(`  Worst single-pair MaxDD: -${worstDD.toFixed(1)}%`);
