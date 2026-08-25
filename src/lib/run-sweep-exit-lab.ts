/**
 * SWEEP EXIT LAB — same sweep signals, different take-profit strategies.
 *
 * Compares:
 *   A  FIXED TP 4R   (shadow book's current exit)
 *   B  RATCHET       (main book's exit: lock @3R, 1.5R steps, 20R cap)
 *   C  SCALE-OUT     (50% @ +1.5R → breakeven, 50% ratchet 3R/1.5R/20R)
 *
 * All three share the exact same entry signals — only the exit logic differs.
 * 30 days, 8 pairs, friction-inclusive, single-account compounding at 2.5% risk.
 *
 * Usage: bun run src/lib/run-sweep-exit-lab.ts
 */

import * as fs from "fs";
import * as path from "path";

// ── Types ──
type Kline = {
  openTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  closeTime: number;
};

type Trade = {
  coin: string;
  type: "LONG" | "SHORT";
  entryPrice: number;
  slPrice: number;
  entryTime: number;
  sizeCoin: number;
  leverage: number;
};

type ClosedTrade = Trade & {
  exitPrice: number;
  exitTime: number;
  pnlUsd: number;
  rMultiple: number;
  reason: string;
};

// ── Config ──
const PAIRS = ["SOL", "ADA", "PEPE", "AVAX", "NEAR", "INJ", "FARTCOIN", "ARB"];
const SCAN_LEVERAGE = 50;
const RISK_PCT = 0.025;
const MAX_MARGIN_FRACTION = 0.85;
const MAKER_FEE = 0.02;
const TAKER_FEE = 0.06;
const SLIPPAGE_BPS = 3;
const EXIT_SLIP_EXTRA_BPS = 2;
const FUNDING_PER_8H = 0.0001;

// Sweep signal params (same as shadow book)
const STOP_BUFFER = 0.0005;
const COOLDOWN_BARS = 12; // 3h in 15m bars (12 × 15min = 180min)
const STALE_BARS = 12;    // 30 min max age

// Ratchet params (same as main book)
const RATCHET_LOCK_START = 3;
const RATCHET_LOCK_STEP = 1.5;
const RATCHET_MAX = 20;

// Scale-out params
const SCALEOUT_TP1_R = 1.5;
const SCALEOUT_PCT = 0.5;

const DAYS = parseInt(process.argv[2] || "30");

// ── Cache loading ──
function loadCache(coin: string, tf: string): Kline[] {
  // Find the most recent cache file for this coin/tf (files have date suffixes)
  const prefix = `revsweep-${coin}-${tf}-`;
  const candidates = fs.readdirSync("/tmp").filter((f) => f.startsWith(prefix) && f.endsWith(".json"));
  if (candidates.length === 0) return [];
  candidates.sort(); // alphabetical → latest date last
  const f = path.join("/tmp", candidates[candidates.length - 1]);
  const raw = JSON.parse(fs.readFileSync(f, "utf8")) as any[];
  return raw.map((r) => ({
    openTime: r.openTime ?? r.time,
    open: r.open,
    high: r.high,
    low: r.low,
    close: r.close,
    volume: r.volume ?? r.vol ?? 0,
    closeTime: r.closeTime ?? (r.openTime ?? r.time) + 900_000,
  }));
}

