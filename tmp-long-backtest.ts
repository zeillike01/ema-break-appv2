/** Long-horizon compound backtest — OKX data (temporary, session-only).
 *  15m/4h: MEXC first, OKX fallback. 3m confirm: OKX native.
 *  Incremental cache: each run only fetches what's missing, so 185d → 365d → 730d reuse prior data.
 *  Usage: DAYS=365 bun tmp-long-backtest.ts
 */
import { runBacktest } from "./src/lib/backtest";
import { getPairConfig } from "./src/lib/pair-config";
import type { Kline } from "./src/lib/types";
import * as fs from "fs";

const MEXC = "https://contract.mexc.com";
const OKX = "https://www.okx.com";
const LEV = 20;
const DAYS = Number(process.env.DAYS ?? 365);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const okxInst = (coin: string) => `${({ PUMPFUN: "PUMP" } as Record<string, string>)[coin] ?? coin}-USDT-SWAP`;
const okxBar = (iv: string) => iv === "Min15" ? "15m" : iv === "Hour4" ? "4H" : iv === "Min1" ? "1m" : iv;

// ── paced OKX chunk fetcher (shared rate limiter) ──
let lastReqAt = 0;
async function okxGet(path: string): Promise<any[] | null> {
  for (let attempt = 0; attempt < 6; attempt++) {
    const wait = lastReqAt + 110 - Date.now();
    if (wait > 0) await sleep(wait);
    lastReqAt = Date.now();
    try {
      const res = await fetch(`${OKX}${path}`);
      if (res.status === 429) { await sleep(2000 * (attempt + 1)); continue; }
      const j = await res.json();
      if (j.code === "0") return j.data ?? [];
      if (j.code !== "0") { console.error(`  okx: ${j.msg}`); return null; }
    } catch { await sleep(1500 * (attempt + 1)); }
  }
  return null;
}

function rowsToKlines(rows: [number, string[]][]): Kline[] {
  return rows.sort((a, b) => a[0] - b[0]).map(([ts, r]) => ({
    openTime: ts, open: Number(r[1]), high: Number(r[2]), low: Number(r[3]), close: Number(r[4]),
    volume: Number(r[5]), closeTime: ts + 1, quoteVolume: 0, trades: 0, isClosed: true,
  }));
}

/** Fetch OKX candles for inst/bar back to `days`, incrementally extending an existing cache. */
async function fetchOkx(coin: string, bar: string, days: number): Promise<Kline[]> {
  const cp = `/tmp/okx-${coin}-${bar}.json`;
  let have: Kline[] = fs.existsSync(cp) ? JSON.parse(fs.readFileSync(cp, "utf8")) : [];
  const end = Date.now();
  const startTs = end - days * 86400000;
  const stepMs = { "3m": 180000, "15m": 900000, "4H": 14400000 }[bar] ?? 180000;
  const perReq = bar === "4H" ? 100 : 100;

  // trim stale tail (keep everything older than 1h to avoid partial candles)
  have = have.filter((k) => k.openTime < end - 3600000);
  const oldest = have.length ? have[0].openTime : end;
  if (oldest <= startTs) { fs.writeFileSync(cp, JSON.stringify(have)); return have; }

  const targets: number[] = [];
  for (let t = Math.min(oldest, end); t > startTs; t -= perReq * stepMs) targets.push(t);
  const results = new Map<number, string[]>();
  let idx = 0, done = 0;

  function flush() {
    const fresh = rowsToKlines([...results.entries()].map(([ts, r]) => [ts, r] as [number, string[]]));
    const mergedMap = new Map<number, Kline>();
    for (const k of [...have, ...fresh]) mergedMap.set(k.openTime, k);
    fs.writeFileSync(cp, JSON.stringify([...mergedMap.values()].sort((a, b) => a.openTime - b.openTime)));
  }

  async function worker() {
    while (true) {
      const i = idx++;
      if (i >= targets.length) return;
      const after = targets[i];
      const data = await okxGet(`/api/v5/market/history-candles?instId=${okxInst(coin)}&bar=${bar}&after=${after}&limit=100`);
      if (data) for (const r of data) results.set(Number(r[0]), r as string[]);
      done++;
      if (done % 200 === 0) { process.stdout.write(`[${coin}/${bar} ${Math.round((done / targets.length) * 100)}%]`); flush(); }
    }
  }
  await Promise.all(Array.from({ length: 3 }, worker));

  flush();
  const finalMap = new Map<number, Kline>();
  for (const k of have) finalMap.set(k.openTime, k);
  for (const [ts, r] of results.entries()) {
    finalMap.set(ts, { openTime: ts, open: Number(r[1]), high: Number(r[2]), low: Number(r[3]), close: Number(r[4]), volume: Number(r[5]), closeTime: ts + stepMs, quoteVolume: 0, trades: 0, isClosed: true });
  }
  return [...finalMap.values()].sort((a, b) => a.openTime - b.openTime);
}

