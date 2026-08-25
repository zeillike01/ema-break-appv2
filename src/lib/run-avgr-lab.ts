/**
 * AVG-R LAB — how do we raise average R per trade above +0.33R?
 *
 * Self-contained A–H test. NOTHING touches the live bot or shared config.
 *
 * Base: the scale-out design (50% @ +1.5R → BE, 50% runner) — 59% WR.
 * The lever: the RUNNER side. Today winners die at exactly 3R because the
 * step-lock never engages above 3R until peak hits 4.5R. Variants:
 *
 *   A: pure ratchet 3R/1.5R/20R (original control)
 *   B: scale-out 1.5 + step-lock runner (last lab's winner)
 *   E: scale-out 1.5 + GIVEBACK trail — lock = max(3R, peak × 0.75)
 *   F: scale-out 1.5 + GIVEBACK trail — lock = max(3R, peak × 0.67)
 *   G: scale-out 1.5 + lock 4R start, 2R steps
 *   H: E + 4H MACD-strength filter (only signals with above-median |hist|)
 *
 * Usage: bun run src/lib/run-avgr-lab.ts
 */

import { scanReversalSignals, checkEma3mFilter, calculateMACD } from "./strategy";
import * as fs from "fs";
import * as path from "path";

type Kline = {
  openTime: number; open: number; high: number; low: number; close: number;
  volume: number; closeTime: number; quoteVolume: number; trades: number; isClosed: boolean;
};

const PAIRS = ["SOL", "ADA", "PEPE", "AVAX", "NEAR", "INJ", "FARTCOIN", "ARB"];
const CACHE_TAG = "2026-08-24";
const STARTING_CAPITAL = 150;
const RISK_PCT = 0.025;
const MAX_TARGET_R = 20;
const SLIP_PCT = 0.05;
const FUNDING_PER_8H = 0.0001;

const FEE_MAP: Record<string, { taker: number }> = {
  SOL: { taker: 0.04 }, ADA: { taker: 0.06 }, PEPE: { taker: 0.06 },
  AVAX: { taker: 0.04 }, NEAR: { taker: 0.06 }, INJ: { taker: 0.04 },
  FARTCOIN: { taker: 0.06 }, ARB: { taker: 0.06 },
};

function loadTf(coin: string, tf: string): Kline[] {
  const p = path.join("/tmp", `revsweep-${coin}-${tf}-${CACHE_TAG}.json`);
  const sp = path.join("/tmp", `screen-${CACHE_TAG}-${coin}-${tf === "4h" ? "4h" : "15m"}.json`);
  const f = fs.existsSync(p) ? p : sp;
  return JSON.parse(fs.readFileSync(f, "utf-8")) as Kline[];
}

function macdHist(closes: number[]): number[] {
  return calculateMACD(closes, 8, 17, 9).histogram;
}

interface Entry {
  coin: string; type: "LONG" | "SHORT"; time: number;
  entry: number; sl: number; hist: number;
}

function collectEntries(): Entry[] {
  const cutoff = Date.now() - 30 * 86_400_000;
  const all: Entry[] = [];
  for (const coin of PAIRS) {
    const k15 = loadTf(coin, "15m").filter((k) => k.closeTime >= cutoff);
    const k4h = loadTf(coin, "4h");
    const k3m = loadTf(coin, "3m");
    const h4 = macdHist(k4h.map((k) => k.close));
    const sigs = scanReversalSignals(k15, k4h, 10, "macd", 41, 12);
    for (const sig of sigs) {
      if (!sig.structurePrice) continue;
      const upTo = k3m.filter((k) => k.closeTime <= sig.time);
      if (upTo.length >= 40) {
        const c = checkEma3mFilter(upTo, sig.type, 31);
        if (!c.confirmed) continue;
      }
      const hIdx = k4h.findIndex((k) => k.openTime <= sig.time && k.closeTime > sig.time);
      const hist = hIdx >= 0 && !isNaN(h4[hIdx]) ? h4[hIdx] : 0;
      const slip = sig.price * (SLIP_PCT / 100);
      all.push({
        coin, type: sig.type as "LONG" | "SHORT", time: sig.time,
        entry: sig.type === "LONG" ? sig.price + slip : sig.price - slip,
        sl: sig.structurePrice, hist,
      });
    }
  }
  all.sort((a, b) => a.time - b.time);
  return all;
}

