/**
 * Multi-pair backtest — BTC, ETH, HYPE on real OKX data.
 * Tests MACD filter at 50x leverage with $300 starting capital.
 */
import { runBacktest, type BacktestConfig } from "./backtest";
import type { Kline } from "./types";

const OKX_BASE = "https://www.okx.com";
const TOTAL_15M_BARS = 8640; // 90 days
const TOTAL_4H_BARS = 540;
const PAIRS = ["BTC", "ETH", "HYPE"] as const;

const STARTING_CAPITAL = 300;

// ── Data Fetching ─────────────────────────────────────────────

async function fetchOKXCandles(instId: string, bar: string, limit: number, after?: string): Promise<Kline[]> {
  const params = new URLSearchParams({ instId, bar, limit: String(Math.min(limit, 300)) });
  if (after) params.set("after", after);
  const res = await fetch(`${OKX_BASE}/api/v5/market/candles?${params}`);
  if (!res.ok) throw new Error(`OKX candles error: ${res.status}`);
  const data = await res.json();
  if (data.code !== "0") throw new Error(`OKX error: ${data.msg}`);
  return (data.data as string[][]).map((r) => ({
    openTime: parseInt(r[0]), open: parseFloat(r[1]), high: parseFloat(r[2]),
    low: parseFloat(r[3]), close: parseFloat(r[4]), volume: parseFloat(r[5]),
    closeTime: parseInt(r[0]) + 899_999, quoteVolume: parseFloat(r[7]),
    trades: 0, isClosed: r[8] === "1",
  })).reverse();
}

async function fetchKlines(instId: string, bar: string, totalBars: number): Promise<Kline[]> {
  const all: Kline[] = [];
  let remaining = totalBars;
  let after: string | undefined;
  while (remaining > 0) {
    const batchSize = Math.min(remaining, 300);
    const batch = await fetchOKXCandles(instId, bar, batchSize, after);
    all.unshift(...batch);
    remaining -= batch.length;
    if (batch.length < batchSize) break;
    after = String(batch[0].openTime - 1);
    await new Promise((r) => setTimeout(r, 150));
  }
  const seen = new Set<number>();
  return all.filter((k) => { if (seen.has(k.openTime)) return false; seen.add(k.openTime); return true; });
}

// ── Backtest Configs ──────────────────────────────────────────

const CONFIGS: { name: string; cfg: Partial<BacktestConfig> }[] = [
  { name: "0.3/1.2 (1:4)",   cfg: { stopLossPercent: 0.3, takeProfitPercent: 1.2, leverage: 50, startingCapital: STARTING_CAPITAL, pivotLookback: 5, filterType: "macd" } },
  { name: "0.5/1.5 (1:3)",   cfg: { stopLossPercent: 0.5, takeProfitPercent: 1.5, leverage: 50, startingCapital: STARTING_CAPITAL, pivotLookback: 5, filterType: "macd" } },
  { name: "0.5/2.0 (1:4)",   cfg: { stopLossPercent: 0.5, takeProfitPercent: 2.0, leverage: 50, startingCapital: STARTING_CAPITAL, pivotLookback: 5, filterType: "macd" } },
  { name: "1.0/2.0 (1:2)",   cfg: { stopLossPercent: 1.0, takeProfitPercent: 2.0, leverage: 50, startingCapital: STARTING_CAPITAL, pivotLookback: 5, filterType: "macd" } },
  { name: "0.3/1.2 No MACD", cfg: { stopLossPercent: 0.3, takeProfitPercent: 1.2, leverage: 50, startingCapital: STARTING_CAPITAL, pivotLookback: 5, filterType: "none" } },
];

// ── Main ──────────────────────────────────────────────────────

