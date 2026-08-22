/**
 * 200-DAY BACKTEST — OKX perpetual data (native 3m candles, deep history).
 *
 * OKX is the only unblocked source with NATIVE 3m candles going back 200+ days
 * on perpetual swaps — no aggregation needed, this is the "perfect" 3m EMA 31.
 *
 * Usage:  bun run src/lib/run-200d-okx.ts [COIN ...]   (default: all 7)
 *         Coin names use MEXC names; PUMPFUN maps to OKX's PUMP.
 */

import { runBacktest } from "./backtest";
import { getPairConfig } from "./pair-config";
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "fs";

const CACHE_DIR = ".cache/okx";

/** Disk cache — the 200d download is slow (~1,160 API calls/pair), so fetch once.
 *  Chunks cache individually so timed-out runs resume where they left off. */
function cachePath(instId: string, bar: string, chunkIdx?: number): string {
  return chunkIdx === undefined
    ? `${CACHE_DIR}/${instId}_${bar}.json`
    : `${CACHE_DIR}/${instId}_${bar}_c${chunkIdx}.json`;
}

function loadChunkCache(instId: string, bar: string, idx: number): Kline[] | null {
  const p = cachePath(instId, bar, idx);
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, "utf8")) as Kline[];
  } catch {
    return null;
  }
}

function saveChunkCache(instId: string, bar: string, idx: number, data: Kline[]) {
  try {
    mkdirSync(CACHE_DIR, { recursive: true });
    writeFileSync(cachePath(instId, bar, idx), JSON.stringify(data));
    console.log(` [chunk ${idx} saved: ${data.length} bars]`);
  } catch { /* non-fatal */ }
}

function loadCache(instId: string, bar: string): Kline[] | null {
  const p = cachePath(instId, bar);
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, "utf8")) as Kline[];
  } catch {
    return null;
  }
}

function saveCache(instId: string, bar: string, data: Kline[]) {
  try {
    mkdirSync(CACHE_DIR, { recursive: true });
    writeFileSync(cachePath(instId, bar), JSON.stringify(data));
  } catch { /* non-fatal */ }
}

type Kline = {
  openTime: number; open: number; high: number; low: number; close: number;
  volume: number; closeTime: number; quoteVolume: number; trades: number; isClosed: boolean;
};

