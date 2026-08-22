/** 180-day compound backtest — REAL MEXC futures data, exact bot strategy.
 *  Cache-first: klines saved to /tmp so interrupted runs resume without refetching.
 *  Usage: bun tmp-180d-report.ts
 */
import { runBacktest } from "./src/lib/backtest";
import { getPairConfig } from "./src/lib/pair-config";
import type { Kline } from "./src/lib/types";
import * as fs from "fs";

const BASE = "https://contract.mexc.com";
const STEP_SEC: Record<string, number> = { Min15: 900, Hour4: 14400, Min1: 60 };
const LEV = 20;
const DAYS = 180;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function cachePath(sym: string, iv: string, bars: number) {
  return `/tmp/mexc-${sym}-${iv}-${bars}.json`;
}

async function fetchK(sym: string, iv: string, bars: number): Promise<Kline[]> {
  const cp = cachePath(sym, iv, bars);
  if (fs.existsSync(cp)) {
    return JSON.parse(fs.readFileSync(cp, "utf8")) as Kline[];
  }
  const out: Kline[] = [];
  let end = Math.floor(Date.now() / 1000);
  const step = STEP_SEC[iv];
  let reqs = 0;
  while (out.length < bars) {
    const start = end - 999 * step;
    let json: any = null;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const res = await fetch(`${BASE}/api/v1/contract/kline/${sym}?interval=${iv}&start=${start}&end=${end}`);
        json = await res.json();
        if (json.success) break;
      } catch { /* retry */ }
      await sleep(1500 * (attempt + 1));
    }
    if (!json?.success || !json.data?.time?.length) break;
    const d = json.data;
    const n = d.time.length;
    for (let i = 0; i < n; i++) {
      out.push({ openTime: d.time[i] * 1000, open: d.open[i], high: d.high[i], low: d.low[i], close: d.close[i], volume: d.vol[i], closeTime: d.time[i] * 1000 + step * 1000, quoteVolume: 0, trades: 0, isClosed: true });
    }
    end = start - 1;
    if (n < 900) break;
    reqs++;
    if (reqs % 20 === 0) process.stdout.write(`[${sym}/${iv}:${out.length}]`);
    await sleep(200);
  }
  out.sort((a, b) => a.openTime - b.openTime);
  const trimmed = out.filter((k) => k.closeTime <= Date.now()).slice(-bars);
  fs.writeFileSync(cp, JSON.stringify(trimmed));
  return trimmed;
}

function agg(k: Kline[], groupSize: number): Kline[] {
  const out: Kline[] = [];
  for (let i = 0; i < k.length; i += groupSize) {
    const c = k.slice(i, i + groupSize);
    if (c.length < groupSize) break;
    out.push({ openTime: c[0].openTime, open: c[0].open, high: Math.max(...c.map((x) => x.high)), low: Math.min(...c.map((x) => x.low)), close: c[c.length - 1].close, volume: c.reduce((s, x) => s + x.volume, 0), closeTime: c[c.length - 1].closeTime, quoteVolume: 0, trades: 0, isClosed: true });
  }
  return out;
}

interface TradeRow { coin: string; side: string; entryTime: number; exitTime: number | null; r: number; reason: string }

