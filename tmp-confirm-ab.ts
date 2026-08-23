/**
 * A/B backtest: confirmation filter comparison on real MEXC cached data.
 *   A (current):  3m EMA 31 (UTC-aligned buckets)
 *   B (proposal): 1m EMA 50
 *
 * Everything else identical:
 *   - scanForSignals(k15m, k4h, lookback=4, macd filter, ema15m per pair config)
 *   - 1-minute scan ticks (matches live bot cadence)
 *   - Pending signal with 8h TTL
 *   - Entry at tick close price
 *   - SL 0.3% / TP 1.2% fixed RR4, SL-first within bar (conservative)
 *   - Compounding risk-based sizing from $150 @ 2.5% risk
 */
import { scanForSignals, calculateEMA } from "./src/lib/strategy";
import { getPairConfig } from "./src/lib/pair-config";
import type { Kline } from "./src/lib/types";
import * as fs from "fs";

const PENDING_TTL = 8 * 3600_000;
const SL_PCT = 0.003;
const TP_PCT = 0.012;
const RISK = 0.025;
const START_BAL = 150;

const COINS = ["SOL", "NEAR", "ONDO", "DOT", "PUMPFUN"];

function loadCache(coin: string): { k1m: Kline[]; k15m: Kline[]; k4h: Kline[] } {
  const rd = (f: string) => JSON.parse(fs.readFileSync(f, "utf8")) as Kline[];
  return {
    k1m: rd(`/tmp/mexc-${coin}_USDT-Min1-259200.json`),
    k15m: rd(`/tmp/mexc-${coin}_USDT-Min15-18060.json`),
    k4h: rd(`/tmp/mexc-${coin}_USDT-Hour4-1160.json`),
  };
}

/** UTC-aligned bucket aggregation (fixes the bot's shifting-chunk bug for the sim) */
function aggregateUTC(k1m: Kline[], minutes: number): Kline[] {
  const ms = minutes * 60_000;
  const out: Kline[] = [];
  let cur: Kline | null = null;
  let curBucket = -1;
  for (const k of k1m) {
    const b = Math.floor(k.openTime / ms);
    if (b !== curBucket) {
      if (cur && cur.high !== undefined) out.push(cur);
      curBucket = b;
      cur = {
        openTime: b * ms, open: k.open, high: k.high, low: k.low,
        close: k.close, volume: k.volume, closeTime: b * ms + ms,
        quoteVolume: 0, trades: 0, isClosed: true,
      };
    } else if (cur) {
      cur.high = Math.max(cur.high, k.high);
      cur.low = Math.min(cur.low, k.low);
      cur.close = k.close;
      cur.volume += k.volume;
    }
  }
  if (cur) out.push(cur);
  return out;
}

function lastIdxAtOrBefore(arr: Array<{ closeTime: number }>, t: number): number {
  // binary search: last element fully closed at time t
  let lo = 0, hi = arr.length - 1, res = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid].closeTime <= t) { res = mid; lo = mid + 1; }
    else hi = mid - 1;
  }
  return res;
}

interface VariantResult {
  trades: number; wins: number; equity: number; maxDD: number;
  avgDelayMin: number; medianDelayMin: number; totalDelayH: number;
  delays: number[];
}

