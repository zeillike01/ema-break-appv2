/**
 * run-tp-sweep.ts — counterfactual sweep of the TAKE-PROFIT distance.
 *
 * Question: if the SL stays at the current 1.5% but TP is raised to 2% / 3% /
 * 4% / 5% / 6%, what happens to win rate, sum R, avg R and profit factor over
 * the real paper book?
 *
 * Method: take the 198 real closed layer2 trades, replay EACH from its real
 * entry (recorded fill price/time) under the REAL exit convention (a 5-min
 * check grid against the current price; SL +3 bps slippage; TP filled at the
 * target; no intrabar wick-through closes), with the SL standardized at 1.5%
 * and TP swept per arm. Runs forward until the trade resolves or today's
 * kline data ends (unresolved = "open at horizon", excluded from the totals
 * and reported separately — a higher TP also means longer average holds).
 *
 * Fees/funding are ignored — identical across arms — so the comparison is
 * purely about where TP is set.
 *
 * Run:  bun src/lib/run-tp-sweep.ts
 * Input: /tmp/cohort-all.json  (the 198-trade closed book export)
 */
import fs from "node:fs";

const BASE = "https://contract.mexc.com";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const NOW = Date.now();
const HORIZON_SLACK_MS = 2 * 3600_000; // fetch slack past "now"

interface Row {
  coin: string;
  type: "LONG" | "SHORT";
  signalTime: number;
  entryTime: number;
  exitTime: number;
  entryPrice: number;
}

async function kline1m(coin: string, startSec: number, endSec: number): Promise<any[]> {
  const url = `${BASE}/api/v1/contract/kline/${coin}_USDT?interval=Min1&start=${startSec}&end=${endSec}`;
  for (let a = 0; a < 4; a++) {
    try {
      const res = await fetch(url);
      const j: any = await res.json();
      if (j?.success === false) {
        await sleep(400 * (a + 1));
        continue;
      }
      const d = j?.data;
      if (!d) return [];
      const bars: any[] = [];
      for (let i = 0; i < (d.time?.length ?? 0); i++) {
        bars.push({ openTime: d.time[i] * 1000, open: d.open[i] });
      }
      return bars;
    } catch {
      await sleep(400 * (a + 1));
    }
  }
  return [];
}

async function loadPairBars(coin: string, minEntryMs: number): Promise<Map<number, any>> {
  const all: any[] = [];
  let end = Math.ceil((NOW + HORIZON_SLACK_MS) / 1000);
  const startFloor = Math.floor(minEntryMs / 1000) - 120;
  while (end > startFloor) {
    const start = Math.max(startFloor, end - 999 * 60);
    const bars = await kline1m(coin, start, end);
    if (!bars.length) break;
    all.push(...bars);
    end = start - 60;
    if (bars.length < 900) break;
    await sleep(80);
  }
  return new Map(all.map((b) => [b.openTime, b]));
}

