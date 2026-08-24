/**
 * SINGLE-ACCOUNT BACKTEST — FULL TRADE DETAILS
 *
 * Same as run-single-account-backtest.ts but with complete trade data
 * for tuning: SL distance, TP distance, duration, R trajectory, fees.
 *
 * Usage: bun run src/lib/run-single-account-detail.ts
 */

import { scanReversalSignals, checkEma3mFilter, calculateEMA } from "./strategy";
import { getPairConfig } from "./pair-config";
import * as fs from "fs";
import * as path from "path";

type Kline = {
  openTime: number; open: number; high: number; low: number; close: number;
  volume: number; closeTime: number; quoteVolume: number; trades: number; isClosed: boolean;
};

const PAIRS = ["SOL", "ADA", "PEPE", "AVAX", "NEAR", "INJ", "FARTCOIN", "ARB"];
const DAYS = 30;
const TRIGGER_EMA = 41;
const CACHE_TAG = new Date().toISOString().slice(0, 10);
const STARTING_CAPITAL = 150;
const RISK_PCT = 0.025;
const LOCK_START_R = 3;
const LOCK_STEP_R = 1.5;
const MAX_TARGET_R = 20;
const ENTRY_SLIP_PCT = 0.05;
const EXIT_SLIP_PCT = 0.05;
const FUNDING_PER_8H = 0.0001;

const FEE_MAP: Record<string, { taker: number; maker: number }> = {
  SOL: { taker: 0.04, maker: 0.02 },
  ADA: { taker: 0.06, maker: 0.02 },
  PEPE: { taker: 0.06, maker: 0.02 },
  AVAX: { taker: 0.04, maker: 0.02 },
  NEAR: { taker: 0.06, maker: 0.02 },
  INJ: { taker: 0.04, maker: 0.02 },
  FARTCOIN: { taker: 0.06, maker: 0.02 },
  ARB: { taker: 0.06, maker: 0.02 },
};

function loadCache(coin: string, tf: string): Kline[] | null {
  const p = path.join("/tmp", `revsweep-${coin}-${tf}-${CACHE_TAG}.json`);
  if (fs.existsSync(p)) {
    try { return JSON.parse(fs.readFileSync(p, "utf-8")) as Kline[]; } catch { return null; }
  }
  const sp = path.join("/tmp", `screen-${CACHE_TAG}-${coin}-${tf === "4h" ? "4h" : "15m"}.json`);
  if (fs.existsSync(sp)) {
    try { return JSON.parse(fs.readFileSync(sp, "utf-8")) as Kline[]; } catch { return null; }
  }
  return null;
}

function filterDays(klines: Kline[], days: number): Kline[] {
  const cutoff = Date.now() - days * 86_400_000;
  return klines.filter(k => k.closeTime >= cutoff);
}

function pht(ms: number): string {
  return new Date(ms).toLocaleString("en-PH", {
    timeZone: "Asia/Manila", month: "short", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hour12: false,
  });
}

function duration(holdMs: number): string {
  const m = Math.round(holdMs / 60_000);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  return rm > 0 ? `${h}h${rm}m` : `${h}h`;
}

interface Signal {
  coin: string;
  type: "LONG" | "SHORT";
  time: number;
  price: number;
  index: number;
  structurePrice: number;
  reason: string;
}

interface Position {
  coin: string;
  type: "LONG" | "SHORT";
  entryPrice: number;
  slPrice: number;
  riskDist: number;
  sizeCoin: number;
  leverage: number;
  entryTime: number;
  signalTime: number;
  peakR: number;
  lockPrice: number;
}

interface TradeDetail {
  coin: string;
  type: string;
  entryPrice: number;
  exitPrice: number;
  slPrice: number;
  entryTime: number;
  exitTime: number;
  holdMs: number;
  pnlUsd: number;
  pnlPercent: number;
  rMultiple: number;
  reason: string;
  balanceBefore: number;
  balanceAfter: number;
  notional: number;
  margin: number;
  leverage: number;
  feesUsd: number;
  fundingUsd: number;
  slDistancePct: number;
  signalReason: string;
}

