/**
 * MEXC live-futures pair scanner.
 *
 * Goal: find pairs that behave like SOL (avg +1.12R) or better with our strategy.
 *
 * Phase 1 — SCREEN (fast): top ~40 USDT perps by 24h turnover, backtest with
 *           base strategy (15m EMA 50 → structure → 4H MACD). No 3m confirm.
 * Phase 2 — DEEP DIVE: top candidates get the FULL strategy incl. 3m EMA 31
 *           confirmation (aggregated from live 1m data).
 *
 * Benchmark: SOL = avg +1.12R, PF 2.69 over the same window.
 */

import { runBacktest } from "./backtest";

type Kline = {
  openTime: number; open: number; high: number; low: number; close: number;
  volume: number; closeTime: number; quoteVolume: number; trades: number; isClosed: boolean;
};

const BASE = "https://contract.mexc.com";
const STEP_SEC: Record<string, number> = { Min15: 900, Hour4: 14400, Min1: 60 };
const LEV = 20;
const CAPITAL = 150;
const DAYS = 90;
const EXISTING = new Set(["BTC", "ETH", "HYPE", "SOL", "DOGE", "NEAR", "ONDO"]);
const SCREEN_N = 40;
const DEEP_N = 6;
const MIN_TRADES = 15;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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
    let res: Response;
    try {
      res = await fetch(
        `${BASE}/api/v1/contract/kline/${symbol}?interval=${interval}&start=${start}&end=${end}`,
      );
    } catch {
      await sleep(500);
      res = await fetch(
        `${BASE}/api/v1/contract/kline/${symbol}?interval=${interval}&start=${start}&end=${end}`,
      );
    }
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
    await sleep(60); // be polite to the API
  }
  out.sort((a, b) => a.openTime - b.openTime);
  return out;
}