async function main() {
  const coins = ["SOL", "NEAR", "ONDO", "DOT", "PUMPFUN"];
  const bars15 = DAYS * 96 + 300;
  const bars4h = DAYS * 6 + 50;
  const bars1m = DAYS * 1440;
  const allTrades: TradeRow[] = [];

  for (const coin of coins) {
    const cfg = getPairConfig(coin);
    const t0 = Date.now();
    process.stdout.write(`${coin}: fetching 15m(${bars15}) 4h(${bars4h}) 1m(${bars1m}) ... `);
    const [raw15, k4h, k1m] = await Promise.all([
      fetchK(`${coin}_USDT`, "Min15", bars15),
      fetchK(`${coin}_USDT`, "Hour4", bars4h),
      fetchK(`${coin}_USDT`, "Min1", bars1m),
    ]);
    console.log(`done in ${((Date.now() - t0) / 1000).toFixed(0)}s (15m=${raw15.length}, 4h=${k4h.length}, 1m=${k1m.length})`);

    const k3m = agg(k1m, 3);
    const k15 = raw15.slice(250);
    if (k15.length < 4000 || k4h.length < 150) {
      console.log(`${coin}: SKIP — insufficient data`);
      continue;
    }

    const res = runBacktest(k15, k4h, {
      stopLossPercent: cfg.slPct * 100,
      takeProfitPercent: cfg.tpPct * 100,
      filterType: "macd",
      ema15m: 50,
      leverage: LEV,
      startingCapital: 150,
      riskPct: 0.025,
      tpMode: "rlock" as const,
      lockStartR: 3,
      maxTargetR: 8,
      klinesConfirm: k3m.length > 40 ? k3m : undefined,
      confirmEma: 31,
    });

    for (const t of res.trades) {
      allTrades.push({ coin, side: t.entrySignal.type, entryTime: t.entryTime, exitTime: t.exitTime, r: (t.pnlPercent ?? 0) / LEV, reason: t.reason ?? "open" });
    }
    const closed = res.trades.filter((t) => t.status === "closed");
    const wins = closed.filter((t) => (t.pnlPercent ?? 0) > 0).length;
    const gp = closed.filter((t) => (t.pnlPercent ?? 0) > 0).reduce((s, t) => s + (t.pnlPercent ?? 0), 0);
    const gl = Math.abs(closed.filter((t) => (t.pnlPercent ?? 0) <= 0).reduce((s, t) => s + (t.pnlPercent ?? 0), 0));
    console.log(`  → ${res.trades.length} trades · WR ${closed.length ? ((wins / closed.length) * 100).toFixed(1) : "0"}% · PF ${gl ? (gp / gl).toFixed(2) : "∞"} · final equity $${res.finalEquity.toFixed(0)} · maxDD −${res.maxDrawdown.toFixed(1)}%`);
  }

  if (allTrades.length === 0) { console.log("No trades collected."); return; }

  allTrades.sort((a, b) => a.entryTime - b.entryTime);
  const n = allTrades.length;
  const winsT = allTrades.filter((t) => t.r > 0);
  const days = (Date.now() - allTrades[0].entryTime) / 86400000;

  console.log(`\n════════════════════════════════════════`);
  console.log(`${DAYS}-DAY COMPOUND BACKTEST — MEXC FUTURES — 5-PAIR BOOK`);
  console.log(`════════════════════════════════════════\n`);
  console.log(`Period:       ${new Date(allTrades[0].entryTime).toISOString().slice(0, 10)} → now (${days.toFixed(0)} days)`);
  console.log(`Trades:       ${n} (~${(n / days).toFixed(2)}/day)`);
  console.log(`Win rate:     ${((winsT.length / n) * 100).toFixed(1)}%`);
  console.log(`Avg R/trade:  ${(allTrades.reduce((s, t) => s + t.r, 0) / n).toFixed(3)}R`);
  console.log(`Total R:      ${allTrades.reduce((s, t) => s + t.r, 0).toFixed(1)}R`);
  const longs = allTrades.filter((t) => t.side === "LONG");
  const shorts = allTrades.filter((t) => t.side === "SHORT");
  console.log(`Longs:        ${longs.length} · avg ${(longs.reduce((s, t) => s + t.r, 0) / longs.length).toFixed(2)}R`);
  console.log(`Shorts:       ${shorts.length} · avg ${(shorts.reduce((s, t) => s + t.r, 0) / shorts.length).toFixed(2)}R`);

  // Monthly equity checkpoints
  let eq = 150, peak = eq, maxDD = 0;
  const monthly: Record<string, number> = {};
  for (const t of allTrades) {
    eq += eq * 0.025 * t.r;
    peak = Math.max(peak, eq);
    maxDD = Math.max(maxDD, ((peak - eq) / peak) * 100);
    monthly[new Date(t.exitTime ?? t.entryTime).toISOString().slice(0, 7)] = eq;
  }
  console.log(`\nCompounded from $150 (2.5% risk/trade):`);
  for (const [m, v] of Object.entries(monthly)) console.log(`  End ${m}: $${v.toLocaleString("en-US", { maximumFractionDigits: 0 })}`);
  console.log(`  FINAL: $${eq.toLocaleString("en-US", { maximumFractionDigits: 0 })}`);
  console.log(`  Max drawdown: −${maxDD.toFixed(1)}%`);

  const flat = allTrades.reduce((s, t) => s + t.r * 150 * 0.025, 0);
  console.log(`\nFlat reference (no compounding): +$${flat.toFixed(0)} → $${(150 + flat).toFixed(0)}`);

  // First-90 vs second-90 comparison
  const mid = allTrades[0].entryTime + 90 * 86400000;
  const first = allTrades.filter((t) => t.entryTime < mid);
  const second = allTrades.filter((t) => t.entryTime >= mid);
  if (first.length && second.length) {
    const r1 = first.reduce((s, t) => s + t.r, 0), r2 = second.reduce((s, t) => s + t.r, 0);
    console.log(`\nEdge stability:`);
    console.log(`  First 90d:  ${first.length} trades · avg ${(r1 / first.length).toFixed(2)}R · total ${r1.toFixed(0)}R`);
    console.log(`  Second 90d: ${second.length} trades · avg ${(r2 / second.length).toFixed(2)}R · total ${r2.toFixed(0)}R`);
  }
}

main().catch((e) => { console.error("FAIL:", e.message); process.exit(1); });