// ── Sweep signal detection (exact port of run-fresh-lab.ts) ──
function detectAllSweepSignals(
  k15: Kline[],
): { type: "LONG" | "SHORT"; entryPrice: number; slPrice: number; stopDist: number; barIdx: number }[] {
  const LB = 3, RIGHT = 3, MAX_AGE = 24;
  const out: { type: "LONG" | "SHORT"; entryPrice: number; slPrice: number; stopDist: number; barIdx: number }[] = [];

  // Precompute pivots once (same as original)
  const swingLows: { idx: number; price: number }[] = [];
  const swingHighs: { idx: number; price: number }[] = [];
  for (let i = LB; i < k15.length - RIGHT; i++) {
    let isL = true, isH = true;
    for (let j = i - LB; j <= i + RIGHT; j++) {
      if (j === i) continue;
      if (k15[j].low <= k15[i].low) isL = false;
      if (k15[j].high >= k15[i].high) isH = false;
    }
    if (isL) swingLows.push({ idx: i, price: k15[i].low });
    if (isH) swingHighs.push({ idx: i, price: k15[i].high });
  }

  let lastSignalIdx = -Infinity;

  for (let i = RIGHT + 1; i < k15.length; i++) {
    if (i - lastSignalIdx < 12) continue; // 3h cooldown
    const bar = k15[i];

    // LONG
    const recentLows = swingLows.filter((s) => s.idx < i && s.idx >= i - MAX_AGE - RIGHT);
    const last4Lows = recentLows.slice(-4);
    const lastLow = last4Lows.length ? last4Lows.reduce((m, s) => (s.price < m.price ? s : m), last4Lows[0]) : undefined;
    if (lastLow && bar.low < lastLow.price && bar.close > lastLow.price) {
      const wick = Math.min(bar.low, lastLow.price);
      const slPrice = wick * (1 - STOP_BUFFER);
      const entryPrice = bar.close;
      const stopDist = entryPrice - slPrice;
      if (stopDist / entryPrice > 0.0015 && stopDist / entryPrice < 0.03) {
        out.push({ type: "LONG", entryPrice, slPrice, stopDist, barIdx: i });
        lastSignalIdx = i;
        continue;
      }
    }

    // SHORT
    const recentHighs = swingHighs.filter((s) => s.idx < i && s.idx >= i - MAX_AGE - RIGHT);
    const last4Highs = recentHighs.slice(-4);
    const lastHigh = last4Highs.length ? last4Highs.reduce((m, s) => (s.price > m.price ? s : m), last4Highs[0]) : undefined;
    if (lastHigh && bar.high > lastHigh.price && bar.close < lastHigh.price) {
      const wick = Math.max(bar.high, lastHigh.price);
      const slPrice = wick * (1 + STOP_BUFFER);
      const entryPrice = bar.close;
      const stopDist = slPrice - entryPrice;
      if (stopDist / entryPrice > 0.0015 && stopDist / entryPrice < 0.03) {
        out.push({ type: "SHORT", entryPrice, slPrice, stopDist, barIdx: i });
        lastSignalIdx = i;
      }
    }
  }
  return out;
}

// ── Friction helpers ──
function applyEntrySlip(price: number, type: "LONG" | "SHORT", coin: string): number {
  const s = SLIPPAGE_BPS / 10_000;
  return type === "LONG" ? price * (1 + s) : price * (1 - s);
}

function calcPnlUsd(
  entryPrice: number,
  exitPrice: number,
  sizeCoin: number,
  type: "LONG" | "SHORT",
  notional: number,
  exitMaker: boolean,
  heldMs: number,
): number {
  const side = type === "LONG" ? 1 : -1;
  const gross = (exitPrice - entryPrice) * sizeCoin * side;
  const exitFeePct = exitMaker ? MAKER_FEE : TAKER_FEE;
  const fees = notional * ((TAKER_FEE + exitFeePct) / 100);
  const windows = Math.floor(heldMs / (8 * 3_600_000));
  const funding = windows * FUNDING_PER_8H * notional;
  return gross - fees - funding;
}

// ── Exit engines ──

/** A: Fixed TP 4R — SL hit or TP hit */
function exitFixedTP(
  trade: Trade,
  bars: Kline[],
  riskDist: number,
): { exitPrice: number; exitTime: number; rMultiple: number; reason: string } {
  const tp = trade.type === "LONG"
    ? trade.entryPrice + 4 * riskDist
    : trade.entryPrice - 4 * riskDist;
  for (const bar of bars) {
    if (trade.type === "LONG") {
      if (bar.low <= trade.slPrice) {
        const slip = (SLIPPAGE_BPS + EXIT_SLIP_EXTRA_BPS) / 10_000;
        return { exitPrice: trade.slPrice * (1 - slip), exitTime: bar.closeTime, rMultiple: -1, reason: "Stop Loss" };
      }
      if (bar.high >= tp) {
        return { exitPrice: tp, exitTime: bar.closeTime, rMultiple: 4, reason: "Take Profit 4R" };
      }
    } else {
      if (bar.high >= trade.slPrice) {
        const slip = (SLIPPAGE_BPS + EXIT_SLIP_EXTRA_BPS) / 10_000;
        return { exitPrice: trade.slPrice * (1 + slip), exitTime: bar.closeTime, rMultiple: -1, reason: "Stop Loss" };
      }
      if (bar.low <= tp) {
        return { exitPrice: tp, exitTime: bar.closeTime, rMultiple: 4, reason: "Take Profit 4R" };
      }
    }
  }
  // Still open at end — force close at last bar
  const last = bars[bars.length - 1];
  const side = trade.type === "LONG" ? 1 : -1;
  const r = ((last.close - trade.entryPrice) * side) / riskDist;
  return { exitPrice: last.close, exitTime: last.closeTime, rMultiple: r, reason: "End of Window" };
}

