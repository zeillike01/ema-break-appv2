/**
 * 5M EXIT LAB — does managing exits on 5m bars improve the 15m strategy?
 *
 * Self-contained A/B/C test. NOTHING touches the live bot or shared config.
 *
 * Entries are IDENTICAL in all variants — the proven 15m config:
 *   EMA41 break · LB10 left pivots · 4H MACD filter · 3m EMA31 confirm
 *   · structure SL · 2.5% risk · ratchet 3R lock → 1.5R steps → 20R cap
 *
 * Variants:
 *   A (control): exits checked on 15m bar closes — current live behavior
 *   B:           exits checked on 5m bars (SL + ratchet both on 5m)
 *   C (hybrid):  ratchet lock exits on 5m, structure SL still on 15m
 *
 * Hypothesis: 5m exits bank winners closer to the peak and register stops
 * sooner; risk is 5m noise wicks triggering premature lock-outs / stop-outs.
 *
 * Runs on the 5 pairs with full 30d 5m history (INJ/FARTCOIN/ARB capped
 * at ~7d by MEXC). Same window for all variants — fair A/B/C.
 *
 * Usage: bun run src/lib/run-5m-exit-lab.ts
 */

import { scanReversalSignals, checkEma3mFilter } from "./strategy";
import * as fs from "fs";
import * as path from "path";

type Kline = {
  openTime: number; open: number; high: number; low: number; close: number;
  volume: number; closeTime: number; quoteVolume: number; trades: number; isClosed: boolean;
};

const PAIRS = ["SOL", "ADA", "PEPE", "AVAX", "NEAR"];
const CACHE_TAG = new Date().toISOString().slice(0, 10);
const STARTING_CAPITAL = 150;
const RISK_PCT = 0.025;
const LOCK_START_R = 3;
const LOCK_STEP_R = 1.5;
const MAX_TARGET_R = 20;
const SLIP_PCT = 0.05;
const FUNDING_PER_8H = 0.0001;

const FEE_MAP: Record<string, { taker: number }> = {
  SOL: { taker: 0.04 }, ADA: { taker: 0.06 }, PEPE: { taker: 0.06 },
  AVAX: { taker: 0.04 }, NEAR: { taker: 0.06 },
};

function loadTf(coin: string, tf: string): Kline[] {
  const p = path.join("/tmp", `revsweep-${coin}-${tf}-${CACHE_TAG}.json`);
  const sp = path.join("/tmp", `screen-${CACHE_TAG}-${coin}-${tf === "4h" ? "4h" : "15m"}.json`);
  const f = fs.existsSync(p) ? p : sp;
  return JSON.parse(fs.readFileSync(f, "utf-8")) as Kline[];
}

interface Entry {
  coin: string; type: "LONG" | "SHORT"; time: number; price: number;
  entry: number; sl: number; idx15: number;
}

function collectEntries(): Entry[] {
  const all: Entry[] = [];
  const cutoff = Date.now() - 30 * 86_400_000;
  for (const coin of PAIRS) {
    // Match the engine: 30d signal window on the 15m file
    const k15raw = loadTf(coin, "15m");
    const k15 = k15raw.filter((k) => k.closeTime >= cutoff);
    const k4h = loadTf(coin, "4h");
    const k3m = loadTf(coin, "3m");
    const k5 = loadTf(coin, "5m");
    const k5Start = k5.length ? k5[0].openTime : Infinity; // 5m coverage begins here
    const sigs = scanReversalSignals(k15, k4h, 10, "macd", 41, 12);
    for (const sig of sigs) {
      if (!sig.structurePrice) continue;
      if (sig.time < k5Start) continue; // keep only signals inside 5m coverage — same set for A/B/C
      const upTo = k3m.filter((k) => k.closeTime <= sig.time);
      if (upTo.length >= 40) {
        const c = checkEma3mFilter(upTo, sig.type, 31);
        if (!c.confirmed) continue;
      }
      const slip = sig.price * (SLIP_PCT / 100);
      const entry = sig.type === "LONG" ? sig.price + slip : sig.price - slip;
      all.push({
        coin, type: sig.type as "LONG" | "SHORT", time: sig.time, price: sig.price,
        entry, sl: sig.structurePrice,
        idx15: k15.findIndex((k) => k.openTime >= sig.time),
      });
    }
  }
  all.sort((a, b) => a.time - b.time);
  return all;
}