function main() {
  console.log("═══════════════════════════════════════════════════════════════════════════════════");
  console.log("  SINGLE-ACCOUNT BACKTEST — FULL TRADE DETAILS");
  console.log("  $150 pool | 8 pairs | 50x | 2.5% risk | Ratchet 3R/1.5R → 20R");
  console.log("═══════════════════════════════════════════════════════════════════════════════════\n");

  const allSignals: Signal[] = [];
  const pairKlines: Record<string, { k15: Kline[]; k4h: Kline[]; k3m: Kline[] }> = {};

  for (const coin of PAIRS) {
    const k15raw = loadCache(coin, "15m");
    const k4hraw = loadCache(coin, "4h");
    const k3mraw = loadCache(coin, "3m");
    if (!k15raw || !k4hraw || !k3mraw) continue;

    const k15 = filterDays(k15raw, DAYS);
    const k4h = filterDays(k4hraw, DAYS + 30);
    const k3m = filterDays(k3mraw, DAYS);
    if (k15.length < 50) continue;

    pairKlines[coin] = { k15, k4h, k3m };
    const cfg = getPairConfig(coin);
    const signals = scanReversalSignals(k15, k4h, cfg.pivotLookback, "macd", TRIGGER_EMA, 12);

    for (const sig of signals) {
      if (k3m.length >= 40) {
        const k3mUpTo = k3m.filter(k => k.openTime <= sig.time);
        if (k3mUpTo.length >= 40) {
          const confirm = checkEma3mFilter(k3mUpTo, sig.type as "LONG" | "SHORT", cfg.confirmEma);
          if (!confirm.confirmed) continue;
        }
      }
      const closes4h = k4h.map(k => k.close);
      const macd4h = calculateMACD(closes4h, 8, 17, 9);
      const bestIdx = k4h.findIndex(k => k.openTime <= sig.time && k.closeTime > sig.time);
      if (bestIdx >= 0 && !isNaN(macd4h.histogram[bestIdx])) {
        const allowed = sig.type === "LONG" ? macd4h.histogram[bestIdx] > 0 : macd4h.histogram[bestIdx] < 0;
        if (!allowed) continue;
      }

      allSignals.push({
        coin, type: sig.type, time: sig.time, price: sig.price,
        index: sig.index, structurePrice: sig.structurePrice ?? sig.price,
        reason: sig.reason,
      });
    }
  }

  allSignals.sort((a, b) => a.time - b.time);
  console.log(`  Total signals: ${allSignals.length} across ${Object.keys(pairKlines).length} pairs\n`);

  let balance = STARTING_CAPITAL;
  let peakBalance = STARTING_CAPITAL;
  let maxDrawdown = 0;
  let position: Position | null = null;
  const trades: TradeDetail[] = [];
  let lastSignalReason = "";

  for (const sig of allSignals) {
    // Process exits for open position
    if (position) {
      const posData = pairKlines[position.coin];
      if (!posData) continue;
      const entryBarIdx = posData.k15.findIndex(k => k.closeTime >= position!.entryTime);
      const signalBarIdx = posData.k15.findIndex(k => k.closeTime >= sig.time);
      if (entryBarIdx < 0 || signalBarIdx < 0) continue;

      for (let i = entryBarIdx + 1; i <= signalBarIdx && i < posData.k15.length; i++) {
        if (!position) break;
        const bar = posData.k15[i];
        const riskDist = position.riskDist;
        const fees = FEE_MAP[position.coin] ?? { taker: 0.06, maker: 0.02 };
        const notional = position.entryPrice * position.sizeCoin;

        const exitCheck = (exitPrice: number, reason: string) => {
          const side = position!.type === "LONG" ? 1 : -1;
          const exitFee = reason === "Trail Lock" ? fees.maker : fees.taker;
          const feesUsd = notional * ((fees.taker + exitFee) / 100);
          const held8h = Math.floor((bar.closeTime - position!.entryTime) / (8 * 3_600_000));
          const fundingUsd = held8h * FUNDING_PER_8H * notional;
          const pnl = ((exitPrice - position!.entryPrice) * position!.sizeCoin * side) - feesUsd - fundingUsd;
          const pnlPct = (pnl / (notional / position!.leverage)) * 100;
          const rMult = ((exitPrice - position!.entryPrice) * side) / riskDist;
          const holdMs = bar.closeTime - position!.entryTime;
          const slDistPct = (riskDist / position!.entryPrice) * 100;

          const before = balance;
          balance += pnl;
          if (balance > peakBalance) peakBalance = balance;
          const dd = ((peakBalance - balance) / peakBalance) * 100;
          if (dd > maxDrawdown) maxDrawdown = dd;

          trades.push({
            coin: position!.coin, type: position!.type,
            entryPrice: position!.entryPrice, exitPrice,
            slPrice: position!.slPrice, entryTime: position!.entryTime,
            exitTime: bar.closeTime, holdMs,
            pnlUsd: pnl, pnlPercent: pnlPct, rMultiple: rMult,
            reason, balanceBefore: before, balanceAfter: balance,
            notional, margin: notional / position!.leverage, leverage: position!.leverage,
            feesUsd, fundingUsd, slDistancePct: slDistPct,
            signalReason: lastSignalReason,
          });
          position = null;
        };

        if (position.type === "LONG") {
          if (bar.low <= position.slPrice) { exitCheck(position.slPrice * (1 - EXIT_SLIP_PCT / 100), "Stop Loss"); break; }
          if (position.lockPrice > 0 && bar.low <= position.lockPrice) { exitCheck(position.lockPrice, "Trail Lock"); break; }
          if (bar.high >= position.entryPrice + riskDist * MAX_TARGET_R) { exitCheck(position.entryPrice + riskDist * MAX_TARGET_R, "Max Target"); break; }
          const barPeakR = (bar.high - position.entryPrice) / riskDist;
          if (barPeakR > position.peakR) position.peakR = barPeakR;
          if (position.peakR >= LOCK_START_R) {
            const lockR = LOCK_START_R + Math.floor((position.peakR - LOCK_START_R) / LOCK_STEP_R) * LOCK_STEP_R;
            const newLock = position.entryPrice + riskDist * lockR;
            if (newLock > position.lockPrice) position.lockPrice = newLock;
          }
        } else {
          if (bar.high >= position.slPrice) { exitCheck(position.slPrice * (1 + EXIT_SLIP_PCT / 100), "Stop Loss"); break; }
          if (position.lockPrice > 0 && bar.high >= position.lockPrice) { exitCheck(position.lockPrice, "Trail Lock"); break; }
          if (bar.low <= position.entryPrice - riskDist * MAX_TARGET_R) { exitCheck(position.entryPrice - riskDist * MAX_TARGET_R, "Max Target"); break; }
          const barPeakR = (position.entryPrice - bar.low) / riskDist;
          if (barPeakR > position.peakR) position.peakR = barPeakR;
          if (position.peakR >= LOCK_START_R) {
            const lockR = LOCK_START_R + Math.floor((position.peakR - LOCK_START_R) / LOCK_STEP_R) * LOCK_STEP_R;
            const newLock = position.entryPrice - riskDist * lockR;
            if (position.lockPrice === 0 || newLock < position.lockPrice) position.lockPrice = newLock;
          }
        }
      }
    }

    // Enter new position
    if (!position && balance > 0) {
      const data = pairKlines[sig.coin];
      if (!data) continue;
      const cfg = getPairConfig(sig.coin);
      const entryPrice = sig.type === "LONG" ? sig.price * (1 + ENTRY_SLIP_PCT / 100) : sig.price * (1 - ENTRY_SLIP_PCT / 100);
      const slPrice = sig.type === "LONG" ? sig.structurePrice * (1 - cfg.slPct) : sig.structurePrice * (1 + cfg.slPct);
      const riskDist = Math.abs(entryPrice - slPrice);
      if (riskDist <= 0) continue;
      const riskAmount = balance * RISK_PCT;
      const sizeCoin = riskAmount / riskDist;
      const notional = entryPrice * sizeCoin;
      const actualLev = Math.min(50, cfg.maxLev);
      const margin = notional / actualLev;
      if (margin > balance * 0.8) continue;

      lastSignalReason = sig.reason;
      position = {
        coin: sig.coin, type: sig.type, entryPrice, slPrice, riskDist,
        sizeCoin, leverage: actualLev, entryTime: sig.time,
        signalTime: sig.time, peakR: 0, lockPrice: 0,
      };
    }
  }

  // Force-close remaining position
  if (position) {
    const data = pairKlines[position.coin];
    if (data) {
      const lastBar = data.k15[data.k15.length - 1];
      const exitPrice = position.type === "LONG" ? lastBar.close * (1 - EXIT_SLIP_PCT / 100) : lastBar.close * (1 + EXIT_SLIP_PCT / 100);
      const fees = FEE_MAP[position.coin] ?? { taker: 0.06, maker: 0.02 };
      const notional = position.entryPrice * position.sizeCoin;
      const feesUsd = notional * ((fees.taker + fees.taker) / 100);
      const held8h = Math.floor((lastBar.closeTime - position.entryTime) / (8 * 3_600_000));
      const fundingUsd = held8h * FUNDING_PER_8H * notional;
      const side = position.type === "LONG" ? 1 : -1;
      const pnl = ((exitPrice - position.entryPrice) * position.sizeCoin * side) - feesUsd - fundingUsd;
      const pnlPct = (pnl / (notional / position!.leverage)) * 100;
      const rMult = ((exitPrice - position.entryPrice) * side) / position.riskDist;
      const holdMs = lastBar.closeTime - position.entryTime;
      const before = balance;
      balance += pnl;
      trades.push({
        coin: position.coin, type: position.type,
        entryPrice: position.entryPrice, exitPrice,
        slPrice: position.slPrice, entryTime: position.entryTime,
        exitTime: lastBar.closeTime, holdMs,
        pnlUsd: pnl, pnlPercent: pnlPct, rMultiple: rMult,
        reason: "End of data", balanceBefore: before, balanceAfter: balance,
        notional, margin: notional / position.leverage, leverage: position.leverage,
        feesUsd, fundingUsd, slDistancePct: (position.riskDist / position.entryPrice) * 100,
        signalReason: lastSignalReason,
      });
      position = null;
    }
  }

  // ── OUTPUT ──
  console.log("═══════════════════════════════════════════════════════════════════════════════════");
  console.log("  TRADE LOG — FULL DETAILS");
  console.log("═══════════════════════════════════════════════════════════════════════════════════\n");

  let runBal = STARTING_CAPITAL;
  for (let i = 0; i < trades.length; i++) {
    const t = trades[i];
    const status = t.pnlUsd >= 0 ? "✅" : "❌";
    const r = t.rMultiple >= 0 ? `+${t.rMultiple.toFixed(2)}R` : `${t.rMultiple.toFixed(2)}R`;

    console.log(`  ── Trade #${i + 1} ${status} ${t.coin} ${t.type} ──`);
    console.log(`  Entry:      ${pht(t.entryTime)} PHT  @ $${t.entryPrice.toFixed(6)}`);
    console.log(`  Exit:       ${pht(t.exitTime)} PHT  @ $${t.exitPrice.toFixed(6)}  (${duration(t.holdMs)} hold)`);
    console.log(`  SL:         $${t.slPrice.toFixed(6)}  (${t.slDistancePct.toFixed(2)}% away)`);
    console.log(`  Notional:   $${t.notional.toFixed(2)}  |  Margin: $${t.margin.toFixed(2)}  |  Lev: ${t.leverage}x`);
    console.log(`  PnL:        ${t.pnlUsd >= 0 ? "+" : ""}$${t.pnlUsd.toFixed(2)}  (${t.pnlPercent >= 0 ? "+" : ""}${t.pnlPercent.toFixed(1)}%)  ${r}`);
    console.log(`  Fees:       $${t.feesUsd.toFixed(4)}  |  Funding: $${t.fundingUsd.toFixed(4)}`);
    console.log(`  Exit reason: ${t.reason}`);
    console.log(`  Balance:    $${t.balanceBefore.toFixed(2)} → $${t.balanceAfter.toFixed(2)}`);
    console.log(`  Signal:     ${t.signalReason.slice(0, 100)}`);
    console.log();
  }

  // ── SUMMARY ──
  const wins = trades.filter(t => t.pnlUsd > 0);
  const losses = trades.filter(t => t.pnlUsd <= 0);
  const grossWin = wins.reduce((s, t) => s + t.pnlUsd, 0);
  const grossLoss = Math.abs(losses.reduce((s, t) => s + t.pnlUsd, 0));
  const pf = grossLoss > 0 ? grossWin / grossLoss : grossWin > 0 ? Infinity : 0;
  const avgR = trades.length > 0 ? trades.reduce((s, t) => s + t.rMultiple, 0) / trades.length : 0;
  const avgHold = trades.length > 0 ? trades.reduce((s, t) => s + t.holdMs, 0) / trades.length : 0;
  const avgFees = trades.length > 0 ? trades.reduce((s, t) => s + t.feesUsd, 0) / trades.length : 0;
  const avgFunding = trades.length > 0 ? trades.reduce((s, t) => s + t.fundingUsd, 0) / trades.length : 0;

  console.log("═══════════════════════════════════════════════════════════════════════════════════");
  console.log("  PORTFOLIO SUMMARY");
  console.log("═══════════════════════════════════════════════════════════════════════════════════");
  console.log(`  Starting:    $${STARTING_CAPITAL}`);
  console.log(`  Final:       $${balance.toFixed(2)}  (${((balance / STARTING_CAPITAL - 1) * 100).toFixed(1)}%)`);
  console.log(`  Trades:      ${trades.length} (${wins.length}W / ${losses.length}L)`);
  console.log(`  Win rate:    ${((wins.length / trades.length) * 100).toFixed(1)}%`);
  console.log(`  PF:          ${pf === Infinity ? "∞" : pf.toFixed(2)}`);
  console.log(`  Avg R:       ${avgR >= 0 ? "+" : ""}${avgR.toFixed(2)}R`);
  console.log(`  Max DD:      -${maxDrawdown.toFixed(1)}%`);
  console.log(`  Avg hold:    ${duration(avgHold)}`);
  console.log(`  Avg fees:    $${avgFees.toFixed(4)}/trade`);
  console.log(`  Avg funding: $${avgFunding.toFixed(4)}/trade`);
  console.log(`  Total fees:  $${trades.reduce((s, t) => s + t.feesUsd, 0).toFixed(2)}`);
  console.log(`  Total fund:  $${trades.reduce((s, t) => s + t.fundingUsd, 0).toFixed(2)}`);
  console.log("═══════════════════════════════════════════════════════════════════════════════════");

  // ── PER-PAIR ──
  console.log("\n  PER-PAIR BREAKDOWN:");
  const byPair = new Map<string, TradeDetail[]>();
  for (const t of trades) byPair.set(t.coin, [...(byPair.get(t.coin) ?? []), t]);
  for (const [coin, ts] of byPair) {
    const w = ts.filter(t => t.pnlUsd > 0).length;
    const pnl = ts.reduce((s, t) => s + t.pnlUsd, 0);
    const avgRR = ts.reduce((s, t) => s + t.rMultiple, 0) / ts.length;
    const avgHoldMs = ts.reduce((s, t) => s + t.holdMs, 0) / ts.length;
    console.log(`  ${coin.padEnd(10)} ${ts.length}t  ${w}/${ts.length - w}  avg ${avgRR >= 0 ? "+" : ""}${avgRR.toFixed(2)}R  pnl ${pnl >= 0 ? "+" : ""}$${pnl.toFixed(2)}  avg hold ${duration(avgHoldMs)}`);
  }
  console.log("═══════════════════════════════════════════════════════════════════════════════════");

  // ── R DISTRIBUTION ──
  console.log("\n  R-MULTIPLE DISTRIBUTION:");
  const rBuckets: Record<string, number> = {};
  for (const t of trades) {
    const bucket = t.rMultiple < -1 ? "<-1R" : t.rMultiple < 0 ? "-1R to 0" : t.rMultiple < 1 ? "0 to 1R" : t.rMultiple < 2 ? "1R to 2R" : t.rMultiple < 3 ? "2R to 3R" : t.rMultiple < 5 ? "3R to 5R" : "5R+";
    rBuckets[bucket] = (rBuckets[bucket] ?? 0) + 1;
  }
  const order = ["<-1R", "-1R to 0", "0 to 1R", "1R to 2R", "2R to 3R", "3R to 5R", "5R+"];
  for (const bucket of order) {
    const count = rBuckets[bucket] ?? 0;
    const bar = "█".repeat(count);
    console.log(`  ${bucket.padEnd(10)} ${String(count).padStart(3)} ${bar}`);
  }
  console.log("═══════════════════════════════════════════════════════════════════════════════════");
}

function calculateMACD(closes: number[], fast: number, slow: number, signal: number) {
  const emaFast = calculateEMA(closes, fast);
  const emaSlow = calculateEMA(closes, slow);
  const macd = emaFast.map((v, i) => v - emaSlow[i]);
  const signalLine = calculateEMA(macd, signal);
  const histogram = macd.map((v, i) => v - signalLine[i]);
  return { macd, signal: signalLine, histogram };
}

main();