/** B: Ratchet — lock @3R, 1.5R steps, 20R cap */
function exitRatchet(
  trade: Trade,
  bars: Kline[],
  riskDist: number,
): { exitPrice: number; exitTime: number; rMultiple: number; reason: string } {
  let peakR = 0;
  let lockPrice = 0;
  const maxTarget = trade.type === "LONG"
    ? trade.entryPrice + riskDist * RATCHET_MAX
    : trade.entryPrice - riskDist * RATCHET_MAX;

  for (const bar of bars) {
    if (trade.type === "LONG") {
      if (bar.low <= trade.slPrice) {
        const slip = (SLIPPAGE_BPS + EXIT_SLIP_EXTRA_BPS) / 10_000;
        return { exitPrice: trade.slPrice * (1 - slip), exitTime: bar.closeTime, rMultiple: -1, reason: "Stop Loss" };
      }
      if (lockPrice > 0 && bar.low <= lockPrice) {
        return { exitPrice: lockPrice, exitTime: bar.closeTime, rMultiple: (lockPrice - trade.entryPrice) / riskDist, reason: "Trail Lock" };
      }
      if (bar.high >= maxTarget) {
        return { exitPrice: maxTarget, exitTime: bar.closeTime, rMultiple: RATCHET_MAX, reason: "Max Target" };
      }
      const barR = (bar.high - trade.entryPrice) / riskDist;
      if (barR > peakR) peakR = barR;
      if (peakR >= RATCHET_LOCK_START) {
        const lockR = RATCHET_LOCK_START + Math.floor((peakR - RATCHET_LOCK_START) / RATCHET_LOCK_STEP) * RATCHET_LOCK_STEP;
        const newLock = trade.entryPrice + riskDist * lockR;
        if (newLock > lockPrice) lockPrice = newLock;
      }
    } else {
      if (bar.high >= trade.slPrice) {
        const slip = (SLIPPAGE_BPS + EXIT_SLIP_EXTRA_BPS) / 10_000;
        return { exitPrice: trade.slPrice * (1 + slip), exitTime: bar.closeTime, rMultiple: -1, reason: "Stop Loss" };
      }
      if (lockPrice > 0 && bar.high >= lockPrice) {
        return { exitPrice: lockPrice, exitTime: bar.closeTime, rMultiple: (trade.entryPrice - lockPrice) / riskDist, reason: "Trail Lock" };
      }
      const maxTargetS = trade.entryPrice - riskDist * RATCHET_MAX;
      if (bar.low <= maxTargetS) {
        return { exitPrice: maxTargetS, exitTime: bar.closeTime, rMultiple: RATCHET_MAX, reason: "Max Target" };
      }
      const barR = (trade.entryPrice - bar.low) / riskDist;
      if (barR > peakR) peakR = barR;
      if (peakR >= RATCHET_LOCK_START) {
        const lockR = RATCHET_LOCK_START + Math.floor((peakR - RATCHET_LOCK_START) / RATCHET_LOCK_STEP) * RATCHET_LOCK_STEP;
        const newLock = trade.entryPrice - riskDist * lockR;
        if (lockPrice === 0 || newLock < lockPrice) lockPrice = newLock;
      }
    }
  }
  const last = bars[bars.length - 1];
  const side = trade.type === "LONG" ? 1 : -1;
  const r = ((last.close - trade.entryPrice) * side) / riskDist;
  return { exitPrice: last.close, exitTime: last.closeTime, rMultiple: r, reason: "End of Window" };
}