type ExitMode = "A-15m" | "B-5m" | "C-hybrid";

function walkExit(
  k: Kline[], startIdx: number, type: "LONG" | "SHORT", entry: number, sl: number,
  slBars: Kline[] | null, slStartIdx: number,
): { price: number; time: number; reason: string; peakR: number } {
  const risk = Math.abs(entry - sl);
  const rOf = (px: number) => ((px - entry) * (type === "LONG" ? 1 : -1)) / risk;
  let peakR = 0;

  for (let i = startIdx + 1; i < k.length; i++) {
    const bar = k[i];
    const fav = type === "LONG" ? bar.high : bar.low;
    const adv = type === "LONG" ? bar.low : bar.high;
    const peakBefore = peakR;

    // SL check: on slBars (variant C) if given, else on the walk bars
    if (slBars) {
      // advance SL bars up to this bar's close
      while (slStartIdx < slBars.length && slBars[slStartIdx].closeTime <= bar.closeTime) {
        const sb = slBars[slStartIdx];
        const sAdv = type === "LONG" ? sb.low : sb.high;
        const slHit = type === "LONG" ? sAdv <= sl : sAdv >= sl;
        if (slHit) return { price: sl, time: sb.closeTime, reason: "SL", peakR };
        const sFav = type === "LONG" ? sb.high : sb.low;
        peakR = Math.max(peakR, rOf(sFav));
        slStartIdx++;
      }
    } else {
      const slHit = type === "LONG" ? adv <= sl : adv >= sl;
      if (slHit) return { price: sl, time: bar.closeTime, reason: "SL", peakR };
      peakR = Math.max(peakR, rOf(fav));
    }

    // Lock exit — but never on the bar that RAISED the peak (no same-bar
    // lookahead: the lock level is only actionable once set by a completed bar)
    if (peakR >= LOCK_START_R && peakR === peakBefore) {
      const lock = Math.min(
        LOCK_START_R + Math.floor((peakR - LOCK_START_R) / LOCK_STEP_R) * LOCK_STEP_R,
        MAX_TARGET_R,
      );
      if (lock >= MAX_TARGET_R)
        return { price: entry + (type === "LONG" ? 1 : -1) * MAX_TARGET_R * risk, time: bar.closeTime, reason: "Cap", peakR };
      const lockPx = entry + (type === "LONG" ? 1 : -1) * lock * risk;
      const lockHit = type === "LONG" ? adv <= lockPx : adv >= lockPx;
      if (lockHit) return { price: lockPx, time: bar.closeTime, reason: "Lock", peakR };
    }
  }
  const last = k[k.length - 1];
  return { price: last.close, time: last.closeTime, reason: "EOD", peakR };
}

