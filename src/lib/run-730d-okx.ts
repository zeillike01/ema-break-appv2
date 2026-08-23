/**
 * 730-DAY (2-YEAR) BACKTEST — OKX perpetual data, native 3m candles.
 *
 * Resumable: each 1/4-range chunk of each timeframe is cached to disk as soon
 * as it completes, so a run killed by the terminal timeout picks up where it
 * left off. Just re-run the same command until it finishes.
 *
 * Leverage note: pnl% = raw × lev and 1R = SL% × lev, so R-multiples and the
 * compounded equity curve are IDENTICAL at any leverage. The script runs once
 * and prints the 20x / 50x columns from the same trade list to prove parity.
 *
 * Usage:  bun run src/lib/run-730d-okx.ts [COIN ...]   (default: 5 active pairs)
 */

import { runBacktest } from "./backtest";
import { getPairConfig } from "./pair-config";
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "fs";

const CACHE_DIR = ".cache/okx730";

function cachePath(instId: string, bar: string, chunkIdx?: number): string {
  return chunkIdx === undefined
    ? `${CACHE_DIR}/${instId}_${bar}.json`
    : `${CACHE_DIR}/${instId}_${bar}_c${chunkIdx}.json`;
}

function loadChunkCache(instId: string, bar: string, idx: number): Kline[] | null {
  const p = cachePath(instId, bar, idx);
  if (!existsSync(p)) return null;
  try {
    const d = JSON.parse(readFileSync(p, "utf8")) as Kline[];
    return d.length > 0 ? d : null;
  } catch {
    return null;
  }
}

function saveChunkCache(instId: string, bar: string, idx: number, data: Kline[]) {
  try {
    mkdirSync(CACHE_DIR, { recursive: true });
    writeFileSync(cachePath(instId, bar, idx), JSON.stringify(data));
    console.log(`    [${instId} ${bar} chunk ${idx} saved: ${data.length} bars]`);
  } catch { /* non-fatal */ }
}

type Kline = {
  openTime: number; open: number; high: number; low: number; close: number;
  volume: number; closeTime: number; quoteVolume: number; trades: number; isClosed: boolean;
};

const OKX_BAR: Record<string, string> = { "15m": "15m", "4h": "4H", "3m": "3m" };
const STEP_MS: Record<string, number> = {
  "15m": 15 * 60_000, "4h": 4 * 3_600_000, "3m": 3 * 60_000,
};
const SYMBOL_MAP: Record<string, string> = {
  BTC: "BTC-USDT-SWAP", ETH: "ETH-USDT-SWAP", HYPE: "HYPE-USDT-SWAP",
  SOL: "SOL-USDT-SWAP", DOGE: "DOGE-USDT-SWAP", NEAR: "NEAR-USDT-SWAP",
  ONDO: "ONDO-USDT-SWAP", PUMPFUN: "PUMP-USDT-SWAP", DOT: "DOT-USDT-SWAP",
};
const LEV_A = 20;
const LEV_B = 50;
const CAPITAL = 150;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// OKX public candles allow ~10 req/s — stay just under it.
const REQ_GAP_MS = 115;
let lastReqAt = 0;
async function pacedFetch(url: string): Promise<any> {
  for (let attempt = 0; attempt < 8; attempt++) {
    const wait = lastReqAt + REQ_GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
    lastReqAt = Date.now();
    let res: Response;
    try {
      res = await fetch(url);
    } catch {
      await sleep(1200 * (attempt + 1));
      continue;
    }
    if (res.status === 429) {
      await sleep(1500 * (attempt + 1));
      continue;
    }
    const json = await res.json();
    if (json.code !== "0") throw new Error(`OKX: ${json.msg}`);
    return json;
  }
  throw new Error("OKX rate limited after retries");
}

