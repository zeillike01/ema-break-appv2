/** 2H vs 4H MACD filter — WITH 3m EMA 31 confirm, retries + pacing */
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
  interface Row { coin: string; tf: string; n: number; wr: number; avgR: number; totR: number }
  const rows: Row[] = [];

  for (const coin of coins) {
    const cfg = getPairConfig(coin);
    const [k15, k1h, k4h, k1m] = await Promise.all([
      fetchK(`${coin}_USDT`, "Min15", 8700),
      fetchK(`${coin}_USDT`, "Min60", 5200),
      fetchK(`${coin}_USDT`, "Hour4", 700),
      fetchK(`${coin}_USDT`, "Min1", 45000),
    ]);
    const k3m = agg(k1m, 3);
    const k2h = agg(k1h.filter((x) => x.closeTime <= Date.now()), 2);
    if (k15.length < 2000 || k2h.length < 200 || k4h.length < 100) {
      console.log(`${coin}: SKIP — insufficient data (15m=${k15.length}, 2h=${k2h.length}, 4h=${k4h.length})`);
      continue;
    }
    process.stdout.write(`${coin}: 2h=${k2h.length}, 3m=${k3m.length} | `);

    for (const [tf, htf] of [["2H", k2h], ["4H", k4h]] as const) {
      const res = runBacktest(k15, htf, {
        stopLossPercent: cfg.slPct * 100,
        takeProfitPercent: cfg.tpPct * 100,
        filterType: "macd",
        ema15m: cfg.ema15m,
        leverage: 20,
        startingCapital: 150,
        tpMode: "rlock" as const,
        lockStartR: 3,
        maxTargetR: 8,
        klinesConfirm: k3m.length > 40 ? k3m : undefined,
        confirmEma: cfg.confirmEma || 31,
      });
      const ts = res.trades;
      const w = ts.filter((t) => (t.pnlPercent ?? 0) > 0).length;
      const rs = ts.map((t) => (t.pnlPercent ?? 0) / 20);
      rows.push({ coin, tf, n: ts.length, wr: ts.length ? (w / ts.length) * 100 : 0, avgR: rs.length ? rs.reduce((s, r) => s + r, 0) / rs.length : 0, totR: rs.reduce((s, r) => s + r, 0) });
    }
    console.log("done");
    await sleep(1000);
  }

  console.log(`\n2H vs 4H MACD — WITH 3m EMA 31 CONFIRM ON BOTH:\n`);
  console.log(`${"Coin".padEnd(9)} ${"TF".padStart(3)} ${"Trades".padStart(7)} ${"WR%".padStart(6)} ${"AvgR".padStart(9)} ${"TotalR".padStart(9)}`);
  for (const r of rows) {
    console.log(`${r.coin.padEnd(9)} ${r.tf.padStart(3)} ${String(r.n).padStart(7)} ${r.wr.toFixed(1).padStart(6)} ${(r.avgR >= 0 ? "+" : "") + r.avgR.toFixed(2) + "R"}       ${(r.totR >= 0 ? "+" : "") + r.totR.toFixed(1) + "R"}`);
  }
  for (const tf of ["2H", "4H"]) {
    const t = rows.filter((r) => r.tf === tf);
    const sum = t.reduce((s, r) => s + r.totR, 0);
    const avg = t.reduce((s, r) => s + r.avgR * r.n, 0) / t.reduce((s, r) => s + r.n, 0);
    console.log(`${("TOTAL " + tf).padEnd(9)}     ${String(t.reduce((s, r) => s + r.n, 0)).padStart(7)} ${avg.toFixed(2) + "R"}       ${sum >= 0 ? "+" : ""}${sum.toFixed(1) + "R"}`);
  }
}

main().catch((e) => { console.error("FAIL:", e.message); process.exit(1); });