interface TrailCfg { lockStart: number; lockStep?: number; giveback?: number } // giveback: lock = max(lockStart, peak × (1−g))

interface ExitResult { combinedR: number; time: number; reason: string }

function walk(
  k: Kline[], startIdx: number, type: "LONG" | "SHORT", entry: number, sl: number,
  trail: TrailCfg, scaleOut: boolean,
): ExitResult {
  const risk = Math.abs(entry - sl);
  const dir = type === "LONG" ? 1 : -1;
  const rOf = (px: number) => ((px - entry) * dir) / risk;
  const TP1_R = 1.5;

  let tp1Done = false, tp1R_ = 0, peakR = 0, stop = sl;

  for (let i = startIdx; i < k.length; i++) {
    const bar = k[i];
    const fav = type === "LONG" ? bar.high : bar.low;
    const adv = type === "LONG" ? bar.low : bar.high;
    const peakBefore = peakR;

    const slHit = type === "LONG" ? adv <= stop : adv >= stop;
    if (slHit) {
      const stopR = rOf(stop);
      const combined = tp1Done ? 0.5 * tp1R_ + 0.5 * stopR : stopR;
      return { combinedR: combined, time: bar.closeTime, reason: tp1Done && stopR <= 0 ? "BE" : "SL" };
    }
    peakR = Math.max(peakR, rOf(fav));

    if (scaleOut && !tp1Done) {
      const tp1Px = entry + dir * TP1_R * risk;
      const hit = type === "LONG" ? fav >= tp1Px : fav <= tp1Px;
      if (hit) { tp1Done = true; tp1R_ = TP1_R; stop = entry; }
    }

    // Runner exit: step lock or giveback trail
    let lockR: number | null = null;
    if (trail.giveback != null) {
      if (peakR >= trail.lockStart) lockR = Math.max(trail.lockStart, peakR * (1 - trail.giveback));
    } else if (peakR >= trail.lockStart) {
      lockR = Math.min(trail.lockStart + Math.floor((peakR - trail.lockStart) / (trail.lockStep ?? 1.5)) * (trail.lockStep ?? 1.5), MAX_TARGET_R);
    }
    if (lockR != null && peakR === peakBefore) {
      if (lockR >= MAX_TARGET_R) lockR = MAX_TARGET_R;
      const lockPx = entry + dir * lockR * risk;
      const lockHit = type === "LONG" ? adv <= lockPx : adv >= lockPx;
      if (lockHit) {
        const lockRr = rOf(lockPx);
        const combined = tp1Done ? 0.5 * tp1R_ + 0.5 * lockRr : lockRr;
        return { combinedR: combined, time: bar.closeTime, reason: "Lock" };
      }
    }
  }
  const lastR = rOf(k[k.length - 1].close);
  const combined = tp1Done ? 0.5 * tp1R_ + 0.5 * lastR : lastR;
  return { combinedR: combined, time: k[k.length - 1].closeTime, reason: "EOD" };
}

const MODES: { label: string; trail: TrailCfg; scaleOut: boolean; macdFilter?: boolean }[] = [
  { label: "A ratchet (orig)", trail: { lockStart: 3, lockStep: 1.5 }, scaleOut: false },
  { label: "B scaleout step3R", trail: { lockStart: 3, lockStep: 1.5 }, scaleOut: true },
  { label: "E scaleout giveback25", trail: { lockStart: 3, giveback: 0.25 }, scaleOut: true },
  { label: "F scaleout giveback33", trail: { lockStart: 3, giveback: 0.33 }, scaleOut: true },
  { label: "G scaleout lock4/2R", trail: { lockStart: 4, lockStep: 2 }, scaleOut: true },
  { label: "H giveback25 + MACDstr", trail: { lockStart: 3, giveback: 0.25 }, scaleOut: true, macdFilter: true },
];

