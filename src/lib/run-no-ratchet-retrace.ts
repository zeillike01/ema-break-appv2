/**
 * NO-RATCHET RETRACE STUDY — where does price pull back at each R level?
 *
 * Runs the best-config reversal strategy with the ratchet DISABLED
 * (lockStartR/maxTargetR huge → exits only on SL), then replays every
 * trade's 15m path and measures, for each milestone (1R..8R):
 *   - how deep price pulled back from the running peak AFTER first touching
 *     the milestone, before advancing a further +1R ("normal pullback" there)
 *   - whether the trade continued past the milestone or died
 *
 * Purpose: size the ratchet lock steps to the market's actual pullback rhythm.
 *
 * Usage: bun run src/lib/run-no-ratchet-retrace.ts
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
const MILESTONES = [1, 2, 3, 4, 5, 6, 8];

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

type MilestoneStat = {
  reached: number;      // trades that touched this milestone
  continued: number;    // advanced ≥ +1R beyond the peak at first touch
  pullbacks: number[];  // depth of pullback (R) before that advance
};

function main() {
  console.log("═══════════════════════════════════════════════════════════════════");
  console.log("  NO-RATCHET RETRACE STUDY — pullback depth at each R level (30d)");
  console.log("═══════════════════════════════════════════════════════════════════\n");

  const stats = new Map<number, MilestoneStat>();
  for (const m of MILESTONES) stats.set(m, { reached: 0, continued: 0, pullbacks: [] });

  let totalTrades = 0;
  let finalPeaks: number[] = []; // MFE of every trade without ratchet interference
  let diedAtPeak: number[] = []; // trades that hit SL after peaking — gave it all back

  for (const coin of PAIRS) {
    const k15raw = loadCached(coin, "15m");
    const k4hraw = loadCached(coin, "4h");
    const k3mraw = loadCached(coin, "3m");
    if (!k15raw || !k4hraw || !k3mraw) continue;
    const k15 = filterDays(k15raw, DAYS);
    const k4h = filterDays(k4hraw, DAYS + 30);
    const k3m = filterDays(k3mraw, DAYS);
    if (k15.length < 50) continue;

    const cfg = getPairConfig(coin);
    // Ratchet disabled: lock starts absurdly high, max target absurdly high
    const r = runBacktest(k15, k4h, {
      stopLossPercent: cfg.slPct * 100,
      takeProfitPercent: cfg.tpPct * 100,
      filterType: "macd",
      ema15m: TRIGGER_EMA,
      pivotLookback: cfg.pivotLookback,
      variant: "reversal",
      slAnchorStructure: true,
      tpMode: "rlock",
      lockStartR: 10_000,
      maxTargetR: 10_001,
      leverage: Math.min(50, cfg.maxLev),
      startingCapital: 150,
      riskPct: 0.025,
      entrySlipPct: 0.05,
      exitSlipPct: 0.05,
      fundingPctPer8h: 0.01,
      klinesConfirm: k3m,
      confirmEma: 31,
    });

    for (const t of r.trades) {
      if (t.exitTime == null || t.exitPrice == null) continue;
      const isLong = t.entrySignal.type === "LONG";
      const sp = t.entrySignal.structurePrice;
      const slPrice = sp != null
        ? (isLong ? sp * (1 - cfg.slPct) : sp * (1 + cfg.slPct))
        : (isLong ? t.entryPrice * (1 - cfg.slPct) : t.entryPrice * (1 + cfg.slPct));
      const riskDist = Math.abs(t.entryPrice - slPrice);
      if (!riskDist) continue;
      totalTrades++;

      // Walk the trade's path
      let peak = 0;               // running peak favorable R
      const touchedAt = new Map<number, { peakAtTouch: number }>(); // milestone -> running peak at first touch
      const pullbackAt = new Map<number, number>(); // milestone -> deepest pullback before +1R advance
      const advanced = new Map<number, boolean>();
      for (const m of MILESTONES) { pullbackAt.set(m, 0); advanced.set(m, false); }

      let hitSL = false;
      for (const k of k15) {
        if (k.closeTime <= t.entryTime) continue;
        if (k.openTime >= t.exitTime) break;
        const fav = isLong ? (k.high - t.entryPrice) / riskDist : (t.entryPrice - k.low) / riskDist;
        const adv = isLong ? (t.entryPrice - k.low) / riskDist : (k.high - t.entryPrice) / riskDist;
        if (adv >= 1) { hitSL = true; break; }

        // milestones touched on this bar (use bar high before updating peak? use fav)
        for (const m of MILESTONES) {
          if (!touchedAt.has(m) && fav >= m) touchedAt.set(m, { peakAtTouch: peak });
        }
        // pullback tracking: for each touched-but-not-advanced milestone
        for (const m of MILESTONES) {
          if (touchedAt.has(m) && !advanced.get(m)) {
            const pb = peak - (fav < 0 ? 0 : fav);
            if (pb > (pullbackAt.get(m) ?? 0)) pullbackAt.set(m, pb);
            if (peak >= touchedAt.get(m)!.peakAtTouch + 1) advanced.set(m, true);
          }
        }
        if (fav > peak) peak = fav;
      }

      finalPeaks.push(peak);
      if (hitSL && peak >= 1) diedAtPeak.push(peak);

      for (const m of MILESTONES) {
        const st = stats.get(m)!;
        if (touchedAt.has(m)) {
          st.reached++;
          if (advanced.get(m)) {
            st.continued++;
            st.pullbacks.push(pullbackAt.get(m) ?? 0);
          }
        }
      }
    }
  }

  const med = (a: number[]) => {
    if (!a.length) return 0;
    const s = [...a].sort((x, y) => x - y);
    return s[Math.floor(s.length / 2)];
  };
  const avg = (a: number[]) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0);

  console.log(`  Sample: ${totalTrades} trades, ratchet OFF (exit only on SL)\n`);

  console.log("  ── At each R level: does price continue, and how deep is the pullback? ──");
  console.log("  Level   Reached   Continued   Pullback-before-new-high (med / avg)");
  for (const m of MILESTONES) {
    const st = stats.get(m)!;
    if (st.reached === 0) {
      console.log(`   ${String(m).padStart(2)}R     ${String(st.reached).padStart(4)}      —`);
      continue;
    }
    const contPct = ((st.continued / st.reached) * 100).toFixed(0);
    console.log(`   ${String(m).padStart(2)}R     ${String(st.reached).padStart(4)}      ${String(st.continued).padStart(4)} (${contPct}%)     ${med(st.pullbacks).toFixed(2)}R / ${avg(st.pullbacks).toFixed(2)}R`);
  }

  const sortedPeaks = [...finalPeaks].sort((a, b) => b - a);
  console.log(`\n  ── Without the ratchet, how far do trades actually go? ──`);
  console.log(`  Best trade: ${sortedPeaks[0]?.toFixed(1)}R`);
  console.log(`  Top 5 peaks: ${sortedPeaks.slice(0, 5).map((x) => x.toFixed(1) + "R").join(", ")}`);
  console.log(`  Median peak (all trades): ${med(finalPeaks).toFixed(2)}R`);
  console.log(`  Trades that peaked ≥1R then still hit SL (full round-trip): ${diedAtPeak.length}`);
  console.log(`     their peaks: ${diedAtPeak.sort((a, b) => b - a).slice(0, 10).map((x) => x.toFixed(1) + "R").join(", ") || "none"}`);

  console.log("\n═══════════════════════════════════════════════════════════════════");
}

main();
