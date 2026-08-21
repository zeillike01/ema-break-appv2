/**
 * Best-coverage backtest:
 *  - 15m from Hyperliquid testnet (~52 days)
 *  - 4H from Hyperliquid testnet (~90 days)
 *  - 3m from Hyperliquid testnet (~52 days)
 *
 * BTC: no confirmation filter
 * ETH/HYPE/SOL/DOGE: 3m EMA 31 confirmation
 */

import { runBacktest } from "./backtest";
import { getPairConfig } from "./pair-config";

type Kline = { openTime: number; open: number; high: number; low: number; close: number; volume: number; closeTime: number; quoteVolume: number; trades: number; isClosed: boolean };

async function fetchHLCandles(coin: string, interval: string, startTime: number, endTime: number): Promise<Kline[]> {
  const msMap: Record<string, number> = { "3m": 3 * 60_000, "5m": 5 * 60_000, "15m": 15 * 60_000, "4h": 4 * 3_600_000 };
  const ms = msMap[interval] ?? 15 * 60_000;
  const res = await fetch("https://api.hyperliquid-testnet.xyz/info", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ type: "candleSnapshot", req: { coin, interval, startTime, endTime } }),
  });
  if (!res.ok) throw new Error("HL candles: " + res.status);
  const data = (await res.json()) as any[];
  return data.map((r: any) => ({
    openTime: r.t, open: parseFloat(r.o), high: parseFloat(r.h), low: parseFloat(r.l),
    close: parseFloat(r.c), volume: parseFloat(r.v), closeTime: r.T,
    quoteVolume: 0, trades: r.n, isClosed: true,
  }));
}

function printResult(label: string, r: ReturnType<typeof runBacktest>) {
  const wins = r.trades.filter((t) => (t.pnlPercent ?? 0) > 0).length;
  const losses = r.trades.filter((t) => (t.pnlPercent ?? 0) <= 0).length;
  const pf = r.profitFactor === Infinity ? "∞" : r.profitFactor.toFixed(2);
  console.log(`  ${label}`);
  console.log(`  ────────────────────────────────────`);
  console.log(`  Trades:       ${r.totalTrades} (${wins}W / ${losses}L)`);
  console.log(`  Win Rate:     ${r.winRate.toFixed(1)}%`);
  console.log(`  Total PnL:    ${r.totalPnl >= 0 ? "+" : ""}${r.totalPnl.toFixed(1)}%`);
  console.log(`  Final Equity: $${r.finalEquity.toFixed(2)} (from $${r.startingCapital})`);
  console.log(`  Max Drawdown: -${r.maxDrawdown.toFixed(1)}%`);
  console.log(`  Profit Factor: ${pf}`);
  console.log(`  Sharpe:       ${r.sharpeRatio.toFixed(2)}`);
}

async function backtestPair(coin: string) {
  const cfg = getPairConfig(coin);
  const hasConfirm = !!cfg.confirmTf;
  const now = Date.now();
  const days90 = 90 * 86_400_000;
  const days60 = 60 * 86_400_000;

  console.log(`\n  Fetching ${coin} candles (HL testnet)...`);
  const [klines15m, klines4h] = await Promise.all([
    fetchHLCandles(coin, "15m", now - days60, now),
    fetchHLCandles(coin, "4h", now - days90, now),
  ]);

  let klinesConfirm: Kline[] = [];
  if (hasConfirm) {
    klinesConfirm = await fetchHLCandles(coin, cfg.confirmTf, now - days60, now);
  }

  const start = new Date(klines15m[0].openTime).toISOString().slice(0, 10);
  const end = new Date(klines15m[klines15m.length - 1].openTime).toISOString().slice(0, 10);
  const days = Math.round((klines15m[klines15m.length - 1].openTime - klines15m[0].openTime) / 86_400_000);

  console.log(`  Period: ${start} → ${end} (${days} days)`);
  console.log(`  Data: ${klines15m.length} × 15m | ${klines4h.length} × 4h${hasConfirm ? ` | ${klinesConfirm.length} × ${cfg.confirmTf}` : ""}`);

  const params = {
    stopLossPercent: cfg.slPct * 100,
    takeProfitPercent: cfg.tpPct * 100,
    filterType: "macd" as const,
    ema15m: cfg.ema15m,
    leverage: Math.min(50, cfg.maxLev),
    startingCapital: 300,
  };

  const base = runBacktest(klines15m, klines4h, params);
  const full = hasConfirm
    ? runBacktest(klines15m, klines4h, { ...params, klinesConfirm, confirmEma: cfg.confirmEma })
    : base;

  console.log("");
  printResult(`BASE (${days}d)`, base);
  if (hasConfirm) {
    printResult(`FULL (+${cfg.confirmTf} EMA ${cfg.confirmEma})`, full);
  } else {
    console.log(`  → No filter for ${coin}`);
  }

  return { coin, base, full, days, hasConfirm };
}

