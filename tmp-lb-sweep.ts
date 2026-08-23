/**
 * Pivot lookback sweep 3 vs 4 vs 5 — current 10-pair book, friction model.
 * Identical strategy/exits/friction to the live bots; only pivotLookback varies.
 */
import { runBacktest } from "./src/lib/backtest";
import { getPairConfig } from "./src/lib/pair-config";
import type { Kline } from "./src/lib/types";
import * as fs from "fs";

const COINS = ["SOL", "NEAR", "INJ", "ENA", "DOT", "PUMPFUN", "FARTCOIN", "AAVE", "ARB", "HYPE"];
const DAYS = 90;
const START = 150;

function load(coin: string): { k15: Kline[]; k4h: Kline[] } {
  const rd = (f: string) => JSON.parse(fs.readFileSync(f, "utf8")) as Kline[];
  return {
    k15: rd(`/tmp/mexc-${coin}_USDT-Min15-18060.json`),
    k4h: rd(`/tmp/mexc-${coin}_USDT-Hour4-1160.json`),
  };
}

function loadAny(coin: string): { k15: Kline[]; k4h: Kline[] } | null {
  try {
    return load(coin);
  } catch {
    const f15 = `/tmp/cand-${coin}-Min15.json`;
    const f4h = `/tmp/cand-${coin}-Hour4.json`;
    if (!fs.existsSync(f15) || !fs.existsSync(f4h)) return null;
    const rd = (f: string) => JSON.parse(fs.readFileSync(f, "utf8")) as Kline[];
    return { k15: rd(f15), k4h: rd(f4h) };
  }
}

interface Row { coin: string; trades: number; wr: number; pf: number; finalEq: number; dd: number }

for (const LB of [3, 4, 5]) {
  const rows: Row[] = [];
  for (const coin of COINS) {
    const cfg = getPairConfig(coin);
    const data = loadAny(coin);
    if (!data) { console.log(`${coin}: NO DATA — skipped`); continue; }
    const startMs = Date.now() - DAYS * 86400_000;
    const t15 = data.k15.filter((k) => k.closeTime >= startMs);
    const t4h = data.k4h.filter((k) => k.closeTime >= startMs - 30 * 86400_000);

    const pump = coin === "PUMPFUN";
    const r = runBacktest(t15, t4h, {
      ...cfg,
      pivotLookback: LB,
      stopLossPercent: cfg.slPct * 100,
      takeProfitPercent: cfg.tpPct * 100,
      filterType: "macd",
      ema15m: cfg.ema15m,
      leverage: 50,
      startingCapital: START,
      riskPct: cfg.riskPct,
      tpMode: "rlock",
      lockStartR: 3,
      maxTargetR: 8,
      entrySlipPct: pump ? 0.08 : 0.03,
      exitSlipPct: pump ? 0.10 : 0.05,
      fundingPctPer8h: 0.01,
    });
    rows.push({ coin, trades: r.totalTrades, wr: r.winRate, pf: r.profitFactor, finalEq: r.finalEquity, dd: r.maxDrawdown });
  }

  console.log("\n" + "═".repeat(96));
  console.log(`  LOOKBACK ${LB} — 10 pairs × $150 · risk 2.5% · full friction`);
  console.log("═".repeat(96));
  for (const x of rows) {
    console.log(`  ${x.coin.padEnd(9)} trades ${String(x.trades).padStart(3)} | WR ${x.wr.toFixed(1).padStart(5)}% | PF ${x.pf.toFixed(2).padStart(5)} | final $${x.finalEq.toFixed(0).padStart(6)} | MaxDD -${x.dd.toFixed(1)}%`);
  }
  const totalFinal = rows.reduce((s, x) => s + x.finalEq, 0);
  const totalTrades = rows.reduce((s, x) => s + x.trades, 0);
  const wrAvg = rows.reduce((s, x) => s + x.wr * x.trades, 0) / totalTrades;
  const worstDD = Math.max(...rows.map((x) => x.dd));
  const avgPF = rows.reduce((s, x) => s + x.pf, 0) / rows.length;
  console.log(`  ${"-".repeat(92)}`);
  console.log(`  COMBINED: trades ${totalTrades} | WR ${wrAvg.toFixed(1)}% | avg PF ${avgPF.toFixed(2)} | total $${totalFinal.toFixed(0)} from $${10 * START} | worst DD -${worstDD.toFixed(1)}%`);
}
