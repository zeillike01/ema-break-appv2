/**
 * 90-DAY FRICTION SWEEP — Reversal variant vs current baseline
 *
 *   BASELINE  : current live setup — EMA break → left-only LB5 HL/LH → enter,
 *               4H MACD(8,17,9) filter, 3m EMA 31 confirmation, ratchet TP
 *               (lock from 3R, hard cap 20R), structure-anchored SL.
 *   REVERSAL  : new variant — failed lower-low / failed higher-high first,
 *               then 15m close breaks the EMA (trendline-break proxy) → enter.
 *               Same filters, same exits, same friction.
 *
 * Friction: 0.05% entry slippage, 0.05% exit slippage, 0.01%/8h funding,
 * MEXC taker/maker fees built into the engine.
 *
 * Data: live MEXC futures (15m, 4h, 1m→3m), cached in /tmp so re-runs are free.
 *
 * Usage: bun run src/lib/run-reversal-sweep.ts
 */

import { runBacktest } from "./backtest";
import { getPairConfig } from "./pair-config";
import * as fs from "fs";
import * as path from "path";

type Kline = {
  openTime: number; open: number; high: number; low: number; close: number;
  volume: number; closeTime: number; quoteVolume: number; trades: number; isClosed: boolean;
};

const BASE = "https://contract.mexc.com";
const INTERVAL_SEC: Record<string, number> = {
  Min1: 60, Min5: 300, Min15: 900, Hour4: 14400,
};

const PAIRS = ["ETH", "SOL", "DOGE", "NEAR", "INJ", "ENA", "HYPE", "FARTCOIN", "AAVE", "ARB"];
const DAYS = 90;

// Friction (consistent with prior friction sweeps)
const ENTRY_SLIP_PCT = 0.05;
const EXIT_SLIP_PCT = 0.05;
const FUNDING_PCT_PER_8H = 0.01;

const LEVERAGE_CAP = 50;
const CAPITAL = 150;
const RISK_PCT = 0.025;
const LOCK_START_R = 3;
const MAX_TARGET_R = 20; // hard cap 20R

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

// ── /tmp cache (per day, so each new day refetches) ─────────────────
const CACHE_TAG = new Date().toISOString().slice(0, 10);

function cachePath(coin: string, tf: string): string {
  return path.join("/tmp", `revsweep-${coin}-${tf}-${CACHE_TAG}.json`);
}

function loadCached(coin: string, tf: string): Kline[] | null {
  const p = cachePath(coin, tf);
  if (fs.existsSync(p)) {
    try {
      return JSON.parse(fs.readFileSync(p, "utf-8")) as Kline[];
    } catch {
      return null;
    }
  }
  return null;
}

function saveCache(coin: string, tf: string, data: Kline[]) {
  try {
    fs.writeFileSync(cachePath(coin, tf), JSON.stringify(data));
  } catch {
    /* cache is best-effort */
  }
}

function printResult(label: string, r: ReturnType<typeof runBacktest>) {
  const wins = r.trades.filter((t) => (t.pnlPercent ?? 0) > 0).length;
  const pf = r.profitFactor === Infinity ? "∞" : r.profitFactor.toFixed(2);
  console.log(`  ${label}: ${r.totalTrades}t (${wins}W) WR ${r.winRate.toFixed(1)}% | PnL ${(r.totalPnl >= 0 ? "+" : "") + r.totalPnl.toFixed(1)}% | PF ${pf} | DD -${r.maxDrawdown.toFixed(1)}% | eq $${r.finalEquity.toFixed(0)}`);
}

