/**
 * run-align-backtest.ts — A/B backtest of the entry-timing change (Option A).
 *
 * Question: with the strategy unchanged (15m closed-candle signals), does
 * entering ~1 min after the signal bar closes (new bar-aligned cron) beat
 * entering ~7 min after (the old interval-cron behavior)?
 *
 * Method: take real closed paper layer2 trades, replay each signal with the
 * entry price at +1 min vs +7 min from the signal bar close (MEXC 1m candle
 * opens), and run BOTH arms through an exit engine that mirrors the REAL
 * paper engine's convention (resolveLayer2Exits): a 5-minute check grid
 * against the current price — SL closes with 3 bps slippage, TP fills at the
 * target, and a trade only closes when price is at/beyond the level AT THE
 * CHECK MOMENT (intrabar wick-throughs never close, matching the paper book
 * and the live monitor), bounded by the real exit horizon. The paired ΔR
 * isolates the entry-timing effect from exit conventions.
 *
 * Run:  bun src/lib/run-align-backtest.ts [cohort.json]
 * Input: /tmp/cohort.json (n=50 late cohort) or /tmp/cohort-all.json
 *        (full 198-trade closed book) — both exported from Convex in the
 *        shape { trades, sumRealizedR, sumPnlUsd }.
 */
import fs from "node:fs";

const BASE = "https://contract.mexc.com";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface CohortTrade {
  coin: string;
  type: "LONG" | "SHORT";
  signalTime: number;
  entryTime: number;
  exitTime: number;
  entryPrice: number;
  slPrice: number;
  tpPrice: number;
  realizedR: number | null;
  pnlUsd: number | null;
  reason?: string;
  confirmedAt?: number | null;
}

async function kline1m(coin: string, startSec: number, endSec: number): Promise<any[]> {
  const url = `${BASE}/api/v1/contract/kline/${coin}_USDT?interval=Min1&start=${startSec}&end=${endSec}`;
  for (let a = 0; a < 4; a++) {
    try {
      const res = await fetch(url);
      const j: any = await res.json();
      if (j?.success === false) {
        await sleep(500 * (a + 1));
        continue;
      }
      const d = j?.data;
      if (!d) return [];
      const bars: any[] = [];
      for (let i = 0; i < (d.time?.length ?? 0); i++) {
        bars.push({
          openTime: d.time[i] * 1000,
          open: d.open[i],
          high: d.high[i],
          low: d.low[i],
          close: d.close[i],
        });
      }
      return bars;
    } catch {
      await sleep(500 * (a + 1));
    }
  }
  return [];
}

async function loadPairBars(
  coin: string,
  trades: CohortTrade[],
): Promise<{ map: Map<number, any>; sorted: any[] }> {
  const minS = Math.min(...trades.map((t) => t.signalTime));
  const maxE = Math.max(...trades.map((t) => t.exitTime));
  const all: any[] = [];
  let end = Math.ceil(maxE / 1000) + 3600; // +1h slack past the last exit
  const startFloor = Math.floor(minS / 1000) - 120;
  while (end > startFloor) {
    const start = Math.max(startFloor, end - 999 * 60);
    const bars = await kline1m(coin, start, end);
    if (!bars.length) break;
    all.push(...bars);
    end = start - 60;
    if (bars.length < 900) break;
    await sleep(90);
  }
  const map = new Map(all.map((b) => [b.openTime, b]));
  return { map, sorted: all.sort((a, b) => a.openTime - b.openTime) };
}

/** Open price of the 1m bar starting exactly at ms; else next available bar. */
function priceAt(map: Map<number, any>, sorted: any[], ms: number): number | null {
  const direct = map.get(ms);
  if (direct) return direct.open;
  let lo = 0;
  let hi = sorted.length - 1;
  let ans: number | null = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid].openTime > ms) {
      ans = sorted[mid].open;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  return ans;
}