// ── MEXC fetch (cache-first) for 15m/4h ──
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

interface TradeRow { coin: string; side: string; entryTime: number; exitTime: number | null; r: number; reason: string }

async function main() {
  console.log(`═══ ${DAYS}-day compound backtest — OKX data (session-only) ═══\n`);
  const coins = (process.env.COINS ?? "SOL,NEAR,ONDO,DOT,PUMPFUN").split(",");
  const bars15 = DAYS * 96 + 300;
  const bars4h = DAYS * 6 + 50;
  const allTrades: TradeRow[] = [];

  for (const coin of coins) {
    const cfg = getPairConfig(coin);
    const t0 = Date.now();
    process.stdout.write(`${coin}: `);
    const [k3m, k15o, k4ho] = await Promise.all([
      fetchOkx(coin, "3m", DAYS + 5),
      fetchOkx(coin, "15m", DAYS + 5),
      fetchOkx(coin, "4H", DAYS + 5),
    ]);
    let raw15 = k15o, k4h = k4ho;
    if (raw15.length < DAYS * 90) { // OKX short? try MEXC
      raw15 = await fetchMexc(`${coin}_USDT`, "Min15", bars15);
    }
    if (k4h.length < DAYS * 5) {
      k4h = await fetchMexc(`${coin}_USDT`, "Hour4", bars4h);
    }
    console.log(`3m=${k3m.length} 15m=${raw15.length} 4h=${k4h.length} (${((Date.now() - t0) / 1000).toFixed(0)}s)`);

    const k15 = raw15.slice(250);
    if (k15.length < 4000 || k4h.length < 150) { console.log(`${coin}: SKIP — insufficient data`); continue; }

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
      klinesConfirm: k3m.length > 5000 ? k3m : undefined,
      confirmEma: 31,
    });

    for (const t of res.trades) {
      allTrades.push({ coin, side: t.entrySignal.type, entryTime: t.entryTime, exitTime: t.exitTime, r: (t.pnlPercent ?? 0) / LEV, reason: t.reason ?? "open" });
    }
    const closed = res.trades.filter((t) => t.status === "closed");
    const wins = closed.filter((t) => (t.pnlPercent ?? 0) > 0).length;
    console.log(`  → ${res.trades.length} trades · WR ${closed.length ? ((wins / closed.length) * 100).toFixed(1) : "0"}% · final $${res.finalEquity.toFixed(0)} · maxDD −${res.maxDrawdown.toFixed(1)}%`);
  }

  if (!allTrades.length) { console.log("No trades."); return; }
  allTrades.sort((a, b) => a.entryTime - b.entryTime);
  const n = allTrades.length;
  const winsT = allTrades.filter((t) => t.r > 0);
  const days = (Date.now() - allTrades[0].entryTime) / 86400000;

  console.log(`\n════════════════════════════════════════`);
  console.log(`${DAYS}-DAY COMPOUND BACKTEST — FULLY CONFIRMED (OKX)`);
  console.log(`════════════════════════════════════════\n`);
  console.log(`Period:       ${new Date(allTrades[0].entryTime).toISOString().slice(0, 10)} → now (${days.toFixed(0)} days)`);
  console.log(`Trades:       ${n} (~${(n / days).toFixed(2)}/day)`);
  console.log(`Win rate:     ${((winsT.length / n) * 100).toFixed(1)}%`);
  console.log(`Avg R/trade:  ${(allTrades.reduce((s, t) => s + t.r, 0) / n).toFixed(3)}R`);
  console.log(`Total R:      ${allTrades.reduce((s, t) => s + t.r, 0).toFixed(1)}R`);
  const longs = allTrades.filter((t) => t.side === "LONG");
  const shorts = allTrades.filter((t) => t.side === "SHORT");
  console.log(`Longs/Shorts: ${longs.length} @ ${(longs.reduce((s, t) => s + t.r, 0) / longs.length).toFixed(2)}R · ${shorts.length} @ ${(shorts.reduce((s, t) => s + t.r, 0) / shorts.length).toFixed(2)}R`);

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

  // Year-over-year edge stability
  const yearMs = 365 * 86400000;
  const y1 = allTrades.filter((t) => t.entryTime < Date.now() - yearMs);
  const y2 = allTrades.filter((t) => t.entryTime >= Date.now() - yearMs);
  if (y1.length && y2.length) {
    const r1 = y1.reduce((s, t) => s + t.r, 0), r2 = y2.reduce((s, t) => s + t.r, 0);
    console.log(`\nEdge stability:`);
    console.log(`  Older year: ${y1.length} trades · avg ${(r1 / y1.length).toFixed(2)}R · total ${r1.toFixed(0)}R`);
    console.log(`  Recent year:${y2.length} trades · avg ${(r2 / y2.length).toFixed(2)}R · total ${r2.toFixed(0)}R`);
  }
}

main().catch((e) => { console.error("FAIL:", e.message); process.exit(1); });
