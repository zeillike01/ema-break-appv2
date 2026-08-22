/**
 * 90-day backtest — REAL MEXC futures data — DETAILED REPORT
 *
 * Settings: $150 start, uniform x20 leverage, per-pair SL/TP from config.
 * Reports: every trade, avg R, expectancy, streaks, duration, fees, drawdown.
 *
 * Note: R multiples are leverage-independent:
 *   R = raw move ÷ SL distance (fees included)
 */

import { runBacktest } from "./backtest";
import { getPairConfig } from "./pair-config";

type Kline = {
  openTime: number; open: number; high: number; low: number; close: number;
  volume: number; closeTime: number; quoteVolume: number; trades: number; isClosed: boolean;
};

const BASE = "https://contract.mexc.com";
const STEP_SEC: Record<string, number> = { Min15: 900, Hour4: 14400, Min1: 60 };
// Usage: bun run src/lib/run-90d-mexc-detail.ts [COIN ...] [--lev N] [--cap N]
const argList = process.argv.slice(2);
const levIdx = argList.indexOf("--lev");
const capIdx = argList.indexOf("--cap");
const LEV = levIdx >= 0 ? parseInt(argList[levIdx + 1]) : 20;
const CAPITAL = capIdx >= 0 ? parseFloat(argList[capIdx + 1]) : 150;
const COIN_ARGS = argList.filter((a, i) => !a.startsWith("--") && argList[i - 1] !== "--lev" && argList[i - 1] !== "--cap");
// --rlock: trailing R-lock exit (lock = highest whole-R ≥3R, full exit at 8R)
const TPMODE = argList.includes("--rlock") ? ("rlock" as const) : ("fixed" as const);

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
    const res = await fetch(
      `${BASE}/api/v1/contract/kline/${symbol}?interval=${interval}&start=${start}&end=${end}`,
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

interface TradeRow {
  coin: string; side: string;
  entry: number; exit: number;
  entryT: number; exitT: number;
  reason: string;
  pnlPctLev: number;   // leveraged % (as backtest reports)
  rMult: number;       // R multiple (leverage-independent, fees incl.)
}

function analyze(tradesRaw: ReturnType<typeof runBacktest>["trades"], coin: string): TradeRow[] {
  return tradesRaw.map((t) => {
    const cfg = getPairConfig(coin);
    const side = t.entrySignal.type === "LONG" ? 1 : -1;
    // reconstruct raw move % (backtest stored leveraged pnl incl. fees)
    const rawNet = t.pnlPercent! / LEV;              // net raw % after fees
    const slDist = cfg.slPct * 100;                  // risk % (e.g. 0.3)
    const rMult = rawNet / slDist;
    return {
      coin, side: t.entrySignal.type,
      entry: t.entryPrice!, exit: t.exitPrice!,
      entryT: t.entryTime!, exitT: t.exitTime!,
      reason: t.reason ?? "",
      pnlPctLev: t.pnlPercent ?? 0,
      rMult,
    };
  });
}

function fmtDate(t: number) {
  return new Date(t).toISOString().slice(5, 16).replace("T", " ");
}

function durMin(t: TradeRow) {
  return Math.round((t.exitT - t.entryT) / 60_000);
}

function report(coin: string, rows: TradeRow[]) {
  const wins = rows.filter((r) => r.rMult > 0);
  const losses = rows.filter((r) => r.rMult <= 0);
  const n = rows.length;
  const wr = n ? (wins.length / n) * 100 : 0;

  const avgR = n ? rows.reduce((s, r) => s + r.rMult, 0) / n : 0;
  const avgWinR = wins.length ? wins.reduce((s, r) => s + r.rMult, 0) / wins.length : 0;
  const avgLossR = losses.length ? losses.reduce((s, r) => s + r.rMult, 0) / losses.length : 0;
  const totalR = rows.reduce((s, r) => s + r.rMult, 0);

  let streakW = 0, streakL = 0, maxW = 0, maxL = 0;
  for (const r of rows) {
    if (r.rMult > 0) { streakW++; streakL = 0; }
    else { streakL++; streakW = 0; }
    maxW = Math.max(maxW, streakW);
    maxL = Math.max(maxL, streakL);
  }

  const grossWin = wins.reduce((s, r) => s + r.pnlPctLev, 0);
  const grossLoss = Math.abs(losses.reduce((s, r) => s + r.pnlPctLev, 0));
  const pf = grossLoss > 0 ? grossWin / grossLoss : Infinity;

  const avgDur = n ? rows.reduce((s, r) => s + durMin(r), 0) / n : 0;
  const totalFeesPct = n * 0.08 * LEV; // 0.08% round trip × lev per trade

  console.log(`\n  ── ${coin} ─────────────────────────────────────────`);
  console.log(`  Trades: ${n} (${wins.length}W / ${losses.length}L) | Win rate: ${wr.toFixed(1)}%`);
  console.log(`  Total R: ${totalR >= 0 ? "+" : ""}${totalR.toFixed(1)}R | Avg R: ${avgR >= 0 ? "+" : ""}${avgR.toFixed(2)}R`);
  console.log(`  Avg win: +${avgWinR.toFixed(2)}R | Avg loss: ${avgLossR.toFixed(2)}R | Expectancy: ${avgR >= 0 ? "+" : ""}${avgR.toFixed(2)}R/trade`);
  console.log(`  Best: ${Math.max(...rows.map((r) => r.rMult)).toFixed(2)}R | Worst: ${Math.min(...rows.map((r) => r.rMult)).toFixed(2)}R`);
  console.log(`  Streaks: max ${maxW}W / max ${maxL}L | Profit factor: ${pf === Infinity ? "∞" : pf.toFixed(2)}`);
  console.log(`  Avg hold: ${Math.round(avgDur)} min | Fees paid (lev-adjusted): ~${totalFeesPct.toFixed(0)}% of capital across ${n} trades`);
}

function printTrades(rows: TradeRow[]) {
  console.log(`    ${"date".padEnd(17)} ${"side".padEnd(6)} ${"entry".padEnd(11)} ${"exit".padEnd(11)} ${"min".padEnd(6)} ${"R".padEnd(8)} reason`);
  for (const r of rows) {
    console.log(
      `    ${fmtDate(r.entryT).padEnd(17)} ${r.side.padEnd(6)} ${r.entry.toPrecision(7).padEnd(11)} ${r.exit.toPrecision(7).padEnd(11)} ${String(durMin(r)).padEnd(6)} ${((r.rMult >= 0 ? "+" : "") + r.rMult.toFixed(2) + "R").padEnd(8)} ${r.reason}`,
    );
  }
}

async function main() {
  const days = 90;
  console.log("═══════════════════════════════════════════════════════════════════");
  console.log("  90-DAY BACKTEST — REAL MEXC FUTURES DATA — FULL DETAIL");
  console.log(`  $${CAPITAL} start · x${LEV} uniform · per-pair SL/TP · 4H MACD + 3m EMA 31`);
  console.log("═══════════════════════════════════════════════════════════════════");

  // Usage: bun run src/lib/run-90d-mexc-detail.ts [COIN ...] (default: all)
  const argPairs = COIN_ARGS.map((s) => s.toUpperCase());
  const pairs = argPairs.length ? argPairs : ["BTC", "ETH", "HYPE", "SOL", "DOGE"];
  const nowSec = Math.floor(Date.now() / 1000);
  const startSec = nowSec - days * 86400;
  const allRows: TradeRow[] = [];
  const portfolioEquity = [CAPITAL];

  for (const coin of pairs) {
    try {
      const cfg = getPairConfig(coin);
      process.stdout.write(`\n  ${coin}: fetching 15m/4h... `);
      const [k15, k4h] = await Promise.all([
        fetchMexc(`${coin}_USDT`, "Min15", startSec, nowSec),
        fetchMexc(`${coin}_USDT`, "Hour4", startSec - 30 * 86400, nowSec),
      ]);
      process.stdout.write(`${k15.length}/15m, ${k4h.length}/4h\n`);

      let k3m: Kline[] = [];
      if (cfg.confirmTf) {
        process.stdout.write(`  ${coin}: fetching 1m → 3m... `);
        k3m = aggregate1mTo3m(await fetchMexc(`${coin}_USDT`, "Min1", startSec, nowSec));
        process.stdout.write(`${k3m.length} bars\n`);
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
        tpMode: TPMODE,
        lockStartR: 3,
        maxTargetR: 8,
      });

      const rows = analyze(res.trades, coin);
      allRows.push(...rows);
      report(coin, rows);
      console.log(`  Equity (compounding): $${res.finalEquity.toFixed(2)} | Max DD: -${res.maxDrawdown.toFixed(1)}% | Sum lev PnL: ${res.totalPnl >= 0 ? "+" : ""}${res.totalPnl.toFixed(0)}%`);
      console.log(`\n  ${coin} TRADE LOG:`);
      printTrades(rows);
    } catch (err: any) {
      console.log(`  ERROR ${coin}: ${err.message}`);
    }
  }

  // Portfolio-level stats
  console.log("\n═══════════════════════════════════════════════════════════════════");
  console.log("  PORTFOLIO SUMMARY — all pairs combined");
  console.log("═══════════════════════════════════════════════════════════════════");
  const n = allRows.length;
  const wins = allRows.filter((r) => r.rMult > 0);
  const avgR = n ? allRows.reduce((s, r) => s + r.rMult, 0) / n : 0;
  const totalR = allRows.reduce((s, r) => s + r.rMult, 0);
  const byReason = new Map<string, number>();
  for (const r of allRows) byReason.set(r.reason, (byReason.get(r.reason) ?? 0) + 1);
  const byCoin = new Map<string, { r: number; n: number }>();
  for (const r of allRows) {
    const e = byCoin.get(r.coin) ?? { r: 0, n: 0 };
    e.r += r.rMult; e.n += 1;
    byCoin.set(r.coin, e);
  }

  console.log(`  Total trades: ${n} (${wins.length}W / ${n - wins.length}L) | Win rate: ${((wins.length / n) * 100).toFixed(1)}%`);
  console.log(`  TOTAL R: ${totalR >= 0 ? "+" : ""}${totalR.toFixed(1)}R | Average R per trade: ${avgR >= 0 ? "+" : ""}${avgR.toFixed(3)}R`);
  console.log(`  At 2.5% risk ($3.75/trade on $150): total = ${totalR >= 0 ? "+" : ""}$${(totalR * 3.75).toFixed(2)} (${(totalR * 2.5).toFixed(0)}% of account)`);
  console.log(`  Exit breakdown: ${[...byReason.entries()].map(([k, v]) => `${k}: ${v}`).join(" | ")}`);
  console.log(`  Per coin (Total R / trades): ${[...byCoin.entries()].map(([k, v]) => `${k} ${v.r >= 0 ? "+" : ""}${v.r.toFixed(1)}R (${v.n})`).join(" | ")}`);

  // Long vs short performance
  const longs = allRows.filter((r) => r.side === "LONG");
  const shorts = allRows.filter((r) => r.side === "SHORT");
  const lr = longs.reduce((s, r) => s + r.rMult, 0);
  const sr = shorts.reduce((s, r) => s + r.rMult, 0);
  console.log(`  LONG:  ${longs.length} trades, ${lr >= 0 ? "+" : ""}${lr.toFixed(1)}R (avg ${(longs.length ? lr / longs.length : 0).toFixed(2)}R)`);
  console.log(`  SHORT: ${shorts.length} trades, ${sr >= 0 ? "+" : ""}${sr.toFixed(1)}R (avg ${(shorts.length ? sr / shorts.length : 0).toFixed(2)}R)`);

  console.log("\n  NOTES:");
  console.log("  • R = raw move ÷ SL distance, fees included — leverage-independent quality measure");
  console.log("  • Backtest runs each pair independently; the live paper trader's 2-concurrent cap");
  console.log("    may skip some overlapping signals");
  console.log("  • Entries at next-bar open after signal; SL assumed filled before TP within a bar (conservative)");
  console.log("═══════════════════════════════════════════════════════════════════");
}

main().catch(console.error);
