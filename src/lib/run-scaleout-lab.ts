/**
 * SCALE-OUT LAB — can partial TP + breakeven stop engineer a 60% WR?
 *
 * Self-contained A/B/C/D test. NOTHING touches the live bot or shared config.
 *
 * Identical for all variants — the proven signal set:
 *   15m reversal · EMA41 break · LB10 left pivots · 4H MACD filter ·
 *   3m EMA31 confirm · structure SL · 2.5% risk · 8 pairs · 30d
 *
 * Variants:
 *   A (control): current ratchet — 3R lock → 1.5R steps → 20R cap
 *   B: 50% TP @ +1.5R → SL to breakeven · 50% ratchet 3R/1.5R/20R
 *   C: 50% TP @ +1.0R → SL to breakeven · 50% ratchet 3R/1.5R/20R
 *   D: no partial — SL to breakeven once peak ≥ +1R · full ratchet
 *
 * Hypothesis (from our own studies): 67% of winners retrace 0.2–0.5R before
 * running, and many losers peak ≥ +1.5R before dying. TP1 converts those
 * into small wins; the BE stop converts round-trip losers into scratches.
 * Win rate should climb well above 40% while the runner tail keeps 3R+.
 *
 * Usage: bun run src/lib/run-scaleout-lab.ts
 */

import { scanReversalSignals, checkEma3mFilter } from "./strategy";
import * as fs from "fs";
import * as path from "path";

type Kline = {
  openTime: number; open: number; high: number; low: number; close: number;
  volume: number; closeTime: number; quoteVolume: number; trades: number; isClosed: boolean;
};

const PAIRS = ["SOL", "ADA", "PEPE", "AVAX", "NEAR", "INJ", "FARTCOIN", "ARB"];
const CACHE_TAG = "2026-08-24"; // pin to the day the /tmp cache was fetched
const STARTING_CAPITAL = 150;
const RISK_PCT = 0.025;
const LOCK_START_R = 3;
const LOCK_STEP_R = 1.5;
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

interface Entry {
  coin: string; type: "LONG" | "SHORT"; time: number;
  entry: number; sl: number;
}

function collectEntries(): Entry[] {
  const cutoff = Date.now() - 30 * 86_400_000;
  const all: Entry[] = [];
  for (const coin of PAIRS) {
    const k15 = loadTf(coin, "15m").filter((k) => k.closeTime >= cutoff);
    const k4h = loadTf(coin, "4h");
    const k3m = loadTf(coin, "3m");
    const sigs = scanReversalSignals(k15, k4h, 10, "macd", 41, 12);
    for (const sig of sigs) {
      if (!sig.structurePrice) continue;
      const upTo = k3m.filter((k) => k.closeTime <= sig.time);
      if (upTo.length >= 40) {
        const c = checkEma3mFilter(upTo, sig.type, 31);
        if (!c.confirmed) continue;
      }
      const slip = sig.price * (SLIP_PCT / 100);
      all.push({
        coin, type: sig.type as "LONG" | "SHORT", time: sig.time,
        entry: sig.type === "LONG" ? sig.price + slip : sig.price - slip,
        sl: sig.structurePrice,
      });
    }
  }
  all.sort((a, b) => a.time - b.time);
  return all;
}

type Mode = "A-ratchet" | "B-scaleout-1.5" | "C-scaleout-1.0" | "D-be-only";

interface ExitResult { combinedR: number; time: number; reason: string }

