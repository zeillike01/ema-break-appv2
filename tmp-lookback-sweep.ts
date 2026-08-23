/** Pivot lookback 3 / 4 / 5 — full strategy sweep
 *  15m EMA + 4H MACD + 3m EMA31 confirm, rlock exits, cached OKX data.
 *  Usage: bun tmp-lookback-sweep.ts
 */
import { runBacktest } from "./src/lib/backtest";
import { getPairConfig } from "./src/lib/pair-config";
import type { Kline } from "./src/lib/types";
import * as fs from "fs";

const COINS = ["SOL", "NEAR", "ONDO", "DOT", "PUMPFUN"];
const LOOKBACKS = [3, 4, 5];
const WARMUP = 300;

function load(coin: string, bar: string): Kline[] {
  return JSON.parse(fs.readFileSync(`/tmp/okx-${coin}-${bar}.json`, "utf8"));
}
function tailWithWarmup(k: Kline[], days: number, warmup: number): Kline[] {
  const cutoff = Date.now() - days * 86400000;
  const idx = k.findIndex((x) => x.openTime >= cutoff);
  return k.slice(Math.max(0, idx - warmup));
}

function runLB(lb: number, days: number) {
  const allTrades: { r: number; time: number; type: string }[] = [];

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
      allTrades.push({ r: (t.pnlPercent ?? 0) / 50, time: t.entryTime, type: t.entrySignal.type });
    }
  }

  allTrades.sort((a, b) => a.time - b.time);
  const n = allTrades.length;
  const wins = allTrades.filter((t) => t.r > 0).length;
  const totR = allTrades.reduce((s, t) => s + t.r, 0);
  const longs = allTrades.filter((t) => t.type === "LONG");
  const shorts = allTrades.filter((t) => t.type === "SHORT");

  let eq = 150, peak = eq, maxDD = 0;
  for (const t of allTrades) {
    eq += eq * 0.025 * t.r;
    peak = Math.max(peak, eq);
    maxDD = Math.max(maxDD, ((peak - eq) / peak) * 100);
  }

  const daysSpan = n > 0 ? (Date.now() - allTrades[0].time) / 86400000 : 1;
  return {
    lb, n, wr: n ? (wins / n) * 100 : 0,
    avgR: n ? totR / n : 0, totR, final: eq, maxDD,
    longN: longs.length, shortN: shorts.length,
    longR: longs.length ? longs.reduce((s, t) => s + t.r, 0) / longs.length : 0,
    shortR: shorts.length ? shorts.reduce((s, t) => s + t.r, 0) / shorts.length : 0,
    tpd: n / daysSpan,
  };
}

console.log("═══════════════════════════════════════════════════════════════");
console.log("  PIVOT LOOKBACK SWEEP — 3 / 4 / 5 — FULL STRATEGY (OKX)");
console.log("  15m EMA50 + 4H MACD + 3m EMA31 · rlock exits · $150 start");
console.log("═══════════════════════════════════════════════════════════════\n");

for (const days of [90, 365]) {
  console.log(`── ${days} days ──`);
  const results = LOOKBACKS.map((lb) => runLB(lb, days));

  console.log(
    `  ${"LB".padEnd(4)} ${"Trades".padStart(7)} ${"/day".padStart(6)} ${"WR%".padStart(6)} ${"AvgR".padStart(8)} ${"TotalR".padStart(9)} ${"Final".padStart(12)} ${"MaxDD".padStart(7)} ${"Longs".padStart(6)} ${"L-R".padStart(7)} ${"Shorts".padStart(7)} ${"S-R".padStart(7)}`,
  );
  for (const r of results) {
    console.log(
      `  ${String(r.lb).padEnd(4)} ${String(r.n).padStart(7)} ${r.tpd.toFixed(2).padStart(6)} ${r.wr.toFixed(1).padStart(6)} ${(r.avgR >= 0 ? "+" : "") + r.avgR.toFixed(3).padStart(7)} ${(r.totR >= 0 ? "+" : "") + r.totR.toFixed(1).padStart(8)} ${("$" + r.final.toLocaleString("en-US", { maximumFractionDigits: 0 })).padStart(12)} ${("-" + r.maxDD.toFixed(1) + "%").padStart(7)} ${String(r.longN).padStart(6)} ${(r.longR >= 0 ? "+" : "") + r.longR.toFixed(2).padStart(6)} ${String(r.shortN).padStart(7)} ${(r.shortR >= 0 ? "+" : "") + r.shortR.toFixed(2).padStart(6)}`,
    );
  }
  const base = results[2]; // LB5
  for (const r of results) {
    if (r.lb === 5) continue;
    const dr = r.totR - base.totR;
    const dw = r.wr - base.wr;
    console.log(`  LB${r.lb} vs LB5: ${dr >= 0 ? "+" : ""}${dr.toFixed(1)}R · ${dw >= 0 ? "+" : ""}${dw.toFixed(1)}% WR · ${r.n - base.n >= 0 ? "+" : ""}${r.n - base.n} trades`);
  }
  console.log("");
}