/** Open price of the 1m bar starting exactly at ms; else the next available. */
function priceAt(
  map: Map<number, any>,
  sortedTimes: number[],
  ms: number,
): number | null {
  const direct = map.get(ms);
  if (direct) return direct.open;
  let lo = 0;
  let hi = sortedTimes.length - 1;
  let ans: number | null = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (sortedTimes[mid] > ms) {
      ans = map.get(sortedTimes[mid])?.open ?? null;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  return ans;
}

/** 5-min-grid exit engine mirroring the real paper monitor. */
function simulate(
  t: Row,
  tpPct: number,
  map: Map<number, any>,
  sortedTimes: number[],
): { exit: number; hit: "TP" | "SL" | "open"; resolved: boolean } {
  const isLong = t.type === "LONG";
  const dir = isLong ? 1 : -1;
  const e = t.entryPrice;
  const SL = isLong ? e * (1 - 0.015) : e * (1 + 0.015);
  const TP = isLong ? e * (1 + tpPct / 100) : e * (1 - tpPct / 100);
  const SL_SLIP = 0.0003;
  const first =
    Math.ceil(t.entryTime / 300_000) * 300_000 +
    (t.entryTime % 300_000 === 0 ? 300_000 : 0);
  let lastP: number | null = null;
  for (let chk = first; chk <= NOW; chk += 300_000) {
    const p = priceAt(map, sortedTimes, chk);
    if (p == null) continue;
    lastP = p;
    const crossedSL = isLong ? p <= SL : p >= SL;
    const crossedTP = isLong ? p >= TP : p <= TP;
    if (crossedSL) {
      return {
        exit: isLong ? SL * (1 - SL_SLIP) : SL * (1 + SL_SLIP),
        hit: "SL",
        resolved: true,
      };
    }
    if (crossedTP) return { exit: TP, hit: "TP", resolved: true };
  }
  void lastP;
  return { exit: lastP ?? e, hit: "open", resolved: false };
}

const raw = JSON.parse(fs.readFileSync("/tmp/cohort-all.json", "utf8"));
const cohort: Row[] = raw.trades;
console.log(
  `cohort: ${cohort.length} trades · real book sumR=${raw.sumRealizedR} · sumPnL=$${raw.sumPnlUsd}`,
);

const byPair: Record<string, Row[]> = {};
for (const t of cohort) (byPair[t.coin] ??= []).push(t);

// Fetch 1m bars per pair from its oldest entry to now, 4 at a time.
const coinList = Object.keys(byPair);
const pairMaps = new Map<string, Map<number, any>>();
let cursor = 0;
async function worker() {
  while (cursor < coinList.length) {
    const coin = coinList[cursor++];
    const minEntry = Math.min(...byPair[coin].map((t) => t.entryTime));
    try {
      const map = await loadPairBars(coin, minEntry);
      if (map.size > 0) pairMaps.set(coin, map);
    } catch (e: any) {
      console.error(`fetch failed ${coin}: ${e?.message ?? e}`);
    }
  }
}
await Promise.all(Array.from({ length: 4 }, () => worker()));
console.log(`bars loaded for ${pairMaps.size}/${coinList.length} coins`);

// Pre-sort each coin's kline keys once.
const sortedTimesByCoin = new Map<string, number[]>();
for (const [coin, map] of pairMaps) {
  sortedTimesByCoin.set(coin, [...map.keys()].sort((a, b) => a - b));
}

const tpLevels = [2, 3, 4, 5, 6];

function aggResult(trades: Row[], tpPct: number) {
  let win = 0;
  let sumR = 0;
  let open = 0;
  for (const t of trades) {
    const map = pairMaps.get(t.coin);
    if (!map) continue;
    const sorted = sortedTimesByCoin.get(t.coin)!;
    const out = simulate(t, tpPct, map, sorted);
    const dir = t.type === "LONG" ? 1 : -1;
    if (!out.resolved) {
      open++;
      continue;
    }
    const risk = t.entryPrice * 0.015;
    sumR += ((out.exit - t.entryPrice) * dir) / risk;
    if (out.hit === "TP") win++;
  }
  const n = trades.length - open;
  return { win, n, open, sumR };
}

function print(trades: Row[], label: string) {
  const avail = trades.filter((t) => pairMaps.has(t.coin)).length;
  console.log(`\n=== ${label} (n=${trades.length}, klines for ${avail}) ===`);
  for (const tp of tpLevels) {
    const a = aggResult(trades, tp);
    const wr = a.n > 0 ? ((a.win / a.n) * 100).toFixed(0) : "—";
    const winR = tp / 1.5; // R multiple at TP
    const lossR = -1.0003;
    const grossW = a.win * winR;
    const grossL = (a.n - a.win) * lossR;
    const pf = Math.abs(grossL) > 0 ? grossW / Math.abs(grossL) : 0;
    const avgR = a.n > 0 ? a.sumR / a.n : 0;
    console.log(
      `TP ${tp}%: wins ${a.win}/${a.n} (${wr}%) · sumR ${a.sumR >= 0 ? "+" : ""}${a.sumR.toFixed(2)} · avgR ${avgR >= 0 ? "+" : ""}${avgR.toFixed(2)} · PF ${pf.toFixed(2)} · still-open@now ${a.open}`,
    );
  }
}

print(cohort, "WHOLE BOOK (198)");
const late = cohort.filter((t) => t.entryTime >= new Date("2026-09-05T00:00:00Z").getTime());
print(late, "CURRENT REGIME Sep 5-7 (50)");
