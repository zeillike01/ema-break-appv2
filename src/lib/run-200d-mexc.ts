/**
 * 200-day backtest — REAL MEXC futures data.
 *
 * Core strategy: per-pair EMA → market structure shift → 4H MACD(8,17,9).
 * NOTE: the 3m EMA 31 confirmation is NOT included — MEXC only keeps ~30 days
 * of 1m candles, so 3m data doesn't exist for most of this window.
 * The 90-day detailed backtest (run-90d-mexc-detail.ts) covers the confirm layer.
 *
 * Settings: $150 start, uniform x20 leverage.
 */

import { runBacktest } from "./backtest";

type Kline = {
  openTime: number; open: number; high: number; low: number; close: number;
  volume: number; closeTime: number; quoteVolume: number; trades: number; isClosed: boolean;
};

const BASE = "https://contract.mexc.com";
const STEP_SEC: Record<string, number> = { Min15: 900, Hour4: 14400 };
const LEV = 20;
const CAPITAL = 150;
const DAYS = 200;

const PAIRS: Array<{ coin: string; ema: number }> = [
  { coin: "BTC", ema: 41 },
  { coin: "HYPE", ema: 11 },
  { coin: "SOL", ema: 50 },
  { coin: "DOGE", ema: 50 },
  // 200d reference run for the pair we removed + scanner candidates
  { coin: "ETH", ema: 50 },
  { coin: "NEAR", ema: 50 },
  { coin: "ONDO", ema: 50 },
  { coin: "PUMPFUN", ema: 50 },
  { coin: "ONG", ema: 50 },
  { coin: "DRAM", ema: 50 },
  { coin: "MUSTOCK", ema: 50 },
];

async function fetchMexc(
  symbol: string,
  interval: string,
  startTimeSec: number,
  endTimeSec: number,
): Promise<Kline[]> {
  const step = STEP_SEC[interval];
  const out: Kline[] = [];
  let end = endTimeSec;
  while (true) {
    const start = Math.max(startTimeSec, end - 999 * step);
    const res = await fetch(
      `${BASE}/api/v1/contract/kline/${symbol}?interval=${interval}&start=${start}&end=${end}`,
    );
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = (await res.json()) as any;
    if (!json.success) throw new Error(json.message ?? "mexc error");
    const d = json.data;
    const n = d.time?.length ?? 0;
    if (n === 0) break;
    for (let i = 0; i < n; i++) {
      out.push({
        openTime: d.time[i] * 1000,
        open: d.open[i], high: d.high[i], low: d.low[i], close: d.close[i],
        volume: d.vol[i], closeTime: d.time[i] * 1000 + step * 1000,
        quoteVolume: 0, trades: 0, isClosed: true,
      });
    }
    if (start <= startTimeSec || n < 900) break;
    end = start - 1;
  }
  out.sort((a, b) => a.openTime - b.openTime);
  return out;
}

