/** 20x vs 50x leverage — full strategy (15m EMA + 4H MACD filter + 3m EMA 31 confirm, rlock exits).
 *  Uses the already-downloaded OKX caches in /tmp. Usage: DAYS=90 bun tmp-lev-compare.ts
 */
import { runBacktest } from "./src/lib/backtest";
import { getPairConfig } from "./src/lib/pair-config";
import type { Kline } from "./src/lib/types";
import * as fs from "fs";

const DAYS = Number(process.env.DAYS ?? 90);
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

interface Row { coin: string; side: string; r: number; entryTime: number }

function runLev(lev: number) {
  const all: Row[] = [];
  for (const coin of COINS) {
    const cfg = getPairConfig(coin);
    const k3mAll = load(coin, "3m");
    const k15All = load(coin, "15m");
    const k4hAll = load(coin, "4H");
    const k15 = tailWithWarmup(k15All, DAYS, WARMUP);
    const startTs = k15[0].openTime;
    const endTs = Date.now();
    const k3m = k3mAll.filter((k) => k.openTime >= startTs && k.closeTime <= endTs);
    const k4h = k4hAll.filter((k) => k.closeTime <= endTs);

    const res = runBacktest(k15, k4h, {
      stopLossPercent: cfg.slPct * 100,
      takeProfitPercent: cfg.tpPct * 100,
      filterType: "macd",
      ema15m: 50,
      leverage: lev,
      startingCapital: 150,
      riskPct: 0.025,
      tpMode: "rlock" as const,
      lockStartR: 3,
      maxTargetR: 8,
      klinesConfirm: k3m.length > 5000 ? k3m : undefined,
      confirmEma: 31,
    });
    for (const t of res.trades) {
      all.push({ coin, side: t.entrySignal.type, r: (t.pnlPercent ?? 0) / lev, entryTime: t.entryTime });
    }
  }
  // combined portfolio curve
  all.sort((a, b) => a.entryTime - b.entryTime);
  let eq = 150, peak = eq, maxDD = 0;
  for (const t of all) {
    eq += eq * 0.025 * t.r;
    peak = Math.max(peak, eq);
    maxDD = Math.max(maxDD, ((peak - eq) / peak) * 100);
  }
  const wins = all.filter((t) => t.r > 0).length;
  return {
    n: all.length,
    wr: all.length ? (wins / all.length) * 100 : 0,
    avgR: all.length ? all.reduce((s, t) => s + t.r, 0) / all.length : 0,
    totR: all.reduce((s, t) => s + t.r, 0),
    final: eq,
    maxDD,
    trades: all,
  };
}

// Liquidation-gap check: worst single-candle move against a 50x position (~1.9% to liq)
function gapRisk(trades: Row[]) {
  // approximate: scan every 3m candle in window; flag any with range beyond liq distance
  let flagged = 0;
  for (const coin of COINS) {
    const k3m = load(coin, "3m").filter((k) => k.openTime >= Date.now() - DAYS * 86400000);
    for (const k of k3m) {
      const move = ((k.high - k.low) / k.open) * 100;
      if (move > 1.9) flagged++;
    }
  }
  return flagged;
}

console.log(`═══ ${DAYS}-day 20x vs 50x — FULL STRATEGY (OKX data, 2.5% risk/trade, $150 start) ═══\n`);
const r20 = runLev(20);
const r50 = runLev(50);

const line = (name: string, r: ReturnType<typeof runLev>) =>
  `${name}  ${String(r.n).padStart(4)} trades · WR ${r.wr.toFixed(1)}% · avg ${r.avgR.toFixed(3)}R · total ${r.totR.toFixed(1)}R · final $${r.final.toLocaleString("en-US", { maximumFractionDigits: 0 })} · maxDD −${r.maxDD.toFixed(1)}%`;
console.log(line("20x:", r20));
console.log(line("50x:", r50));

// identical-trade check
const same = r20.trades.length === r50.trades.length &&
  r20.trades.every((t, i) => Math.abs(t.r - r50.trades[i].r) < 1e-9);
console.log(`\nIdentical trade list & equity curve: ${same ? "YES — leverage doesn't change outcomes under risk-based sizing" : "NO — see above"}`);

// margin & liquidation reality check (per $10k notional)
console.log(`\nWhat actually differs:`);
console.log(`  Margin locked per $10k notional:  20x = $500   |  50x = $200`);
console.log(`  Distance to liquidation:          20x ≈ 4.9%  |  50x ≈ 1.94%`);
console.log(`  Stop-loss distance:               0.30% (fires long before liq on either)`);
const gaps = gapRisk(r50.trades);
console.log(`  3m candles in window moving >1.9% (would threaten 50x liq before a 0.3% SL fills): ${gaps}`);
