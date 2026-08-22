/** 15m EMA sweep — 21 / 31 / 41 / 50 — FULL strategy (4H MACD filter + 3m EMA 31 confirm), retries + pacing */
import { runBacktest } from "./src/lib/backtest";
import { getPairConfig } from "./src/lib/pair-config";
import type { Kline } from "./src/lib/types";

const BASE = "https://contract.mexc.com";
const STEP_SEC: Record<string, number> = { Min15: 900, Min60: 3600, Hour4: 14400, Min1: 60 };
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
    await sleep(250); // pace requests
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

async function main() {
  const coins = ["SOL", "NEAR", "ONDO", "DOT", "PUMPFUN"];
  const EMAS = [21, 31, 41, 50];
  interface Row { coin: string; ema: number; n: number; wr: number; avgR: number; totR: number }
  const rows: Row[] = [];

  for (const coin of coins) {
    const cfg = getPairConfig(coin);
    const [k15, k4h, k1m] = await Promise.all([
      fetchK(`${coin}_USDT`, "Min15", 8700),
      fetchK(`${coin}_USDT`, "Hour4", 700),
      fetchK(`${coin}_USDT`, "Min1", 45000),
    ]);
    const k3m = agg(k1m, 3);
    if (k15.length < 2000 || k4h.length < 100) {
      console.log(`${coin}: SKIP — insufficient data (15m=${k15.length}, 4h=${k4h.length})`);
      continue;
    }
    process.stdout.write(`${coin}: 15m=${k15.length}, 4h=${k4h.length}, 3m=${k3m.length} | `);

    for (const ema of EMAS) {
      // Extra warmup trim so every EMA gets identical candle windows
      const warm = Math.max(...EMAS) * 5;
      const k15 = k15.slice(warm);

      const res = runBacktest(k15, k4h, {
        stopLossPercent: cfg.slPct * 100,
        takeProfitPercent: cfg.tpPct * 100,
        filterType: "macd",
        ema15m: ema,
        leverage: 20,
        startingCapital: 150,
        tpMode: "rlock" as const,
        lockStartR: 3,
        maxTargetR: 8,
        klinesConfirm: k3m.length > 40 ? k3m : undefined,
        confirmEma: 31,
      });
      const ts = res.trades;
      const w = ts.filter((t) => (t.pnlPercent ?? 0) > 0).length;
      const rs = ts.map((t) => (t.pnlPercent ?? 0) / 20);
      rows.push({ coin, ema, n: ts.length, wr: ts.length ? (w / ts.length) * 100 : 0, avgR: rs.length ? rs.reduce((s, r) => s + r, 0) / rs.length : 0, totR: rs.reduce((s, r) => s + r, 0) });
    }
    console.log("done");
    await sleep(1000);
  }

  console.log(`\n15m EMA SWEEP (21/31/41/50) — FULL STRATEGY: 4H MACD filter + 3m EMA 31 confirm:\n`);
  console.log(`${"Coin".padEnd(9)} ${"EMA".padStart(4)} ${"Trades".padStart(7)} ${"WR%".padStart(6)} ${"AvgR".padStart(9)} ${"TotalR".padStart(9)}`);
  for (const r of rows) {
    console.log(`${r.coin.padEnd(9)} ${String(r.ema).padStart(4)} ${String(r.n).padStart(7)} ${r.wr.toFixed(1).padStart(6)} ${(r.avgR >= 0 ? "+" : "") + r.avgR.toFixed(2) + "R"}       ${(r.totR >= 0 ? "+" : "") + r.totR.toFixed(1) + "R"}`);
  }
  console.log("");
  for (const ema of EMAS) {
    const t = rows.filter((r) => r.ema === ema);
    const sum = t.reduce((s, r) => s + r.totR, 0);
    const avg = t.reduce((s, r) => s + r.avgR * r.n, 0) / t.reduce((s, r) => s + r.n, 0);
    console.log(`${("TOTAL EMA" + ema).padEnd(11)} ${String(t.reduce((s, r) => s + r.n, 0)).padStart(7)} ${(avg >= 0 ? "+" : "") + avg.toFixed(2) + "R"}       ${sum >= 0 ? "+" : ""}${sum.toFixed(1) + "R"}`);
  }
}

main().catch((e) => { console.error("FAIL:", e.message); process.exit(1); });
