import * as fs from "fs";
import * as path from "path";
import { runBacktest, type BacktestConfig } from "./src/lib/backtest";

const COINS = ["SOL", "NEAR", "ONDO", "DOT", "PUMPFUN"];
const DAYS = Number(process.env.DAYS ?? 90);
const SL_LEVELS = [0.3, 0.4, 0.5, 0.6, 0.75]; // percentage values
const START_BALANCE = 150;
const RISK_PCT = 0.025;
const LEVERAGE = 50;

function loadCached(coin: string, tf: string): any[] | null {
  const files = fs.readdirSync("/tmp").filter(f => f.startsWith(`okx-${coin}-${tf}`) && f.endsWith(".json"));
  if (files.length === 0) return null;
  const sorted = files.sort();
  return JSON.parse(fs.readFileSync(path.join("/tmp", sorted[sorted.length - 1]), "utf-8"));
}

function filterDays(klines: any[], days: number): any[] {
  const cutoff = Date.now() - days * 86400_000;
  return klines.filter((k: any) => k.closeTime >= cutoff);
}

function bt(k15: any[], k4h: any[], slPct: number) {
  const cfg: Partial<BacktestConfig> = {
    startingCapital: START_BALANCE,
    riskPct: RISK_PCT,
    leverage: LEVERAGE,
    stopLossPercent: slPct,
    takeProfitPercent: 1.2,
    pivotLookback: 4,
    ema15m: 50,
    filterType: "macd",
    confirmEma: 31,
    tpMode: "rlock",
    lockStartR: 3,
    maxTargetR: 8,
  };
  return runBacktest(k15, k4h, cfg);
}

async function main() {
  console.log(`SL SWEEP — ${DAYS} days, ${SL_LEVELS.length} levels\n`);

  const data: Record<string, { k15: any[]; k4h: any[] }> = {};
  for (const coin of COINS) {
    const r15 = loadCached(coin, "15m");
    const r4h = loadCached(coin, "4H");
    if (!r15 || !r4h) { console.log(`⚠️ No cache for ${coin}`); continue; }
    data[coin] = { k15: filterDays(r15, DAYS), k4h: filterDays(r4h, DAYS) };
    console.log(`${coin}: ${data[coin].k15.length} 15m, ${data[coin].k4h.length} 4h`);
  }
  console.log();

  const results: Record<number, Record<string, ReturnType<typeof bt>>> = {};

  for (const sl of SL_LEVELS) {
    results[sl] = {};
    for (const coin of COINS) {
      if (!data[coin]) continue;
      results[sl][coin] = bt(data[coin].k15, data[coin].k4h, sl);
    }
  }

  // Per-SL tables
  for (const sl of SL_LEVELS) {
    console.log(`\n${"═".repeat(70)}`);
    console.log(`  SL = ${sl}%`);
    console.log(`${"═".repeat(70)}`);
    console.log(`${"Coin".padEnd(10)} ${"Trades".padStart(7)} ${"WR%".padStart(7)} ${"AvgR".padStart(8)} ${"TotalR".padStart(9)} ${"Final$".padStart(10)} ${"MaxDD%".padStart(8)}`);
    console.log(`${"-".repeat(62)}`);

    let tTrades = 0, tWinPts = 0, tR = 0;
    for (const coin of COINS) {
      const r = results[sl]?.[coin];
      if (!r) continue;
      tTrades += r.totalTrades;
      tWinPts += r.winRate * r.totalTrades;
      tR += r.totalPnl;
      console.log(
        `${coin.padEnd(10)} ${String(r.totalTrades).padStart(7)} ${(r.winRate.toFixed(1) + "%").padStart(7)} ${(r.avgPnl.toFixed(3) + "R").padStart(8)} ${(r.totalPnl.toFixed(1) + "R").padStart(9)} $${r.finalEquity.toFixed(0).padStart(9)} ${(r.maxDrawdown.toFixed(1) + "%").padStart(8)}`
      );
    }
    const oWR = tTrades > 0 ? (tWinPts / tTrades).toFixed(1) : "0";
    console.log(`${"-".repeat(62)}`);
    console.log(`${"TOTAL".padEnd(10)} ${String(tTrades).padStart(7)} ${(oWR + "%").padStart(7)} ${"".padStart(8)} ${(tR.toFixed(1) + "R").padStart(9)}`);
  }

  // Comparison
  console.log(`\n${"═".repeat(70)}`);
  console.log("  SL LEVEL COMPARISON");
  console.log(`${"═".repeat(70)}`);
  console.log(`${"SL%".padStart(6)} ${"Trades".padStart(8)} ${"WR%".padStart(8)} ${"AvgR".padStart(9)} ${"TotalR".padStart(10)} ${"AvgDD%".padStart(9)}`);
  console.log(`${"-".repeat(52)}`);

  for (const sl of SL_LEVELS) {
    let tT = 0, tWP = 0, tR = 0, ddS = 0, ddC = 0;
    for (const coin of COINS) {
      const r = results[sl]?.[coin];
      if (!r) continue;
      tT += r.totalTrades;
      tWP += r.winRate * r.totalTrades;
      tR += r.totalPnl;
      ddS += r.maxDrawdown;
      ddC++;
    }
    const wr = tT > 0 ? (tWP / tT).toFixed(1) : "0";
    const avgR = tT > 0 ? (tR / tT).toFixed(3) : "0";
    const avgDD = ddC > 0 ? (ddS / ddC).toFixed(1) : "0";
    console.log(`${(sl + "%").padStart(6)} ${String(tT).padStart(8)} ${(wr + "%").padStart(8)} ${(avgR + "R").padStart(9)} ${(tR.toFixed(1) + "R").padStart(10)} ${(avgDD + "%").padStart(9)}`);
  }

  // Best SL per pair
  console.log(`\n${"═".repeat(70)}`);
  console.log("  BEST SL PER PAIR (by total R)");
  console.log(`${"═".repeat(70)}`);
  for (const coin of COINS) {
    let bestSL = 0, bestR = -Infinity;
    for (const sl of SL_LEVELS) {
      const r = results[sl]?.[coin];
      if (r && r.totalPnl > bestR) { bestR = r.totalPnl; bestSL = sl; }
    }
    const r = results[bestSL]?.[coin];
    if (r) console.log(`  ${coin.padEnd(10)} best SL=${bestSL}%  →  ${r.totalTrades} trades, ${r.winRate.toFixed(1)}% WR, ${r.totalPnl.toFixed(1)}R, $${r.finalEquity.toFixed(0)}`);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
