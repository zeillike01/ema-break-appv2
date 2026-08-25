/**
 * RETEST ENTRY LAB — confirmation entry vs limit-at-EMA retest entry
 *
 * Self-contained A/B/C test. NOTHING touches the live bot or shared config.
 *
 * Identical for all variants — the proven signal set:
 *   15m reversal · EMA41 break · LB10 left pivots · 4H MACD filter ·
 *   3m EMA31 confirm at signal time · structure SL · ratchet 3R → 1.5R → 20R
 *   · 2.5% risk · one position/order at a time · 8 pairs · 30d
 *
 * Variants:
 *   A (control): enter at signal close (taker) — current live behavior
 *   B: limit @ EMA41 at signal, expires after 12 bars (3h) — maker entry
 *   C: limit @ EMA41 at signal, expires after 24 bars (6h) — maker entry
 *
 * Why retest should win: ~67% of winners pull back before running (our own
 * retrace study). Filling on the pullback = entry closer to the structure SL
 * → same 2.5% risk buys a bigger position → every move = more R. Cost: the
 * strongest reversals never retest → missed trades.
 *
 * Usage: bun run src/lib/run-retest-lab.ts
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

const FEE_MAP: Record<string, { taker: number; maker: number }> = {
  SOL: { taker: 0.04, maker: 0.02 }, ADA: { taker: 0.06, maker: 0.02 },
  PEPE: { taker: 0.06, maker: 0.02 }, AVAX: { taker: 0.04, maker: 0.02 },
  NEAR: { taker: 0.06, maker: 0.02 }, INJ: { taker: 0.04, maker: 0.02 },
  FARTCOIN: { taker: 0.06, maker: 0.02 }, ARB: { taker: 0.06, maker: 0.02 },
};

function loadTf(coin: string, tf: string): Kline[] {
  const p = path.join("/tmp", `revsweep-${coin}-${tf}-${CACHE_TAG}.json`);
  const sp = path.join("/tmp", `screen-${CACHE_TAG}-${coin}-${tf === "4h" ? "4h" : "15m"}.json`);
  const f = fs.existsSync(p) ? p : sp;
  return JSON.parse(fs.readFileSync(f, "utf-8")) as Kline[];
}

interface Entry {
  coin: string; type: "LONG" | "SHORT"; time: number; price: number;
  entry: number; sl: number; retestLevel: number;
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
        coin, type: sig.type as "LONG" | "SHORT", time: sig.time, price: sig.price,
        entry: sig.type === "LONG" ? sig.price + slip : sig.price - slip,
        sl: sig.structurePrice,
        retestLevel: sig.ema50, // EMA41 value at signal bar — the break level
      });
    }
  }
  all.sort((a, b) => a.time - b.time);
  return all;
}

// Ratchet exit walk (no same-bar lookahead on the lock)
function walkExit(
  k: Kline[], startIdx: number, type: "LONG" | "SHORT", entry: number, sl: number,
): { price: number; time: number; reason: string } {
  const risk = Math.abs(entry - sl);
  const rOf = (px: number) => ((px - entry) * (type === "LONG" ? 1 : -1)) / risk;
  let peakR = 0;

  for (let i = startIdx; i < k.length; i++) {
    const bar = k[i];
    const fav = type === "LONG" ? bar.high : bar.low;
    const adv = type === "LONG" ? bar.low : bar.high;
    const peakBefore = peakR;

    const slHit = type === "LONG" ? adv <= sl : adv >= sl;
    if (slHit) return { price: sl, time: bar.closeTime, reason: "SL" };
    peakR = Math.max(peakR, rOf(fav));

    if (peakR >= LOCK_START_R && peakR === peakBefore) {
      const lock = Math.min(
        LOCK_START_R + Math.floor((peakR - LOCK_START_R) / LOCK_STEP_R) * LOCK_STEP_R,
        MAX_TARGET_R,
      );
      const lockPx = entry + (type === "LONG" ? 1 : -1) * lock * risk;
      const lockHit = type === "LONG" ? adv <= lockPx : adv >= lockPx;
      if (lockHit) return { price: lockPx, time: bar.closeTime, reason: lock >= MAX_TARGET_R ? "Cap" : "Lock" };
    }
  }
  const last = k[k.length - 1];
  return { price: last.close, time: last.closeTime, reason: "EOD" };
}

type Mode = "A-confirm" | "B-retest-3h" | "C-retest-6h" | "D-mid-6h" | "E-quarter-6h";

function retestLevelFor(mode: Mode, sig: Entry): number {
  const dir = sig.type === "LONG" ? 1 : -1;
  const depth = (f: number) => sig.price - dir * f * (sig.price - sig.sl); // f=0 → signal close, f=1 → SL
  switch (mode) {
    case "D-mid-6h": return depth(0.5);      // halfway to the SL
    case "E-quarter-6h": return depth(0.25); // 25% of the way to the SL
    default: return sig.retestLevel;          // EMA41 at signal
  }
}

function runMode(mode: Mode, entries: Entry[]) {
  const expiryBars = mode === "B-retest-3h" ? 12 : 24;
  const isRetest = mode !== "A-confirm";

  const trades: { pnlUsd: number; r: number; fees: number; holdMs: number; reason: string; fillVsSignal: number }[] = [];
  let equity = STARTING_CAPITAL, peak = equity, maxDD = 0;
  let busyUntil = 0;
  let filled = 0, missed = 0, stoppedAtFill = 0;

  for (const sig of entries) {
    if (sig.time < busyUntil) continue;
    const k15 = loadTf(sig.coin, "15m");
    const startIdx = k15.findIndex((k) => k.closeTime > sig.time);
    if (startIdx < 0) continue;

    let entryPx = sig.entry, fillTime = sig.time, fillIdx = startIdx;
    const feeRate = (FEE_MAP[sig.coin]?.taker ?? 0.05) / 100;
    let entryFeeRate = feeRate;
    const level = isRetest ? retestLevelFor(mode, sig) : sig.retestLevel;

    if (isRetest) {
      entryFeeRate = (FEE_MAP[sig.coin]?.maker ?? 0.02) / 100;
      // Walk forward looking for a fill at the retest level
      let found = false;
      const maxIdx = Math.min(startIdx + expiryBars, k15.length);
      for (let i = startIdx; i < maxIdx; i++) {
        const bar = k15[i];
        const touched = sig.type === "LONG" ? bar.low <= level : bar.high >= level;
        if (touched) {
          // gap through = better fill
          entryPx = sig.type === "LONG" ? Math.min(level, bar.open) : Math.max(level, bar.open);
          fillTime = bar.closeTime; fillIdx = i; found = true; filled++;
          break;
        }
      }
      if (!found) { missed++; continue; }
    }

    const risk = Math.abs(entryPx - sig.sl);
    if (risk <= 0) continue;
    const size = (equity * RISK_PCT) / risk;
    const notional = size * entryPx;
    const entryFee = notional * entryFeeRate;

    // Conservative: if the fill bar itself also breached SL, stopped immediately
    const fillBar = k15[fillIdx];
    const fillBarSlHit = sig.type === "LONG" ? fillBar.low <= sig.sl : fillBar.high >= sig.sl;
    let exit: { price: number; time: number; reason: string };
    if (isRetest && fillBarSlHit) {
      exit = { price: sig.sl, time: fillBar.closeTime, reason: "SL@fill" };
      stoppedAtFill++;
    } else {
      exit = walkExit(k15, fillIdx + 1, sig.type, entryPx, sig.sl);
    }

    const exitSlip = exit.price * (SLIP_PCT / 100);
    const exitAdj = sig.type === "LONG" ? exit.price - exitSlip : exit.price + exitSlip;
    const grossPnl = (exitAdj - entryPx) * size * (sig.type === "LONG" ? 1 : -1);
    const exitFee = size * exitAdj * feeRate;
    const funding = notional * FUNDING_PER_8H * (Math.max(0, exit.time - fillTime) / (8 * 3600_000));
    const fees = entryFee + exitFee + funding;
    const pnl = grossPnl - fees;

    equity += pnl;
    peak = Math.max(peak, equity);
    maxDD = Math.max(maxDD, ((peak - equity) / peak) * 100);
    busyUntil = exit.time;
    trades.push({
      pnlUsd: pnl, r: pnl / (equity * RISK_PCT || 1), fees,
      holdMs: exit.time - fillTime, reason: exit.reason,
      fillVsSignal: ((entryPx - sig.price) / sig.price) * 100 * (sig.type === "LONG" ? 1 : -1),
    });
  }

  return { trades, final: equity, maxDD, filled, missed, stoppedAtFill };
}

function main() {
  console.log("═══════════════════════════════════════════════════════════════════");
  console.log("  RETEST ENTRY LAB — confirm entry vs limit-at-EMA41 retest");
  console.log("  8 pairs · 30d · $150 · friction-inclusive · identical signals");
  console.log("═══════════════════════════════════════════════════════════════════");

  const entries = collectEntries();
  console.log(`  ${entries.length} signals passed all filters (identical for A/B/C)\n`);

  for (const mode of ["A-confirm", "B-retest-3h", "C-retest-6h", "D-mid-6h", "E-quarter-6h"] as Mode[]) {
    const { trades, final, maxDD, filled, missed, stoppedAtFill } = runMode(mode, entries);
    const wins = trades.filter((t) => t.pnlUsd > 0);
    const gw = wins.reduce((s, t) => s + t.pnlUsd, 0);
    const gl = Math.abs(trades.filter((t) => t.pnlUsd <= 0).reduce((s, t) => s + t.pnlUsd, 0));
    const pf = gl > 0 ? gw / gl : gw > 0 ? Infinity : 0;
    const avgR = trades.length ? trades.reduce((s, t) => s + t.r, 0) / trades.length : 0;
    const fees = trades.reduce((s, t) => s + t.fees, 0);
    const avgFill = trades.length ? trades.reduce((s, t) => s + t.fillVsSignal, 0) / trades.length : 0;

    console.log(`  ── ${mode} ──`);
    console.log(
      `    filled ${filled} · missed ${missed} · stopped-at-fill ${stoppedAtFill} · trades ${trades.length}`
    );
    console.log(
      `    WR ${trades.length ? ((wins.length / trades.length) * 100).toFixed(0) : "—"}% · PF ${pf === Infinity ? "∞" : pf.toFixed(2)} · avg ${avgR >= 0 ? "+" : ""}${avgR.toFixed(2)}R · fees $${fees.toFixed(1)}`
    );
    console.log(
      `    final $${final.toFixed(2)} (${final / STARTING_CAPITAL - 1 >= 0 ? "+" : ""}${((final / STARTING_CAPITAL - 1) * 100).toFixed(1)}%) · maxDD -${maxDD.toFixed(1)}% · avg fill vs signal close ${avgFill >= 0 ? "+" : ""}${avgFill.toFixed(2)}%`
    );
  }
  console.log("═══════════════════════════════════════════════════════════════════");
}

main();
