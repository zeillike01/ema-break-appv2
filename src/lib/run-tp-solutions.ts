/**
 * TP SOLUTIONS RACE — which take-profit design harvests the most R?
 *
 * Candidates (informed by the no-ratchet retrace study):
 *   A  CURRENT   lock @3R, 1R steps, 20R cap   (what the paper bot runs)
 *   B  EARLY-2R  lock @2R, 1R steps            (kills the 1-3R round-trippers)
 *   C  WIDE-1.5  lock @2R, 1.5R steps          (room for the fat tail)
 *   D  LATE-WIDE lock @3R, 1.5R steps          (current start, wider room)
 *
 * Same 30d window, best config (reversal | EMA41 | 4H MACD | 3m EMA31 |
 * structure SL), full friction, all 10 pairs, cached data.
 *
 * Usage: bun run src/lib/run-tp-solutions.ts
 */

import { runBacktest } from "./backtest";
import { getPairConfig } from "./pair-config";
import * as fs from "fs";
import * as path from "path";

type Kline = {
  openTime: number; open: number; high: number; low: number; close: number;
  volume: number; closeTime: number; quoteVolume: number; trades: number; isClosed: boolean;
};

const PAIRS = ["ETH", "SOL", "DOGE", "NEAR", "INJ", "ENA", "HYPE", "FARTCOIN", "AAVE", "ARB"];
const DAYS = 30;
const TRIGGER_EMA = 41;
const CACHE_TAG = new Date().toISOString().slice(0, 10);

const VARIANTS = [
  { name: "A CURRENT   lock@3R step 1R", lockStartR: 3, lockStepR: 1 },
  { name: "B EARLY-2R  lock@2R step 1R", lockStartR: 2, lockStepR: 1 },
  { name: "C WIDE-1.5  lock@2R step 1.5R", lockStartR: 2, lockStepR: 1.5 },
  { name: "D LATE-WIDE lock@3R step 1.5R", lockStartR: 3, lockStepR: 1.5 },
];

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
  console.log("  TP SOLUTIONS RACE — 30d, 10 pairs, full friction");
  console.log("═══════════════════════════════════════════════════════════════════\n");

  // Pre-load data once
  const data = new Map<string, { k15: Kline[]; k4h: Kline[]; k3m: Kline[] }>();
  for (const coin of PAIRS) {
    const k15raw = loadCached(coin, "15m");
    const k4hraw = loadCached(coin, "4h");
    const k3mraw = loadCached(coin, "3m");
    if (!k15raw || !k4hraw || !k3mraw) continue;
    const k15 = filterDays(k15raw, DAYS);
    if (k15.length < 50) continue;
    data.set(coin, { k15, k4h: filterDays(k4hraw, DAYS + 30), k3m: filterDays(k3mraw, DAYS) });
  }

  for (const v of VARIANTS) {
    let trades = 0, wins = 0, pnl = 0, ddSum = 0, ddN = 0, eqSum = 0;
    let bestR = 0, trailExits = 0, slExits = 0, maxTargetExits = 0;
    const rMultiples: number[] = [];

    for (const [coin, { k15, k4h, k3m }] of data) {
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
        lockStartR: v.lockStartR,
        lockStepR: v.lockStepR,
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

      trades += r.totalTrades;
      wins += r.trades.filter((t) => (t.pnlPercent ?? 0) > 0).length;
      pnl += r.totalPnl;
      ddSum += r.maxDrawdown;
      ddN++;
      eqSum += r.finalEquity;

      for (const t of r.trades) {
        if (t.exitPrice == null) continue;
        const isLong = t.entrySignal.type === "LONG";
        const sp = t.entrySignal.structurePrice;
        const slPrice = sp != null
          ? (isLong ? sp * (1 - cfg.slPct) : sp * (1 + cfg.slPct))
          : (isLong ? t.entryPrice * (1 - cfg.slPct) : t.entryPrice * (1 + cfg.slPct));
        const riskDist = Math.abs(t.entryPrice - slPrice);
        if (!riskDist) continue;
        const rMult = ((t.exitPrice - t.entryPrice) * (isLong ? 1 : -1)) / riskDist;
        rMultiples.push(rMult);
        bestR = Math.max(bestR, rMult);
        if (t.reason === "Trail Lock") trailExits++;
        else if (t.reason?.includes("Stop")) slExits++;
        else if (t.reason?.includes("Max Target")) maxTargetExits++;
      }
    }

    const avgR = rMultiples.length ? rMultiples.reduce((s, x) => s + x, 0) / rMultiples.length : 0;
    const expectancy = avgR; // per-trade expectancy in R
    console.log(`  ${v.name}`);
    console.log(`    PnL ${(pnl >= 0 ? "+" : "") + pnl.toFixed(1)}%  │ ${trades}t  WR ${trades ? ((wins / trades) * 100).toFixed(1) : 0}%  │ avg ${avgR >= 0 ? "+" : ""}${avgR.toFixed(2)}R/trade  │ best +${bestR.toFixed(1)}R  │ DD -${ddN ? (ddSum / ddN).toFixed(1) : 0}%  │ eq $${eqSum.toFixed(0)}`);
    console.log(`    exits: trail ${trailExits} · SL ${slExits} · max-target ${maxTargetExits}\n`);
  }
  console.log("═══════════════════════════════════════════════════════════════════");
}

main();