/** C: Scale-out — 50% at +1.5R → BE, 50% ratchet 3R/1.5R/20R */
function exitScaleout(
  trade: Trade,
  bars: Kline[],
  riskDist: number,
): { exitPrice: number; exitTime: number; rMultiple: number; reason: string } {
  const tp1 = trade.type === "LONG"
    ? trade.entryPrice + SCALEOUT_TP1_R * riskDist
    : trade.entryPrice - SCALEOUT_TP1_R * riskDist;
  const maxTarget = trade.type === "LONG"
    ? trade.entryPrice + riskDist * RATCHET_MAX
    : trade.entryPrice - riskDist * RATCHET_MAX;
  const maxTargetS = trade.type === "LONG" ? maxTarget : trade.entryPrice - riskDist * RATCHET_MAX;

  let tp1Filled = false;
  let peakR = 0;
  let lockPrice = 0;
  let totalR = 0;

  for (const bar of bars) {
    if (trade.type === "LONG") {
      if (bar.low <= trade.slPrice) {
        if (tp1Filled) {
          // SL is at breakeven after TP1
          return { exitPrice: trade.entryPrice, exitTime: bar.closeTime, rMultiple: SCALEOUT_TP1_R * SCALEOUT_PCT, reason: "BE Exit (50%)" };
        }
        const slip = (SLIPPAGE_BPS + EXIT_SLIP_EXTRA_BPS) / 10_000;
        return { exitPrice: trade.slPrice * (1 - slip), exitTime: bar.closeTime, rMultiple: -1, reason: "Stop Loss" };
      }
      if (!tp1Filled && bar.high >= tp1) {
        tp1Filled = true;
        totalR = SCALEOUT_TP1_R * SCALEOUT_PCT;
        // Move SL to breakeven
        (trade as any).slPrice = trade.entryPrice;
      }
      if (lockPrice > 0 && bar.low <= lockPrice) {
        return { exitPrice: lockPrice, exitTime: bar.closeTime, rMultiple: totalR + ((lockPrice - trade.entryPrice) / riskDist) * SCALEOUT_PCT, reason: "Trail Lock (50%)" };
      }
      if (bar.high >= maxTarget) {
        return { exitPrice: maxTarget, exitTime: bar.closeTime, rMultiple: totalR + RATCHET_MAX * SCALEOUT_PCT, reason: "Max Target (50%)" };
      }
      const barR = (bar.high - trade.entryPrice) / riskDist;
      if (barR > peakR) peakR = barR;
      if (peakR >= RATCHET_LOCK_START) {
        const lockR = RATCHET_LOCK_START + Math.floor((peakR - RATCHET_LOCK_START) / RATCHET_LOCK_STEP) * RATCHET_LOCK_STEP;
        const newLock = trade.entryPrice + riskDist * lockR;
        if (newLock > lockPrice) lockPrice = newLock;
      }
    } else {
      if (bar.high >= trade.slPrice) {
        if (tp1Filled) {
          return { exitPrice: trade.entryPrice, exitTime: bar.closeTime, rMultiple: SCALEOUT_TP1_R * SCALEOUT_PCT, reason: "BE Exit (50%)" };
        }
        const slip = (SLIPPAGE_BPS + EXIT_SLIP_EXTRA_BPS) / 10_000;
        return { exitPrice: trade.slPrice * (1 + slip), exitTime: bar.closeTime, rMultiple: -1, reason: "Stop Loss" };
      }
      if (!tp1Filled && bar.low <= tp1) {
        tp1Filled = true;
        totalR = SCALEOUT_TP1_R * SCALEOUT_PCT;
        (trade as any).slPrice = trade.entryPrice;
      }
      if (lockPrice > 0 && bar.high >= lockPrice) {
        return { exitPrice: lockPrice, exitTime: bar.closeTime, rMultiple: totalR + ((trade.entryPrice - lockPrice) / riskDist) * SCALEOUT_PCT, reason: "Trail Lock (50%)" };
      }
      if (bar.low <= maxTargetS) {
        return { exitPrice: maxTargetS, exitTime: bar.closeTime, rMultiple: totalR + RATCHET_MAX * SCALEOUT_PCT, reason: "Max Target (50%)" };
      }
      const barR = (trade.entryPrice - bar.low) / riskDist;
      if (barR > peakR) peakR = barR;
      if (peakR >= RATCHET_LOCK_START) {
        const lockR = RATCHET_LOCK_START + Math.floor((peakR - RATCHET_LOCK_START) / RATCHET_LOCK_STEP) * RATCHET_LOCK_STEP;
        const newLock = trade.entryPrice - riskDist * lockR;
        if (lockPrice === 0 || newLock < lockPrice) lockPrice = newLock;
      }
    }
  }
  const last = bars[bars.length - 1];
  const side = trade.type === "LONG" ? 1 : -1;
  const remainingR = ((last.close - trade.entryPrice) * side) / riskDist * SCALEOUT_PCT;
  return { exitPrice: last.close, exitTime: last.closeTime, rMultiple: totalR + remainingR, reason: "End of Window" };
}

