/**
 * BEST CONFIG — 30-day run (latest iteration)
 *
 * Fetches missing 3m data for new pairs, copies screen cache to revsweep
 * format, then runs the backtest with the live book:
 *   SOL, ADA, PEPE, AVAX, NEAR, INJ, FARTCOIN, ARB
 *
 * Config: Reversal | EMA 41 | 4H MACD | 3m EMA 31 | LB5 left |
 *         Structure SL | Ratchet 3R/1.5R → 20R | Full friction
 *
 * Usage: bun run src/lib/run-best-config-30d-latest.ts
 */

import { runBacktest } from "./backtest";
import { getPairConfig } from "./pair-config";
import * as fs from "fs";
import * as path from "path";

type Kline = {
  openTime: number; open: number; high: number; low: number; close: number;
  volume: number; closeTime: number; quoteVolume: number; trades: number; isClosed: boolean;
};

const MEXC_BASE = "https://contract.mexc.com";
const PAIRS = ["SOL", "ADA", "PEPE", "AVAX", "NEAR", "INJ", "FARTCOIN", "ARB"];
const DAYS = 30;
const TRIGGER_EMA = 41;
const CACHE_TAG = new Date().toISOString().slice(0, 10);

// MEXC interval mapping
const MEXC_IV: Record<string, string> = { "1m": "Min1", "3m": "Min3", "15m": "Min15", "4h": "Hour4" };

async function fetchMexc(coin: string, interval: string, bars: number): Promise<Kline[]> {
  const iv = MEXC_IV[interval];
  if (!iv) throw new Error(`Unknown interval: ${interval}`);
  const symbol = `${coin}_USDT`;
  const stepMs = { "1m": 60_000, "3m": 180_000, "15m": 900_000, "4h": 14_400_000 }[interval] ?? 900_000;
  const end = Date.now();
  const start = end - bars * stepMs;
  const url = `${MEXC_BASE}/api/v1/contract/kline/${symbol}?interval=${iv}&start=${start}&end=${end}`;
  const res = await fetch(url);
  const json = await res.json() as any;
  if (!json.data?.klines) throw new Error(`No data for ${coin} ${interval}`);
  return json.data.klines.map((k: any) => ({
    openTime: k.openTime, open: +k.open, high: +k.high, low: +k.low, close: +k.close,
    volume: +k.volume, closeTime: k.closeTime, quoteVolume: +k.quoteVolume,
    trades: +k.trades, isClosed: k.isClosed,
  }));
}

function aggregate1mTo3m(klines: Kline[]): Kline[] {
  const result: Kline[] = [];
  for (let i = 0; i < klines.length; i += 3) {
    const batch = klines.slice(i, i + 3);
    if (batch.length < 3) break;
    result.push({
      openTime: batch[0].openTime,
      open: batch[0].open, high: Math.max(...batch.map(k => k.high)),
      low: Math.min(...batch.map(k => k.low)), close: batch[batch.length - 1].close,
      volume: batch.reduce((s, k) => s + k.volume, 0),
      closeTime: batch[batch.length - 1].closeTime,
      quoteVolume: batch.reduce((s, k) => s + k.quoteVolume, 0),
      trades: batch.reduce((s, k) => s + k.trades, 0), isClosed: true,
    });
  }
  return result;
}

function saveCache(coin: string, tf: string, data: Kline[]) {
  const p = path.join("/tmp", `revsweep-${coin}-${tf}-${CACHE_TAG}.json`);
  fs.writeFileSync(p, JSON.stringify(data));
}

function loadCache(coin: string, tf: string): Kline[] | null {
  const p = path.join("/tmp", `revsweep-${coin}-${tf}-${CACHE_TAG}.json`);
  if (fs.existsSync(p)) {
    try { return JSON.parse(fs.readFileSync(p, "utf-8")) as Kline[]; } catch { return null; }
  }
  // Fallback: screen cache
  const sp = path.join("/tmp", `screen-${CACHE_TAG}-${coin}-${tf === "4h" ? "4h" : "15m"}.json`);
  if (fs.existsSync(sp)) {
    try { return JSON.parse(fs.readFileSync(sp, "utf-8")) as Kline[]; } catch { return null; }
  }
  return null;
}

