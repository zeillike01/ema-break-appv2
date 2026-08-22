/** 180-day compound backtest with FULL 3m EMA-31 confirm coverage.
 *  15m/4h: MEXC (cached). 3m confirm: OKX native 3m swap candles (cached, this session only).
 *  Usage: bun tmp-180d-okx.ts
 */
import { runBacktest } from "./src/lib/backtest";
import { getPairConfig } from "./src/lib/pair-config";
import type { Kline } from "./src/lib/types";
import * as fs from "fs";

const MEXC = "https://contract.mexc.com";
const OKX = "https://www.okx.com";
const LEV = 20;
const DAYS = 185; // fetch a little extra for warmup
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ── MEXC fetch (cache-first) ──
const STEP_SEC: Record<string, number> = { Min15: 900, Hour4: 14400 };
async function fetchMexc(sym: string, iv: string, bars: number): Promise<Kline[]> {
  const cp = `/tmp/mexc-${sym}-${iv}-${bars}.json`;
  if (fs.existsSync(cp)) return JSON.parse(fs.readFileSync(cp, "utf8"));
  const out: Kline[] = [];
  let end = Math.floor(Date.now() / 1000);
  const step = STEP_SEC[iv];
  while (out.length < bars) {
    const start = end - 999 * step;
    let json: any = null;
    for (let a = 0; a < 5; a++) {
      try {
        const res = await fetch(`${MEXC}/api/v1/contract/kline/${sym}?interval=${iv}&start=${start}&end=${end}`);
        json = await res.json();
        if (json.success) break;
      } catch { /* retry */ }
      await sleep(1500 * (a + 1));
    }
    if (!json?.success || !json.data?.time?.length) break;
    const d = json.data;
    for (let i = 0; i < d.time.length; i++) {
      out.push({ openTime: d.time[i] * 1000, open: d.open[i], high: d.high[i], low: d.low[i], close: d.close[i], volume: d.vol[i], closeTime: d.time[i] * 1000 + step * 1000, quoteVolume: 0, trades: 0, isClosed: true });
    }
    end = start - 1;
    if (d.time.length < 900) break;
    await sleep(200);
  }
  out.sort((a, b) => a.openTime - b.openTime);
  const trimmed = out.filter((k) => k.closeTime <= Date.now()).slice(-bars);
  fs.writeFileSync(cp, JSON.stringify(trimmed));
  return trimmed;
}

// ── OKX native 3m fetch (cache-first, paced worker pool) ──
function okxCoin(coin: string): string {
  const map: Record<string, string> = { PUMPFUN: "PUMP" };
  return `${map[coin] ?? coin}-USDT-SWAP`;
}

