/**
 * DAILY-BEHAVIOR PROFILER — how coins actually move day to day.
 *
 * Not a strategy backtest. Measures raw price-action traits over the last
 * ~150 days (4h candles, grouped into UTC days):
 *   - volatility: mean/median daily range %, mean |daily close move|
 *   - directionality: up-day ratio, drift, trend-day (body-efficient) ratio
 *   - persistence: next-day same-sign continuation, longest up/down runs
 *   - chop: 4h-bar alternation rate (lower = more trending)
 *   - rhythm: which UTC 4h window carries the move (mean |bar move| per bucket)
 *
 * Usage: bun run src/lib/run-daily-behavior.ts [COIN ...]  (default: whole universe)
 */
import { LAYER1_PAIRS } from "./tracked-pairs";

export type Kline = { openTime: number; open: number; high: number; low: number; close: number };

const BASE = "https://contract.mexc.com";
export const STEP_SEC: Record<string, number> = { Hour4: 14400, Min15: 900 };
const DAYS = 150;
const CACHE_TAG = "daily-behavior";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function fetchMexc(symbol: string, interval: string, startSec: number, endSec: number): Promise<Kline[]> {
  const step = STEP_SEC[interval];
  const out: Kline[] = [];
  let end = endSec;
  while (true) {
    const start = Math.max(startSec, end - 999 * step);
    const url = `${BASE}/api/v1/contract/kline/${symbol}?interval=${interval}&start=${start}&end=${end}`;
    let json: any = null;
    for (let a = 0; a < 7; a++) {
      const res = await fetch(url);
      if (res.status === 429 || res.status >= 500) { await sleep(1500 * (a + 1)); continue; }
      if (!res.ok) throw new Error(`HTTP ${res.status} ${symbol} ${interval}`);
      json = await res.json();
      const msg: string = json?.message ?? "";
      const softLimited = !json?.success && /frequent|too often|limit/i.test(msg);
      if (softLimited) { await sleep(2000 * (a + 1)); continue; }
      break;
    }
    if (!json?.success) throw new Error(`${symbol} ${interval}: ${json?.message ?? "?"}`);
    const d = json.data;
    const n = d.time?.length ?? 0;
    if (n === 0) break;
    for (let i = 0; i < n; i++) {
      out.push({ openTime: d.time[i] * 1000, open: d.open[i], high: d.high[i], low: d.low[i], close: d.close[i] });
    }
    if (start <= startSec || n < 900) break;
    end = start - 1;
  }
  out.sort((a, b) => a.openTime - b.openTime);
  return out;
}

interface DayStat {
  open: number; close: number; high: number; low: number; time: number;
}

function toDays(k: Kline[]): DayStat[] {
  const map = new Map<number, DayStat>();
  for (const b of k) {
    // 4h bars assumed UTC-aligned; group by UTC calendar day via openTime
    const day = Math.floor(b.openTime / 86_400_000);
    let d = map.get(day);
    if (!d) { d = { open: b.open, close: b.close, high: b.high, low: b.low, time: day * 86_400_000 }; map.set(day, d); }
    else {
      d.high = Math.max(d.high, b.high);
      d.low = Math.min(d.low, b.low);
      d.close = b.close;
    }
  }
  const list = [...map.values()];
  // keep only complete days (not today) — today is partial
  const today = Math.floor(Date.now() / 86_400_000);
  return list.filter((d) => d.time / 86_400_000 < today).sort((a, b) => a.time - b.time);
}

const sign = (v: number) => (v > 0 ? 1 : v < 0 ? -1 : 0);

export function analyze(coin: string, k4h: Kline[]) {
  const days = toDays(k4h);
  const ranges = days.map((d) => ((d.high - d.low) / d.open) * 100);
  const absMoves = days.map((d) => (Math.abs(d.close - d.open) / d.open) * 100);
  const signedMoves = days.map((d) => ((d.close - d.open) / d.open) * 100);
  const effs = days.map((d) => (d.high > d.low ? Math.abs(d.close - d.open) / (d.high - d.low) : 0));
  const upDays = signedMoves.filter((v) => v > 0).length;

  const mean = (a: number[]) => a.reduce((s, v) => s + v, 0) / a.length;
  const median = (a: number[]) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };

  // next-day same-sign continuation (skip last day which has no tomorrow)
  let cont = 0, contN = 0;
  for (let i = 1; i < days.length; i++) {
    const a = sign(days[i - 1].close - days[i - 1].open);
    const b = sign(days[i].close - days[i].open);
    if (a !== 0 && b !== 0) { contN++; if (a === b) cont++; }
  }

  let upRun = 0, dnRun = 0, maxUp = 0, maxDn = 0;
  for (const v of signedMoves) {
    if (v > 0) { upRun++; dnRun = 0; } else if (v < 0) { dnRun++; upRun = 0; }
    maxUp = Math.max(maxUp, upRun); maxDn = Math.max(maxDn, dnRun);
  }

  // 4h alternation rate (chop proxy): bar flips vs previous bar's body direction
  let alt = 0, altN = 0;
  for (let i = 1; i < k4h.length; i++) {
    const a = sign(k4h[i - 1].close - k4h[i - 1].open);
    const b = sign(k4h[i].close - k4h[i].open);
    if (a !== 0 && b !== 0) { altN++; if (a !== b) alt++; }
  }

  // per-UTC-4h-bucket mean |move|
  const buckets: Record<number, number[]> = { 0: [], 4: [], 8: [], 12: [], 16: [], 20: [] };
  for (const b of k4h) {
    const h = new Date(b.openTime).getUTCHours();
    const bh = Math.floor(h / 4) * 4;
    (buckets[bh] ??= []).push(Math.abs(b.close - b.open) / b.open * 100);
  }
  const bucketMean: Record<string, number> = {};
  for (const [bh, arr] of Object.entries(buckets)) {
    if (arr.length >= 30) bucketMean[bh] = +mean(arr).toFixed(3);
  }

  return {
    coin,
    days: days.length,
    meanRange: +mean(ranges).toFixed(2),
    medianRange: +median(ranges).toFixed(2),
    meanAbsMove: +mean(absMoves).toFixed(2),
    driftPerDay: +mean(signedMoves).toFixed(2),
    upDayPct: +(upDays / days.length * 100).toFixed(1),
    trendDayPct: +(effs.filter((e) => e >= 0.6).length / days.length * 100).toFixed(1),
    chopDayPct: +(effs.filter((e) => e < 0.3).length / days.length * 100).toFixed(1),
    nextDayContPct: contN ? +(cont / contN * 100).toFixed(1) : null,
    maxUpRun: maxUp, maxDnRun: maxDn,
    alt4hPct: altN ? +(alt / altN * 100).toFixed(1) : null,
    bucketMean,
    lastMove: +signedMoves[signedMoves.length - 1].toFixed(2),
  };
}