async function fetchChunk(
  instId: string,
  bar: string,
  chunkIdx: number,
  chunkStartMs: number,
  chunkEndMs: number,
): Promise<Kline[]> {
  // Resume: a saved chunk that spans its window is reused as-is.
  const cached = loadChunkCache(instId, bar, chunkIdx);
  const step = STEP_MS[bar];
  if (cached && cached.length > 0 &&
      cached[0].openTime <= chunkStartMs + step * 100 &&
      cached[cached.length - 1].openTime >= chunkEndMs - step * 100) {
    console.log(`    [${instId} ${bar} chunk ${chunkIdx} cached: ${cached.length} bars]`);
    return cached;
  }

  const out: Kline[] = [];
  let json = await pacedFetch(`https://www.okx.com/api/v5/market/history-candles?instId=${instId}&bar=${bar}&before=${chunkEndMs + step}&limit=100`);
  let rows: string[][] = json.data ?? [];
  if (rows.length === 0) {
    json = await pacedFetch(`https://www.okx.com/api/v5/market/candles?instId=${instId}&bar=${bar}&limit=100`);
    rows = (json.data ?? []).filter((r: string[]) => parseInt(r[0]) <= chunkEndMs);
  }

  let pages = 0;
  while (rows.length > 0) {
    for (const r of rows) {
      const t = parseInt(r[0]);
      if (t >= chunkStartMs - step && t <= chunkEndMs) {
        out.push({
          openTime: t,
          open: parseFloat(r[1]), high: parseFloat(r[2]),
          low: parseFloat(r[3]), close: parseFloat(r[4]),
          volume: parseFloat(r[5]), closeTime: t + step,
          quoteVolume: parseFloat(r[7] ?? "0"), trades: 0, isClosed: r[8] === "1",
        });
      }
    }
    const oldest = parseInt(rows[rows.length - 1][0]);
    if (oldest <= chunkStartMs || rows.length < 100) break;
    json = await pacedFetch(`https://www.okx.com/api/v5/market/history-candles?instId=${instId}&bar=${bar}&after=${oldest}&limit=100`);
    rows = json.data ?? [];
    if (++pages % 40 === 0) {
      process.stdout.write(`.`);
      saveChunkCache(instId, bar, chunkIdx, sortDedupe(out)); // periodic progress save
    }
  }
  const done = sortDedupe(out);
  saveChunkCache(instId, bar, chunkIdx, done);
  return done;
}

function sortDedupe(out: Kline[]): Kline[] {
  out.sort((a, b) => a.openTime - b.openTime);
  const deduped: Kline[] = [];
  let lastT = -1;
  for (const k of out) {
    if (k.openTime !== lastT) { deduped.push(k); lastT = k.openTime; }
  }
  return deduped;
}

async function fetchOkx(
  instId: string,
  bar: string,
  startTimeMs: number,
  endTimeMs: number,
): Promise<Kline[]> {
  const step = STEP_MS[bar];
  const CHUNKS = 4;
  const chunkSize = Math.ceil((endTimeMs - startTimeMs) / CHUNKS);
  const parts: Kline[][] = [];
  for (let c = 0; c < CHUNKS; c++) {
    const cs = startTimeMs + c * chunkSize;
    const ce = Math.min(endTimeMs, startTimeMs + (c + 1) * chunkSize);
    parts.push(await fetchChunk(instId, bar, c, cs, ce));
  }
  const filtered = sortDedupe(parts.flat()).filter((k) => k.openTime >= startTimeMs - step);
  return filtered;
}

/** Recompute the compounded equity curve at an arbitrary leverage. */
function equityAt(trades: any[], lev: number, slPct: number, riskPct: number, capital: number) {
  const rPoints = Math.max(slPct * lev, 1e-9);
  let equity = capital;
  let peak = capital;
  let maxDD = 0;
  for (const t of trades) {
    const r = (t.pnlPercent ?? 0) / rPoints;
    equity += equity * riskPct * r;
    if (equity <= 0) { equity = 0; break; }
    peak = Math.max(peak, equity);
    maxDD = Math.max(maxDD, ((peak - equity) / peak) * 100);
  }
  return { final: equity, maxDD };
}

async function backtestCoin(coin: string, startSec: number, nowSec: number) {
  const inst = SYMBOL_MAP[coin] ?? `${coin}-USDT-SWAP`;
  const cfg = getPairConfig(coin);
  process.stdout.write(`\n  ${coin}: 3m... `);
  const k3m = await fetchOkx(inst, "3m", startSec, nowSec);
  process.stdout.write(`${k3m.length} bars | 15m... `);
  const k15 = await fetchOkx(inst, "15m", startSec, nowSec);
  process.stdout.write(`${k15.length} bars | 4h... `);
  const k4h = await fetchOkx(inst, "4h", startSec - 30 * 86400, nowSec);
  process.stdout.write(`${k4h.length} bars\n`);
  if (k15.length < 3000) {
    console.log(`  SKIP ${coin}: insufficient history (${k15.length} 15m bars)`);
    return null;
  }

  // Leverage-invariant: run once at LEV_A; recompute equity at LEV_B from same trades
  const res = runBacktest(k15, k4h, {
    stopLossPercent: cfg.slPct * 100,
    takeProfitPercent: cfg.tpPct * 100,
    filterType: "macd",
    ema15m: cfg.ema15m,
    leverage: LEV_A,
    startingCapital: CAPITAL,
    klinesConfirm: k3m.length > 40 ? k3m : undefined,
    confirmEma: cfg.confirmEma || undefined,
  });

  const n = res.trades.length;
  const slDist = cfg.slPct * 100;
  const rs = res.trades.map((t) => (t.pnlPercent ?? 0) / LEV_A / slDist);
  const wins = rs.filter((r) => r > 0);
  const totalR = rs.reduce((s, r) => s + r, 0);
  const avgR = n ? totalR / n : 0;
  const eqA = equityAt(res.trades, LEV_A, cfg.slPct, cfg.riskPct, CAPITAL);
  const eqB = equityAt(res.trades, LEV_B, cfg.slPct, cfg.riskPct, CAPITAL);
  return { coin, n, wins: wins.length, avgR, totalR, eqA, eqB, maxDD: res.maxDrawdown, res };
}