// ── Portfolio walker ──
type ExitFn = (trade: Trade, bars: Kline[], riskDist: number) => { exitPrice: number; exitTime: number; rMultiple: number; reason: string };

function runSweepBook(exitFn: ExitFn, label: string): { trades: ClosedTrade[]; finalBalance: number } {
  const cutoff = Date.now() - DAYS * 86_400_000;
  let balance = 150;

  // 1. Collect ALL signals across ALL pairs, sorted chronologically
  type Sig = { coin: string; type: "LONG" | "SHORT"; entryPrice: number; slPrice: number; stopDist: number; time: number; k15: Kline[]; barIdx: number };
  const allSignals: Sig[] = [];
  for (const coin of PAIRS) {
    const k15 = loadCache(coin, "15m");
    if (k15.length < 80) continue;
    for (const sig of detectAllSweepSignals(k15)) {
      const bar = k15[sig.barIdx];
      if (bar.closeTime < cutoff) continue;
      allSignals.push({ coin, ...sig, time: bar.closeTime, k15, barIdx: sig.barIdx });
    }
  }
  allSignals.sort((a, b) => a.time - b.time);

  // 2. Walk chronologically — ONE POSITION AT A TIME (same as fresh-lab)
  let busyUntil = 0;
  const allTrades: ClosedTrade[] = [];

  for (const sig of allSignals) {
    if (sig.time < busyUntil) continue;

    const entryPrice = applyEntrySlip(sig.entryPrice, sig.type, sig.coin);
    const riskDist = Math.abs(entryPrice - sig.slPrice);
    if (riskDist <= 0) continue;

    // Sizing
    let sizeCoin = (balance * RISK_PCT) / riskDist;
    const maxNotional = balance * MAX_MARGIN_FRACTION * SCAN_LEVERAGE;
    if (sizeCoin * entryPrice > maxNotional) sizeCoin = maxNotional / entryPrice;

    const trade: Trade = {
      coin: sig.coin,
      type: sig.type,
      entryPrice,
      slPrice: sig.slPrice,
      entryTime: sig.time,
      sizeCoin,
      leverage: SCAN_LEVERAGE,
    };

    // Exit: bars after the signal bar, UNLIMITED horizon (same as fresh-lab)
    const futureBars = sig.k15.slice(sig.barIdx + 1);
    if (futureBars.length === 0) continue;

    const exit = exitFn(trade, futureBars, riskDist);

    // Build proper exit price with slippage for non-TP exits
    let finalExit = exit.exitPrice;
    if (exit.reason !== "Take Profit 4R" && !exit.reason.includes("Max Target") && !exit.reason.includes("Trail Lock")) {
      const slip = (SLIPPAGE_BPS + EXIT_SLIP_EXTRA_BPS) / 10_000;
      finalExit = trade.type === "LONG"
        ? exit.exitPrice * (1 - slip)
        : exit.exitPrice * (1 + slip);
    }

    const notional = trade.entryPrice * trade.sizeCoin;
    const heldMs = exit.exitTime - trade.entryTime;
    const isMakerExit = exit.reason === "Take Profit 4R" || exit.reason.includes("Trail Lock") || exit.reason.includes("Max Target");
    const pnlUsd = calcPnlUsd(trade.entryPrice, finalExit, trade.sizeCoin, trade.type, notional, isMakerExit, heldMs);
    const rMultiple = exit.rMultiple;

    allTrades.push({
      ...trade,
      exitPrice: finalExit,
      exitTime: exit.exitTime,
      pnlUsd,
      rMultiple,
      reason: exit.reason,
    });

    balance += pnlUsd;
    busyUntil = exit.exitTime;
    if (balance <= 0) break;
  }

  return { trades: allTrades, finalBalance: Math.max(0, balance) };
}