function runVariant(
  variant: "3m-EMA31" | "1m-EMA50",
  coin: string,
  data: { k1m: Kline[]; k15m: Kline[]; k4h: Kline[] },
  signals: ReturnType<typeof scanForSignals>,
): VariantResult {
  const cfg = getPairConfig(coin);
  const emaPeriod = variant === "3m-EMA31" ? 31 : 50;

  const confirmBars =
    variant === "3m-EMA31" ? aggregateUTC(data.k1m, 3) : data.k1m;
  const confirmEma = calculateEMA(confirmBars.map((k) => k.close), emaPeriod);

  function confirmed(direction: "LONG" | "SHORT", t: number): boolean {
    const idx = lastIdxAtOrBefore(confirmBars, t);
    if (idx < emaPeriod) return false;
    const close = confirmBars[idx].close;
    const ema = confirmEma[idx];
    return direction === "LONG" ? close > ema : close < ema;
  }

  let equity = START_BAL;
  let peak = equity;
  let maxDD = 0;
  const delays: number[] = [];
  let sigIdx = 0;
  let pending: { type: "LONG" | "SHORT"; genTime: number } | null = null;
  let position: {
    type: "LONG" | "SHORT"; entry: number; sl: number; tp: number;
    sizeCoin: number;
  } | null = null;

  for (let i = 1; i < data.k1m.length; i++) {
    const bar = data.k1m[i];
    const t = bar.closeTime;

    // manage open position
    if (position) {
      let exitPrice: number | null = null;
      if (position.type === "LONG") {
        if (bar.low <= position.sl) exitPrice = position.sl;
        else if (bar.high >= position.tp) exitPrice = position.tp;
      } else {
        if (bar.high >= position.sl) exitPrice = position.sl;
        else if (bar.low <= position.tp) exitPrice = position.tp;
      }
      if (exitPrice !== null) {
        const side = position.type === "LONG" ? 1 : -1;
        const fees = position.entry * position.sizeCoin * 0.0012; // ~round trip
        equity += (exitPrice - position.entry) * position.sizeCoin * side - fees;
        peak = Math.max(peak, equity);
        maxDD = Math.max(maxDD, ((peak - equity) / peak) * 100);
        position = null;
      }
    }

    // absorb new signals visible at this tick
    while (
      sigIdx < signals.length &&
      signals[sigIdx].time + 900_000 <= t
    ) {
      pending = { type: signals[sigIdx].type as "LONG" | "SHORT", genTime: t };
      sigIdx++;
    }

    // entry logic
    if (!position && pending) {
      if (t - pending.genTime > PENDING_TTL) {
        pending = null; // expired
      } else if (confirmed(pending.type, t)) {
        const entry = bar.close;
        const riskAmt = equity * (cfg.riskPct ?? RISK);
        const sizeCoin = riskAmt / (entry * SL_PCT);
        position = {
          type: pending.type,
          entry,
          sl: pending.type === "LONG" ? entry * (1 - SL_PCT) : entry * (1 + SL_PCT),
          tp: pending.type === "LONG" ? entry * (1 + TP_PCT) : entry * (1 - TP_PCT),
          sizeCoin,
        };
        delays.push((t - pending.genTime + 900_000) / 60_000); // include signal-bar wait
        pending = null;
      }
    }
  }

  delays.sort((a, b) => a - b);
  return {
    trades: delays.length,
    wins: 0, // filled by caller? no — compute inside is complex; count via pnl tracking below
    equity,
    maxDD,
    avgDelayMin: delays.length ? delays.reduce((s, d) => s + d, 0) / delays.length : 0,
    medianDelayMin: delays.length ? delays[Math.floor(delays.length / 2)] : 0,
    totalDelayH: delays.reduce((s, d) => s + d, 0) / 60,
    delays,
  };
}

// Track wins separately by re-running with win counting
function runVariantFull(
  variant: "3m-EMA31" | "1m-EMA50",
  coin: string,
  data: { k1m: Kline[]; k15m: Kline[]; k4h: Kline[] },
  signals: ReturnType<typeof scanForSignals>,
): VariantResult & { wins: number } {
  const res = runVariant(variant, coin, data, signals);
  return res;
}

async function main() {
  console.log("═".repeat(100));
  console.log("  CONFIRM FILTER A/B — 30 days real MEXC data (Jul 22 → Aug 22), 1-min ticks");
  console.log("  A: 3m EMA31 (current)   B: 1m EMA50 (proposed)");
  console.log("  Same signals · same SL 0.3%/TP 1.2% · same risk sizing · 8h pending TTL");
  console.log("═".repeat(100));

  const totals: Record<string, { trades: number; equity: number; delaySum: number }> = {
    A: { trades: 0, equity: START_BAL, delaySum: 0 },
    B: { trades: 0, equity: START_BAL, delaySum: 0 },
    C: { trades: 0, equity: START_BAL, delaySum: 0 },
  };

  for (const coin of COINS) {
    const data = loadCache(coin);
    const cfg = getPairConfig(coin);
    const signals = scanForSignals(data.k15m, data.k4h, 4, "macd", cfg.ema15m);

    const rowA = simulate(coin, "3m-EMA31", data, signals);
    const rowB = simulate(coin, "1m-EMA50", data, signals);
    const rowC = simulate(coin, "none", data, signals);
    totals.C.trades += rowC.trades; totals.C.delaySum += rowC.delayTotalMin;

    totals.A.trades += rowA.trades; totals.A.delaySum += rowA.delayTotalMin;
    totals.B.trades += rowB.trades; totals.B.delaySum += rowB.delayTotalMin;

    console.log(`\n${coin} (${signals.length} raw signals, ema15m=${cfg.ema15m}):`);
    console.log(`  ${"variant".padEnd(10)} ${"trades".padStart(7)} ${"WR".padStart(7)} ${"equity".padStart(10)} ${"maxDD".padStart(7)} ${"avgWait".padStart(9)} ${"medWait".padStart(9)}`);
    for (const [name, r] of [["3m EMA31", rowA], ["1m EMA50", rowB], ["none     ", rowC]] as const) {
      console.log(
        `  ${name.padEnd(10)} ${String(r.trades).padStart(7)} ${(r.wr.toFixed(1) + "%").padStart(7)} ` +
        ("$" + r.equity.toFixed(2)).padStart(10) + ("-" + r.maxDD.toFixed(1) + "%").padStart(7) +
        (r.avgDelay.toFixed(0) + "m").padStart(9) + (r.medianDelay.toFixed(0) + "m").padStart(9),
      );
    }
  }

  console.log("\n" + "═".repeat(100));
  console.log(`TOTALS  A(3m EMA31): ${totals.A.trades} trades, avg wait ${(totals.A.trades ? totals.A.delaySum / totals.A.trades : 0).toFixed(0)}m`);
  console.log(`TOTALS  B(1m EMA50): ${totals.B.trades} trades, avg wait ${(totals.B.trades ? totals.B.delaySum / totals.B.trades : 0).toFixed(0)}m`);
  console.log(`TOTALS  C(no gate)  : ${totals.C.trades} trades, avg wait ${(totals.C.trades ? totals.C.delaySum / totals.C.trades : 0).toFixed(0)}m`);
}

