/**
 * Scan-cadence simulation — does the strategy still work when scanned
 * every 5 minutes (like the Convex cron) instead of instantly?
 *
 * Simulates EXACTLY what the paper trader does:
 *   - Every 5 minutes (at 5m bar closes), the "scanner wakes up"
 *   - It sees only signals whose 15m candle has CLOSED by then
 *   - Entry happens at the live price AT THE SCAN TICK (not next bar open)
 *   - 3m EMA 31 confirmation uses only candles closed before the tick
 *   - Unconfirmed signals are marked "seen" and skipped (bot behavior)
 *   - SL checked before TP within each 5m bar (conservative)
 *   - Risk-based sizing: risk% of current equity, compounding (like the bot)
 */

import { scanForSignals, checkEma3mFilter } from "./strategy";
import { getPairConfig } from "./pair-config";

type Kline = {
  openTime: number; open: number; high: number; low: number; close: number;
  volume: number; closeTime: number; quoteVolume: number; trades: number; isClosed: boolean;
};

const BASE = "https://contract.mexc.com";
const TAKER_FEE_PCT = 0.04;
const TICK_MS = 5 * 60_000;
const BAR15_MS = 15 * 60_000;

async function fetchMexc1m(
  symbol: string,
  startTimeSec: number,
  endTimeSec: number,
): Promise<Kline[]> {
  const step = 60;
  const out: Kline[] = [];
  let end = endTimeSec;
  while (true) {
    const start = Math.max(startTimeSec, end - 999 * step);
    const res = await fetch(
      `${BASE}/api/v1/contract/kline/${symbol}?interval=Min1&start=${start}&end=${end}`,
    );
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
        quoteVolume: 0, trades: 0, isClosed: true,
      });
    }
    if (start <= startTimeSec || n < 900) break;
    end = start - 1;
  }
  out.sort((a, b) => a.openTime - b.openTime);
  return out;
}

async function fetchMexc4h(
  symbol: string,
  startTimeSec: number,
  endTimeSec: number,
): Promise<Kline[]> {
  const step = 14400;
  const out: Kline[] = [];
  let end = endTimeSec;
  while (true) {
    const start = Math.max(startTimeSec, end - 999 * step);
    const res = await fetch(
      `${BASE}/api/v1/contract/kline/${symbol}?interval=Hour4&start=${start}&end=${end}`,
    );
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
        quoteVolume: 0, trades: 0, isClosed: true,
      });
    }
    if (start <= startTimeSec || n < 900) break;
    end = start - 1;
  }
  out.sort((a, b) => a.openTime - b.openTime);
  return out;
}

