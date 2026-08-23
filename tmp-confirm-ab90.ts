/**
 * 90-day validation: confirmation gate A/B/C on OKX swap data.
 *   A (current): 3m EMA 31 · C (proposal): no confirmation gate
 *   PUMPFUN not on OKX → uses its 31-day MEXC cache.
 *
 * Identical for all variants: signals (lookback 4, 4H MACD filter),
 * 1-min ticks, pending TTL 8h, SL 0.3% / TP 1.2%, risk 2.5% compounding.
 */
import { scanForSignals, calculateEMA } from "./src/lib/strategy";
import { getPairConfig } from "./src/lib/pair-config";
import type { Kline } from "./src/lib/types";
import * as fs from "fs";

const PENDING_TTL = 8 * 3600_000;
const SL_PCT = 0.003;
const TP_PCT = 0.012;
const START_BAL = 150;

interface Dataset { k1m: Kline[] }
void (0 as unknown as Dataset);

function loadOkx(coin: string): Kline[] {
  return JSON.parse(fs.readFileSync(`/tmp/okx105-${coin}-Min1.json`, "utf8"));
}
function loadMexc(coin: string): Kline[] {
  return JSON.parse(fs.readFileSync(`/tmp/mexc-${coin}_USDT-Min1-259200.json`, "utf8"));
}

/** UTC-aligned bucket aggregation */
function aggregateUTC(k1m: Kline[], minutes: number): Kline[] {
  const ms = minutes * 60_000;
  const out: Kline[] = [];
  let cur: Kline | null = null;
  let curBucket = -1;
  for (const k of k1m) {
    const b = Math.floor(k.openTime / ms);
    if (b !== curBucket) {
      if (cur) out.push(cur);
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
    }
  }
  if (cur) out.push(cur);
  return out;
}

function lastIdxAtOrBefore(arr: Array<{ closeTime: number }>, t: number): number {
  let lo = 0, hi = arr.length - 1, res = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid].closeTime <= t) { res = mid; lo = mid + 1; }
    else hi = mid - 1;
  }
  return res;
}

function simulate(
  variant: "gate" | "none",
  k1m: Kline[],
  windowStart: number,
): { trades: number; wins: number; wr: number; equity: number; maxDD: number; avgDelay: number } {
  const coin = SIM_COIN;
  const cfg = getPairConfig(coin);

  const k3m = aggregateUTC(k1m, 3);
  const k15m = aggregateUTC(k1m, 15);
  const k4h = aggregateUTC(k1m, 240);
  // only fully closed candles
  const cut = <T extends { closeTime: number }>(arr: T[]) => arr.filter((k) => k.closeTime <= Date.now());
  const signals = scanForSignals(cut(k15m), cut(k4h), 4, "macd", cfg.ema15m)
    .filter((s) => s.time >= windowStart);

  const ema3m = calculateEMA(k3m.map((k) => k.close), 31);

  const gateConfirmed = (direction: "LONG" | "SHORT", t: number): boolean => {
    if (variant === "none") return true;
    const idx = lastIdxAtOrBefore(k3m, t);
    if (idx < 31) return false;
    const c = k3m[idx].close;
    const e = ema3m[idx];
    return direction === "LONG" ? c > e : c < e;
  };

  let equity = START_BAL, peak = equity, maxDD = 0;
  let wins = 0, trades = 0, delaySum = 0;
  let sigIdx = 0;
  let pending: { type: "LONG" | "SHORT"; signalTime: number; seenTick: number } | null = null;
  let position: { type: "LONG" | "SHORT"; entry: number; sl: number; tp: number; sizeCoin: number } | null = null;

  const bars = k1m.filter((k) => k.openTime >= windowStart);

  for (let i = 1; i < bars.length; i++) {
    const bar = bars[i];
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
      } else if (gateConfirmed(pending.type, t)) {
        const entry = bar.close;
        const riskAmt = equity * (cfg.riskPct ?? 0.025);
        const sizeCoin = riskAmt / (entry * SL_PCT);
        position = {
          type: pending.type, entry,
          sl: pending.type === "LONG" ? entry * (1 - SL_PCT) : entry * (1 + SL_PCT),
          tp: pending.type === "LONG" ? entry * (1 + TP_PCT) : entry * (1 - TP_PCT),
          sizeCoin,
        };
        delaySum += (t - (pending.signalTime + 900_000)) / 60_000;
        pending = null;
      }
    }
  }

  return {
    trades, wins,
    wr: trades ? (wins / trades) * 100 : 0,
    equity, maxDD,
    avgDelay: trades ? delaySum / trades : 0,
  };
}

let SIM_COIN = "";

async function main() {
  console.log("═".repeat(96));
  console.log("  CONFIRM-GATE VALIDATION — A: 3m EMA31 (current)  vs  C: NO gate");
  console.log("  SOL/NEAR/ONDO/DOT: 90 days OKX swap data · PUMPFUN: 31 days MEXC");
  console.log("═".repeat(96));

  const coins = [
    { coin: "SOL", bars: loadOkx("SOL"), days: 90 },
    { coin: "NEAR", bars: loadOkx("NEAR"), days: 90 },
    { coin: "ONDO", bars: loadOkx("ONDO"), days: 90 },
    { coin: "DOT", bars: loadOkx("DOT"), days: 90 },
    { coin: "PUMPFUN", bars: loadMexc("PUMPFUN"), days: 30 },
  ];

  let totA = { trades: 0, equity: START_BAL }, totC = { trades: 0, equity: START_BAL };

  for (const { coin, bars, days } of coins) {
    SIM_COIN = coin;
    const windowStart = Date.now() - days * 86400_000;
    const A = simulate("gate", bars, windowStart);
    const C = simulate("none", bars, windowStart);
    totA.trades += A.trades; totA.equity += A.equity - START_BAL;
    totC.trades += C.trades; totC.equity += C.equity - START_BAL;

    console.log(`\n${coin} (${days}d):`);
    console.log(`  ${"variant".padEnd(12)} ${"trades".padStart(7)} ${"WR".padStart(8)} ${"equity".padStart(11)} ${"maxDD".padStart(8)} ${"avgWait".padStart(9)}`);
    for (const [name, r] of [["3m EMA31", A], ["no gate", C]] as const) {
      console.log(
        `  ${name.padEnd(12)} ${String(r.trades).padStart(7)} ${(r.wr.toFixed(1) + "%").padStart(8)}` +
        ("$" + r.equity.toFixed(2)).padStart(11) + ("-" + r.maxDD.toFixed(1) + "%").padStart(8) +
        (r.avgDelay.toFixed(0) + "m").padStart(9),
      );
    }
  }

  console.log("\n" + "═".repeat(96));
  console.log(`TOTAL P&L from $150:  A(3m EMA31): $${(totA.equity - START_BAL).toFixed(2)} (${totA.trades} trades)   C(no gate): $${(totC.equity - START_BAL).toFixed(2)} (${totC.trades} trades)`);
}

main();