function walkScaleout(
  k: Kline[], startIdx: number, type: "LONG" | "SHORT", entry: number, sl: number,
  mode: Mode,
): ExitResult {
  const risk = Math.abs(entry - sl);
  const dir = type === "LONG" ? 1 : -1;
  const rOf = (px: number) => ((px - entry) * dir) / risk;
  const tp1R = mode === "C-scaleout-1.0" ? 1 : 1.5;
  const hasTp1 = mode === "B-scaleout-1.5" || mode === "C-scaleout-1.0";
  const beTriggerR = mode === "D-be-only" ? 1 : Infinity;

  let tp1Done = false;
  let tp1R_ = 0;
  let peakR = 0;
  let stop = sl;

  for (let i = startIdx; i < k.length; i++) {
    const bar = k[i];
    const fav = type === "LONG" ? bar.high : bar.low;
    const adv = type === "LONG" ? bar.low : bar.high;
    const peakBefore = peakR;

    // SL first (conservative) — full remaining position
    const slHit = type === "LONG" ? adv <= stop : adv >= stop;
    if (slHit) {
      const stopR = rOf(stop);
      const combined = hasTp1 && tp1Done ? 0.5 * tp1R_ + 0.5 * stopR : stopR;
      return { combinedR: combined, time: bar.closeTime, reason: tp1Done && stopR <= 0 ? "BE" : "SL" };
    }
    peakR = Math.max(peakR, rOf(fav));

    // TP1: half off at the limit (fills when touched)
    if (hasTp1 && !tp1Done) {
      const tp1Px = entry + dir * tp1R * risk;
      const hit = type === "LONG" ? fav >= tp1Px : fav <= tp1Px;
      if (hit) {
        tp1Done = true;
        tp1R_ = tp1R;
        stop = entry; // breakeven for the runner
      }
    }

    // D: breakeven activation at +1R peak
    if (mode === "D-be-only" && peakBefore < beTriggerR && peakR >= beTriggerR) {
      stop = entry;
    }

    // Ratchet lock exit for the remaining position
    if (peakR >= LOCK_START_R && peakR === peakBefore) {
      const lock = Math.min(
        LOCK_START_R + Math.floor((peakR - LOCK_START_R) / LOCK_STEP_R) * LOCK_STEP_R,
        MAX_TARGET_R,
      );
      const lockPx = entry + dir * lock * risk;
      const lockHit = type === "LONG" ? adv <= lockPx : adv >= lockPx;
      if (lockHit) {
        const lockR = rOf(lockPx);
        const combined = hasTp1 && tp1Done ? 0.5 * tp1R_ + 0.5 * lockR : lockR;
        return { combinedR: combined, time: bar.closeTime, reason: "Lock" };
      }
    }
  }
  const lastR = rOf(k[k.length - 1].close);
  const combined = hasTp1 && tp1Done ? 0.5 * tp1R_ + 0.5 * lastR : lastR;
  return { combinedR: combined, time: k[k.length - 1].closeTime, reason: "EOD" };
}

function runMode(mode: Mode, entries: Entry[]) {
  const trades: { pnlUsd: number; r: number; holdMs: number; reason: string; fees: number }[] = [];
  let equity = STARTING_CAPITAL, peak = equity, maxDD = 0;
  let busyUntil = 0;

  for (const sig of entries) {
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

    const exit = walkScaleout(k15, startIdx, sig.type, sig.entry, sig.sl, mode);

    const exitSlip = exit.combinedR >= 0 ? 0 : 0; // R-space: slippage folded into entry already
    void exitSlip;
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
    trades.push({ pnlUsd: pnl, r: pnl / (equity * RISK_PCT || 1), holdMs: exit.time - sig.time, reason: exit.reason, fees });
  }
  return { trades, final: equity, maxDD };
}

function main() {
  console.log("═══════════════════════════════════════════════════════════════════");
  console.log("  SCALE-OUT LAB — engineering a higher win rate");
  console.log("  8 pairs · 30d · $150 · friction-inclusive · identical signals");
  console.log("═══════════════════════════════════════════════════════════════════");

  const entries = collectEntries();
  console.log(`  ${entries.length} signals passed all filters (identical for A–D)\n`);

  for (const mode of ["A-ratchet", "B-scaleout-1.5", "C-scaleout-1.0", "D-be-only"] as Mode[]) {
    const { trades, final, maxDD } = runMode(mode, entries);
    const wins = trades.filter((t) => t.pnlUsd > 0);
    const scratches = trades.filter((t) => t.pnlUsd <= 0 && t.pnlUsd > -0.15 * STARTING_CAPITAL * RISK_PCT);
    const losses = trades.filter((t) => t.pnlUsd <= -0.15 * STARTING_CAPITAL * RISK_PCT);
    const gw = wins.reduce((s, t) => s + t.pnlUsd, 0);
    const gl = Math.abs(trades.filter((t) => t.pnlUsd < 0).reduce((s, t) => s + t.pnlUsd, 0));
    const pf = gl > 0 ? gw / gl : gw > 0 ? Infinity : 0;
    const avgR = trades.length ? trades.reduce((s, t) => s + t.r, 0) / trades.length : 0;
    const fees = trades.reduce((s, t) => s + t.fees, 0);

    console.log(`  ── ${mode} ──`);
    console.log(
      `    trades ${trades.length} · WIN ${trades.length ? ((wins.length / trades.length) * 100).toFixed(0) : "—"}% · scratch ${scratches.length} · loss ${losses.length}`
    );
    console.log(
      `    PF ${pf === Infinity ? "∞" : pf.toFixed(2)} · avg ${avgR >= 0 ? "+" : ""}${avgR.toFixed(2)}R · fees $${fees.toFixed(1)} · final $${final.toFixed(2)} (${final / STARTING_CAPITAL - 1 >= 0 ? "+" : ""}${((final / STARTING_CAPITAL - 1) * 100).toFixed(1)}%) · maxDD -${maxDD.toFixed(1)}%`
    );
    const reasons = new Map<string, number>();
    for (const t of trades) reasons.set(t.reason, (reasons.get(t.reason) ?? 0) + 1);
    console.log(`    exits: ${[...reasons.entries()].map(([r, n]) => `${r} ${n}`).join(" · ")}`);
  }
  console.log("═══════════════════════════════════════════════════════════════════");
}

main();
