/**
 * Candidate evaluation: find a SOL-like replacement for ONDO.
 * Fetches 90d (+30d warmup) of 15m & 4H MEXC data per candidate,
 * runs the exact current strategy backtest WITH friction, and
 * compares vs the incumbent ONDO.
 */
import { runBacktest } from "./src/lib/backtest";
import { getPairConfig } from "./src/lib/pair-config";
import type { Kline } from "./src/lib/types";
import * as fs from "fs";

const BASE = "https://contract.mexc.com";
const STEP: Record<string, number> = { Min15: 900, Hour4: 14400 };

async function fetchMexc(symbol: string, interval: string, startSec: number, endSec: number): Promise<Kline[]> {
  const step = STEP[interval];
  const out: Kline[] = [];
  let end = endSec;
  for (;;) {
    const start = Math.max(startSec, end - 999 * step);
    const url = `${BASE}/api/v1/contract/kline/${symbol}?interval=${interval}&start=${start}&end=${end}`;
    let json: any;
    for (let a = 0; a < 3; a++) {
      try {
        const res = await fetch(url);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        json = await res.json();
        break;
      } catch (e) {
        if (a === 2) throw e;
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
    if (!json.success) throw new Error(`MEXC error ${symbol} ${interval}: ${json.message}`);
    const d = json.data;
    const n = d.time?.length ?? 0;
    if (n === 0) break;
    for (let i = 0; i < n; i++) {
      out.push({
        openTime: d.time[i] * 1000,
        open: d.open[i], high: d.high[i], low: d.low[i], close: d.close[i],
        volume: d.vol[i], closeTime: d.time[i] * 1000 + step * 1000,
        quoteVolume: d.amount?.[i] ?? 0, trades: 0, isClosed: true,
      });
    }
    if (start <= startSec || n < 999) break;
    end = start - 1;
    await new Promise((r) => setTimeout(r, 120)); // polite rate limit
  }
  out.sort((a, b) => a.openTime - b.openTime);
  return out;
}

const CANDIDATES = ["HYPE", "ZEC", "DOGE", "XRP", "ADA", "AAVE", "LTC", "BCH", "ATOM", "APT", "ARB", "OP", "UNI", "FIL", "STX", "DASH", "1000BONK", "FARTCOIN", "TRUMPOFFICIAL", "XAU", "SPX500", "EUR", "USOIL", "MUSTOCK", "SNDKSTOCK"];;
const INCUMBENT = ["INJ"]; // baseline for comparison
const ALL = [...INCUMBENT, ...CANDIDATES];
const DAYS = 90;
const START = 150;

async function load(coin: string): Promise<{ k15: Kline[]; k4h: Kline[]; ok: boolean }> {
  const f15 = `/tmp/cand-${coin}-Min15.json`;
  const f4h = `/tmp/cand-${coin}-Hour4.json`;
  if (fs.existsSync(f15) && fs.existsSync(f4h)) {
    return { k15: JSON.parse(fs.readFileSync(f15, "utf8")), k4h: JSON.parse(fs.readFileSync(f4h, "utf8")), ok: true };
  }
  try {
    const now = Math.floor(Date.now() / 1000);
    const start = now - (DAYS + 30) * 86400;
    const [k15, k4h] = await Promise.all([
      fetchMexc(`${coin}_USDT`, "Min15", start, now),
      fetchMexc(`${coin}_USDT`, "Hour4", start, now),
    ]);
    if (k15.length < 2000) return { k15: [], k4h: [], ok: false };
    fs.writeFileSync(f15, JSON.stringify(k15));
    fs.writeFileSync(f4h, JSON.stringify(k4h));
    return { k15, k4h, ok: true };
  } catch (e: any) {
    console.log(`  !! fetch failed for ${coin}: ${e.message}`);
    return { k15: [], k4h: [], ok: false };
  }
}

console.log("═".repeat(96));
console.log(`  CANDIDATE EVALUATION — replace ONDO · $150 · risk 2.5% · 90d · full friction`);
console.log("═".repeat(96));

interface Row { coin: string; trades: number; wr: number; pf: number; final: number; dd: number }
const results: Row[] = [];

for (const coin of ALL) {
  process.stdout.write(`loading ${coin}... `);
  const { k15, k4h, ok } = await load(coin);
  if (!ok) { console.log("SKIP"); continue; }
  console.log(`${k15.length} bars`);

  const cfg = getPairConfig(coin);
  const startMs = Date.now() - DAYS * 86400_000;
  const t15 = k15.filter((k) => k.closeTime >= startMs);
  const t4h = k4h.filter((k) => k.closeTime >= startMs - 30 * 86400_000);
  // coverage check: does this coin have a full ~90d of history on MEXC?
  const firstBar = t15[0]?.openTime ?? 0;
  const coverageDays = (Date.now() - firstBar) / 86400_000;

  const pump = coin === "PUMPFUN";
  const r = runBacktest(t15, t4h, {
    ...cfg,
    pivotLookback: 4,
    stopLossPercent: cfg.slPct * 100,
    takeProfitPercent: cfg.tpPct * 100,
    filterType: "macd",
    ema15m: cfg.ema15m,
    leverage: 50,
    startingCapital: START,
    riskPct: cfg.riskPct,
    tpMode: "rlock",
    lockStartR: 3,
    maxTargetR: 8,
    entrySlipPct: pump ? 0.08 : 0.03,
    exitSlipPct: pump ? 0.10 : 0.05,
    fundingPctPer8h: 0.01,
  });

  results.push({ coin, trades: r.totalTrades, wr: r.winRate, pf: r.profitFactor, final: r.finalEquity, dd: r.maxDrawdown });
  console.log(`  ${coin.padEnd(6)} hist=${coverageDays.toFixed(0)}d | trades ${r.totalTrades} | WR ${r.winRate.toFixed(1)}% | PF ${r.profitFactor.toFixed(2)} | final $${r.finalEquity.toFixed(2)} | MaxDD -${r.maxDrawdown.toFixed(1)}%`);
}

console.log("\n" + "═".repeat(96));
const sorted = [...results].sort((a, b) => b.final - a.final);
console.log("RANKED by final equity:");
for (const x of sorted) {
  console.log(`  ${x.coin.padEnd(6)} $${x.final.toFixed(2).padStart(9)}  WR ${x.wr.toFixed(1).padStart(5)}%  PF ${x.pf.toFixed(2)}  DD -${x.dd.toFixed(1)}%  (${x.trades} trades)`);
}
