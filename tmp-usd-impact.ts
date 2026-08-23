/**
 * Compare 0.3% vs 0.75% SL in actual USD terms.
 * Uses the compound equity curve from the backtest engine.
 */
import * as fs from "fs";
import * as path from "path";
import { runBacktest, type BacktestConfig } from "./src/lib/backtest";

const COINS = ["SOL", "NEAR", "ONDO", "DOT", "PUMPFUN"];
const DAYS = 90;
const START = 163.61; // current balance
const RISK = 0.025;

function load(coin: string, tf: string): any[] {
  const files = fs.readdirSync("/tmp").filter(f => f.startsWith(`okx-${coin}-${tf}`) && f.endsWith(".json"));
  const sorted = files.sort();
  return JSON.parse(fs.readFileSync(path.join("/tmp", sorted[sorted.length - 1]), "utf-8"));
}

function filter(k: any[], days: number) {
  const cut = Date.now() - days * 86400_000;
  return k.filter((x: any) => x.closeTime >= cut);
}

function bt(k15: any[], k4h: any[], sl: number) {
  return runBacktest(k15, k4h, {
    startingCapital: START,
    riskPct: RISK,
    leverage: 50,
    stopLossPercent: sl,
    takeProfitPercent: 1.2,
    pivotLookback: 4,
    ema15m: 50,
    filterType: "macd",
    confirmEma: 31,
    tpMode: "rlock",
    lockStartR: 3,
    maxTargetR: 8,
  });
}

async function main() {
  const data: Record<string, { k15: any[]; k4h: any[] }> = {};
  for (const c of COINS) {
    data[c] = { k15: filter(load(c, "15m"), DAYS), k4h: filter(load(c, "4H"), DAYS) };
  }

  console.log("╔══════════════════════════════════════════════════════════╗");
  console.log("║        USD IMPACT: 0.3% SL vs 0.75% SL                 ║");
  console.log(`║        Starting balance: $${START.toFixed(2)}                         ║`);
  console.log("╚══════════════════════════════════════════════════════════╝\n");

  const sls = [0.3, 0.75];
  const results: Record<number, Record<string, any>> = {};

  for (const sl of sls) {
    results[sl] = {};
    for (const c of COINS) {
      results[sl][c] = bt(data[c].k15, data[c].k4h, sl);
    }
  }

  // Per-pair comparison
  console.log("PER-PAIR RESULTS (each compounding from $163.61):");
  console.log(`${"Coin".padEnd(10)} ${"SL 0.3%".padStart(12)} ${"SL 0.75%".padStart(12)} ${"Difference".padStart(12)} ${"Change".padStart(8)}`);
  console.log(`${"-".repeat(56)}`);

  let totalOld = 0, totalNew = 0;
  for (const c of COINS) {
    const old = results[0.3][c];
    const nw = results[0.75][c];
    const diff = nw.finalEquity - old.finalEquity;
    const pct = ((diff / old.finalEquity) * 100).toFixed(1);
    totalOld += old.finalEquity;
    totalNew += nw.finalEquity;
    console.log(`${c.padEnd(10)} $${old.finalEquity.toFixed(0).padStart(10)} $${nw.finalEquity.toFixed(0).padStart(10)} $${diff.toFixed(0).padStart(10)} ${(diff > 0 ? "+" : "") + pct + "%"}`);
  }

  console.log(`${"-".repeat(56)}`);
  console.log(`${"TOTAL".padEnd(10)} $${totalOld.toFixed(0).padStart(10)} $${totalNew.toFixed(0).padStart(10)} $${(totalNew - totalOld).toFixed(0).padStart(10)} ${((totalNew - totalOld) / totalOld * 100).toFixed(1)}%`);

  // Trade stats
  console.log(`\nTRADE STATISTICS (90 days):`);
  console.log(`${"Metric".padEnd(20)} ${"SL 0.3%".padStart(12)} ${"SL 0.75%".padStart(12)} ${"Delta".padStart(12)}`);
  console.log(`${"-".repeat(58)}`);

  let tT0 = 0, tT1 = 0, tW0 = 0, tW1 = 0, tR0 = 0, tR1 = 0;
  for (const c of COINS) {
    tT0 += results[0.3][c].totalTrades;
    tT1 += results[0.75][c].totalTrades;
    tW0 += results[0.3][c].winRate * results[0.3][c].totalTrades / 100;
    tW1 += results[0.75][c].winRate * results[0.75][c].totalTrades / 100;
    tR0 += results[0.3][c].totalPnl;
    tR1 += results[0.75][c].totalPnl;
  }

  console.log(`${"Total trades".padEnd(20)} ${String(tT0).padStart(12)} ${String(tT1).padStart(12)} ${String(tT1 - tT0).padStart(12)}`);
  console.log(`${"Win rate".padEnd(20)} ${(tW0/tT0*100).toFixed(1).padStart(11)}% ${(tW1/tT1*100).toFixed(1).padStart(11)}% ${(((tW1/tT1)-(tW0/tT0))*100).toFixed(1).padStart(11)}%`);
  console.log(`${"Avg R/trade".padEnd(20)} ${(tR0/tT0).toFixed(2).padStart(10)}R ${(tR1/tT1).toFixed(2).padStart(10)}R ${((tR1/tT1)-(tR0/tT0)).toFixed(2).padStart(10)}R`);
  console.log(`${"Total R".padEnd(20)} ${tR0.toFixed(0).padStart(11)}R ${tR1.toFixed(0).padStart(11)}R ${(tR1-tR0).toFixed(0).padStart(11)}R`);

  // Monthly projection
  console.log(`\nMONTHLY PROJECTION (extrapolated from 90-day data):`);
  const monthlyOld = (totalOld - START * 5) / 3; // per-pair total minus starting, divided by 3 months
  const monthlyNew = (totalNew - START * 5) / 3;
  console.log(`  0.3% SL: ~$${monthlyOld.toFixed(0)}/month → $${(monthlyOld * 12).toFixed(0)}/year`);
  console.log(`  0.75% SL: ~$${monthlyNew.toFixed(0)}/month → $${(monthlyNew * 12).toFixed(0)}/year`);
  console.log(`  Difference: +$${(monthlyNew - monthlyOld).toFixed(0)}/month → +$${((monthlyNew - monthlyOld) * 12).toFixed(0)}/year`);
}

main().catch((e) => { console.error(e); process.exit(1); });