/**
 * Exit engine mirroring the REAL paper engine (resolveLayer2Exits): a 5-min
 * check grid samples the current price and a trade closes only when price is
 * at/beyond its level AT THE CHECK (SL +3 bps slippage, TP at the target).
 * The 1m-bar open at each 5-min boundary approximates the ticker at the
 * cron's check moment. Intrabar wick-throughs never close a trade.
 */
function simulate(
  t: CohortTrade,
  entryPx: number,
  entryMs: number,
  map: Map<number, any>,
  sorted: any[],
  horizonMs: number,
): { exit: number; hit: string; timedOut: boolean } {
  const isLong = t.type === "LONG";
  const dir = isLong ? 1 : -1;
  const slPct = Math.abs(t.entryPrice - t.slPrice) / t.entryPrice;
  const tpPct = Math.abs(t.tpPrice - t.entryPrice) / t.entryPrice;
  const SL = isLong ? entryPx * (1 - slPct) : entryPx * (1 + slPct);
  const TP = isLong ? entryPx * (1 + tpPct) : entryPx * (1 - tpPct);
  const SL_SLIP = 0.0003;
  // First 5-min grid check strictly after entry (the real cron's phase is
  // arbitrary but bounded by 5 min; grid alignment averages out across the
  // cohort), then every 5 min until the horizon.
  const first =
    Math.ceil(entryMs / 300_000) * 300_000 + (entryMs % 300_000 === 0 ? 300_000 : 0);
  let lastP: number | null = null;
  for (let chk = first; chk <= horizonMs; chk += 300_000) {
    const p = priceAt(map, sorted, chk);
    if (p == null) continue;
    lastP = p;
    const crossedSL = isLong ? p <= SL : p >= SL;
    const crossedTP = isLong ? p >= TP : p <= TP;
    if (crossedSL) {
      return {
        exit: isLong ? SL * (1 - SL_SLIP) : SL * (1 + SL_SLIP),
        hit: "SL",
        timedOut: false,
      };
    }
    if (crossedTP) return { exit: TP, hit: "TP", timedOut: false };
  }
  return { exit: lastP ?? entryPx, hit: "timeout", timedOut: true };
}

const cohortPath = process.argv[2] ?? "/tmp/cohort.json";
const raw = JSON.parse(fs.readFileSync(cohortPath, "utf8"));
const cohort: CohortTrade[] = raw.trades;
console.log(
  `cohort: ${cohort.length} trades · actual recorded sumR=${raw.sumRealizedR} · sumPnL=$${raw.sumPnlUsd}`,
);

const byPair: Record<string, CohortTrade[]> = {};
for (const t of cohort) (byPair[t.coin] ??= []).push(t);

const arms: Record<string, any[]> = { "+1min": [], "+7min": [] };
const driftAdvBps: number[] = [];

// Fetch 1m bars per pair with a small concurrency pool (public API is fine
// with ~4 in flight; keeps wall time down over a 29-coin / 5-day span).
const coinList = Object.keys(byPair);
const pairBars = new Map<string, { map: Map<number, any>; sorted: any[] }>();
let cursor = 0;
async function worker() {
  while (cursor < coinList.length) {
    const coin = coinList[cursor++];
    try {
      pairBars.set(coin, await loadPairBars(coin, byPair[coin]));
    } catch (e: any) {
      console.error(`fetch failed for ${coin}: ${e?.message ?? e}`);
    }
  }
}
await Promise.all(Array.from({ length: 4 }, () => worker()));

for (const coin of coinList) {
  const bars = pairBars.get(coin);
  if (!bars) continue;
  const { map, sorted } = bars;
  for (const t of byPair[coin]) {
    const dir = t.type === "LONG" ? 1 : -1;
    const horizon = t.exitTime + 15 * 60000;
    const e1 = priceAt(map, sorted, t.signalTime + 60_000);
    const e7 = priceAt(map, sorted, t.signalTime + 420_000);
    if (e1 == null || e7 == null) continue;
    const slPct = Math.abs(t.entryPrice - t.slPrice) / t.entryPrice;
    for (const [label, e, entryMs] of [
      ["+1min", e1, t.signalTime + 60_000],
      ["+7min", e7, t.signalTime + 420_000],
    ] as const) {
      const out = simulate(t, e, entryMs, map, sorted, horizon);
      const risk = Math.abs(e - (t.type === "LONG" ? e * (1 - slPct) : e * (1 + slPct)));
      arms[label].push({ ...t, e, r: ((out.exit - e) * dir) / risk, hit: out.hit, timedOut: out.timedOut });
    }
    driftAdvBps.push(dir === 1 ? ((e7 - e1) / e1) * 1e4 : ((e1 - e7) / e1) * 1e4);
  }
}

