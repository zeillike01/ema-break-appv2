/**
 * MAE / MFE STUDY — how does price behave AFTER entry, in R units?
 *
 * For every trade of the best-config 30-day reversal run, walk the 15m bars
 * between entry and exit and measure:
 *   - MAE  = deepest adverse excursion in R (how far it dipped against us)
 *   - MFE  = best favorable excursion in R (how far it ran for us)
 *   - whether the dip retested the trigger EMA 41 before continuing
 *   - for losers: how far they went favorable first (missed breakeven ops)
 *
 * Usage: bun run src/lib/run-mae-analysis.ts
 */

import { runBacktest } from "./backtest";
import { calculateEMA } from "./strategy";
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

type TradePath = {
  coin: string;
  type: "LONG" | "SHORT";
  won: boolean;
  reason: string;
  maeR: number;          // deepest adverse excursion (positive number = depth below entry in R)
  mfeR: number;          // best favorable excursion in R
  maeBarsAfterEntry: number; // how long the dip took (15m bars)
  retestedEma: boolean;  // dip touched the trigger EMA before continuing
  heldBars: number;
};

function main() {
  console.log("═══════════════════════════════════════════════════════════════════");
  console.log("  MAE/MFE STUDY — post-entry price behavior in R (30d, best config)");
  console.log("═══════════════════════════════════════════════════════════════════\n");

  const paths: TradePath[] = [];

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
    if (k15.length < 50) continue;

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

    const ema41 = calculateEMA(k15.map((k) => k.close), TRIGGER_EMA);

    for (const t of r.trades) {
      if (t.exitTime == null || t.exitPrice == null) continue;
      const isLong = t.entrySignal.type === "LONG";
      // Risk distance: structure-anchored SL (same as engine)
      const sp = t.entrySignal.structurePrice;
      const slPrice = sp != null
        ? (isLong ? sp * (1 - cfg.slPct) : sp * (1 + cfg.slPct))
        : (isLong ? t.entryPrice * (1 - cfg.slPct) : t.entryPrice * (1 + cfg.slPct));
      const riskDist = Math.abs(t.entryPrice - slPrice);
      if (!riskDist) continue;

      // Walk the bars this trade was live
      let maeR = 0, mfeR = 0, maeBars = 0, retested = false, heldBars = 0;
      for (let i = 0; i < k15.length; i++) {
        const k = k15[i];
        if (k.closeTime <= t.entryTime) continue;
        if (k.openTime >= t.exitTime) break;
        heldBars++;
        const adverseR = isLong ? (t.entryPrice - k.low) / riskDist : (k.high - t.entryPrice) / riskDist;
        const favorableR = isLong ? (k.high - t.entryPrice) / riskDist : (t.entryPrice - k.low) / riskDist;
        if (adverseR > maeR) { maeR = adverseR; maeBars = heldBars; }
        if (favorableR > mfeR) mfeR = favorableR;
        // Retest of the trigger EMA (wick touch counts)
        const e = ema41[i];
        if (e != null && (isLong ? k.low <= e : k.high >= e)) retested = true;
      }

      paths.push({
        coin,
        type: t.entrySignal.type,
        won: (t.pnlPercent ?? 0) > 0,
        reason: t.reason ?? "—",
        maeR,
        mfeR,
        maeBarsAfterEntry: maeBars,
        retestedEma: retested,
        heldBars,
      });
    }
  }

  if (paths.length === 0) {
    console.log("  No trades found — cache may be stale. Re-run the 30d test first.");
    return;
  }

  const winners = paths.filter((p) => p.won);
  const losers = paths.filter((p) => !p.won);

  const bucket = (arr: TradePath[]) => {
    const b = [0, 0, 0, 0, 0, 0]; // <0.2, 0.2-0.5, 0.5-0.8, 0.8-1.0, >=1.0 (survived), stopped(=hit SL)
    for (const p of arr) {
      if (p.reason.includes("Stop")) b[5]++;
      else if (p.maeR < 0.2) b[0]++;
      else if (p.maeR < 0.5) b[1]++;
      else if (p.maeR < 0.8) b[2]++;
      else if (p.maeR < 1.0) b[3]++;
      else b[4]++;
    }
    return b;
  };
  const pct = (n: number, d: number) => (d ? ((n / d) * 100).toFixed(0) : "0");

  const wb = bucket(winners);
  const lb = bucket(losers);

  console.log(`  Sample: ${paths.length} trades (${winners.length}W / ${losers.length}L)\n`);

  console.log("  ── How deep did price dip against the entry (MAE in R)? ──");
  console.log("  Depth            WINNERS          LOSERS");
  console.log(`  < 0.2R          ${String(wb[0]).padStart(4)} (${pct(wb[0], winners.length)}%)     ${String(lb[0]).padStart(4)} (${pct(lb[0], losers.length)}%)`);
  console.log(`  0.2 – 0.5R      ${String(wb[1]).padStart(4)} (${pct(wb[1], winners.length)}%)     ${String(lb[1]).padStart(4)} (${pct(lb[1], losers.length)}%)`);
  console.log(`  0.5 – 0.8R      ${String(wb[2]).padStart(4)} (${pct(wb[2], winners.length)}%)     ${String(lb[2]).padStart(4)} (${pct(lb[2], losers.length)}%)`);
  console.log(`  0.8 – 1.0R      ${String(wb[3]).padStart(4)} (${pct(wb[3], winners.length)}%)     ${String(lb[3]).padStart(4)} (${pct(lb[3], losers.length)}%)`);
  console.log(`  >= 1.0R (SL)    ${String(wb[5]).padStart(4)} (${pct(wb[5], winners.length)}%)     ${String(lb[5]).padStart(4)} (${pct(lb[5], losers.length)}%)`);

  const avg = (a: number[]) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0);
  const med = (a: number[]) => {
    if (!a.length) return 0;
    const s = [...a].sort((x, y) => x - y);
    return s[Math.floor(s.length / 2)];
  };

  console.log("\n  ── Averages ──");
  console.log(`  Winners: median MAE ${med(winners.map((p) => p.maeR)).toFixed(2)}R · avg MAE ${avg(winners.map((p) => p.maeR)).toFixed(2)}R · avg MFE ${avg(winners.map((p) => p.mfeR)).toFixed(2)}R`);
  console.log(`  Losers:  median MAE ${med(losers.map((p) => p.maeR)).toFixed(2)}R · avg MFE before dying ${avg(losers.map((p) => p.mfeR)).toFixed(2)}R`);

  // When does the dip happen relative to entry?
  const dipFast = winners.filter((p) => p.maeBarsAfterEntry <= 4).length; // within 1h
  console.log(`\n  ── Timing of the dip (winners) ──`);
  console.log(`  Dip within first 4 bars (≤1h of entry): ${dipFast}/${winners.length} (${pct(dipFast, winners.length)}%)`);
  console.log(`  Median bars to deepest dip: ${med(winners.map((p) => p.maeBarsAfterEntry))}`);

  // EMA retest behavior
  const wRetest = winners.filter((p) => p.retestedEma).length;
  const lRetest = losers.filter((p) => p.retestedEma).length;
  console.log(`\n  ── Did price retest the EMA 41 (trigger line) during the trade? ──`);
  console.log(`  Winners: ${wRetest}/${winners.length} (${pct(wRetest, winners.length)}%)   Losers: ${lRetest}/${losers.length} (${pct(lRetest, losers.length)}%)`);

  // Losers that went green first — breakeven-stop opportunity
  const lGreenFirst = losers.filter((p) => p.mfeR >= 0.5).length;
  const lGreen1R = losers.filter((p) => p.mfeR >= 1.0).length;
  console.log(`\n  ── Breakeven-stop opportunity (losers) ──`);
  console.log(`  Losers that reached +0.5R before dying: ${lGreenFirst}/${losers.length} (${pct(lGreenFirst, losers.length)}%)`);
  console.log(`  Losers that reached +1.0R before dying: ${lGreen1R}/${losers.length} (${pct(lGreen1R, losers.length)}%)`);

  // Winner MFE distribution — how far do winners actually run?
  const mfeBuckets = [0, 0, 0, 0, 0, 0]; // <1R, 1-2R, 2-3R, 3-4R, 4-6R, >=6R
  for (const p of winners) {
    if (p.mfeR < 1) mfeBuckets[0]++;
    else if (p.mfeR < 2) mfeBuckets[1]++;
    else if (p.mfeR < 3) mfeBuckets[2]++;
    else if (p.mfeR < 4) mfeBuckets[3]++;
    else if (p.mfeR < 6) mfeBuckets[4]++;
    else mfeBuckets[5]++;
  }
  const maxMfe = Math.max(...winners.map((p) => p.mfeR), 0);
  console.log(`\n  ── How far do winners actually run (MFE in R)? ──`);
  console.log(`  < 1R     ${String(mfeBuckets[0]).padStart(3)}  (${pct(mfeBuckets[0], winners.length)}%)`);
  console.log(`  1 – 2R   ${String(mfeBuckets[1]).padStart(3)}  (${pct(mfeBuckets[1], winners.length)}%)`);
  console.log(`  2 – 3R   ${String(mfeBuckets[2]).padStart(3)}  (${pct(mfeBuckets[2], winners.length)}%)`);
  console.log(`  3 – 4R   ${String(mfeBuckets[3]).padStart(3)}  (${pct(mfeBuckets[3], winners.length)}%)`);
  console.log(`  4 – 6R   ${String(mfeBuckets[4]).padStart(3)}  (${pct(mfeBuckets[4], winners.length)}%)`);
  console.log(`  >= 6R    ${String(mfeBuckets[5]).padStart(3)}  (${pct(mfeBuckets[5], winners.length)}%)`);
  console.log(`  Highest MFE in the sample: ${maxMfe.toFixed(1)}R`);
  const reach4 = winners.filter((p) => p.mfeR >= 4).length;
  console.log(`  Winners reaching 4R: ${reach4}/${winners.length} (${pct(reach4, winners.length)}%)`);

  // Per-pair MAE flavor
  console.log(`\n  ── Per-pair: avg winner MAE / avg winner MFE ──`);
  const byPair = new Map<string, TradePath[]>();
  for (const p of paths) {
    if (!byPair.has(p.coin)) byPair.set(p.coin, []);
    byPair.get(p.coin)!.push(p);
  }
  for (const [coin, arr] of byPair) {
    const w = arr.filter((p) => p.won);
    if (!w.length) continue;
    console.log(`  ${coin.padEnd(10)} MAE ${avg(w.map((p) => p.maeR)).toFixed(2)}R   MFE ${avg(w.map((p) => p.mfeR)).toFixed(2)}R   (${w.length}W/${arr.length - w.length}L)`);
  }
  console.log("\n═══════════════════════════════════════════════════════════════════");
}

main();
