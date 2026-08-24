/**
 * TRIGGER EMA SWEEP — which 15m EMA has the sweet spot?
 *
 * Sweeps the break/trigger EMA from 10 to 50 on the single-account
 * backtest ($150 pool, 8 pairs, one position at a time, 30 days).
 * Everything else fixed: LB10 pivots | 4H MACD | 3m EMA 31 confirm |
 * structure SL | ratchet 3R lock → 1.5R steps → 20R cap | friction.
 *
 * Usage: bun run src/lib/run-ema-sweep.ts
 */

import { runSingleAccount } from "./run-single-account-backtest";

const EMAS = [41, 50, 55, 60, 65, 70, 75, 80, 90, 100];

console.log("═══════════════════════════════════════════════════════════════════");
console.log("  TRIGGER EMA SWEEP — 15m break EMA 10 → 50");
console.log("  Single account · $150 · 8 pairs · 30d · LB10 · friction-inclusive");
console.log("═══════════════════════════════════════════════════════════════════");

const results = [];
for (const ema of EMAS) {
  const r = runSingleAccount(undefined, true, ema);
  results.push({ ema, ...r });
}

console.log("\n═══════════════════════════════════════════════════════════════════");
console.log("  EMA COMPARISON — 30 days, $150 single account");
console.log("═══════════════════════════════════════════════════════════════════");
console.log(
  `  ${"EMA".padEnd(5)} ${"Trades".padStart(7)} ${"WR%".padStart(7)} ${"PF".padStart(6)} ${"AvgR".padStart(8)} ${"Final".padStart(8)} ${"Return".padStart(9)} ${"MaxDD".padStart(7)}`
);
for (const r of results) {
  console.log(
    `  ${String(r.ema).padEnd(5)} ${String(r.trades).padStart(7)} ${r.winRate.toFixed(1).padStart(7)} ${(r.pf === Infinity ? "∞" : r.pf.toFixed(2)).padStart(6)} ${(r.avgR >= 0 ? "+" : "") + r.avgR.toFixed(2)}R $${r.finalBalance.toFixed(0).padStart(6)} ${(r.returnPct >= 0 ? "+" : "") + r.returnPct.toFixed(1)}% -${r.maxDrawdown.toFixed(1)}%`
  );
}

const best = [...results].sort((a, b) => b.returnPct - a.returnPct)[0];
console.log(`\n  Sweet spot: EMA ${best.ema} → +${best.returnPct.toFixed(1)}% (PF ${best.pf === Infinity ? "∞" : best.pf.toFixed(2)}, WR ${best.winRate.toFixed(1)}%, ${best.trades} trades)`);
console.log("═══════════════════════════════════════════════════════════════════");