const OKX_BAR: Record<string, string> = {
  "15m": "15m", "4h": "4H", "3m": "3m",
};
const STEP_MS: Record<string, number> = {
  "15m": 15 * 60_000, "4h": 4 * 3_600_000, "3m": 3 * 60_000,
};
const SYMBOL_MAP: Record<string, string> = {
  BTC: "BTC-USDT-SWAP", ETH: "ETH-USDT-SWAP", HYPE: "HYPE-USDT-SWAP",
  SOL: "SOL-USDT-SWAP", DOGE: "DOGE-USDT-SWAP", NEAR: "NEAR-USDT-SWAP",
  ONDO: "ONDO-USDT-SWAP", PUMPFUN: "PUMP-USDT-SWAP",
};
const LEV = 20;
const CAPITAL = 150;
const TAKER_FEE_PCT = 0.05; // OKX taker 0.05% per side

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Global rate limiter — OKX rejects bursts (HTTP 429). Min gap between ANY two requests.
const REQ_GAP_MS = 220;
let lastReqAt = 0;
async function pacedFetch(url: string): Promise<any> {
  for (let attempt = 0; attempt < 6; attempt++) {
    const wait = lastReqAt + REQ_GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
    lastReqAt = Date.now();
    const res = await fetch(url);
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

async function okxGet(url: string): Promise<any> {
  return await pacedFetch(url);
}

async function fetchChunk(
  instId: string,
  bar: string,
  chunkStartMs: number,
  chunkEndMs: number,
): Promise<Kline[]> {
  const step = STEP_MS[bar];
  const out: Kline[] = [];

  // Page 1: recent side of the chunk via history-candles anchored at chunkEnd
  let json = await okxGet(`https://www.okx.com/api/v5/market/history-candles?instId=${instId}&bar=${bar}&before=${chunkEndMs + step}&limit=100`);
  let rows: string[][] = json.data ?? [];
  // fall back to market/candles when the anchor is too recent for history endpoint
  if (rows.length === 0) {
    json = await okxGet(`https://www.okx.com/api/v5/market/candles?instId=${instId}&bar=${bar}&limit=100`);
    rows = (json.data ?? []).filter((r: string[]) => parseInt(r[0]) <= chunkEndMs);
  }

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
    // Walk backwards: "after" = records OLDER than this ts
    json = await okxGet(`https://www.okx.com/api/v5/market/history-candles?instId=${instId}&bar=${bar}&after=${oldest}&limit=100`);
    rows = json.data ?? [];
    await sleep(60);
  }
  return out;
}

async function fetchOkx(
  instId: string,
  bar: string,
  startTimeMs: number,
  endTimeMs: number,
): Promise<Kline[]> {
  const step = STEP_MS[bar];

  // Disk cache hit? (covers the requested window)
  const cached = loadCache(instId, bar);
  if (cached && cached.length > 0 && cached[0].openTime <= startTimeMs + step * 100) {
    console.log("(cached)");
    return cached.filter((k) => k.openTime >= startTimeMs - step);
  }

  console.log("downloading in 4 parallel chunks...");

  // Parallel chunked download (4 workers share the time range)
  const CHUNKS = 4;
  const chunkSize = Math.ceil((endTimeMs - startTimeMs) / CHUNKS);
  const workers = [];
  for (let c = 0; c < CHUNKS; c++) {
    const cs = startTimeMs + c * chunkSize;
    const ce = Math.min(endTimeMs, startTimeMs + (c + 1) * chunkSize);
    workers.push(fetchChunk(instId, bar, cs, ce));
  }
  const parts = await Promise.all(workers);
  const out = parts.flat();

  out.sort((a, b) => a.openTime - b.openTime);
  // de-dupe overlapping chunk edges
  const deduped: Kline[] = [];
  let lastT = -1;
  for (const k of out) {
    if (k.openTime !== lastT) { deduped.push(k); lastT = k.openTime; }
  }
  const filtered = deduped.filter((k) => k.openTime >= startTimeMs - step);
  saveCache(instId, bar, filtered);
  return filtered;
}

interface TradeRow {
  side: string; entry: number; exit: number;
  entryT: number; exitT: number; reason: string;
  pnlPctLev: number; rMult: number;
}

function analyze(trades: ReturnType<typeof runBacktest>["trades"], coin: string): TradeRow[] {
  const cfg = getPairConfig(coin);
  const slDist = cfg.slPct * 100;
  return trades.map((t) => {
    const rawNet = (t.pnlPercent ?? 0) / LEV;
    return {
      side: t.entrySignal.type,
      entry: t.entryPrice!, exit: t.exitPrice!,
      entryT: t.entryTime!, exitT: t.exitTime!,
      reason: t.reason ?? "",
      pnlPctLev: t.pnlPercent ?? 0,
      rMult: rawNet / slDist,
    };
  });
}

const fmtDate = (t: number) => new Date(t).toISOString().slice(5, 16).replace("T", " ");
const durMin = (t: TradeRow) => Math.round((t.exitT - t.entryT) / 60_000);

function report(coin: string, rows: TradeRow[], res: ReturnType<typeof runBacktest>) {
  const wins = rows.filter((r) => r.rMult > 0);
  const losses = rows.filter((r) => r.rMult <= 0);
  const n = rows.length;
  const avgR = n ? rows.reduce((s, r) => s + r.rMult, 0) / n : 0;
  const totalR = rows.reduce((s, r) => s + r.rMult, 0);
  const avgWinR = wins.length ? wins.reduce((s, r) => s + r.rMult, 0) / wins.length : 0;
  const avgLossR = losses.length ? losses.reduce((s, r) => s + r.rMult, 0) / losses.length : 0;
  let sw = 0, sl = 0, mw = 0, ml = 0;
  for (const r of rows) {
    if (r.rMult > 0) { sw++; sl = 0; } else { sl++; sw = 0; }
    mw = Math.max(mw, sw); ml = Math.max(ml, sl);
  }
  const grossW = wins.reduce((s, r) => s + r.pnlPctLev, 0);
  const grossL = Math.abs(losses.reduce((s, r) => s + r.pnlPctLev, 0));
  const pf = grossL > 0 ? grossW / grossL : Infinity;
  const avgDur = n ? rows.reduce((s, r) => s + durMin(r), 0) / n : 0;

  console.log(`\n  ── ${coin} ─────────────────────────────────────────`);
  console.log(`  Trades: ${n} (${wins.length}W / ${losses.length}L) | Win rate: ${n ? ((wins.length / n) * 100).toFixed(1) : "0"}%`);
  console.log(`  Total R: ${totalR >= 0 ? "+" : ""}${totalR.toFixed(1)}R | Avg R: ${avgR >= 0 ? "+" : ""}${avgR.toFixed(2)}R | Expectancy: ${avgR >= 0 ? "+" : ""}${avgR.toFixed(2)}R/trade`);
  console.log(`  Avg win: +${avgWinR.toFixed(2)}R | Avg loss: ${avgLossR.toFixed(2)}R | Best: ${n ? Math.max(...rows.map((r) => r.rMult)).toFixed(2) : "—"}R | Worst: ${n ? Math.min(...rows.map((r) => r.rMult)).toFixed(2) : "—"}R`);
  console.log(`  Streaks: max ${mw}W / max ${ml}L | PF: ${pf === Infinity ? "∞" : pf.toFixed(2)} | Avg hold: ${Math.round(avgDur)} min`);
  console.log(`  Equity (compounding): $${res.finalEquity.toFixed(2)} | Max DD: -${res.maxDrawdown.toFixed(1)}% | Sum lev PnL: ${res.totalPnl >= 0 ? "+" : ""}${res.totalPnl.toFixed(0)}%`);
}

function printTrades(rows: TradeRow[]) {
  console.log(`    ${"date".padEnd(17)} ${"side".padEnd(6)} ${"entry".padEnd(11)} ${"exit".padEnd(11)} ${"min".padEnd(6)} R      reason`);
  for (const r of rows) {
    console.log(
      `    ${fmtDate(r.entryT).padEnd(17)} ${r.side.padEnd(6)} ${r.entry.toPrecision(7).padEnd(11)} ${r.exit.toPrecision(7).padEnd(11)} ${String(durMin(r)).padEnd(6)} ${((r.rMult >= 0 ? "+" : "") + r.rMult.toFixed(2) + "R").padEnd(7)} ${r.reason}`,
    );
  }
}

async function backtestCoin(coin: string, startSec: number, nowSec: number) {
  const inst = SYMBOL_MAP[coin] ?? `${coin}-USDT-SWAP`;
  const cfg = getPairConfig(coin);
  process.stdout.write(`\n  ${coin}: fetching OKX 3m (~960 requests, slow)... `);
  const k3m = await fetchOkx(inst, "3m", startSec, nowSec);
  process.stdout.write(`${k3m.length} bars\n  ${coin}: fetching 15m... `);
  const k15 = await fetchOkx(inst, "15m", startSec, nowSec);
  process.stdout.write(`${k15.length} bars\n  ${coin}: fetching 4h... `);
  const k4h = await fetchOkx(inst, "4h", startSec - 30 * 86400, nowSec);
  process.stdout.write(`${k4h.length} bars\n`);
  if (k15.length < 3000) {
    console.log(`  SKIP ${coin}: insufficient history (${k15.length} 15m bars)`);
    return null;
  }

  const res = runBacktest(k15, k4h, {
    stopLossPercent: cfg.slPct * 100,
    takeProfitPercent: cfg.tpPct * 100,
    filterType: "macd",
    ema15m: cfg.ema15m,
    leverage: LEV,
    startingCapital: CAPITAL,
    klinesConfirm: k3m.length > 40 ? k3m : undefined,
    confirmEma: cfg.confirmEma || undefined,
  });

  const rows = analyze(res.trades, coin);
  report(coin, rows, res);
  console.log(`\n  ${coin} TRADE LOG (${rows.length}):`);
  if (rows.length > 0) printTrades(rows);
  return { coin, rows, res };
}

async function main() {
  const days = 200;
  const args = process.argv.slice(2);
  const pairs = args.length ? args : ["SOL", "NEAR", "ONDO", "PUMPFUN", "BTC", "HYPE", "DOGE"];
  const nowSec = Math.floor(Date.now() / 1000);
  const startSec = nowSec - days * 86400;

  console.log("═══════════════════════════════════════════════════════════════════");
  console.log(`  ${days}-DAY BACKTEST — OKX PERPETUAL DATA — NATIVE 3m EMA 31`);
  console.log(`  $${CAPITAL} · x${LEV} · per-pair SL/TP · full strategy incl. confirmation`);
  console.log(`  Pairs: ${pairs.join(", ")}`);
  console.log("═══════════════════════════════════════════════════════════════════");

  const all: Array<{ coin: string; rows: TradeRow[]; res: ReturnType<typeof runBacktest> }> = [];
  for (const coin of pairs) {
    try {
      const r = await backtestCoin(coin, startSec, nowSec);
      if (r) all.push(r);
    } catch (err: any) {
      console.log(`  ERROR ${coin}: ${err.message}`);
    }
  }

  console.log("\n═══════════════════════════════════════════════════════════════════");
  console.log(`  ${days}-DAY PORTFOLIO SUMMARY (OKX data)`);
  console.log("═══════════════════════════════════════════════════════════════════");
  console.log(`  ${"Coin".padEnd(9)} ${"Trades".padStart(6)} ${"WR%".padStart(6)} ${"AvgR".padStart(8)} ${"TotalR".padStart(8)} ${"PF".padStart(6)} ${"MaxDD".padStart(7)}`);
  let tR = 0, tN = 0, tW = 0;
  for (const { coin, rows, res } of all) {
    const n = rows.length;
    const w = rows.filter((r) => r.rMult > 0).length;
    const avgR = n ? rows.reduce((s, r) => s + r.rMult, 0) / n : 0;
    const totR = rows.reduce((s, r) => s + r.rMult, 0);
    const gw = rows.filter((r) => r.pnlPctLev > 0).reduce((s, r) => s + r.pnlPctLev, 0);
    const gl = Math.abs(rows.filter((r) => r.pnlPctLev <= 0).reduce((s, r) => s + r.pnlPctLev, 0));
    const pf = gl > 0 ? gw / gl : Infinity;
    tR += totR; tN += n; tW += w;
    console.log(
      `  ${coin.padEnd(9)} ${String(n).padStart(6)} ${(n ? ((w / n) * 100).toFixed(1) : "0").padStart(6)} ${((avgR >= 0 ? "+" : "") + avgR.toFixed(2) + "R").padStart(8)} ${((totR >= 0 ? "+" : "") + totR.toFixed(0) + "R").padStart(8)} ${(pf === Infinity ? "∞" : pf.toFixed(2)).padStart(6)} ${("-" + res.maxDrawdown.toFixed(0) + "%").padStart(7)}`,
    );
  }
  if (tN) {
    console.log("  " + "─".repeat(60));
    console.log(`  TOTAL  ${String(tN).padStart(6)} ${((tW / tN) * 100).toFixed(1).padStart(6)} ${((tR / tN >= 0 ? "+" : "") + (tR / tN).toFixed(2) + "R").padStart(8)} ${((tR >= 0 ? "+" : "") + tR.toFixed(0) + "R").padStart(8)}`);
  }
  console.log("═══════════════════════════════════════════════════════════════════");
}

main().catch(console.error);