async function main() {
  console.log("═══════════════════════════════════════════════════════════════════");
  console.log(`  ${DAYS}-DAY BACKTEST — REAL MEXC FUTURES DATA`);
  console.log(`  Core strategy: EMA → structure shift → 4H MACD (no 3m confirm — data limit)`);
  console.log(`  $${CAPITAL} start · x${LEV} uniform`);
  console.log("═══════════════════════════════════════════════════════════════════");

  const nowSec = Math.floor(Date.now() / 1000);
  const startSec = nowSec - DAYS * 86400;
  const results: Array<{
    coin: string; trades: number; wr: number; totalR: number; avgR: number;
    pf: number; equity: number; dd: number; from: string; to: string;
  }> = [];

  for (const { coin, ema } of PAIRS) {
    process.stdout.write(`\n  ${coin.padEnd(9)} fetching 15m + 4h... `);
    try {
      const [k15, k4h] = await Promise.all([
        fetchMexc(`${coin}_USDT`, "Min15", startSec, nowSec),
        fetchMexc(`${coin}_USDT`, "Hour4", startSec - 30 * 86400, nowSec),
      ]);
      process.stdout.write(`${k15.length}/15m, ${k4h.length}/4h\n`);
      if (k15.length < 3000) {
        console.log(`    skip — only ${k15.length} 15m bars (too new)`);
        continue;
      }

      const res = runBacktest(k15, k4h, {
        stopLossPercent: 0.3,
        takeProfitPercent: 1.2,
        filterType: "macd",
        ema15m: ema,
        leverage: LEV,
        startingCapital: CAPITAL,
      });

      const rs = res.trades.map((t) => (t.pnlPercent ?? 0) / LEV / 0.3);
      const wins = rs.filter((r) => r > 0);
      const grossW = res.trades.filter((t) => (t.pnlPercent ?? 0) > 0).reduce((s, t) => s + (t.pnlPercent ?? 0), 0);
      const grossL = Math.abs(res.trades.filter((t) => (t.pnlPercent ?? 0) <= 0).reduce((s, t) => s + (t.pnlPercent ?? 0), 0));
      const totalR = rs.reduce((s, r) => s + r, 0);
      const avgR = rs.length ? totalR / rs.length : 0;
      const pf = grossL > 0 ? grossW / grossL : Infinity;
      const from = new Date(k15[0].openTime).toISOString().slice(0, 10);
      const to = new Date(k15[k15.length - 1].openTime).toISOString().slice(0, 10);

      results.push({
        coin, trades: rs.length,
        wr: rs.length ? (wins.length / rs.length) * 100 : 0,
        totalR, avgR, pf,
        equity: res.finalEquity, dd: res.maxDrawdown,
        from, to,
      });

      console.log(`    Trades: ${rs.length} (${wins.length}W/${rs.length - wins.length}L) | WR ${((wins.length / rs.length) * 100).toFixed(1)}% | Avg ${avgR >= 0 ? "+" : ""}${avgR.toFixed(2)}R | Total ${totalR >= 0 ? "+" : ""}${totalR.toFixed(0)}R | PF ${pf === Infinity ? "∞" : pf.toFixed(2)} | DD -${res.maxDrawdown.toFixed(0)}% | Equity $${res.finalEquity.toFixed(0)}`);
    } catch (err: any) {
      console.log(`error: ${err.message}`);
    }
  }

  console.log("\n═══════════════════════════════════════════════════════════════════");
  console.log(`  SUMMARY — ${DAYS} days, core strategy, ranked by avg R`);
  console.log("═══════════════════════════════════════════════════════════════════");
  console.log(`  ${"Coin".padEnd(9)} ${"Trades".padStart(6)} ${"WR%".padStart(5)} ${"AvgR".padStart(8)} ${"TotalR".padStart(8)} ${"PF".padStart(6)} ${"MaxDD".padStart(7)}  Period`);
  console.log("  " + "─".repeat(90));
  const sorted = [...results].sort((a, b) => b.avgR - a.avgR);
  for (const r of sorted) {
    console.log(
      `  ${r.coin.padEnd(9)} ${String(r.trades).padStart(6)} ${r.wr.toFixed(0).padStart(5)} ${((r.avgR >= 0 ? "+" : "") + r.avgR.toFixed(2) + "R").padStart(8)} ${((r.totalR >= 0 ? "+" : "") + r.totalR.toFixed(0) + "R").padStart(8)} ${(r.pf === Infinity ? "∞" : r.pf.toFixed(2)).padStart(6)} ${("-" + r.dd.toFixed(0) + "%").padStart(7)}  ${r.from}→${r.to}`,
    );
  }
  console.log("═══════════════════════════════════════════════════════════════════");
  console.log("  NOTE: no 3m EMA 31 confirm in this run (1m data only ~30d deep on MEXC).");
  console.log("  90d full-strategy numbers (with confirm) are in run-90d-mexc-detail.ts output.");
}

main().catch(console.error);