async function main() {
  console.log("═══════════════════════════════════════════════════════════");
  console.log("  MULTI-PAIR BACKTEST — MACD 8/17/9 · 50x · $300");
  console.log("═══════════════════════════════════════════════════════════");

  const summaryRows: { pair: string; priceChange: string; bestConfig: string; trades: number; wr: string; final: string; pnl: string }[] = [];

  for (const pair of PAIRS) {
    const instId = `${pair}-USDT-SWAP`;

    console.log(`\nFetching ${pair}...`);
    const [klines15m, klines4h] = await Promise.all([
      fetchKlines(instId, "15m", TOTAL_15M_BARS),
      fetchKlines(instId, "4H", TOTAL_4H_BARS),
    ]);

    const firstDate = new Date(klines15m[0].openTime).toISOString().split("T")[0];
    const lastDate = new Date(klines15m[klines15m.length - 1].openTime).toISOString().split("T")[0];
    const priceChange = ((klines15m[klines15m.length - 1].close / klines15m[0].close - 1) * 100).toFixed(1);
    console.log(`  ${pair}: ${klines15m.length} × 15m, ${klines4h.length} × 4h | ${firstDate} → ${lastDate} | ${priceChange}%`);

    console.log(`\n┌──────────────────────┬────────┬───────┬───────┬───────────┬───────┐`);
    console.log(`│ Config               │ Trades │  WR%  │  R:R  │  Final $  │  PnL  │`);
    console.log(`├──────────────────────┼────────┼───────┼───────┼───────────┼───────┤`);

    let bestPnl = -Infinity;
    let bestConfig = "";

    for (const { name, cfg } of CONFIGS) {
      const result = runBacktest(klines15m, klines4h, cfg);
      const wr = result.totalTrades > 0 ? ((result.trades.filter((t) => (t.pnlPercent ?? 0) > 0).length / result.totalTrades) * 100).toFixed(0) : "0";

      // Compute R:R from avg win / avg loss
      const wins = result.trades.filter((t) => (t.pnlPercent ?? 0) > 0);
      const losses = result.trades.filter((t) => (t.pnlPercent ?? 0) <= 0);
      const avgWin = wins.length > 0 ? wins.reduce((s, t) => s + (t.pnlPercent ?? 0), 0) / wins.length : 0;
      const avgLoss = losses.length > 0 ? Math.abs(losses.reduce((s, t) => s + (t.pnlPercent ?? 0), 0) / losses.length) : 1;
      const rr = avgLoss > 0 ? (avgWin / avgLoss).toFixed(2) : "N/A";

      const pnlPct = ((result.finalEquity / STARTING_CAPITAL - 1) * 100).toFixed(0);
      const finalStr = `$${Math.round(result.finalEquity).toLocaleString()}`.padStart(9);
      const profit = result.finalEquity >= STARTING_CAPITAL ? "✅" : "❌";
      const noMacd = name.includes("No MACD");

      console.log(
        `│ ${name.padEnd(20)} │ ${String(result.totalTrades).padStart(6)} │ ${(wr + "%").padStart(5)} │ ${rr.padStart(5)} │ ${finalStr} │ ${(pnlPct + "%").padStart(5)} ${profit} │`,
      );

      if (result.finalEquity > bestPnl) {
        bestPnl = result.finalEquity;
        bestConfig = name;
      }
    }

    console.log(`└──────────────────────┴────────┴───────┴───────┴───────────┴───────┘`);

    summaryRows.push({
      pair,
      priceChange: priceChange + "%",
      bestConfig,
      trades: 0,
      wr: "",
      final: `$${Math.round(bestPnl).toLocaleString()}`,
      pnl: ((bestPnl / STARTING_CAPITAL - 1) * 100).toFixed(0) + "%",
    });
  }

  // ── Summary ───────────────────────────────────────────────

  console.log(`\n\n═══════════════════════════════════════════════════════════`);
  console.log(`  CROSS-PAIR WINNER — Best config per pair`);
  console.log(`═══════════════════════════════════════════════════════════`);
  console.log(`  ${"Pair".padEnd(6)} ${"Change".padStart(8)} ${"Best Config".padEnd(20)} ${"Final $".padStart(10)} ${"Return".padStart(8)}`);
  console.log(`  ${"─".repeat(58)}`);
  for (const r of summaryRows) {
    console.log(`  ${r.pair.padEnd(6)} ${r.priceChange.padStart(8)} ${r.bestConfig.padEnd(20)} ${r.final.padStart(10)} ${r.pnl.padStart(8)}`);
  }

  console.log(`\n═══════════════════════════════════════════════════════════`);
  console.log(`  Done.`);
  console.log(`═══════════════════════════════════════════════════════════`);
}

main().catch(console.error);