function runMode(mode: ExitMode, entries: Entry[]) {
  const trades: { pnlUsd: number; r: number; fees: number; holdMs: number; reason: string; peakR: number }[] = [];
  let equity = STARTING_CAPITAL, peak = equity, maxDD = 0;
  let busyUntil = 0;

  for (const sig of entries) {
    if (sig.time < busyUntil) continue;
    // Always resolve indices BY TIME on the raw arrays — never reuse indices
    // computed on differently-filtered arrays.
    const k15 = loadTf(sig.coin, "15m");
    const i15 = k15.findIndex((k) => k.openTime >= sig.time);
    if (i15 < 0) continue;
    let k5: Kline[] | null = null;
    if (mode !== "A-15m") {
      k5 = loadTf(sig.coin, "5m");
      if (!k5 || k5.length < 100) continue;
    }

    const risk = Math.abs(sig.entry - sig.sl);
    if (risk <= 0) continue;
    const size = (equity * RISK_PCT) / risk;
    const notional = size * sig.entry;
    const feeRate = (FEE_MAP[sig.coin]?.taker ?? 0.05) / 100;
    const entryFee = notional * feeRate;

    let exit: { price: number; time: number; reason: string; peakR: number };
    if (mode === "A-15m" || !k5) {
      exit = walkExit(k15, i15, sig.type, sig.entry, sig.sl, null, 0);
    } else {
      const idx5 = k5.findIndex((k) => k.closeTime >= sig.time);
      if (idx5 < 0) continue;
      if (mode === "B-5m") {
        exit = walkExit(k5, idx5, sig.type, sig.entry, sig.sl, null, 0);
      } else {
        // C-hybrid: ratchet on 5m, SL on 15m
        exit = walkExit(k5, idx5, sig.type, sig.entry, sig.sl, k15, i15);
      }
    }

    const exitSlip = exit.price * (SLIP_PCT / 100);
    const exitAdj = sig.type === "LONG" ? exit.price - exitSlip : exit.price + exitSlip;
    const grossPnl = (exitAdj - sig.entry) * size * (sig.type === "LONG" ? 1 : -1);
    const exitFee = size * exitAdj * feeRate;
    const funding = notional * FUNDING_PER_8H * (Math.max(0, exit.time - sig.time) / (8 * 3600_000));
    const fees = entryFee + exitFee + funding;
    const pnl = grossPnl - fees;

    equity += pnl;
    peak = Math.max(peak, equity);
    maxDD = Math.max(maxDD, ((peak - equity) / peak) * 100);
    busyUntil = exit.time;
    trades.push({
      pnlUsd: pnl, r: pnl / (equity * RISK_PCT || 1), fees,
      holdMs: exit.time - sig.time, reason: exit.reason, peakR: exit.peakR,
    });
  }
  return { trades, final: equity, maxDD };
}

function main() {
  console.log("═══════════════════════════════════════════════════════════════════");
  console.log("  5M EXIT LAB — same 15m entries, three exit engines");
  console.log("  5 pairs · 30d · $150 · friction-inclusive · identical entries");
  console.log("═══════════════════════════════════════════════════════════════════");

  const entries = collectEntries();
  console.log(`  ${entries.length} entries generated (identical across variants)\n`);

  for (const mode of ["A-15m", "B-5m", "C-hybrid"] as ExitMode[]) {
    const { trades, final, maxDD } = runMode(mode, entries);
    const wins = trades.filter((t) => t.pnlUsd > 0);
    const gw = wins.reduce((s, t) => s + t.pnlUsd, 0);
    const gl = Math.abs(trades.filter((t) => t.pnlUsd <= 0).reduce((s, t) => s + t.pnlUsd, 0));
    const pf = gl > 0 ? gw / gl : gw > 0 ? Infinity : 0;
    const avgR = trades.length ? trades.reduce((s, t) => s + t.r, 0) / trades.length : 0;
    const fees = trades.reduce((s, t) => s + t.fees, 0);
    const avgHoldH = trades.length ? trades.reduce((s, t) => s + t.holdMs, 0) / trades.length / 3600_000 : 0;
    const lockExits = trades.filter((t) => t.reason === "Lock").length;
    const slExits = trades.filter((t) => t.reason === "SL").length;

    console.log(`  ── ${mode} ──`);
    console.log(
      `    trades ${trades.length} · WR ${trades.length ? ((wins.length / trades.length) * 100).toFixed(0) : "—"}% · PF ${pf === Infinity ? "∞" : pf.toFixed(2)} · avg ${avgR >= 0 ? "+" : ""}${avgR.toFixed(2)}R · fees $${fees.toFixed(1)}`
    );
    console.log(
      `    final $${final.toFixed(2)} (${final / STARTING_CAPITAL - 1 >= 0 ? "+" : ""}${((final / STARTING_CAPITAL - 1) * 100).toFixed(1)}%) · maxDD -${maxDD.toFixed(1)}% · avg hold ${avgHoldH.toFixed(1)}h · exits: ${lockExits} lock / ${slExits} SL`
    );
  }
  console.log("═══════════════════════════════════════════════════════════════════");
}

main();
