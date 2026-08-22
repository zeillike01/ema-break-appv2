/**
 * 90-day backtest against LIVE MEXC futures data.
 *
 * Uses the EXACT live strategy:
 *   - Per-pair EMA on 15m entry
 *   - Market structure shift (pivot-based)
 *   - 4H MACD(8,17,9) filter
 *   - 3m EMA 31 confirmation (aggregated from MEXC 1m candles)
 *   - Per-pair SL/TP/leverage from pair-config
 *
 * BTC has no confirmation filter (per current config).
 */

import { runBacktest } from "./backtest";
import { getPairConfig } from "./pair-config";

type Kline = {
  openTime: number; open: number; high: number; low: number; close: number;
  volume: number; closeTime: number; quoteVolume: number; trades: number; isClosed: boolean;
};

const BASE = "https://contract.mexc.com";
const INTERVAL_SEC: Record<string, number> = {
  Min1: 60, Min5: 300, Min15: 900, Hour4: 14400,
};

async function fetchMexc(
  symbol: string,
  interval: string,
  startTimeSec: number,
  endTimeSec: number,
): Promise<Kline[]> {
  const step = INTERVAL_SEC[interval] ?? 900;
  const out: Kline[] = [];
  let end = endTimeSec;

  while (true) {
    const start = Math.max(startTimeSec, end - 999 * step);
    const url = `${BASE}/api/v1/contract/kline/${symbol}?interval=${interval}&start=${start}&end=${end}`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`MEXC HTTP ${res.status}`);
    const json = (await res.json()) as any;
    if (!json.success) throw new Error(`MEXC error: ${json.message}`);
    const d = json.data;
    const n = d.time?.length ?? 0;
    if (n === 0) break;
    for (let i = 0; i < n; i++) {
      out.push({
        openTime: d.time[i] * 1000,
        open: d.open[i], high: d.high[i], low: d.low[i], close: d.close[i],
        volume: d.vol[i], closeTime: d.time[i] * 1000 + step * 1000,
        quoteVolume: d.amount?.[i] ?? 0, trades: 0, isClosed: true,
      });
    }
    if (start <= startTimeSec || n < 900) break;
    end = start - 1;
  }

  out.sort((a, b) => a.openTime - b.openTime);
  return out;
}

function aggregate1mTo3m(klines1m: Kline[]): Kline[] {
  const out: Kline[] = [];
  for (let i = 0; i < klines1m.length; i += 3) {
    const chunk = klines1m.slice(i, i + 3);
    if (chunk.length < 3) break;
    out.push({
      openTime: chunk[0].openTime,
      open: chunk[0].open,
      high: Math.max(...chunk.map((k) => k.high)),
      low: Math.min(...chunk.map((k) => k.low)),
      close: chunk[chunk.length - 1].close,
      volume: chunk.reduce((s, k) => s + k.volume, 0),
      closeTime: chunk[chunk.length - 1].closeTime,
      quoteVolume: 0, trades: 0, isClosed: true,
    });
  }
  return out;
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
}