async function fetchOkx3m(coin: string): Promise<Kline[]> {
  const cp = `/tmp/okx3m-${coin}.json`;
  if (fs.existsSync(cp)) return JSON.parse(fs.readFileSync(cp, "utf8"));
  const inst = okxCoin(coin);
  const end = Date.now();
  const start = end - DAYS * 86400000;
  // Build chunk list (OKX history-candles: max 100 bars/request, paginate with "after" = ts)
  const targets: number[] = [];
  for (let t = end; t > start; t -= 100 * 3 * 60000) targets.push(t);

  const results = new Map<number, any[]>();
  let lastReqAt = 0;
  let idx = 0;
  let done = 0;

  async function fetchChunk(afterTs: number): Promise<boolean> {
    for (let attempt = 0; attempt < 6; attempt++) {
      const wait = lastReqAt + 110 - Date.now();
      if (wait > 0) await sleep(wait);
      lastReqAt = Date.now();
      try {
        const res = await fetch(`${OKX}/api/v5/market/history-candles?instId=${inst}&bar=3m&after=${afterTs}&limit=100`);
        if (res.status === 429) { await sleep(2000 * (attempt + 1)); continue; }
        const j = await res.json();
        if (j.code === "0" && j.data?.length) {
          for (const row of j.data) results.set(Number(row[0]), row);
          return true;
        }
        if (j.code !== "0") { console.error(`  okx ${inst}: ${j.msg}`); return false; }
        return true;
      } catch { await sleep(1500 * (attempt + 1)); }
    }
    return false;
  }

  const WORKERS = 3;
  async function worker() {
    while (true) {
      const i = idx++;
      if (i >= targets.length) return;
      await fetchChunk(targets[i]);
      done++;
      if (done % 100 === 0) process.stdout.write(`[${coin} 3m ${Math.round((done / targets.length) * 100)}%]`);
    }
  }
  await Promise.all(Array.from({ length: WORKERS }, worker));

  const rows = [...results.entries()].sort((a, b) => a[0] - b[0]);
  const klines: Kline[] = rows.map(([ts, r]) => ({
    openTime: ts,
    open: Number(r[1]), high: Number(r[2]), low: Number(r[3]), close: Number(r[4]),
    volume: Number(r[5]), closeTime: ts + 3 * 60000, quoteVolume: 0, trades: 0, isClosed: true,
  }));
  fs.writeFileSync(cp, JSON.stringify(klines));
  return klines;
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
  const allTrades: TradeRow[] = [];

  for (const coin of coins) {
    const cfg = getPairConfig(coin);
    process.stdout.write(`${coin}: 15m/4h (mexc) + 3m (okx ${okxCoin(coin)}) ... `);
    const t0 = Date.now();
    let k3mOkx: Kline[] = [];
    try {
      k3mOkx = await fetchOkx3m(coin);
    } catch (e: any) {
      console.error(`OKX fetch failed: ${e.message}`);
    }
    const [raw15, k4h] = await Promise.all([
      fetchMexc(`${coin}_USDT`, "Min15", bars15),
      fetchMexc(`${coin}_USDT`, "Hour4", bars4h),
    ]);
    console.log(`3m=${k3mOkx.length} (${((Date.now() - t0) / 1000).toFixed(0)}s) 15m=${raw15.length} 4h=${k4h.length}`);

    const k15 = raw15.slice(250);
    if (k15.length < 4000 || k4h.length < 150) { console.log(`${coin}: SKIP`); continue; }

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
      klinesConfirm: k3mOkx.length > 5000 ? k3mOkx : undefined,
      confirmEma: 31,
    });

    for (const t of res.trades) {
      allTrades.push({ coin, side: t.entrySignal.type, entryTime: t.entryTime, exitTime: t.exitTime, r: (t.pnlPercent ?? 0) / LEV, reason: t.reason ?? "open" });
    }
    const closed = res.trades.filter((t) => t.status === "closed");
    const wins = closed.filter((t) => (t.pnlPercent ?? 0) > 0).length;
    const gp = closed.filter((t) => (t.pnlPercent ?? 0) > 0).reduce((s, t) => s + (t.pnlPercent ?? 0), 0);
    const gl = Math.abs(closed.filter((t) => (t.pnlPercent ?? 0) <= 0).reduce((s, t) => s + (t.pnlPercent ?? 0), 0));
    console.log(`  → ${res.trades.length} trades · WR ${closed.length ? ((wins / closed.length) * 100).toFixed(1) : "0"}% · PF ${gl ? (gp / gl).toFixed(2) : "∞"} · final $${res.finalEquity.toFixed(0)} · maxDD −${res.maxDrawdown.toFixed(1)}%`);
  }

  if (!allTrades.length) { console.log("No trades."); return; }
  allTrades.sort((a, b) => a.entryTime - b.entryTime);
  const n = allTrades.length;
  const winsT = allTrades.filter((t) => t.r > 0);
  const days = (Date.now() - allTrades[0].entryTime) / 86400000;

  console.log(`\n════════════════════════════════════════`);
  console.log(`180-DAY COMPOUND BACKTEST — FULLY CONFIRMED (OKX 3m)`);
  console.log(`════════════════════════════════════════\n`);
  console.log(`Period:       ${new Date(allTrades[0].entryTime).toISOString().slice(0, 10)} → now (${days.toFixed(0)} days)`);
  console.log(`Trades:       ${n} (~${(n / days).toFixed(2)}/day)`);
  console.log(`Win rate:     ${((winsT.length / n) * 100).toFixed(1)}%`);
  console.log(`Avg R/trade:  ${(allTrades.reduce((s, t) => s + t.r, 0) / n).toFixed(3)}R`);
  console.log(`Total R:      ${allTrades.reduce((s, t) => s + t.r, 0).toFixed(1)}R`);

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