function aggregate(k1m: Kline[], minutes: number): Kline[] {
  const out: Kline[] = [];
  for (let i = 0; i < k1m.length; i += minutes) {
    const chunk = k1m.slice(i, i + minutes);
    if (chunk.length < minutes) break;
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

async function run() {
  const days = 90;
  console.log("═══════════════════════════════════════════════════════════════════");
  console.log("  SCAN-CADENCE SIMULATION — MEXC LIVE DATA, scanned every 5 min");
  console.log("  Mirrors the Convex cron paper trader tick-for-tick");
  console.log("═══════════════════════════════════════════════════════════════════");

  const pairs = ["BTC", "ETH", "HYPE", "SOL", "DOGE"];
  const nowSec = Math.floor(Date.now() / 1000);
  const startSec = nowSec - days * 86400;
  const summary: Array<{
    coin: string; trades: number; wins: number; wr: number;
    equity: number; maxDD: number; avgWaitMin: number;
  }> = [];

  for (const coin of pairs) {
    try {
      const cfg = getPairConfig(coin);

      process.stdout.write(`\n  ${coin}: fetching 90d of 1m candles (~130 requests)... `);
      const k1m = await fetchMexc1m(`${coin}_USDT`, startSec, nowSec);
      process.stdout.write(`${k1m.length} bars\n`);
      if (k1m.length < 5000) {
        console.log(`  SKIP ${coin}: insufficient 1m data`);
        continue;
      }

      process.stdout.write(`  ${coin}: aggregating → 3m/5m/15m... `);
      const k3m = aggregate(k1m, 3);
      const k5m = aggregate(k1m, 5);
      const k15m = aggregate(k1m, 15);
      process.stdout.write(`${k3m.length}/3m, ${k5m.length}/5m, ${k15m.length}/15m\n`);

      process.stdout.write(`  ${coin}: fetching 4h... `);
      const k4h = await fetchMexc4h(`${coin}_USDT`, startSec - 30 * 86400, nowSec);
      process.stdout.write(`${k4h.length} bars\n`);

      // Signals from the same engine the bot uses
      const signals = scanForSignals(k15m, k4h, 5, "macd", cfg.ema15m);

      // Pre-index 3m candles for fast confirmation lookups
      let confirmCursor = 0;

      // Simulate the scanner over 5m ticks
      let equity = 300;
      let peakEquity = equity;
      let maxDD = 0;
      const trades: Array<{
        type: "LONG" | "SHORT"; pnlUsd: number; reason: string; waitMin: number;
      }> = [];
      const seenSignals = new Set<number>();
      let position: {
        type: "LONG" | "SHORT"; entry: number; sl: number; tp: number;
        sizeCoin: number; entryTime: number; waitMin: number;
      } | null = null;

      for (let i = 1; i < k5m.length; i++) {
        const tickBar = k5m[i];
        const tickTime = tickBar.closeTime; // scanner acts at tick close

        // ── Manage open position first ──
        if (position) {
          let exitPrice: number | null = null;
          let reason = "";
          if (position.type === "LONG") {
            if (tickBar.low <= position.sl) { exitPrice = position.sl; reason = "Stop Loss"; }
            else if (tickBar.high >= position.tp) { exitPrice = position.tp; reason = "Take Profit"; }
          } else {
            if (tickBar.high >= position.sl) { exitPrice = position.sl; reason = "Stop Loss"; }
            else if (tickBar.low <= position.tp) { exitPrice = position.tp; reason = "Take Profit"; }
          }
          if (exitPrice !== null) {
            const side = position.type === "LONG" ? 1 : -1;
            const feesUsd = position.entry * position.sizeCoin * (TAKER_FEE_PCT / 100) * 2;
            const pnlUsd = (exitPrice - position.entry) * position.sizeCoin * side - feesUsd;
            equity += pnlUsd;
            peakEquity = Math.max(peakEquity, equity);
            maxDD = Math.max(maxDD, ((peakEquity - equity) / peakEquity) * 100);
            trades.push({
              type: position.type, pnlUsd, reason, waitMin: position.waitMin,
            });
            position = null;
          }
        }

        // ── Look for new signals whose 15m candle closed by this tick ──
        if (!position) {
          const visible = signals.filter(
            (s) => s.time + BAR15_MS <= tickTime && !seenSignals.has(s.time),
          );
          if (visible.length > 0) {
            const latest = visible[visible.length - 1];
            for (const s of visible) seenSignals.add(s.time);

            // Confirmation filter with 3m candles closed BEFORE this tick
            if (cfg.confirmTf) {
              while (
                confirmCursor < k3m.length &&
                k3m[confirmCursor].closeTime <= tickTime
              ) {
                confirmCursor++;
              }
              const confirm = k3m.slice(0, confirmCursor);
              if (confirm.length >= 40) {
                const check = checkEma3mFilter(confirm, latest.type, cfg.confirmEma);
                if (!check.confirmed) continue; // marked seen, skipped — bot behavior
              }
            }

            // Enter at the live price at this tick (5m close)
            const entryPrice = tickBar.close;
            const riskAmount = equity * cfg.riskPct;
            const sizeCoin = riskAmount / (entryPrice * cfg.slPct);
            const slPrice = latest.type === "LONG"
              ? entryPrice * (1 - cfg.slPct)
              : entryPrice * (1 + cfg.slPct);
            const tpPrice = latest.type === "LONG"
              ? entryPrice * (1 + cfg.tpPct)
              : entryPrice * (1 - cfg.tpPct);
            const waitMin = Math.round((tickTime - (latest.time + BAR15_MS)) / 60_000);
            position = {
              type: latest.type as "LONG" | "SHORT", entry: entryPrice,
              sl: slPrice, tp: tpPrice, sizeCoin, entryTime: tickTime, waitMin,
            };
          }
        }
      }

      const wins = trades.filter((t) => t.pnlUsd > 0).length;
      const wr = trades.length ? (wins / trades.length) * 100 : 0;
      const avgWaitMin = trades.length
        ? trades.reduce((s, t) => s + t.waitMin, 0) / trades.length
        : 0;

      summary.push({ coin, trades: trades.length, wins, wr, equity, maxDD, avgWaitMin });

      console.log(`  ${coin} RESULT (5-min scan cadence):`);
      console.log(`    Trades:     ${trades.length} (${wins}W / ${trades.length - wins}L)`);
      console.log(`    Win Rate:   ${wr.toFixed(1)}%`);
      console.log(`    Equity:     $${equity.toFixed(2)} (from $300, compounding @ ${cfg.riskPct * 100}% risk)`);
      console.log(`    Max DD:     -${maxDD.toFixed(1)}%`);
      console.log(`    Avg wait:   ${avgWaitMin.toFixed(1)} min from signal close to entry`);
    } catch (err: any) {
      console.log(`  ERROR ${coin}: ${err.message}`);
    }
  }

  console.log("\n═══════════════════════════════════════════════════════════════════");
  console.log("  SUMMARY — 5-min scan cadence (realistic) on MEXC live data");
  console.log("═══════════════════════════════════════════════════════════════════");
  console.log(`  ${"Pair".padEnd(6)} | ${"Trades".padEnd(7)} | ${"Win%".padEnd(7)} | ${"Equity".padEnd(11)} | ${"MaxDD".padEnd(8)} | AvgWait`);
  console.log("  " + "─".repeat(70));
  for (const s of summary) {
    console.log(
      `  ${s.coin.padEnd(6)} | ${String(s.trades).padEnd(7)} | ${s.wr.toFixed(1).padEnd(7)} | $${s.equity.toFixed(2).padEnd(10)} | -${s.maxDD.toFixed(1)}%   | ${s.avgWaitMin.toFixed(1)}m`,
    );
  }
  console.log("═══════════════════════════════════════════════════════════════════");
}

run().catch(console.error);
