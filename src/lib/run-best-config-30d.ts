/**
 * BEST CONFIG — 30-day clean run (latest iteration)
 *
 * Reversal variant, trigger EMA 41, 4H MACD(8,17,9) filter,
 * 3m EMA 31 confirmation, left-only LB5 pivots,
 * structure-anchored SL, ratchet TP (3R lock, 1.5R steps, 20R hard cap),
 * full friction (0.05% slip each side, 0.01%/8h funding, MEXC fees).
 *
 * Live book: SOL, ADA, PEPE, AVAX, NEAR, INJ, FARTCOIN, ARB.
 * Known limitation: backtest checks3m at signal time (no park-and-wait),
 * so trade count is slightly lower than live and entries are optimistic.
 *
 * Usage: bun run src/lib/run-best-config-30d.ts
 */

import { runBacktest } from "./backtest";
import { getPairConfig } from "./pair-config";
import * as fs from "fs";
import * as path from "path";

type Kline = {
  openTime: number; open: number; high: number; low: number; close: number;
  volume: number; closeTime: number; quoteVolume: number; trades: number; isClosed: boolean;
};

// Live book — only pairs that survived the MEXC screener (PF ≥ 1.1, positive PnL)
const PAIRS = ["SOL", "ADA", "PEPE", "AVAX", "NEAR", "INJ", "FARTCOIN", "ARB"];
const DAYS = 30;
const TRIGGER_EMA = 41;
const CACHE_TAG = new Date().toISOString().slice(0, 10);

function loadCached(coin: string, tf: string): Kline[] | null {
  const p = path.join("/tmp", `revsweep-${coin}-${tf}-${CACHE_TAG}.json`);
  if (fs.existsSync(p)) {
    try {
      return JSON.parse(fs.readFileSync(p, "utf-8")) as Kline[];
    } catch {
      return null;
    }
  }
  return null;
}

function filterDays(klines: Kline[], days: number): Kline[] {
  const cutoff = Date.now() - days * 86_400_000;
  return klines.filter((k) => k.closeTime >= cutoff);
}

function main() {
  console.log("═══════════════════════════════════════════════════════════════════");
  console.log(`  BEST CONFIG — 30-DAY RUN`);
  console.log("  Reversal | EMA 41 | 4H MACD | 3m EMA 31 | LB5 left | SL anchor");
  console.log("  Ratchet TP: 3R lock → 20R cap | Friction: 0.05% slip, 0.01%/8h funding");
  console.log("═══════════════════════════════════════════════════════════════════\n");

  let totalTrades = 0;
  let totalWins = 0;
  let totalPnl = 0;
  let totalDD = 0;
  let ddCount = 0;
  let totalEquity = 0;

  const allTrades: Array<{ coin: string; trade: any; eq: number }> = [];

  for (const coin of PAIRS) {
    const k15raw = loadCached(coin, "15m");
    const k4hraw = loadCached(coin, "4h");
    const k3mraw = loadCached(coin, "3m");

    if (!k15raw || !k4hraw || !k3mraw) {
      console.log(`  ${coin.padEnd(10)} — no cache, skipping`);
      continue;
    }

    const k15 = filterDays(k15raw, DAYS);
    const k4h = filterDays(k4hraw, DAYS + 30);
    const k3m = filterDays(k3mraw, DAYS);

    if (k15.length < 50) {
      console.log(`  ${coin.padEnd(10)} — only ${k15.length} bars, skipping`);
      continue;
    }

    const cfg = getPairConfig(coin);
    const r = runBacktest(k15, k4h, {
      stopLossPercent: cfg.slPct * 100,
      takeProfitPercent: cfg.tpPct * 100,
      filterType: "macd",
      ema15m: TRIGGER_EMA,
      pivotLookback: cfg.pivotLookback,
      variant: "reversal",
      slAnchorStructure: true,
      tpMode: "rlock",
      lockStartR: 3,
      lockStepR: 1.5, // wider trail steps match the natural 0.4-0.9R pullback rhythm
      maxTargetR: 20,
      leverage: Math.min(50, cfg.maxLev),
      startingCapital: 150,
      riskPct: 0.025,
      entrySlipPct: 0.05,
      exitSlipPct: 0.05,
      fundingPctPer8h: 0.01,
      klinesConfirm: k3m,
      confirmEma: 31,
    });

    const wins = r.trades.filter((t) => (t.pnlPercent ?? 0) > 0).length;
    const losses = r.totalTrades - wins;
    const pf = r.profitFactor === Infinity ? "∞" : r.profitFactor.toFixed(2);

    console.log(`  ${coin.padEnd(10)} │ ${r.totalTrades}t  (${wins}W / ${losses}L)  WR ${r.winRate.toFixed(1)}%  PnL ${(r.totalPnl >= 0 ? "+" : "") + r.totalPnl.toFixed(1)}%  PF ${pf}  DD -${r.maxDrawdown.toFixed(1)}%  eq $${r.finalEquity.toFixed(0)}`);

    totalTrades += r.totalTrades;
    totalWins += wins;
    totalPnl += r.totalPnl;
    totalDD += r.maxDrawdown;
    ddCount++;
    totalEquity += r.finalEquity;

    let eq = 150;
    for (const t of r.trades) {
      const dp = t.pnlPercent !== null ? 150 * 0.025 * ((t.pnlPercent ?? 0) / (cfg.slPct * 100)) : 0; // approx, just for listing
      const d = new Date(t.entryTime).toISOString().slice(5, 16).replace("T", " ");
      const pnl = t.pnlPercent !== null ? `${t.pnlPercent >= 0 ? "+" : ""}${t.pnlPercent.toFixed(1)}%` : "—";
      allTrades.push({ coin, trade: t, eq: 0 });

      if (r.totalTrades <= 15) {
        console.log(`            ${t.entrySignal.type.padEnd(5)} $${t.entryPrice.toFixed(2)} → ${t.exitPrice ? "$" + t.exitPrice.toFixed(2) : "      "} ${pnl.padStart(10)} ${(t.reason || "—").slice(0, 60)}  ${d}`);
      }
    }
  }

  console.log("\n═══════════════════════════════════════════════════════════════════");
  console.log("  PORTFOLIO SUMMARY — 10 pairs, 30 days");
  console.log("═══════════════════════════════════════════════════════════════════");
  console.log(`  Total trades:   ${totalTrades} (${totalWins}W / ${totalTrades - totalWins}L)`);
  console.log(`  Portfolio WR:   ${totalTrades > 0 ? ((totalWins / totalTrades) * 100).toFixed(1) : 0}%`);
  console.log(`  Total PnL:      ${(totalPnl >= 0 ? "+" : "") + totalPnl.toFixed(1)}% (leveraged, compounded)`);
  console.log(`  Avg max DD:     -${ddCount > 0 ? (totalDD / ddCount).toFixed(1) : 0}%`);
  console.log(`  Final equity:   $${totalEquity.toFixed(0)} (from $${PAIRS.length * 150} capital)`);
  console.log("═══════════════════════════════════════════════════════════════════");
}

main();