function filterDays(klines: Kline[], days: number): Kline[] {
  const cutoff = Date.now() - days * 86_400_000;
  return klines.filter(k => k.closeTime >= cutoff);
}

async function main() {
  console.log("═══════════════════════════════════════════════════════════════════");
  console.log("  BEST CONFIG — 30-DAY RUN (LATEST)");
  console.log("  Reversal | EMA 41 | 4H MACD | 3m EMA 31 | LB5 left | SL anchor");
  console.log("  Ratchet TP: 3R lock → 1.5R steps → 20R cap | Full friction");
  console.log("  Book: SOL ADA PEPE AVAX NEAR INJ FARTCOIN ARB");
  console.log("═══════════════════════════════════════════════════════════════════\n");

  // Step 1: Ensure all pairs have cached data
  for (const coin of PAIRS) {
    const k15 = loadCache(coin, "15m");
    const k4h = loadCache(coin, "4h");
    const k3m = loadCache(coin, "3m");

    if (!k15 || !k4h || !k3m) {
      console.log(`  Fetching ${coin}...`);
      try {
        const raw15 = await fetchMexc(coin, "15m", 3000);
        const raw4h = await fetchMexc(coin, "4h", 500);
        saveCache(coin, "15m", raw15);
        saveCache(coin, "4h", raw4h);

        // 3m: fetch 1m and aggregate
        const raw1m = await fetchMexc(coin, "1m", 9000);
        const raw3m = aggregate1mTo3m(raw1m);
        saveCache(coin, "3m", raw3m);

        console.log(`  ${coin}: ${raw15.length} 15m, ${raw4h.length} 4h, ${raw3m.length} 3m`);
        // Rate limit: MEXC allows ~10 req/s
        await new Promise(r => setTimeout(r, 200));
      } catch (e: any) {
        console.log(`  ${coin}: FAILED — ${e.message}`);
      }
    } else {
      console.log(`  ${coin}: cached (${k15.length} 15m, ${k4h.length} 4h, ${k3m.length} 3m)`);
    }
  }

  console.log("\nRunning backtest...\n");

  // Step 2: Run backtest on each pair
  let totalTrades = 0, totalWins = 0, totalPnl = 0, totalDD = 0, ddCount = 0, totalEquity = 0;
  const pairResults: Array<{ coin: string; trades: number; wins: number; pnl: number; wr: number; pf: number; dd: number; eq: number }> = [];

  for (const coin of PAIRS) {
    const k15raw = loadCache(coin, "15m");
    const k4hraw = loadCache(coin, "4h");
    const k3mraw = loadCache(coin, "3m");

    if (!k15raw || !k4hraw || !k3mraw) {
      console.log(`  ${coin.padEnd(10)} — no data, skipping`);
      continue;
    }

    const k15 = filterDays(k15raw, DAYS);
    const k4h = filterDays(k4hraw, DAYS + 30);
    const k3m = filterDays(k3mraw, DAYS);

    if (k15.length < 50) {
      console.log(`  ${coin.padEnd(10)} — only ${k15.length} bars, skipping`);
      continue;
    }

    const cfg = getPairConfig(coin);
    const r = runBacktest(k15, k4h, {
      stopLossPercent: cfg.slPct * 100,
      takeProfitPercent: cfg.tpPct * 100,
      filterType: "macd",
      ema15m: TRIGGER_EMA,
      pivotLookback: cfg.pivotLookback,
      variant: "reversal",
      slAnchorStructure: true,
      tpMode: "rlock",
      lockStartR: 3,
      lockStepR: 1.5,
      maxTargetR: 20,
      leverage: Math.min(50, cfg.maxLev),
      startingCapital: 150,
      riskPct: 0.025,
      entrySlipPct: 0.05,
      exitSlipPct: 0.05,
      fundingPctPer8h: 0.01,
      klinesConfirm: k3m,
      confirmEma: 31,
    });

    const wins = r.trades.filter(t => (t.pnlPercent ?? 0) > 0).length;
    const losses = r.totalTrades - wins;
    const pf = r.profitFactor === Infinity ? "∞" : r.profitFactor.toFixed(2);
    const status = r.totalPnl > 0 ? "✅" : r.totalPnl > -50 ? "➖" : "❌";

    console.log(`  ${status} ${coin.padEnd(8)} │ ${r.totalTrades}t  (${wins}W / ${losses}L)  WR ${r.winRate.toFixed(1)}%  PnL ${(r.totalPnl >= 0 ? "+" : "") + r.totalPnl.toFixed(1)}%  PF ${pf}  DD -${r.maxDrawdown.toFixed(1)}%  eq $${r.finalEquity.toFixed(0)}`);

    pairResults.push({ coin, trades: r.totalTrades, wins, pnl: r.totalPnl, wr: r.winRate, pf: r.profitFactor, dd: r.maxDrawdown, eq: r.finalEquity });

    totalTrades += r.totalTrades;
    totalWins += wins;
    totalPnl += r.totalPnl;
    totalDD += r.maxDrawdown;
    ddCount++;
    totalEquity += r.finalEquity;

    // Trade list for low-count pairs
    if (r.totalTrades <= 10) {
      for (const t of r.trades) {
        const d = new Date(t.entryTime).toISOString().slice(5, 16).replace("T", " ");
        const pnl = t.pnlPercent !== null ? `${t.pnlPercent >= 0 ? "+" : ""}${t.pnlPercent.toFixed(1)}%` : "—";
        console.log(`            ${t.entrySignal.type.padEnd(5)} $${t.entryPrice.toFixed(4)} → ${t.exitPrice ? "$" + t.exitPrice.toFixed(4) : "      "} ${pnl.padStart(10)} ${(t.reason || "—").slice(0, 50)}  ${d}`);
      }
    }
  }

  // Step 3: Portfolio summary
  console.log("\n═══════════════════════════════════════════════════════════════════");
  console.log("  PORTFOLIO SUMMARY");
  console.log("═══════════════════════════════════════════════════════════════════");
  console.log(`  Total trades:   ${totalTrades} (${totalWins}W / ${totalTrades - totalWins}L)`);
  console.log(`  Portfolio WR:   ${totalTrades > 0 ? ((totalWins / totalTrades) * 100).toFixed(1) : 0}%`);
  console.log(`  Total PnL:      ${(totalPnl >= 0 ? "+" : "") + totalPnl.toFixed(1)}% (leveraged, compounded)`);
  console.log(`  Avg max DD:     -${ddCount > 0 ? (totalDD / ddCount).toFixed(1) : 0}%`);
  console.log(`  Final equity:   $${totalEquity.toFixed(0)} (from $${PAIRS.length * 150} capital)`);
  console.log(`  Starting capital: $${PAIRS.length * 150}`);
  console.log(`  Return:         ${totalEquity > 0 ? ((totalEquity / (PAIRS.length * 150) - 1) * 100).toFixed(1) : 0}%`);
  console.log("═══════════════════════════════════════════════════════════════════");

  // Step 4: Per-pair ranking
  console.log("\n  RANKING (by PnL)");
  pairResults.sort((a, b) => b.pnl - a.pnl);
  for (const p of pairResults) {
    const s = p.pnl > 0 ? "✅" : p.pnl > -50 ? "➖" : "❌";
    console.log(`  ${s} ${p.coin.padEnd(10)} ${p.trades}t  ${p.wr.toFixed(0)}% WR  ${(p.pnl >= 0 ? "+" : "") + p.pnl.toFixed(1)}%  PF ${p.pf === Infinity ? "∞" : p.pf.toFixed(2)}  DD -${p.dd.toFixed(1)}%`);
  }
  console.log("═══════════════════════════════════════════════════════════════════");
}

main().catch(e => { console.error(e); process.exit(1); });