async function main() {
  const argCoins = process.argv.slice(2).map((s) => s.toUpperCase());
  const coins = argCoins.length ? argCoins.filter((c) => LAYER1_PAIRS.includes(c)) : LAYER1_PAIRS;
  const nowSec = Math.floor(Date.now() / 1000);
  const startSec = nowSec - DAYS * 86400;

  const rows = [];
  const queue = [...coins];
  let active = 0;
  const failures: string[] = [];
  const results: Record<string, any> = {};
  await new Promise<void>((resolve) => {
    function next() {
      if (!queue.length && active === 0) return resolve();
      while (active < 2 && queue.length) {
        const coin = queue.shift()!;
        active++;
        (async () => {
          try {
            const k4h = await fetchMexc(`${coin}_USDT`, "Hour4", startSec, nowSec);
            results[coin] = analyze(coin, k4h);
          } catch (e: any) { failures.push(`${coin}: ${e.message}`); }
          active--;
          next();
        })();
      }
    }
    next();
  });
  for (const f of failures) console.log(`  [skip] ${f}`);
  if (failures.length) console.log("");

  const list = Object.values(results) as any[];
  console.log(`DAILY-BEHAVIOR PROFILE — ${list.length} pairs, last ~${DAYS}d, UTC days\n`);
  console.log(`  ${"coin".padEnd(8)} ${"days".padStart(4)} ${"range%".padStart(6)} ${"med%".padStart(5)} ${"|move|%".padStart(7)} ${"drift%".padStart(6)} ${"up%".padStart(5)} ${"trend%".padStart(6)} ${"chop%".padStart(6)} ${"cont%".padStart(6)} ${"alt4h%".padStart(6)}  upRun dnRun`);
  for (const r of list.sort((a, b) => b.meanRange - a.meanRange)) {
    console.log(
      `  ${r.coin.padEnd(8)} ${String(r.days).padStart(4)} ${r.meanRange.toFixed(1).padStart(6)} ${r.medianRange.toFixed(1).padStart(5)} ` +
      `${r.meanAbsMove.toFixed(1).padStart(7)} ${(r.driftPerDay >= 0 ? "+" : "") + r.driftPerDay.toFixed(2).padStart(5)} ${String(r.upDayPct).padStart(5)} ` +
      `${String(r.trendDayPct).padStart(6)} ${String(r.chopDayPct).padStart(6)} ${String(r.nextDayContPct ?? 0).padStart(6)} ${String(r.alt4hPct ?? 0).padStart(6)}  ${String(r.maxUpRun).padStart(4)}  ${String(r.maxDnRun).padStart(4)}`,
    );
  }
  console.log(`\n  range%  = mean daily (H-L)/open · med% = median daily range`);
  console.log(`  |move|% = mean |close-open| · drift% = mean signed daily close move`);
  console.log(`  up%     = share of up days · trend% = days with body ≥60% of range`);
  console.log(`  chop%   = days with body <30% of range · cont% = next-day same-direction`);
  console.log(`  alt4h%  = 4h bars reversing prior 4h bar (lower = more trending)`);

  // Deep-dive rhythm for requested / featured coins
  const featured = argCoins.length ? argCoins.filter((c) => results[c]) : ["INJ", "TIA"];
  for (const coin of featured) {
    const r = results[coin];
    if (!r) continue;
    const bm = r.bucketMean as Record<string, number>;
    const names: Record<string, string> = { "0": "00-04 UTC", "4": "04-08 UTC", "8": "08-12 UTC", "12": "12-16 UTC", "16": "16-20 UTC", "20": "20-24 UTC" };
    const entries = Object.entries(bm).sort((a, b) => b[1] - a[1]);
    console.log(`\n  ── ${coin} intraday rhythm (mean |4h move| by UTC window) ──`);
    console.log(`     ${entries.map(([h, v]) => `${names[h]}: ${v}%`).join("  ·  ")}`);
  }
  console.log("");
}

if (import.meta.main) main();
