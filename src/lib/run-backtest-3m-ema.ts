/**
 * Per-pair backtest comparing:
 *  1. Base strategy (15m EMA Break + Structure Shift + 4H MACD)
 *  2. Full strategy (+ confirmation EMA filter per pair)
 *
 * BTC:  5m EMA 31
 * ETH:  3m EMA 31
 * HYPE: 3m EMA 31
 * SOL:  3m EMA 31
 * DOGE: 3m EMA 31
 */

import { runBacktest } from "./backtest";
import { getPairConfig } from "./pair-config";

type Kline = { openTime: number; open: number; high: number; low: number; close: number; volume: number; closeTime: number; quoteVolume: number; trades: number; isClosed: boolean };

async function fetchHLCandles(coin: string, interval: string, startTime: number, endTime: number): Promise<Kline[]> {
  const msMap: Record<string, number> = { "3m": 3 * 60_000, "5m": 5 * 60_000, "15m": 15 * 60_000, "4h": 4 * 3_600_000 };
  const ms = msMap[interval] ?? 15 * 60_000;
  const maxBars = Math.min(5000, Math.ceil((endTime - startTime) / ms));

  const res = await fetch("https://api.hyperliquid-testnet.xyz/info", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ type: "candleSnapshot", req: { coin, interval, startTime, endTime } }),
  });
  if (!res.ok) throw new Error("HL candles: " + res.status);
  const data = (await res.json()) as any[];
  return data.slice(-maxBars).map((r: any) => ({
    openTime: r.t, open: parseFloat(r.o), high: parseFloat(r.h), low: parseFloat(r.l),
    close: parseFloat(r.c), volume: parseFloat(r.v), closeTime: r.T,
    quoteVolume: 0, trades: r.n, isClosed: true,
  }));
}

function printResult(label: string, r: ReturnType<typeof runBacktest>) {
  const wins = r.trades.filter((t) => (t.pnlPercent ?? 0) > 0).length;
  const losses = r.trades.filter((t) => (t.pnlPercent ?? 0) <= 0).length;
  const pf = r.profitFactor === Infinity ? "∞" : r.profitFactor.toFixed(2);
  console.log(`\n  ${label}`);
  console.log(`  ────────────────────────────────────`);
  console.log(`  Trades:       ${r.totalTrades} (${wins}W / ${losses}L)`);
  console.log(`  Win Rate:     ${r.winRate.toFixed(1)}%`);
  console.log(`  Total PnL:    ${r.totalPnl >= 0 ? "+" : ""}${r.totalPnl.toFixed(1)}%`);
  console.log(`  Final Equity: $${r.finalEquity.toFixed(2)} (from $${r.startingCapital})`);
  console.log(`  Max Drawdown: -${r.maxDrawdown.toFixed(1)}%`);
  console.log(`  Profit Factor: ${pf}`);
}

async function backtestPair(coin: string) {
  const now = Date.now();
  const days60 = 60 * 86_400_000;
  const days90 = 90 * 86_400_000;

  const cfg = getPairConfig(coin);
  const confirmTf = cfg.confirmTf;

  console.log(`\n  Fetching ${coin} candles (confirm: ${confirmTf})...`);
  const [klines15m, klines4h, klinesConfirm] = await Promise.all([
    fetchHLCandles(coin, "15m", now - days60, now),
    fetchHLCandles(coin, "4h", now - days90, now),
    fetchHLCandles(coin, confirmTf, now - days60, now),
  ]);

  const start = new Date(klines15m[0].openTime).toISOString().slice(0, 10);
  const end = new Date(klines15m[klines15m.length - 1].openTime).toISOString().slice(0, 10);
  const days = Math.round((klines15m[klines15m.length - 1].openTime - klines15m[0].openTime) / 86_400_000);

  console.log(`  Period: ${start} → ${end} (${days} days)`);
  console.log(`  Data: ${klines15m.length} × 15m | ${klines4h.length} × 4h | ${klinesConfirm.length} × ${confirmTf}`);

  const params = {
    stopLossPercent: cfg.slPct * 100,
    takeProfitPercent: cfg.tpPct * 100,
    leverage: Math.min(50, cfg.maxLev),
    startingCapital: 300,
  };

  // Base strategy (no confirmation filter)
  const base = runBacktest(klines15m, klines4h, params);

  // Full strategy (+ confirmation EMA filter)
  const full = runBacktest(klines15m, klines4h, { ...params, klinesConfirm, confirmEma: cfg.confirmEma });

  printResult(`BASE (${days}d, no filter)`, base);
  printResult(`FULL (+${confirmTf} EMA ${cfg.confirmEma})`, full);

  // Trade details for full strategy
  if (full.trades.length > 0) {
    console.log(`\n  Full Strategy Trades (${confirmTf} EMA ${cfg.confirmEma}):`);
    let eq = 300;
    for (let i = 0; i < full.trades.length; i++) {
      const t = full.trades[i];
      const d = new Date(t.entryTime).toISOString().slice(5, 16).replace("T", " ");
      const pnl = t.pnlPercent !== null ? `${t.pnlPercent >= 0 ? "+" : ""}${t.pnlPercent.toFixed(2)}%` : "—";
      const dp = t.pnlPercent !== null ? eq * (t.pnlPercent / 100) : 0;
      eq += dp;
      console.log(
        `    #${String(i + 1).padStart(2)} ${t.entrySignal.type.padEnd(5)} $${t.entryPrice.toFixed(0).padStart(7)} → ${t.exitPrice ? "$" + t.exitPrice.toFixed(0).padStart(7) : "       "} ${pnl.padStart(9)} eq$${eq.toFixed(0).padStart(6)} ${(t.reason || "—").padEnd(14)} ${d}`,
      );
    }
  }

  return { coin, base, full, days, confirmTf };
}