async function sweepPair(coin: string) {
  const cfg = getPairConfig(coin);
  const now = Math.floor(Date.now() / 1000);
  const start = now - DAYS * 86400;

  let k15 = loadCached(coin, "15m");
  let k4h = loadCached(coin, "4h");
  let k3m = loadCached(coin, "3m");

  if (!k15 || !k4h || !k3m) {
    console.log(`  ${coin}: fetching (first run today)...`);
    if (!k15) {
      process.stdout.write(`    15m... `);
      k15 = await fetchMexc(`${coin}_USDT`, "Min15", start, now);
      process.stdout.write(`${k15.length} bars\n`);
      saveCache(coin, "15m", k15);
    }
    if (!k4h) {
      process.stdout.write(`    4h... `);
      k4h = await fetchMexc(`${coin}_USDT`, "Hour4", start - 30 * 86400, now);
      process.stdout.write(`${k4h.length} bars\n`);
      saveCache(coin, "4h", k4h);
    }
    if (!k3m) {
      process.stdout.write(`    1m→3m... `);
      const k1m = await fetchMexc(`${coin}_USDT`, "Min1", start, now);
      k3m = aggregate1mTo3m(k1m);
      process.stdout.write(`${k3m.length} × 3m bars\n`);
      saveCache(coin, "3m", k3m);
    }
  } else {
    console.log(`  ${coin}: cached (${k15.length} × 15m, ${k3m.length} × 3m)`);
  }

  if (k15.length < 200) {
    console.log(`  SKIP ${coin}: only ${k15.length} 15m bars`);
    return null;
  }

  const common = {
    stopLossPercent: cfg.slPct * 100,
    takeProfitPercent: cfg.tpPct * 100,
    filterType: "macd" as const,
    ema15m: cfg.ema15m,
    pivotLookback: cfg.pivotLookback,
    pivotRightLookback: 0, // left-only pivots (current live setup)
    slAnchorStructure: true,
    tpMode: "rlock" as const,
    lockStartR: LOCK_START_R,
    maxTargetR: MAX_TARGET_R,
    leverage: Math.min(LEVERAGE_CAP, cfg.maxLev),
    startingCapital: CAPITAL,
    riskPct: RISK_PCT,
    entrySlipPct: ENTRY_SLIP_PCT,
    exitSlipPct: EXIT_SLIP_PCT,
    fundingPctPer8h: FUNDING_PCT_PER_8H,
    klinesConfirm: k3m,
    confirmEma: 31, // 3m EMA 31 confirmation
  };

  const baseline = runBacktest(k15, k4h, { ...common, variant: "structure" });
  const reversal = runBacktest(k15, k4h, { ...common, variant: "reversal" });

  return { coin, baseline, reversal };
}

async function main() {
  console.log("═══════════════════════════════════════════════════════════════════");
  console.log(`  ${DAYS}-DAY FRICTION SWEEP — REVERSAL VARIANT vs BASELINE`);
  console.log("  Both: 4H MACD + 3m EMA 31 + left-only pivots + ratchet TP (3R lock, 20R cap)");
  console.log("  Friction: 0.05% slip each side, 0.01%/8h funding, MEXC fees");
  console.log("═══════════════════════════════════════════════════════════════════");

  const results: Array<{ coin: string; baseline: ReturnType<typeof runBacktest>; reversal: ReturnType<typeof runBacktest> }> = [];

  for (const pair of PAIRS) {
    try {
      const r = await sweepPair(pair);
      if (r) {
        results.push(r);
        printResult(`    BASELINE `, r.baseline);
        printResult(`    REVERSAL `, r.reversal);
      }
    } catch (err: any) {
      console.log(`  ERROR ${pair}: ${err.message}`);
    }
  }

  console.log("\n═══════════════════════════════════════════════════════════════════");
  console.log("  SUMMARY — 10-pair book, 90d, friction-inclusive");
  console.log("═══════════════════════════════════════════════════════════════════");
  console.log(
    `  ${"Pair".padEnd(10)} | ${"BASE t".padStart(6)} ${"WR%".padStart(6)} ${"PnL%".padStart(8)} ${"DD%".padStart(7)} | ${"REV t".padStart(6)} ${"WR%".padStart(6)} ${"PnL%".padStart(8)} ${"DD%".padStart(7)} | ${"Δ PnL".padStart(8)}`,
  );
  console.log("  " + "─".repeat(100));

  let bPnl = 0, rPnl = 0, bTrades = 0, rTrades = 0;
  for (const r of results) {
    const b = r.baseline, v = r.reversal;
    const row = (x: ReturnType<typeof runBacktest>) =>
      `${String(x.totalTrades).padStart(6)} ${x.winRate.toFixed(1).padStart(5)}% ${(x.totalPnl >= 0 ? "+" : "") + x.totalPnl.toFixed(1)}`.padEnd(8) +
      ` ${x.maxDrawdown.toFixed(1)}%`.padStart(7);
    const delta = v.totalPnl - b.totalPnl;
    console.log(
      `  ${r.coin.padEnd(10)} | ${row(b)} | ${row(v)} | ${(delta >= 0 ? "+" : "") + delta.toFixed(1)}`.padStart(8),
    );
    bPnl += b.totalPnl; rPnl += v.totalPnl;
    bTrades += b.totalTrades; rTrades += v.totalTrades;
  }
  console.log("  " + "─".repeat(100));
  console.log(
    `  ${"TOTAL".padEnd(10)} | ${String(bTrades).padStart(6)} ${"".padStart(6)} ${(bPnl >= 0 ? "+" : "") + bPnl.toFixed(1)}%${"".padStart(3)} | ${String(rTrades).padStart(6)} ${"".padStart(6)} ${(rPnl >= 0 ? "+" : "") + rPnl.toFixed(1)}%${"".padStart(3)} | ${(rPnl - bPnl >= 0 ? "+" : "") + (rPnl - bPnl).toFixed(1)}%`,
  );
  console.log("═══════════════════════════════════════════════════════════════════");
}

main().catch(console.error);
