/**
 * Backtest using OKX API — maximizes available data by fetching
 * from both endpoints in the right order.
 */
import type { Kline } from "./types";
import { runBacktest } from "./backtest";
import { getPairConfig } from "./pair-config";

const INST_ID = "BTC-USDT";

async function fetchOKXPage(
  endpoint: string,
  instId: string,
  bar: string,
  limit: number,
  after?: string,
): Promise<Kline[]> {
  const params = new URLSearchParams({ instId, bar, limit: String(Math.min(limit, 300)) });
  if (after) params.set("after", after);
  const res = await fetch(`https://www.okx.com/api/v5/${endpoint}?${params}`);
  if (!res.ok) return [];
  const data = await res.json();
  if (data.code !== "0" || !data.data) return [];
  return (data.data as string[][]).map((r) => ({
    openTime: parseInt(r[0]),
    open: parseFloat(r[1]),
    high: parseFloat(r[2]),
    low: parseFloat(r[3]),
    close: parseFloat(r[4]),
    volume: parseFloat(r[5]),
    closeTime: parseInt(r[6]),
    quoteVolume: parseFloat(r[7]),
    trades: 0,
    isClosed: true,
  }));
}

async function fetchMaxOKX(instId: string, bar: string): Promise<Kline[]> {
  // Strategy: fetch from history-candles going backwards as far as possible,
  // then fetch from market/candles for the most recent data.
  const all: Kline[] = [];

  // 1. Fetch ALL history-candles (older data)
  let after: string | undefined;
  let maxPages = 50; // Safety limit
  while (maxPages-- > 0) {
    const batch = await fetchOKXPage("market/history-candles", instId, bar, 300, after);
    if (batch.length === 0) break;
    all.push(...batch);
    console.log(`    history batch: ${batch.length} candles (oldest: ${new Date(batch[0].openTime).toISOString().slice(0, 10)})`);
    after = String(batch[0].openTime - 1);
    await new Promise((r) => setTimeout(r, 120));
  }

  // 2. Fetch ALL market-candles (recent data)
  after = undefined;
  maxPages = 50;
  while (maxPages-- > 0) {
    const batch = await fetchOKXPage("market/candles", instId, bar, 300, after);
    if (batch.length === 0) break;
    all.push(...batch);
    console.log(`    recent batch: ${batch.length} candles (newest: ${new Date(batch[0].openTime).toISOString().slice(0, 10)})`);
    after = String(batch[0].openTime - 1);
    await new Promise((r) => setTimeout(r, 120));
  }

  // Deduplicate and sort ascending
  const seen = new Set<number>();
  return all
    .filter((k) => { if (seen.has(k.openTime)) return false; seen.add(k.openTime); return true; })
    .sort((a, b) => a.openTime - b.openTime);
}