async function main() {
  const pairs = ["BTC", "ETH", "HYPE", "SOL", "DOGE"];

  console.log("═══════════════════════════════════════════════════════════════════");
  console.log("  PER-PAIR BACKTEST — Confirmation EMA Filter");
  console.log("  BTC: 5m EMA 31 | Others: 3m EMA 31");
  console.log("═══════════════════════════════════════════════════════════════════");

  const results: Array<{ coin: string; base: ReturnType<typeof runBacktest>; full: ReturnType<typeof runBacktest>; days: number; confirmTf: string }> = [];

  for (const pair of pairs) {
    try {
      const r = await backtestPair(pair);
      results.push(r);
    } catch (err: any) {
      console.log(`  ERROR ${pair}: ${err.message}`);
    }
  }

  // Summary table
  console.log("\n\n═══════════════════════════════════════════════════════════════════");
  console.log("  SUMMARY — Base vs Full (per-pair confirmation EMA)");
  console.log("═══════════════════════════════════════════════════════════════════");

  const h1 = "Pair".padEnd(6);
  const h2 = "Confirm".padEnd(10);
  const h3 = "Base Trades".padEnd(13);
  const h4 = "Base Win%".padEnd(10);
  const h5 = "Base PnL".padEnd(10);
  const h6 = "Full Trades".padEnd(13);
  const h7 = "Full Win%".padEnd(10);
  const h8 = "Full PnL".padEnd(10);
  const h9 = "Δ PnL".padEnd(10);

  console.log(`  ${h1} | ${h2} | ${h3} | ${h4} | ${h5} | ${h6} | ${h7} | ${h8} | ${h9}`);
  console.log("  " + "─".repeat(110));

  let totalBasePnl = 0;
  let totalFullPnl = 0;

  for (const r of results) {
    const ct = `${r.confirmTf}EMA${getPairConfig(r.coin).confirmEma}`;
    const bt = String(r.base.totalTrades) + "t";
    const bwr = r.base.winRate.toFixed(1) + "%";
    const bp = (r.base.totalPnl >= 0 ? "+" : "") + r.base.totalPnl.toFixed(1) + "%";
    const ft = String(r.full.totalTrades) + "t";
    const fwr = r.full.winRate.toFixed(1) + "%";
    const fp = (r.full.totalPnl >= 0 ? "+" : "") + r.full.totalPnl.toFixed(1) + "%";
    const delta = r.full.totalPnl - r.base.totalPnl;
    const dp = (delta >= 0 ? "+" : "") + delta.toFixed(1) + "%";

    console.log(
      `  ${r.coin.padEnd(6)} | ${ct.padEnd(10)} | ${bt.padEnd(13)} | ${bwr.padEnd(10)} | ${bp.padEnd(10)} | ${ft.padEnd(13)} | ${fwr.padEnd(10)} | ${fp.padEnd(10)} | ${dp.padEnd(10)}`,
    );

    totalBasePnl += r.base.totalPnl;
    totalFullPnl += r.full.totalPnl;
  }

  console.log("  " + "─".repeat(110));
  const tbp = (totalBasePnl >= 0 ? "+" : "") + totalBasePnl.toFixed(1) + "%";
  const tfp = (totalFullPnl >= 0 ? "+" : "") + totalFullPnl.toFixed(1) + "%";
  const tDelta = totalFullPnl - totalBasePnl;
  const tdp = (tDelta >= 0 ? "+" : "") + tDelta.toFixed(1) + "%";
  console.log(`  ${"TOTAL".padEnd(6)} | ${"".padEnd(10)} | ${"".padEnd(13)} | ${"".padEnd(10)} | ${tbp.padEnd(10)} | ${"".padEnd(13)} | ${"".padEnd(10)} | ${tfp.padEnd(10)} | ${tdp.padEnd(10)}`);

  console.log("\n═══════════════════════════════════════════════════════════════════");
  console.log("  INSIGHTS");
  console.log("═══════════════════════════════════════════════════════════════════");
  console.log("  • BTC uses 5m EMA 31 (slower, less whipsaw)");
  console.log("  • ETH/HYPE/SOL/DOGE use 3m EMA 31 (faster, catches momentum)");
  console.log("  • 3m/5m data: ~52 days (same as 15m on HL testnet)");
  console.log("═══════════════════════════════════════════════════════════════════");
}

main().catch(console.error);