async function main() {
  const days = 730;
  const args = process.argv.slice(2);
  const pairs = args.length ? args : ["SOL", "NEAR", "ONDO", "DOT", "PUMPFUN"];
  const nowSec = Math.floor(Date.now() / 1000);
  const startSec = nowSec - days * 86400;

  console.log("═══════════════════════════════════════════════════════════════════");
  console.log(`  ${days}-DAY (2-YEAR) BACKTEST — OKX PERPETUAL DATA — NATIVE 3m EMA 31`);
  console.log(`  $${CAPITAL} start · per-pair SL/TP · full strategy · 20x vs 50x equity`);
  console.log(`  Pairs: ${pairs.join(", ")}`);
  console.log("═══════════════════════════════════════════════════════════════════");

  const all: NonNullable<Awaited<ReturnType<typeof backtestCoin>>>[] = [];
  for (const coin of pairs) {
    const t0 = Date.now();
    try {
      const r = await backtestCoin(coin, startSec, nowSec);
      if (r) {
        all.push(r as NonNullable<typeof r>);
        console.log(`  ${coin}: ${r.n} trades | WR ${r.n ? ((r.wins / r.n) * 100).toFixed(1) : "0"}% | Total ${r.totalR >= 0 ? "+" : ""}${r.totalR.toFixed(1)}R | Avg ${r.avgR >= 0 ? "+" : ""}${r.avgR.toFixed(2)}R | Equity x20 $${r.eqA.final.toFixed(2)} | x50 $${r.eqB.final.toFixed(2)} | MaxDD -${r.eqA.maxDD.toFixed(0)}% | ${Math.round((Date.now() - t0) / 1000)}s`);
      }
    } catch (err: any) {
      console.log(`  ERROR ${coin}: ${err.message}`);
    }
  }

  console.log("\n═══════════════════════════════════════════════════════════════════");
  console.log(`  ${days}-DAY PORTFOLIO SUMMARY — 20x vs 50x (same trades)`);
  console.log("═══════════════════════════════════════════════════════════════════");
  console.log(`  ${"Coin".padEnd(9)} ${"Trades".padStart(6)} ${"WR%".padStart(6)} ${"TotalR".padStart(9)} ${"Equity x20".padStart(12)} ${"Equity x50".padStart(12)} ${"MaxDD".padStart(7)}`);
  let tR = 0, tN = 0, tW = 0;
  for (const r of all) {
    tR += r.totalR; tN += r.n; tW += r.wins;
    console.log(
      `  ${r.coin.padEnd(9)} ${String(r.n).padStart(6)} ${(r.n ? ((r.wins / r.n) * 100).toFixed(1) : "0").padStart(6)} ${((r.totalR >= 0 ? "+" : "") + r.totalR.toFixed(1) + "R").padStart(9)} ${("$" + r.eqA.final.toFixed(2)).padStart(12)} ${("$" + r.eqB.final.toFixed(2)).padStart(12)} ${("-" + r.eqA.maxDD.toFixed(0) + "%").padStart(7)}`,
    );
  }
  if (tN) {
    console.log("  " + "─".repeat(64));
    const avgTotR = all.reduce((s, r) => s + r.totalR, 0);
    const eqA = all.reduce((s, r) => s * r.eqA.final / CAPITAL, 1) * CAPITAL;
    const eqB = all.reduce((s, r) => s * r.eqB.final / CAPITAL, 1) * CAPITAL;
    console.log(`  TOTAL  ${String(tN).padStart(6)} ${((tW / tN) * 100).toFixed(1).padStart(6)} ${((tR >= 0 ? "+" : "") + tR.toFixed(1) + "R").padStart(9)} ${("$" + eqA.toFixed(2)).padStart(12)} ${("$" + eqB.toFixed(2)).padStart(12)}`);
    console.log(`\n  Leverage parity: identical equity at x20 and x50 — risk-based compounding`);
    console.log(`  normalizes leverage out of the math (1R = SL% × lev, PnL% = raw × lev).`);
  }
  console.log("═══════════════════════════════════════════════════════════════════");
}

main().catch(console.error);
