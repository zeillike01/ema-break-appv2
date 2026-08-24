/**
 * MEXC FUTURES PAIR SCREENER — find the next SOL.
 *
 * 1. Pull all MEXC USDT perps, take the top N by 24h volume (+ current book)
 * 2. Fetch 30d of 15m + 60d of 4h candles for each
 * 3. Backtest each with the best config (reversal | EMA41 | 4H MACD |
 *    structure SL | ratchet 3R/1.5R → 20R). 3m confirm skipped for speed —
 *    ranking proxy only; finalists get re-verified with it.
 * 4. Rank by PnL. Goal: keep SOL-likes, cut the ETH/DOGE/AAVE-likes.
 *
 * Usage: bun run src/lib/run-mexc-screener.ts [topN]
 */

import { runBacktest } from "./backtest";
import * as fs from "fs";
import * as path from "path";

type Kline = {
  openTime: number; open: number; high: number; low: number; close: number;
  volume: number; closeTime: number; quoteVolume: number; trades: number; isClosed: boolean;
};

const TOP_N = Number(process.argv[2] ?? 40);
const DAYS = 30;
const TRIGGER_EMA = 41;
const CURRENT_BOOK = ["SOL", "INJ", "NEAR", "FARTCOIN", "ARB", "ETH", "ENA", "DOGE", "BTC"];
const CACHE_TAG = new Date().toISOString().slice(0, 10);
const MEXC = "https://contract.mexc.com";

function cachePath(name: string): string {
  return path.join("/tmp", `screen-${CACHE_TAG}-${name}.json`);
}

function loadCache<T>(name: string): T | null {
  if (fs.existsSync(cachePath(name))) {
    try {
      return JSON.parse(fs.readFileSync(cachePath(name), "utf-8")) as T;
    } catch {
      return null;
    }
  }
  return null;
}

function saveCache(name: string, data: unknown) {
  fs.writeFileSync(cachePath(name), JSON.stringify(data));
}

const INTERVAL_SEC: Record<string, number> = { "15m": 900, "4h": 14400 };
const INTERVAL_NAME: Record<string, string> = { "15m": "Min15", "4h": "Hour4" };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function fetchKlines(symbol: string, interval: string, bars: number): Promise<Kline[]> {
  const stepSec = INTERVAL_SEC[interval];
  const collected: Kline[] = [];
  let end = Math.floor(Date.now() / 1000);
  while (collected.length < bars) {
    const start = end - 999 * stepSec;
    const url = `${MEXC}/api/v1/contract/kline/${symbol}?interval=${INTERVAL_NAME[interval]}&start=${start}&end=${end}`;
    let res: Response | null = null;
    for (let attempt = 0; attempt < 5; attempt++) {
      res = await fetch(url);
      if (res.status === 429 || res.status >= 500) {
        await sleep(1500 * (attempt + 1));
        continue;
      }
      break;
    }
    if (!res || !res.ok) throw new Error(`HTTP ${res?.status ?? "?"} ${symbol} ${interval}`);
    const json = (await res.json()) as any;
    if (!json.success) throw new Error(json.message ?? "kline error");
    const d = json.data as any;
    const n = d.time?.length ?? 0;
    if (n === 0) break;
    for (let i = 0; i < n; i++) {
      collected.push({
        openTime: d.time[i] * 1000,
        open: d.open[i], high: d.high[i], low: d.low[i], close: d.close[i],
        volume: d.vol[i], closeTime: d.time[i] * 1000 + stepSec * 1000,
        quoteVolume: d.amount?.[i] ?? 0, trades: 0, isClosed: true,
      });
    }
    end = start - 1;
    if (n < 900) break;
  }
  collected.sort((a, b) => a.openTime - b.openTime);
  return collected.slice(-bars);
}

async function pool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>, failures: string[]): Promise<Array<{ item: T; result?: R; error?: string }>> {
  const out: Array<{ item: T; result?: R; error?: string }> = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      try {
        out[i] = { item: items[i], result: await fn(items[i]) };
      } catch (e: any) {
        out[i] = { item: items[i], error: e.message };
        failures.push(`${items[i] ?? "?"}: ${e.message}`);
      }
    }
  }
  await Promise.all(Array.from({ length: limit }, worker));
  return out;
}

function filterDays(klines: Kline[], days: number): Kline[] {
  const cutoff = Date.now() - days * 86_400_000;
  return klines.filter((k) => k.closeTime >= cutoff);
}