async function main() {
  const pairs = ["BTC", "ETH", "HYPE", "SOL", "DOGE"];

  console.log("═══════════════════════════════════════════════════════════════════");
  console.log("  BACKTEST — Hyperliquid Testnet (~52d 15m / ~90d 4H)");
  console.log("  BTC: no filter | ETH/HYPE/SOL/DOGE: 3m EMA 31");
  console.log("═══════════════════════════════════════════════════════════════════");

  const results: Array<{ coin: string; base: ReturnType<typeof runBacktest>; full: ReturnType<typeof runBacktest>; days: number; hasConfirm: boolean }> = [];

  for (const pair of pairs) {
    try {
      const r = await backtestPair(pair);
      results.push(r);
    } catch (err: any) {
      console.log(`  ERROR ${pair}: ${err.message}`);
    }
  }

  console.log("\n\n═══════════════════════════════════════════════════════════════════");
  console.log("  SUMMARY");
  console.log("═══════════════════════════════════════════════════════════════════");

  const h = ["Pair", "Filter", "Days", "BaseTr", "BaseW%", "BasePnL", "FullTr", "FullW%", "FullPnL", "Δ PnL"];
  console.log(`  ${h[0].padEnd(6)} | ${h[1].padEnd(12)} | ${h[2].padEnd(5)} | ${h[3].padEnd(8)} | ${h[4].padEnd(7)} | ${h[5].padEnd(9)} | ${h[6].padEnd(8)} | ${h[7].padEnd(7)} | ${h[8].padEnd(9)} | ${h[9].padEnd(9)}`);
  console.log("  " + "─".repeat(100));

  let totalBasePnl = 0;
  let totalFullPnl = 0;

  for (const r of results) {
    const cfg = getPairConfig(r.coin);
    const flt = r.hasConfirm ? `${cfg.confirmTf}EMA${cfg.confirmEma}` : "none";
    const bt = String(r.base.totalTrades);
    const bwr = r.base.winRate.toFixed(1) + "%";
    const bp = (r.base.totalPnl >= 0 ? "+" : "") + r.base.totalPnl.toFixed(1) + "%";
    const ft = String(r.full.totalTrades);
    const fwr = r.full.winRate.toFixed(1) + "%";
    const fp = (r.full.totalPnl >= 0 ? "+" : "") + r.full.totalPnl.toFixed(1) + "%";
    const delta = r.full.totalPnl - r.base.totalPnl;
    const dp = (delta >= 0 ? "+" : "") + delta.toFixed(1) + "%";

    console.log(
      `  ${r.coin.padEnd(6)} | ${flt.padEnd(12)} | ${String(r.days).padEnd(5)} | ${bt.padEnd(8)} | ${bwr.padEnd(7)} | ${bp.padEnd(9)} | ${ft.padEnd(8)} | ${fwr.padEnd(7)} | ${fp.padEnd(9)} | ${dp.padEnd(9)}`,
    );

    totalBasePnl += r.base.totalPnl;
    totalFullPnl += r.full.totalPnl;
  }

  console.log("  " + "─".repeat(100));
  const tbp = (totalBasePnl >= 0 ? "+" : "") + totalBasePnl.toFixed(1) + "%";
  const tfp = (totalFullPnl >= 0 ? "+" : "") + totalFullPnl.toFixed(1) + "%";
  const tDelta = totalFullPnl - totalBasePnl;
  const tdp = (tDelta >= 0 ? "+" : "") + tDelta.toFixed(1) + "%";
  console.log(`  ${"TOTAL".padEnd(6)} | ${"".padEnd(12)} | ${"".padEnd(5)} | ${"".padEnd(8)} | ${"".padEnd(7)} | ${tbp.padEnd(9)} | ${"".padEnd(8)} | ${"".padEnd(7)} | ${tfp.padEnd(9)} | ${tdp.padEnd(9)}`);

  console.log("\n═══════════════════════════════════════════════════════════════════");
  console.log("  DATA COVERAGE");
  console.log("═══════════════════════════════════════════════════════════════════");
  console.log("  • 15m: ~52 days (Jun 30 – Aug 21)");
  console.log("  • 4H:  ~90 days (May 23 – Aug 21)");
  console.log("  • 3m:  ~52 days (Jun 30 – Aug 21)");
  console.log("  • OKX only gives ~15 days of 15m — HL testnet is better here");
  console.log("═══════════════════════════════════════════════════════════════════");
}

main().catch(console.error);