// ── Stats ──
function stats(trades: ClosedTrade[]) {
  if (trades.length === 0) return { n: 0, wr: 0, pf: 0, avgR: 0, return: 0, maxDD: 0, fees: 0 };
  let wins = 0, grossWin = 0, grossLoss = 0, totalR = 0, peak = 150, maxDD = 0, equity = 150;
  for (const t of trades) {
    if (t.pnlUsd > 0) { wins++; grossWin += t.pnlUsd; } else { grossLoss += Math.abs(t.pnlUsd); }
    totalR += t.rMultiple;
    equity += t.pnlUsd;
    if (equity > peak) peak = equity;
    const dd = (peak - equity) / peak;
    if (dd > maxDD) maxDD = dd;
  }
  return {
    n: trades.length,
    wr: ((wins / trades.length) * 100).toFixed(1),
    pf: grossLoss > 0 ? (grossWin / grossLoss).toFixed(2) : "∞",
    avgR: (totalR / trades.length).toFixed(2),
    return: (((equity - 150) / 150) * 100).toFixed(1),
    maxDD: (maxDD * 100).toFixed(1),
    fees: trades.reduce((s, t) => {
      const notional = t.entryPrice * t.sizeCoin;
      const exitFee = t.reason === "Take Profit 4R" || t.reason.includes("Trail Lock") || t.reason.includes("Max Target") ? MAKER_FEE : TAKER_FEE;
      return s + notional * ((TAKER_FEE + exitFee) / 100);
    }, 0).toFixed(2),
  };
}

// ── Main ──
console.log("╔══════════════════════════════════════════════════════════╗");
console.log("║     SWEEP EXIT LAB — same signals, different exits     ║");
console.log("╚══════════════════════════════════════════════════════════╝\n");

const variants: [string, ExitFn][] = [
  ["A: Fixed TP 4R (shadow current)", exitFixedTP],
  ["B: Ratchet 3R/1.5R/20R (main book)", exitRatchet],
  ["C: Scale-out 50% @1.5R + ratchet", exitScaleout],
];

for (const [label, fn] of variants) {
  const result = runSweepBook(fn, label);
  const s = stats(result.trades);
  console.log(`━━━ ${label} ━━━`);
  console.log(`  Trades: ${s.n}  |  WR: ${s.wr}%  |  PF: ${s.pf}  |  Avg R: ${s.avgR}`);
  console.log(`  Return: ${s.return}%  |  Max DD: ${s.maxDD}%  |  Final: $${result.finalBalance.toFixed(2)}`);
  console.log(`  Fees: $${s.fees}`);

  // Exit reason breakdown
  const reasons: Record<string, number> = {};
  for (const t of result.trades) {
    reasons[t.reason] = (reasons[t.reason] || 0) + 1;
  }
  console.log(`  Exits: ${Object.entries(reasons).map(([k, v]) => `${k}(${v})`).join(" · ")}`);
  console.log();
}

// ── R distribution for the winner ──
console.log("━━━ R Distribution (Ratchet variant) ─━━");
const ratchetResult = runSweepBook(exitRatchet, "ratchet");
const buckets: Record<string, number> = {};
for (const t of ratchetResult.trades) {
  const r = t.rMultiple;
  let bucket: string;
  if (r <= -1) bucket = "−1R (SL)";
  else if (r < 0) bucket = "−0.xR (scratch)";
  else if (r < 1) bucket = "0–1R";
  else if (r < 2) bucket = "1–2R";
  else if (r < 3) bucket = "2–3R";
  else if (r < 5) bucket = "3–5R";
  else if (r < 10) bucket = "5–10R";
  else bucket = "10R+";
  buckets[bucket] = (buckets[bucket] || 0) + 1;
}
for (const [k, v] of Object.entries(buckets)) {
  console.log(`  ${k}: ${v} trades`);
}
