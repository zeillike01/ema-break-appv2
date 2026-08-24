/**
 * 5-MINUTE TUNING LAB — can the 5m entry TF be made profitable?
 *
 * Self-contained research script. Imports only strategy math from
 * ./strategy; implements its own portfolio walker + exit engine.
 * NOTHING here touches the live bot or shared config.
 *
 * Why raw 5m failed (TF sweep): LB10 pivots on 5m are 50-minute swings
 * (noise), EMA41 on 5m is a 3.4h trend (chop), and 72 trades pay ~2x
 * the fees of the 15m book for half the edge.
 *
 * The fix hypothesis: keep the same TIME significance as the winning
 * 15m config by scaling bar-count parameters x3:
 *   LB10 (150min)  → LB30      · EMA41 (10h) → EMA123
 *   maxAge 12 (3h) → maxAge 36
 * Then sweep around that point.
 *
 * Runs on the 5 pairs with full 30d 5m history (INJ/FARTCOIN/ARB are
 * capped at ~7d by MEXC history limits).
 *
 * Usage: bun run src/lib/run-5m-lab.ts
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
const LOCK_STEP_R = 1.5;
const MAX_TARGET_R = 20;
const SLIP_PCT = 0.05; // per side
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

interface LabConfig {
  label: string;
  lb: number;
  ema: number;
  maxAge: number;
  confirmTf: string | null;
  lockStartR: number;
}

const CONFIGS: LabConfig[] = [
  { label: "EMA164 LB30 (r1 best)", lb: 30, ema: 164, maxAge: 36, confirmTf: "3m", lockStartR: 3 },
  { label: "EMA205 LB30", lb: 30, ema: 205, maxAge: 36, confirmTf: "3m", lockStartR: 3 },
  { label: "EMA246 LB30", lb: 30, ema: 246, maxAge: 36, confirmTf: "3m", lockStartR: 3 },
  { label: "EMA300 LB30", lb: 30, ema: 300, maxAge: 36, confirmTf: "3m", lockStartR: 3 },
  { label: "EMA205 LB40", lb: 40, ema: 205, maxAge: 48, confirmTf: "3m", lockStartR: 3 },
  { label: "EMA164 LB40", lb: 40, ema: 164, maxAge: 48, confirmTf: "3m", lockStartR: 3 },
  { label: "EMA205 no confirm", lb: 30, ema: 205, maxAge: 36, confirmTf: null, lockStartR: 3 },
  { label: "EMA164 no confirm", lb: 30, ema: 164, maxAge: 36, confirmTf: null, lockStartR: 3 },
];

interface Trade {
  coin: string; type: "LONG" | "SHORT";
  r: number; pnlUsd: number; fees: number; holdMs: number;
}

function runConfig(cfg: LabConfig): { trades: Trade[]; final: number; maxDD: number } {
  const trades: Trade[] = [];
  let equity = STARTING_CAPITAL;
  let peak = equity, maxDD = 0;

  // Collect signals per pair
  interface Pending {
    coin: string; type: "LONG" | "SHORT"; time: number; entryIdx: number;
    entry: number; sl: number;
  }
  const all: Pending[] = [];

  for (const coin of PAIRS) {
    const k5 = loadTf(coin, "5m");
    const k4h = loadTf(coin, "4h");
    const kc = cfg.confirmTf ? loadTf(coin, cfg.confirmTf) : [];

    const sigs = scanReversalSignals(k5, k4h, cfg.lb, "macd", cfg.ema, cfg.maxAge);
    for (const sig of sigs) {
      if (!sig.structurePrice) continue;
      // Confirm gate at signal time (no lookahead)
      if (kc.length) {
        const upTo = kc.filter((k) => k.closeTime <= sig.time);
        if (upTo.length >= 40) {
          const c = checkEma3mFilter(upTo, sig.type, 31);
          if (!c.confirmed) continue;
        }
      }
      const slip = sig.price * (SLIP_PCT / 100);
      const entry = sig.type === "LONG" ? sig.price + slip : sig.price - slip;
      all.push({
        coin, type: sig.type as "LONG" | "SHORT", time: sig.time,
        entryIdx: k5.findIndex((k) => k.openTime >= sig.time),
        entry, sl: sig.structurePrice,
      });
    }
  }
  all.sort((a, b) => a.time - b.time);

  // Walk chronologically, one position at a time
  let busyUntil = 0;
  for (const sig of all) {
    if (sig.time < busyUntil) continue; // position open — skip
    const k5 = loadTf(sig.coin, "5m");
    const risk = Math.abs(sig.entry - sig.sl);
    if (risk <= 0 || sig.entryIdx < 0) continue;
    const size = (equity * RISK_PCT) / risk; // coins
    const notional = size * sig.entry;
    const feeRate = (FEE_MAP[sig.coin]?.taker ?? 0.05) / 100;
    const entryFee = notional * feeRate;

    let exitPrice = 0, exitTime = 0, reason = "";
    for (let i = sig.entryIdx + 1; i < k5.length; i++) {
      const bar = k5[i];
      const fav = sig.type === "LONG" ? bar.high : bar.low;
      const adv = sig.type === "LONG" ? bar.low : bar.high;
      const rOf = (px: number) => (((px - sig.entry) * (sig.type === "LONG" ? 1 : -1)) / risk);

      // Adverse first (conservative)
      const slHit = sig.type === "LONG" ? adv <= sig.sl : adv >= sig.sl;
      if (slHit) { exitPrice = sig.sl; exitTime = bar.closeTime; reason = "SL"; break; }

      // Ratchet: peak tracking + lock exit
      const peakR = rOf(fav);
      if (peakR >= cfg.lockStartR) {
        const lock = Math.min(
          cfg.lockStartR + Math.floor((peakR - cfg.lockStartR) / LOCK_STEP_R) * LOCK_STEP_R,
          MAX_TARGET_R,
        );
        if (lock >= MAX_TARGET_R) { exitPrice = sig.entry * (1 + (sig.type === "LONG" ? 1 : -1) * MAX_TARGET_R * (risk / sig.entry)); exitTime = bar.closeTime; reason = "Cap"; break; }
        const lockPx = sig.entry + (sig.type === "LONG" ? 1 : -1) * lock * risk;
        const lockHit = sig.type === "LONG" ? adv <= lockPx : adv >= lockPx;
        if (lockHit) { exitPrice = lockPx; exitTime = bar.closeTime; reason = "Lock"; break; }
      }
      exitPrice = bar.close; exitTime = bar.closeTime; reason = "EOD";
    }
    if (!exitTime) { exitPrice = k5[k5.length - 1].close; exitTime = k5[k5.length - 1].closeTime; reason = "EOD"; }

    const exitSlip = exitPrice * (SLIP_PCT / 100);
    const exitAdj = sig.type === "LONG" ? exitPrice - exitSlip : exitPrice + exitSlip;
    const grossPnl = (exitAdj - sig.entry) * size * (sig.type === "LONG" ? 1 : -1);
    const exitFee = size * exitAdj * feeRate;
    const funding = notional * FUNDING_PER_8H * (Math.max(0, exitTime - sig.time) / (8 * 3600_000));
    const fees = entryFee + exitFee + funding;
    const pnl = grossPnl - fees;

    equity += pnl;
    peak = Math.max(peak, equity);
    maxDD = Math.max(maxDD, ((peak - equity) / peak) * 100);
    busyUntil = exitTime;

    const r = pnl / (equity * RISK_PCT > 0 ? equity * RISK_PCT : 1);
    trades.push({ coin: sig.coin, type: sig.type, r, pnlUsd: pnl, fees, holdMs: exitTime - sig.time });
  }

  return { trades, final: equity, maxDD };
}

function main() {
  console.log("═══════════════════════════════════════════════════════════════════");
  console.log("  5M TUNING LAB — can 5m be saved?  (5 pairs, 30d, $150, friction)");
  console.log("  Pairs: " + PAIRS.join(", "));
  console.log("═══════════════════════════════════════════════════════════════════");

  const results = CONFIGS.map((cfg) => ({ cfg, ...runConfig(cfg) }));

  console.log("\n  " + "Config".padEnd(24) + "Trades".padStart(7) + "WR%".padStart(7) + "PF".padStart(6) + "AvgR".padStart(8) + "Fees".padStart(8) + "Final".padStart(8) + "Return".padStart(9) + "MaxDD".padStart(7));
  for (const { cfg, trades, final, maxDD } of results) {
    const wins = trades.filter((t) => t.pnlUsd > 0);
    const gw = wins.reduce((s, t) => s + t.pnlUsd, 0);
    const gl = Math.abs(trades.filter((t) => t.pnlUsd <= 0).reduce((s, t) => s + t.pnlUsd, 0));
    const pf = gl > 0 ? gw / gl : gw > 0 ? Infinity : 0;
    const avgR = trades.length ? trades.reduce((s, t) => s + t.r, 0) / trades.length : 0;
    const fees = trades.reduce((s, t) => s + t.fees, 0);
    console.log(
      "  " + cfg.label.padEnd(24) +
      String(trades.length).padStart(7) +
      (trades.length ? (wins.length / trades.length * 100).toFixed(0) + "%" : "—").padStart(7) +
      (pf === Infinity ? "∞" : pf.toFixed(2)).padStart(6) +
      ((avgR >= 0 ? "+" : "") + avgR.toFixed(2) + "R").padStart(8) +
      ("$" + fees.toFixed(1)).padStart(8) +
      ("$" + final.toFixed(0)).padStart(8) +
      ((final / STARTING_CAPITAL - 1 >= 0 ? "+" : "") + ((final / STARTING_CAPITAL - 1) * 100).toFixed(1) + "%").padStart(9) +
      ("-" + maxDD.toFixed(1) + "%").padStart(7)
    );
  }
  console.log("═══════════════════════════════════════════════════════════════════");
}

main();
