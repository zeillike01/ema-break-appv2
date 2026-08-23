/** Pivot lookback 3 vs 5 — full strategy (15m EMA + 4H MACD + 3m EMA31 confirm, rlock exits)
 *  Uses cached OKX data. Usage: bun tmp-lookback-compare.ts
 */
import { runBacktest } from "./src/lib/backtest";
import { getPairConfig } from "./src/lib/pair-config";
import type { Kline } from "./src/lib/types";
import * as fs from "fs";

const COINS = ["SOL", "NEAR", "ONDO", "DOT", "PUMPFUN"];
const WARMUP = 300;

function load(coin: string, bar: string): Kline[] {
  return JSON.parse(fs.readFileSync(`/tmp/okx-${coin}-${bar}.json`, "utf8"));
}
function tailWithWarmup(k: Kline[], days: number, warmup: number): Kline[] {
  const cutoff = Date.now() - days * 86400000;
  const idx = k.findIndex((x) => x.openTime >= cutoff);
  return k.slice(Math.max(0, idx - warmup));
}

interface Row { coin: string; side: string; r: number; entryTime: number; exitTime: number | null }

function runLookback(lb: number, days: number) {
  const all: Row[] = [];
  for (const coin of COINS) {
    const cfg = getPairConfig(coin);
    const k3mAll = load(coin, "3m");
    const k15All = load(coin, "15m");
    const k4hAll = load(coin, "4H");
    const k15 = tailWithWarmup(k15All, days, WARMUP);
    const startTs = k15[0].openTime;
    const k3m = k3mAll.filter((k) => k.openTime >= startTs && k.closeTime <= Date.now());
    const k4h = k4hAll.filter((k) => k.closeTime <= Date.now());

    const res = runBacktest(k15, k4h, {
      stopLossPercent: cfg.slPct * 100,
      takeProfitPercent: cfg.tpPct * 100,
      filterType: "macd",
      ema15m: 50,
      leverage: 50,
      startingCapital: 150,
      riskPct: 0.025,
      tpMode: "rlock" as const,
      lockStartR: 3,
      maxTargetR: 8,
      pivotLookback: lb,
      klinesConfirm: k3m.length > 5000 ? k3m : undefined,
      confirmEma: 31,
    });
    for (const t of res.trades) {
      all.push({ coin, side: t.entrySignal.type, r: (t.pnlPercent ?? 0) / 50, entryTime: t.entryTime, exitTime: t.exitTime });
    }
  }
  all.sort((a, b) => a.entryTime - b.entryTime);
  let eq = 150, peak = eq, maxDD = 0;
  for (const t of all) {
    eq += eq * 0.025 * t.r;
    peak = Math.max(peak, eq);
    maxDD = Math.max(maxDD, ((peak - eq) / peak) * 100);
  }
  const wins = all.filter((t) => t.r > 0).length;
  const daysSpan = all.length > 0 ? (Date.now() - all[0].entryTime) / 86400000 : 1;

  // avg entry delay: time from signal to entry (signal is pivot confirmation, entry is next bar open)
  const longs = all.filter((t) => t.side === "LONG");
  const shorts = all.filter((t) => t.side === "SHORT");

  return {
    n: all.length,
    wr: all.length ? (wins / all.length) * 100 : 0,
    avgR: all.length ? all.reduce((s, t) => s + t.r, 0) / all.length : 0,
    totR: all.reduce((s, t) => s + t.r, 0),
    final: eq,
    maxDD,
    longs: longs.length,
    shorts: shorts.length,
    longR: longs.length ? longs.reduce((s, t) => s + t.r, 0) / longs.length : 0,
    shortR: shorts.length ? shorts.reduce((s, t) => s + t.r, 0) / shorts.length : 0,
    tradesPerDay: all.length / daysSpan,
  };
}

console.log("═══ Pivot Lookback 3 vs 5 — 90-day + 365-day comparison ═══\n");

for (const days of [90, 365]) {
  console.log(`\n── ${days} days ──`);
  const r3 = runLookback(3, days);
  const r5 = runLookback(5, days);
  console.log(`  Lookback 3: ${r3.n} trades (${r3.tradesPerDay.toFixed(2)}/day) · WR ${r3.wr.toFixed(1)}% · avg ${r3.avgR.toFixed(3)}R · total ${r3.totR.toFixed(1)}R · final $${r3.final.toLocaleString("en-US",{maximumFractionDigits:0})} · maxDD −${r3.maxDD.toFixed(1)}%`);
  console.log(`             L: ${r3.longs} @ ${r3.longR.toFixed(2)}R  S: ${r3.shorts} @ ${r3.shortR.toFixed(2)}R`);
  console.log(`  Lookback 5: ${r5.n} trades (${r5.tradesPerDay.toFixed(2)}/day) · WR ${r5.wr.toFixed(1)}% · avg ${r5.avgR.toFixed(3)}R · total ${r5.totR.toFixed(1)}R · final $${r5.final.toLocaleString("en-US",{maximumFractionDigits:0})} · maxDD −${r5.maxDD.toFixed(1)}%`);
  console.log(`             L: ${r5.longs} @ ${r5.longR.toFixed(2)}R  S: ${r5.shorts} @ ${r5.shortR.toFixed(2)}R`);
  const diff = r3.totR - r5.totR;
  console.log(`  Δ total R: ${diff >= 0 ? "+" : ""}${diff.toFixed(1)}R  |  Δ trades: ${r3.n - r5.n > 0 ? "+" : ""}${r3.n - r5.n}  |  Δ WR: ${(r3.wr - r5.wr).toFixed(1)}%`);
}