async function main() {
  const cfg = getPairConfig("BTC");

  console.log("Fetching 15m candles (max available)...");
  const klines15m = await fetchMaxOKX(INST_ID, "15m");
  console.log(`  Total: ${klines15m.length} candles\n`);

  console.log("Fetching 4h candles (max available)...");
  const klines4h = await fetchMaxOKX(INST_ID, "4H");
  console.log(`  Total: ${klines4h.length} candles\n`);

  console.log("Fetching 5m candles (max available)...");
  const klines5m = await fetchMaxOKX(INST_ID, "5m");
  console.log(`  Total: ${klines5m.length} candles\n`);

  if (klines15m.length < 100) {
    console.log("Insufficient data. Aborting.");
    return;
  }

  const start = new Date(klines15m[0].openTime).toISOString().slice(0, 10);
  const end = new Date(klines15m[klines15m.length - 1].openTime).toISOString().slice(0, 10);
  const days = Math.round((klines15m[klines15m.length - 1].openTime - klines15m[0].openTime) / 86_400_000);

  // Filter 5m to same period
  const pStart = klines15m[0].openTime;
  const pEnd = klines15m[klines15m.length - 1].openTime;
  const klines5mP = klines5m.filter((k) => k.openTime >= pStart && k.openTime <= pEnd);

  console.log("═".repeat(65));
  console.log(`  BTCUSDT Backtest: ${start} → ${end} (${days} days)`);
  console.log(`  Config: SL=${(cfg.slPct * 100).toFixed(2)}% TP=${(cfg.tpPct * 100).toFixed(2)}% Leverage=50x`);
  console.log(`  Data: ${klines15m.length} × 15m | ${klines4h.length} × 4h | ${klines5mP.length} × 5m`);
  console.log("═".repeat(65));

  const params = {
    stopLossPercent: cfg.slPct * 100,
    takeProfitPercent: cfg.tpPct * 100,
    leverage: 50,
    startingCapital: 300,
  };

  console.log("\nRunning backtest...");
  const base = runBacktest(klines15m, klines4h, params);
  const full = runBacktest(klines15m, klines4h, { ...params, klines5m: klines5mP });

  console.log("\n" + "═".repeat(65));
  console.log("  BASE STRATEGY (15m EMA Break + 4H MACD)");
  console.log("═".repeat(65));
  printResult(base);

  console.log("\n" + "═".repeat(65));
  console.log("  FULL STRATEGY (+ 5m MACD Confirmation)");
  console.log("═".repeat(65));
  printResult(full);

  for (const [label, result] of [["FULL (+5m MACD)", full], ["BASE (no 5m)", base]] as const) {
    if (result.trades.length > 0) {
      console.log(`\n${"─".repeat(65)}`);
      console.log(`  ${label} — ${result.trades.length} TRADES`);
      console.log("─".repeat(65));
      let eq = 300;
      for (let i = 0; i < result.trades.length; i++) {
        const t = result.trades[i];
        const d = new Date(t.entryTime).toISOString().slice(5, 16).replace("T", " ");
        const pnl = t.pnlPercent !== null ? `${t.pnlPercent >= 0 ? "+" : ""}${t.pnlPercent.toFixed(2)}%` : "—";
        const dp = t.pnlPercent !== null ? eq * (t.pnlPercent / 100) : 0;
        eq += dp;
        console.log(
          `  #${String(i + 1).padStart(2)} ${t.entrySignal.type.padEnd(5)} $${t.entryPrice.toFixed(0).padStart(7)} → ${t.exitPrice ? "$" + t.exitPrice.toFixed(0).padStart(7) : "       "} ${pnl.padStart(9)} eq$${eq.toFixed(0).padStart(6)} ${(t.reason||"—").padEnd(14)} ${d}`,
        );
      }
    } else {
      console.log(`\n  ${label}: No trades`);
    }
  }
}

function printResult(r: ReturnType<typeof runBacktest>) {
  const wins = r.trades.filter((t) => (t.pnlPercent ?? 0) > 0).length;
  const losses = r.trades.filter((t) => (t.pnlPercent ?? 0) <= 0).length;
  console.log(`  Trades:       ${r.totalTrades} (${wins}W / ${losses}L)`);
  console.log(`  Win Rate:     ${r.winRate.toFixed(1)}%`);
  console.log(`  Total PnL:    ${r.totalPnl >= 0 ? "+" : ""}${r.totalPnl.toFixed(2)}%`);
  console.log(`  Final Equity: $${r.finalEquity.toFixed(2)} (from $${r.startingCapital})`);
  console.log(`  Avg/Trade:    ${r.avgPnl >= 0 ? "+" : ""}${r.avgPnl.toFixed(2)}%`);
  console.log(`  Max Drawdown: -${r.maxDrawdown.toFixed(1)}%`);
  console.log(`  Profit Factor:${r.profitFactor === Infinity ? "  ∞" : "  " + r.profitFactor.toFixed(2)}`);
  console.log(`  Sharpe:       ${r.sharpeRatio.toFixed(2)}`);
}

main().catch(console.error);