function agg(name: string, arr: any[]) {
  const wins = arr.filter((x) => x.r > 0).length;
  const sumR = arr.reduce((a: number, x: any) => a + x.r, 0);
  const winR = arr.filter((x) => x.r > 0).reduce((a: number, x: any) => a + x.r, 0);
  const lossR = arr.filter((x) => x.r <= 0).reduce((a: number, x: any) => a + x.r, 0);
  console.log(
    `${name}: n=${arr.length} wins=${wins} (${((wins / arr.length) * 100).toFixed(0)}%) sumR=${sumR.toFixed(2)} avgR=${(sumR / arr.length).toFixed(2)} PF=${(winR / Math.abs(lossR)).toFixed(2)}`,
  );
  return arr;
}

const a1 = agg("+1min (new aligned)", arms["+1min"]);
const a7 = agg("+7min (old interval)", arms["+7min"]);

// Sanity anchor: the +1min arm on fast-entered trades should approximate the
// RECORDED outcomes of those trades (same timing, same levels) — validating
// that the replay engine reproduces the real book before trusting ΔR.
function splitByLatency(arr: any[], threshMin = 4) {
  const fast: any[] = [];
  const late: any[] = [];
  for (const x of arr) {
    const lat = ((x.confirmedAt ?? x.entryTime ?? x.signalTime) - x.signalTime) / 60000;
    (lat <= threshMin ? fast : late).push(x);
  }
  return { fast, late };
}
for (const [name, arr] of [
  ["+1min", a1],
  ["+7min", a7],
] as const) {
  const { fast, late } = splitByLatency(arr);
  console.log(`\n[${name}] era split (actual entry latency ≤4 min vs >4 min):`);
  agg(`  · fast-entered subset (n=${fast.length})`, fast);
  agg(`  · late-entered subset (n=${late.length})`, late);
}

const deltas = a1.map((x, i) => x.r - a7[i].r);
const sortedD = [...deltas].sort((a, b) => a - b);
console.log(
  `\nPaired ΔR (+1min − +7min): avg=${(deltas.reduce((a, b) => a + b, 0) / deltas.length).toFixed(3)} total=${deltas.reduce((a, b) => a + b, 0).toFixed(2)} median=${sortedD[Math.floor(sortedD.length / 2)].toFixed(3)} better=${deltas.filter((d) => d > 0).length}/${deltas.length} worse=${deltas.filter((d) => d < 0).length} same=${deltas.filter((d) => d === 0).length}`,
);

const avgAdv = driftAdvBps.reduce((a, b) => a + b, 0) / driftAdvBps.length;
const medAdv = [...driftAdvBps].sort((a, b) => a - b)[Math.floor(driftAdvBps.length / 2)];
console.log(
  `Earlier-entry price advantage vs +7min: avg ${avgAdv.toFixed(1)} bps · median ${medAdv.toFixed(1)} bps · favorable in ${driftAdvBps.filter((x) => x > 0).length}/${driftAdvBps.length} entries`,
);
console.log(
  `\nHits +1min: TP ${a1.filter((x) => x.hit === "TP").length} · SL ${a1.filter((x) => x.hit === "SL").length} · timeout ${a1.filter((x) => x.timedOut).length}`,
);
console.log(
  `Hits +7min: TP ${a7.filter((x) => x.hit === "TP").length} · SL ${a7.filter((x) => x.hit === "SL").length} · timeout ${a7.filter((x) => x.timedOut).length}`,
);