async function backtestPair(coin: string, days: number) {
  const cfg = getPairConfig(coin);
  const hasConfirm = !!cfg.confirmTf;
  const now = Math.floor(Date.now() / 1000);
  const start = now - days * 86400;

  console.log(`\n  Fetching ${coin} candles (MEXC live data)...`);
  process.stdout.write(`    15m... `);
  const k15 = await fetchMexc(`${coin}_USDT`, "Min15", start, now);
  process.stdout.write(`${k15.length} bars\n`);
  process.stdout.write(`    4h... `);
  const k4h = await fetchMexc(`${coin}_USDT`, "Hour4", start - 30 * 86400, now);
  process.stdout.write(`${k4h.length} bars\n`);

  let k3m: Kline[] = [];
  if (hasConfirm) {
    process.stdout.write(`    1m→3m (this takes ~30s)... `);
    const k1m = await fetchMexc(`${coin}_USDT`, "Min1", start, now);
    k3m = aggregate1mTo3m(k1m);
    process.stdout.write(`${k3m.length} × 3m bars\n`);
  }

  if (k15.length < 100) {
    console.log(`  SKIP ${coin}: only ${k15.length} 15m bars available`);
    return null;
  }

  const periodStart = new Date(k15[0].openTime).toISOString().slice(0, 10);
  const periodEnd = new Date(k15[k15.length - 1].openTime).toISOString().slice(0, 10);

  // Settings from CLI args: bun run src/lib/run-90d-mexc.ts [leverage] [capital]
  const LEV = parseInt(process.argv[2] ?? "50");
  const CAP = parseFloat(process.argv[3] ?? "150");

  const params = {
    stopLossPercent: cfg.slPct * 100,
    takeProfitPercent: cfg.tpPct * 100,
    filterType: "macd" as const,
    ema15m: cfg.ema15m,
    leverage: LEV,
    startingCapital: CAP,
  };

  const base = runBacktest(k15, k4h, params);
  const full = hasConfirm && k3m.length > 40
    ? runBacktest(k15, k4h, { ...params, klinesConfirm: k3m, confirmEma: cfg.confirmEma })
    : base;

  console.log(`  Period: ${periodStart} → ${periodEnd}`);
  console.log("");
  printResult("BASE", base);
  if (hasConfirm) {
    printResult(`FULL (+3m EMA ${cfg.confirmEma})`, full);
  } else {
    console.log(`  → No confirmation filter for ${coin}`);
  }

  return { coin, base, full };
}

async function main() {
  const days = 90;
  console.log("═══════════════════════════════════════════════════════════════════");
  console.log(`  ${days}-DAY BACKTEST — LIVE MEXC FUTURES DATA`);
  console.log("  Strategy: per-pair EMA → structure shift → 4H MACD → 3m EMA 31");
  console.log("  BTC: no confirm | ETH/HYPE/SOL/DOGE: 3m EMA 31");
  console.log("═══════════════════════════════════════════════════════════════════");

  const pairs = ["BTC", "ETH", "HYPE", "SOL", "DOGE"];
  const results: Array<{ coin: string; base: ReturnType<typeof runBacktest>; full: ReturnType<typeof runBacktest> }> = [];

  for (const pair of pairs) {
    try {
      const r = await backtestPair(pair, days);
      if (r) results.push(r);
    } catch (err: any) {
      console.log(`  ERROR ${pair}: ${err.message}`);
    }
  }

  console.log("\n\n═══════════════════════════════════════════════════════════════════");
  console.log("  SUMMARY — MEXC live data, 90 days");
  console.log("═══════════════════════════════════════════════════════════════════");

  console.log(`  ${"Pair".padEnd(6)} | ${"Trades".padEnd(12)} | ${"Win%".padEnd(7)} | ${"PnL".padEnd(9)} | ${"Equity".padEnd(9)} | PF`);
  console.log("  " + "─".repeat(70));

  let totalPnl = 0;
  for (const r of results) {
    const wins = r.full.trades.filter((t) => (t.pnlPercent ?? 0) > 0).length;
    const wr = r.full.totalTrades > 0 ? ((wins / r.full.totalTrades) * 100).toFixed(1) + "%" : "—";
    const pnl = (r.full.totalPnl >= 0 ? "+" : "") + r.full.totalPnl.toFixed(1) + "%";
    const pf = r.full.profitFactor === Infinity ? "∞" : r.full.profitFactor.toFixed(2);
    totalPnl += r.full.totalPnl;
    console.log(
      `  ${r.coin.padEnd(6)} | ${String(r.full.totalTrades).padEnd(12)} | ${wr.padEnd(7)} | ${pnl.padEnd(9)} | $${r.full.finalEquity.toFixed(2).padEnd(8)} | ${pf}`,
    );
  }
  console.log("  " + "─".repeat(70));
  console.log(`  TOTAL PnL: ${(totalPnl >= 0 ? "+" : "")}${totalPnl.toFixed(1)}%`);
  console.log("═══════════════════════════════════════════════════════════════════");
}

main().catch(console.error);