function runMode(mode: typeof MODES[number], entries: Entry[]) {
  const trades: { pnlUsd: number; r: number; fees: number; reason: string }[] = [];
  let equity = STARTING_CAPITAL, peak = equity, maxDD = 0;
  let busyUntil = 0;

  const histVals = entries.map((e) => Math.abs(e.hist)).sort((a, b) => a - b);
  const histMedian = histVals.length ? histVals[Math.floor(histVals.length / 2)] : 0;

  for (const sig of entries) {
    if (mode.macdFilter && Math.abs(sig.hist) <= histMedian) continue;
    if (sig.time < busyUntil) continue;
    const k15 = loadTf(sig.coin, "15m");
    const startIdx = k15.findIndex((k) => k.openTime >= sig.time);
    if (startIdx < 0) continue;

    const risk = Math.abs(sig.entry - sig.sl);
    if (risk <= 0) continue;
    const size = (equity * RISK_PCT) / risk;
    const notional = size * sig.entry;
    const feeRate = (FEE_MAP[sig.coin]?.taker ?? 0.05) / 100;
    const entryFee = notional * feeRate;

    const exit = walk(k15, startIdx, sig.type, sig.entry, sig.sl, mode.trail, mode.scaleOut);

    const exitPx = sig.entry + exit.combinedR * risk * (sig.type === "LONG" ? 1 : -1);
    const grossPnl = exit.combinedR * risk * size;
    const exitFee = size * Math.abs(exitPx) * feeRate;
    const funding = notional * FUNDING_PER_8H * (Math.max(0, exit.time - sig.time) / (8 * 3600_000));
    const fees = entryFee + exitFee + funding;
    const pnl = grossPnl - fees;

    equity += pnl;
    peak = Math.max(peak, equity);
    maxDD = Math.max(maxDD, ((peak - equity) / peak) * 100);
    busyUntil = exit.time;
    trades.push({ pnlUsd: pnl, r: pnl / (equity * RISK_PCT || 1), fees, reason: exit.reason });
  }
  return { trades, final: equity, maxDD };
}

function main() {
  console.log("═══════════════════════════════════════════════════════════════════");
  console.log("  AVG-R LAB — raising average R above +0.33R");
  console.log("  8 pairs · 30d · $150 · friction-inclusive · identical signals");
  console.log("═══════════════════════════════════════════════════════════════════");

  const entries = collectEntries();
  console.log(`  ${entries.length} signals passed all filters\n`);

  for (const mode of MODES) {
    const { trades, final, maxDD } = runMode(mode, entries);
    const wins = trades.filter((t) => t.pnlUsd > 0);
    const gw = wins.reduce((s, t) => s + t.pnlUsd, 0);
    const gl = Math.abs(trades.filter((t) => t.pnlUsd < 0).reduce((s, t) => s + t.pnlUsd, 0));
    const pf = gl > 0 ? gw / gl : gw > 0 ? Infinity : 0;
    const avgR = trades.length ? trades.reduce((s, t) => s + t.r, 0) / trades.length : 0;
    const fees = trades.reduce((s, t) => s + t.fees, 0);
    const bestR = trades.length ? Math.max(...trades.map((t) => t.r)) : 0;

    console.log(`  ── ${mode.label} ──`);
    console.log(
      `    trades ${trades.length} · WIN ${trades.length ? ((wins.length / trades.length) * 100).toFixed(0) : "—"}% · PF ${pf === Infinity ? "∞" : pf.toFixed(2)} · AVG R ${avgR >= 0 ? "+" : ""}${avgR.toFixed(2)}R · best +${bestR.toFixed(1)}R`
    );
    console.log(
      `    final $${final.toFixed(2)} (${final / STARTING_CAPITAL - 1 >= 0 ? "+" : ""}${((final / STARTING_CAPITAL - 1) * 100).toFixed(1)}%) · maxDD -${maxDD.toFixed(1)}% · fees $${fees.toFixed(1)}`
    );
  }
  console.log("═══════════════════════════════════════════════════════════════════");
}

main();