function aggregate1mTo3m(k1m: Kline[]): Kline[] {
  const out: Kline[] = [];
  for (let i = 0; i < k1m.length; i += 3) {
    const chunk = k1m.slice(i, i + 3);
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

interface ScreenResult {
  coin: string;
  trades: number; wins: number; wr: number;
  totalR: number; avgR: number; pf: number;
  maxDD: number;
}

function rOf(pnlPercent: number): number {
  return pnlPercent / LEV / 0.3; // net raw % ÷ 0.3% SL
}

function summarize(res: ReturnType<typeof runBacktest>): Omit<ScreenResult, "coin"> {
  const rows = res.trades.map((t) => rOf(t.pnlPercent ?? 0));
  const wins = rows.filter((r) => r > 0);
  const grossW = res.trades.filter((t) => (t.pnlPercent ?? 0) > 0).reduce((s, t) => s + (t.pnlPercent ?? 0), 0);
  const grossL = Math.abs(res.trades.filter((t) => (t.pnlPercent ?? 0) <= 0).reduce((s, t) => s + (t.pnlPercent ?? 0), 0));
  return {
    trades: rows.length,
    wins: wins.length,
    wr: rows.length ? (wins.length / rows.length) * 100 : 0,
    totalR: rows.reduce((s, r) => s + r, 0),
    avgR: rows.length ? rows.reduce((s, r) => s + r, 0) / rows.length : 0,
    pf: grossL > 0 ? grossW / grossL : Infinity,
    maxDD: res.maxDrawdown,
  };
}

async function main() {
  const nowSec = Math.floor(Date.now() / 1000);
  const startSec = nowSec - DAYS * 86400;

  console.log("═══════════════════════════════════════════════════════════════════");
  console.log("  MEXC LIVE PAIR SCANNER — looking for NEAR/ONDO-like performers");
  console.log(`  Benchmark: NEAR & ONDO avg +1.63R, R-lock exit (${DAYS}d)`);
  console.log("═══════════════════════════════════════════════════════════════════");

  // ── Universe: top USDT perps by 24h turnover ──
  process.stdout.write("\n  Fetching MEXC contract universe... ");
  const tickRes = await fetch(`${BASE}/api/v1/contract/ticker`);
  const tickJson = (await tickRes.json()) as any;
  const tickers: any[] = tickJson.data ?? [];
  const universe = tickers
    .filter((t) => t.symbol.endsWith("_USDT"))
    .map((t) => ({
      coin: t.symbol.replace("_USDT", ""),
      turnover: parseFloat(t.amount24 ?? t.turnover24 ?? "0"),
    }))
    .filter((t) => !EXISTING.has(t.coin) && t.turnover > 0)
    .sort((a, b) => b.turnover - a.turnover)
    .slice(0, SCREEN_N);
  process.stdout.write(`${tickers.length} contracts, scanning top ${universe.length} by 24h turnover\n`);

  // ── Phase 1: fast screen (no 3m confirm) ──
  console.log("\n  PHASE 1 — SCREEN (base strategy, no 3m EMA 31 confirm)\n");
  const screened: ScreenResult[] = [];
  for (let i = 0; i < universe.length; i++) {
    const { coin } = universe[i];
    process.stdout.write(`  [${i + 1}/${universe.length}] ${coin.padEnd(10)} `);
    try {
      const [k15, k4h] = await Promise.all([
        fetchMexc(`${coin}_USDT`, "Min15", startSec, nowSec),
        fetchMexc(`${coin}_USDT`, "Hour4", startSec - 30 * 86400, nowSec),
      ]);
      if (k15.length < 2000) {
        console.log(`skip (only ${k15.length} bars — too new)`);
        continue;
      }
      const res = runBacktest(k15, k4h, {
        stopLossPercent: 0.3,
        takeProfitPercent: 1.2,
        filterType: "macd",
        ema15m: 50,
        leverage: LEV,
        startingCapital: CAPITAL,
        tpMode: "rlock",
        lockStartR: 3,
        maxTargetR: 8,
      });
      const s = summarize(res);
      screened.push({ ...s, coin } as ScreenResult);
      console.log(
        `${String(s.trades).padStart(3)} trades | ${s.wr.toFixed(0).padStart(3)}% WR | avg ${s.avgR >= 0 ? "+" : ""}${s.avgR.toFixed(2)}R | total ${s.totalR >= 0 ? "+" : ""}${s.totalR.toFixed(0)}R`,
      );
    } catch (err: any) {
      console.log(`error: ${err.message}`);
    }
  }

  const qualified = screened
    .filter((s) => s.trades >= MIN_TRADES)
    .sort((a, b) => b.avgR - a.avgR);

  console.log("\n  ── SCREEN RESULTS (ranked by avg R) ──");
  console.log(`  ${"Coin".padEnd(10)} ${"Trades".padStart(6)} ${"WR%".padStart(5)} ${"AvgR".padStart(7)} ${"TotalR".padStart(8)} ${"PF".padStart(6)}`);
  for (const s of qualified) {
    console.log(
      `  ${s.coin.padEnd(10)} ${String(s.trades).padStart(6)} ${s.wr.toFixed(0).padStart(5)} ${((s.avgR >= 0 ? "+" : "") + s.avgR.toFixed(2) + "R").padStart(7)} ${((s.totalR >= 0 ? "+" : "") + s.totalR.toFixed(0) + "R").padStart(8)} ${(s.pf === Infinity ? "∞" : s.pf.toFixed(2)).padStart(6)}`,
    );
  }
  console.log(`  (benchmark SOL base: see deep-dive below)`);

  // ── Phase 2: deep dive top candidates with FULL strategy ──
  const deep = qualified.slice(0, DEEP_N);
  console.log(`\n  PHASE 2 — DEEP DIVE (full strategy + 3m EMA 31 confirm) on top ${deep.length}\n`);

  const deepResults: Array<ScreenResult & { equity: number }> = [];
  for (const s of deep) {
    const coin = s.coin;
    process.stdout.write(`  ${coin.padEnd(10)} fetching 1m → 3m... `);
    try {
      const [k15, k4h] = await Promise.all([
        fetchMexc(`${coin}_USDT`, "Min15", startSec, nowSec),
        fetchMexc(`${coin}_USDT`, "Hour4", startSec - 30 * 86400, nowSec),
      ]);
      const k3m = aggregate1mTo3m(await fetchMexc(`${coin}_USDT`, "Min1", startSec, nowSec));
      process.stdout.write(`${k3m.length} 3m bars | `);
      const res = runBacktest(k15, k4h, {
        stopLossPercent: 0.3,
        takeProfitPercent: 1.2,
        filterType: "macd",
        ema15m: 50,
        leverage: LEV,
        startingCapital: CAPITAL,
        klinesConfirm: k3m.length > 40 ? k3m : undefined,
        confirmEma: 31,
        tpMode: "rlock",
        lockStartR: 3,
        maxTargetR: 8,
      });
      const full = summarize(res);
      deepResults.push({ ...full, coin, equity: res.finalEquity });
      console.log(
        `FULL: ${full.trades} trades | ${full.wr.toFixed(0)}% WR | avg ${full.avgR >= 0 ? "+" : ""}${full.avgR.toFixed(2)}R | total ${full.totalR >= 0 ? "+" : ""}${full.totalR.toFixed(0)}R | PF ${full.pf === Infinity ? "∞" : full.pf.toFixed(2)} | DD -${full.maxDD.toFixed(0)}%`,
      );
    } catch (err: any) {
      console.log(`error: ${err.message}`);
    }
  }

  deepResults.sort((a, b) => b.avgR - a.avgR);
  console.log("\n═══════════════════════════════════════════════════════════════════");
  console.log("  FINAL RANKING — full strategy, 90d, x20, $150");
  console.log("═══════════════════════════════════════════════════════════════════");
  console.log(`  ${"Coin".padEnd(10)} ${"Trades".padStart(6)} ${"WR%".padStart(5)} ${"AvgR".padStart(8)} ${"TotalR".padStart(8)} ${"PF".padStart(6)} ${"MaxDD".padStart(7)}`);
  console.log(`  ${"SOL (bench)".padEnd(10)} ${"67".padStart(6)} ${"47.8".padStart(5)} ${"+1.12R".padStart(8)} ${"+75R".padStart(8)} ${"2.69".padStart(6)} ${"-33%".padStart(7)}`);
  for (const s of deepResults) {
    console.log(
      `  ${s.coin.padEnd(10)} ${String(s.trades).padStart(6)} ${s.wr.toFixed(0).padStart(5)} ${((s.avgR >= 0 ? "+" : "") + s.avgR.toFixed(2) + "R").padStart(8)} ${((s.totalR >= 0 ? "+" : "") + s.totalR.toFixed(0) + "R").padStart(8)} ${(s.pf === Infinity ? "∞" : s.pf.toFixed(2)).padStart(6)} ${("-" + s.maxDD.toFixed(0) + "%").padStart(7)}`,
    );
  }
  console.log("═══════════════════════════════════════════════════════════════════");
  console.log("  Candidates at or above SOL's +1.12R avg are SOL-class additions.");
  console.log("  Anything +0.90R or higher is still worth paper-trading.");
}

main().catch(console.error);
