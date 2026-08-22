/** Fresh 90-day backtest on REAL MEXC futures data — current 5-pair book, exact bot strategy. */
import { runBacktest } from "./src/lib/backtest";
import { getPairConfig } from "./src/lib/pair-config";
import type { Kline } from "./src/lib/types";

const BASE = "https://contract.mexc.com";
const STEP_SEC: Record<string, number> = { Min15: 900, Min60: 3600, Hour4: 14400, Min1: 60 };
const LEV = 20; // R denominator (matches prior runs)
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function fetchK(symbol: string, interval: string, bars: number): Promise<Kline[]> {
  const out: Kline[] = [];
  let end = Math.floor(Date.now() / 1000);
  const step = STEP_SEC[interval];
  while (out.length < bars) {
    const start = end - 999 * step;
    let json: any = null;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const res = await fetch(`${BASE}/api/v1/contract/kline/${symbol}?interval=${interval}&start=${start}&end=${end}`);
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
    await sleep(250);
  }
  out.sort((a, b) => a.openTime - b.openTime);
  return out.filter((k) => k.closeTime <= Date.now()).slice(-bars);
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
  const allTrades: TradeRow[] = [];

  for (const coin of coins) {
    const cfg = getPairConfig(coin);
    const [raw15, k4h, k1m] = await Promise.all([
      fetchK(`${coin}_USDT`, "Min15", 8700),
      fetchK(`${coin}_USDT`, "Hour4", 700),
      fetchK(`${coin}_USDT`, "Min1", 45000),
    ]);
    const k3m = agg(k1m, 3);
    const k15 = raw15.slice(250);
    if (k15.length < 2000 || k4h.length < 100) {
      console.log(`${coin}: SKIP — insufficient data`);
      continue;
    }
    process.stdout.write(`${coin}: 15m=${k15.length} 4h=${k4h.length} 3m=${k3m.length} ... `);

    const res = runBacktest(k15, k4h, {
      stopLossPercent: cfg.slPct * 100,
      takeProfitPercent: cfg.tpPct * 100,
      filterType: "macd",
      ema15m: 50,
      leverage: LEV,
      startingCapital: 150,
      tpMode: "rlock" as const,
      lockStartR: 3,
      maxTargetR: 8,
      klinesConfirm: k3m.length > 40 ? k3m : undefined,
      confirmEma: 31,
    });

    for (const t of res.trades) {
      allTrades.push({
        coin,
        side: t.entrySignal.type,
        entryTime: t.entryTime,
        exitTime: t.exitTime,
        r: (t.pnlPercent ?? 0) / LEV,
        reason: t.reason ?? "open",
      });
    }

    // Per-pair summary
    const ts = res.trades;
    const closed = ts.filter((t) => t.status === "closed");
    const wins = closed.filter((t) => (t.pnlPercent ?? 0) > 0).length;
    const gp = closed.filter((t) => (t.pnlPercent ?? 0) > 0).reduce((s, t) => s + (t.pnlPercent ?? 0), 0);
    const gl = Math.abs(closed.filter((t) => (t.pnlPercent ?? 0) <= 0).reduce((s, t) => s + (t.pnlPercent ?? 0), 0));
    console.log(`${ts.length} trades · WR ${(ts.length ? (wins / closed.length) * 100 : 0).toFixed(1)}% · PF ${gl ? gp / gl : 99} · maxDD ${(res.maxDrawdown * 100 / 100).toFixed(1)}%`);
    await sleep(1000);
  }

  // ── Combined portfolio ──
  allTrades.sort((a, b) => a.entryTime - b.entryTime);
  console.log(`\n════════════════════════════════════════`);
  console.log(`90-DAY BACKTEST — MEXC FUTURES LIVE DATA — 5-PAIR BOOK`);
  console.log(`════════════════════════════════════════\n`);

  const n = allTrades.length;
  const winsT = allTrades.filter((t) => t.r > 0);
  const lossesT = allTrades.filter((t) => t.r <= 0);
  const totR = allTrades.reduce((s, t) => s + t.r, 0);
  const avgR = totR / n;
  const longs = allTrades.filter((t) => t.side === "LONG");
  const shorts = allTrades.filter((t) => t.side === "SHORT");
  const days = (Date.now() - allTrades[0]?.entryTime!) / 86400000;

  console.log(`Period:          ${new Date(allTrades[0].entryTime).toISOString().slice(0, 10)} → ${new Date().toISOString().slice(0, 10)} (${days.toFixed(0)} days)`);
  console.log(`Total trades:    ${n}  (~${(n / days).toFixed(2)}/day)`);
  console.log(`Win rate:        ${((winsT.length / n) * 100).toFixed(1)}%  (${winsT.length}W / ${lossesT.length}L)`);
  console.log(`Avg R/trade:     ${avgR >= 0 ? "+" : ""}${avgR.toFixed(3)}R`);
  console.log(`Total R:         ${totR >= 0 ? "+" : ""}${totR.toFixed(1)}R`);
  console.log(`Longs:           ${longs.length} trades · avg ${(longs.reduce((s, t) => s + t.r, 0) / longs.length).toFixed(2)}R`);
  console.log(`Shorts:          ${shorts.length} trades · avg ${(shorts.reduce((s, t) => s + t.r, 0) / shorts.length).toFixed(2)}R`);
  console.log(`Full 8R runners: ${allTrades.filter((t) => t.reason.includes("8R") || t.reason.toLowerCase().includes("target")).length}`);

  // Exit reason breakdown
  const byReason: Record<string, number> = {};
  for (const t of allTrades) byReason[t.reason] = (byReason[t.reason] || 0) + 1;
  console.log(`\nExit breakdown:`);
  for (const [r, c] of Object.entries(byReason)) console.log(`  ${r}: ${c} (${((c / n) * 100).toFixed(0)}%)`);

  // Per pair table
  console.log(`\nPer pair:`);
  console.log(`${"Pair".padEnd(9)} ${"Trades".padStart(6)} ${"WR%".padStart(6)} ${"AvgR".padStart(8)} ${"TotalR".padStart(9)} ${"Best".padStart(7)} ${"Worst".padStart(7)}`);
  for (const coin of coins) {
    const ts = allTrades.filter((t) => t.coin === coin);
    if (!ts.length) continue;
    const w = ts.filter((t) => t.r > 0).length;
    const avg = ts.reduce((s, t) => s + t.r, 0) / ts.length;
    const best = Math.max(...ts.map((t) => t.r));
    const worst = Math.min(...ts.map((t) => t.r));
    console.log(`${coin.padEnd(9)} ${String(ts.length).padStart(6)} ${((w / ts.length) * 100).toFixed(1).padStart(6)} ${(avg >= 0 ? "+" : "") + avg.toFixed(2) + "R"} ${(ts.reduce((s, t) => s + t.r, 0)).toFixed(1) + "R"}.padStart`.replace(".padStart", "").padEnd(9) + ` ${(best >= 0 ? "+" : "") + best.toFixed(1)}R`.padStart(8) + ` ${(worst >= 0 ? "+" : "") + worst.toFixed(1)}R`.padStart(8));
  }

  // ── Compounded equity from $150, 2.5% risk per trade ──
  let eq = 150;
  let peak = eq, maxDDpct = 0;
  const checkpoints: Record<string, number> = {};
  for (const t of allTrades) {
    const riskAmt = eq * 0.025; // SL is 1R
    eq += t.r * riskAmt;
    peak = Math.max(peak, eq);
    maxDDpct = Math.max(maxDDpct, ((peak - eq) / peak) * 100);
    const month = new Date(t.exitTime ?? t.entryTime).toISOString().slice(0, 7);
    checkpoints[month] = eq;
  }
  console.log(`\nCompounded from $150 (2.5% risk/trade, fixed-fractional):`);
  for (const [m, v] of Object.entries(checkpoints)) console.log(`  End ${m}: $${v.toLocaleString("en-US", { maximumFractionDigits: 0 })}`);
  console.log(`  FINAL: $${eq.toLocaleString("en-US", { maximumFractionDigits: 0 })}`);
  console.log(`  Max drawdown: −${maxDDpct.toFixed(1)}%`);

  // Non-compounded at flat $150 sizing reference
  const flatPnl = allTrades.reduce((s, t) => s + (t.r * 150 * 0.025), 0);
  console.log(`\nFlat-sizing reference ($150 acct, $3.75 risk/trade, no compounding): +$${flatPnl.toFixed(0)} → final $${(150 + flatPnl).toFixed(0)}`);
}

main().catch((e) => { console.error("FAIL:", e.message); process.exit(1); });