async function main() {
  console.log("═══════════════════════════════════════════════════════════════════");
  console.log(`  MEXC FUTURES SCREENER — top ${TOP_N} by volume + current book, ${DAYS}d backtest`);
  console.log("═══════════════════════════════════════════════════════════════════\n");

  // 1. Universe: all USDT perps ranked by 24h volume
  let universe = loadCache<Array<{ coin: string; volUsd: number }>>("universe");
  if (!universe) {
    const res = await fetch(`${MEXC}/api/v1/contract/ticker`);
    const json = (await res.json()) as any;
    if (!json.success) throw new Error("ticker error");
    universe = (json.data as any[])
      .filter((t) => t.symbol?.endsWith("_USDT"))
      .map((t) => ({ coin: t.symbol.replace("_USDT", ""), volUsd: Number(t.amount24 ?? 0) }))
      .sort((a, b) => b.volUsd - a.volUsd);
    saveCache("universe", universe);
  }
  const top = new Set(universe.slice(0, TOP_N).map((u) => u.coin));
  for (const c of CURRENT_BOOK) top.add(c);
  const coins = [...top];
  console.log(`  Universe: ${coins.length} pairs\n`);

  // 2+3. Fetch + backtest each
  type Row = {
    coin: string; trades: number; wins: number; pnl: number; pf: number;
    dd: number; eq: number; bestR: number; volUsd: number;
  };
  const rows: Row[] = [];

  const failures: string[] = [];
  await pool(coins, 2, async (coin) => {
    let k15raw = loadCache<Kline[]>(`${coin}-15m`);
    let k4hraw = loadCache<Kline[]>(`${coin}-4h`);
    if (!k15raw) { k15raw = await fetchKlines(`${coin}_USDT`, "15m", 3200); saveCache(`${coin}-15m`, k15raw); }
    if (!k4hraw) { k4hraw = await fetchKlines(`${coin}_USDT`, "4h", 400); saveCache(`${coin}-4h`, k4hraw); }

    const k15 = filterDays(k15raw, DAYS);
    const k4h = filterDays(k4hraw, DAYS + 30);
    if (k15.length < 800 || k4h.length < 60) {
      failures.push(`${coin}: insufficient data (15m ${k15.length}, 4h ${k4h.length})`);
      return;
    }

    const r = runBacktest(k15, k4h, {
      stopLossPercent: 0.3,
      takeProfitPercent: 1.2,
      filterType: "macd",
      ema15m: TRIGGER_EMA,
      pivotLookback: 5,
      variant: "reversal",
      slAnchorStructure: true,
      tpMode: "rlock",
      lockStartR: 3,
      lockStepR: 1.5,
      maxTargetR: 20,
      leverage: 40,
      startingCapital: 150,
      riskPct: 0.025,
      entrySlipPct: 0.05,
      exitSlipPct: 0.05,
      fundingPctPer8h: 0.01,
    });

    const wins = r.trades.filter((t) => (t.pnlPercent ?? 0) > 0).length;
    let bestR = 0;
    for (const t of r.trades) {
      if (t.exitPrice == null) continue;
      const risk = Math.abs(t.entryPrice - (t.entrySignal.structurePrice ?? t.entryPrice) * (1 - 0.003));
      if (risk) bestR = Math.max(bestR, ((t.exitPrice - t.entryPrice) * (t.entrySignal.type === "LONG" ? 1 : -1)) / risk);
    }
    rows.push({
      coin,
      trades: r.totalTrades,
      wins,
      pnl: r.totalPnl,
      pf: r.profitFactor,
      dd: r.maxDrawdown,
      eq: r.finalEquity,
      bestR,
      volUsd: universe.find((u) => u.coin === coin)?.volUsd ?? 0,
    });
  }, failures);

  for (const f of failures) console.log(`  [skip] ${f}`);
  if (failures.length) console.log("");

  rows.sort((a, b) => b.pnl - a.pnl);

  console.log("  ── Ranked by 30d PnL (best config, no 3m confirm — proxy) ──\n");
  console.log("  #  Pair        Trades   WR      PnL        PF     DD      Eq$    BestR  24hVol$M");
  rows.forEach((r, i) => {
    const pf = r.pf === Infinity ? "∞" : r.pf.toFixed(2);
    const inBook = CURRENT_BOOK.includes(r.coin) ? " *" : "  ";
    console.log(
      `  ${String(i + 1).padStart(2)} ${r.coin.padEnd(10)} ${String(r.trades).padStart(5)}   ` +
      `${(r.trades ? ((r.wins / r.trades) * 100).toFixed(0) : "0").padStart(3)}%   ` +
      `${(r.pnl >= 0 ? "+" : "") + r.pnl.toFixed(1).padStart(7)}%  ${pf.padStart(5)}  ` +
      `${("-" + r.dd.toFixed(0) + "%").padStart(6)} ${("$" + r.eq.toFixed(0)).padStart(5)}  ` +
      `${r.bestR.toFixed(1).padStart(4)}R  ${(r.volUsd / 1e6).toFixed(0).padStart(6)}${inBook}`,
    );
  });
  console.log("\n  * = current book");
  console.log("═══════════════════════════════════════════════════════════════════");
}

main();