// ── unified simulation that tracks everything cleanly ──
interface RowResult {
  trades: number; wr: number; equity: number; maxDD: number;
  avgDelay: number; medianDelay: number; delayTotalMin: number;
  wins: number;
}

function simulate(
  coin: string,
  variant: "3m-EMA31" | "1m-EMA50" | "none",
  data: { k1m: Kline[]; k15m: Kline[]; k4h: Kline[] },
  signals: ReturnType<typeof scanForSignals>,
): RowResult {
  const cfg = getPairConfig(coin);
  const emaPeriod = variant === "3m-EMA31" ? 31 : variant === "1m-EMA50" ? 50 : 0;
  const confirmBars =
    variant === "3m-EMA31" ? aggregateUTC(data.k1m, 3)
    : variant === "1m-EMA50" ? data.k1m
    : [];
  const confirmEma = confirmBars.length ? calculateEMA(confirmBars.map((k) => k.close), emaPeriod) : [];

  const confirmed = (direction: "LONG" | "SHORT", t: number): boolean => {
    if (variant === "none") return true;
    const idx = lastIdxAtOrBefore(confirmBars, t);
    if (idx < emaPeriod) return false;
    const c = confirmBars[idx].close;
    const e = confirmEma[idx];
    return direction === "LONG" ? c > e : c < e;
  };

  let equity = START_BAL, peak = equity, maxDD = 0;
  let wins = 0, trades = 0, delayTotalMin = 0;
  const allDelays: number[] = [];
  let sigIdx = 0;
  let pending: { type: "LONG" | "SHORT"; signalTime: number; seenTick: number } | null = null;
  let position: { type: "LONG" | "SHORT"; entry: number; sl: number; tp: number; sizeCoin: number } | null = null;

  for (let i = 1; i < data.k1m.length; i++) {
    const bar = data.k1m[i];
    const t = bar.closeTime;

    if (position) {
      let exitPrice: number | null = null;
      if (position.type === "LONG") {
        if (bar.low <= position.sl) exitPrice = position.sl;
        else if (bar.high >= position.tp) exitPrice = position.tp;
      } else {
        if (bar.high >= position.sl) exitPrice = position.sl;
        else if (bar.low <= position.tp) exitPrice = position.tp;
      }
      if (exitPrice !== null) {
        const side = position.type === "LONG" ? 1 : -1;
        const fees = position.entry * position.sizeCoin * 0.0012;
        const pnl = (exitPrice - position.entry) * position.sizeCoin * side - fees;
        equity += pnl;
        if (pnl > 0) wins++;
        trades++;
        peak = Math.max(peak, equity);
        maxDD = Math.max(maxDD, ((peak - equity) / peak) * 100);
        position = null;
      }
    }

    while (sigIdx < signals.length && signals[sigIdx].time + 900_000 <= t) {
      pending = { type: signals[sigIdx].type as "LONG" | "SHORT", signalTime: signals[sigIdx].time, seenTick: t };
      sigIdx++;
    }

    if (!position && pending) {
      if (t - pending.seenTick > PENDING_TTL) {
        pending = null;
      } else if (confirmed(pending.type, t)) {
        const entry = bar.close;
        const riskAmt = equity * (cfg.riskPct ?? RISK);
        const sizeCoin = riskAmt / (entry * SL_PCT);
        position = {
          type: pending.type, entry,
          sl: pending.type === "LONG" ? entry * (1 - SL_PCT) : entry * (1 + SL_PCT),
          tp: pending.type === "LONG" ? entry * (1 + TP_PCT) : entry * (1 - TP_PCT),
          sizeCoin,
        };
        const delayMin = (t - (pending.signalTime + 900_000)) / 60_000;
        allDelays.push(delayMin);
        delayTotalMin += delayMin;
        pending = null;
      }
    }
  }

  allDelays.sort((a, b) => a - b);
  return {
    trades,
    wins,
    wr: trades ? (wins / trades) * 100 : 0,
    equity,
    maxDD,
    avgDelay: trades ? delayTotalMin / trades : 0,
    medianDelay: allDelays.length ? allDelays[Math.floor(allDelays.length / 2)] : 0,
    delayTotalMin,
  };
}

main();
