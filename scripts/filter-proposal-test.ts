/**
 * FILTER PROPOSAL BACKTEST — the user's 4 proposed gates, scored against the
 * full 303-trade layer2 book:
 *   1. RSI(7) guard: block LONG when 15m RSI7 > 78, SHORT when < 22
 *   2. Session filter: trade only 07-11 & 13-16 UTC; cut 22:00-04:00
 *   3. ATR regime gate: only trade when ATR% is between p20-p90 of last 200 bars
 *   4. Funding×OI confirmation (OI leg untestable — field never logged; funding
 *      leg scored from stored data)
 * RSI7 / ATR% / ATR-percentile are REPLAYED from 15m klines at each trade's
 * entry bar (no stored field exists). Run: bun scripts/filter-proposal-test.ts
 */
import { ConvexHttpClient } from "convex/browser";
import { api } from "../src/convex/_generated/api";
import { fetchKlines } from "../src/lib/mexc/mexcFetchers";

const client = new ConvexHttpClient(process.env.VITE_CONVEX_URL!);
const all: any[] = await client.query((api as any).paperTrading.getAllTradesRaw, {});
const rows = all
  .filter((t) => t.book === "layer2" && t.status === "closed")
  .sort((a, b) => a.entryTime - b.entryTime);

const pnl = (s: any[]) => s.reduce((a, t) => a + (t.pnlUsd ?? 0), 0);
const wr = (s: any[]) => (s.length ? (s.filter((t) => (t.pnlUsd ?? 0) > 0).length / s.length) * 100 : 0);
const stats = (label: string, s: any[]) => {
  if (!s.length) return console.log(`${label.padEnd(44)}    0 tr`);
  console.log(
    `${label.padEnd(44)} ${String(s.length).padStart(3)} tr  WR ${wr(s).toFixed(0).padStart(3)}%  PnL ${pnl(s).toFixed(2).padStart(9)}  exp ${(pnl(s) / s.length).toFixed(2).padStart(6)}`
  );
};
const weekOf = (ms: number) => {
  const d = new Date(ms);
  const mon = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  mon.setUTCDate(mon.getUTCDate() - ((mon.getUTCDay() + 6) % 7));
  return mon.toISOString().slice(0, 10);
};

console.log(`book: ${rows.length} closed trades\n`);

// ── 2. SESSION — pure DB analysis ──
console.log("════ 2. HOUR-OF-DAY HEATMAP (UTC, entry hour) ════");
const byHour: Record<number, any[]> = {};
for (const t of rows) {
  const h = new Date(t.entryTime).getUTCHours();
  (byHour[h] ??= []).push(t);
}
for (let h = 0; h < 24; h++) {
  const s = byHour[h] ?? [];
  const tag = h >= 7 && h < 11 ? " ← keep" : h >= 13 && h < 16 ? " ← keep" : h >= 22 || h < 4 ? " ← cut/halve?" : "";
  stats(`${String(h).padStart(2)}:00`, s);
  if (s.length) process.stdout.write(`${tag}\n`);
}

const KEEP = new Set([7, 8, 9, 10, 13, 14, 15]);
const CUT22_04 = (h: number) => h >= 22 || h < 4;
const sessionKeep = rows.filter((t) => KEEP.has(new Date(t.entryTime).getUTCHours()));
const sessionCut = rows.filter((t) => !KEEP.has(new Date(t.entryTime).getUTCHours()));
const nightCut = rows.filter((t) => CUT22_04(new Date(t.entryTime).getUTCHours()));
console.log("\n--- Proposal 2 verdict ---");
stats("KEEP  (07-11, 13-16)", sessionKeep);
stats("CUT   (all other hours)", sessionCut);
stats("  of which 22:00-04:00", nightCut);
for (const wk of ["2026-08-31", "2026-09-07"]) {
  const k = sessionKeep.filter((t) => weekOf(t.entryTime) === wk);
  const c = sessionCut.filter((t) => weekOf(t.entryTime) === wk);
  console.log(`  wk ${wk}: keep ${k.length}tr ${pnl(k).toFixed(2)} | cut ${c.length}tr ${pnl(c).toFixed(2)}`);
}

// ── 4a. FUNDING leg (OI leg needs kline replay? no — funding is stored) ──
console.log("\n════ 4. FUNDING × SIDE (OI leg: openInterestDelta never logged — see summary) ════");
for (const side of ["LONG", "SHORT"]) {
  const s = rows.filter((t) => t.type === side && typeof t.fundingRate === "number");
  stats(`${side} funding < 0`, s.filter((t) => t.fundingRate < 0));
  stats(`${side} funding >= 0`, s.filter((t) => t.fundingRate >= 0));
}

// ── 1 & 3. RSI7 + ATR replay from 15m klines ──
console.log("\nreplaying 15m klines for RSI(7) + ATR percentile …");
const pairs = [...new Set(rows.map((t) => t.coin))];
const BAR_MS = 15 * 60 * 1000;

// incremental Wilder RSI(7) + ATR(14)% + 200-bar percentile series
function buildSeries(k: any[]) {
  const n = k.length;
  const rsi7: (number | null)[] = new Array(n).fill(null);
  const atrPct: (number | null)[] = new Array(n).fill(null);
  let avgG = 0, avgL = 0;
  for (let i = 1; i <= 7 && i < n; i++) {
    const ch = k[i].close - k[i - 1].close;
    if (ch >= 0) avgG += ch;
    else avgL -= ch;
  }
  avgG /= 7; avgL /= 7;
  for (let i = 8; i < n; i++) {
    const ch = k[i].close - k[i - 1].close;
    avgG = (avgG * 6 + Math.max(ch, 0)) / 7;
    avgL = (avgL * 6 + Math.max(-ch, 0)) / 7;
    rsi7[i] = avgL === 0 ? 100 : 100 - 100 / (1 + avgG / avgL);
  }
  let atr = 0;
  const trs: number[] = [];
  for (let i = 1; i < n; i++) {
    const tr = Math.max(
      k[i].high - k[i].low,
      Math.abs(k[i].high - k[i - 1].close),
      Math.abs(k[i].low - k[i - 1].close)
    );
    trs.push(tr);
    atr = i <= 14 ? (trs.reduce((a, b) => a + b, 0) / trs.length) : (atr * 13 + tr) / 14;
    atrPct[i] = k[i].close > 0 ? (atr / k[i].close) * 100 : null;
  }
  return { rsi7, atrPct };
}
const pctRank = (series: (number | null)[], i: number, lookback = 200) => {
  if (i < lookback) return null;
  const cur = series[i];
  if (cur == null) return null;
  let below = 0, cnt = 0;
  for (let j = i - lookback + 1; j <= i; j++) {
    const v = series[j];
    if (v == null) continue;
    cnt++;
    if (v <= cur) below++;
  }
  return cnt ? (below / cnt) * 100 : null;
};

const enriched = new Map<number, { rsi: number | null; atrP: number | null }>();
let barsFetched = 0;
await Promise.all(
  pairs.map(async (p) => {
    try {
      const k = await fetchKlines(p, "15m", 1000);
      barsFetched++;
      const closeToIdx = new Map<number, number>();
      k.forEach((b: any, i: number) => closeToIdx.set(b.closeTime, i));
      const { rsi7, atrPct } = buildSeries(k);
      for (const t of rows.filter((x) => x.coin === p)) {
        // entryTime is wall-clock (cron fires ~1 min after the bar closes);
        // the decision bar is the one whose closeTime == the last boundary.
        const boundary = Math.floor(t.entryTime / BAR_MS) * BAR_MS;
        let idx = closeToIdx.get(boundary);
        if (idx === undefined) {
          for (const dt of [0, -BAR_MS, BAR_MS, -2 * BAR_MS]) {
            idx = closeToIdx.get(boundary + dt);
            if (idx !== undefined) break;
          }
        }
        if (idx === undefined) continue;
        enriched.set(t._id ?? `${t.coin}:${t.entryTime}`, {
          rsi: rsi7[idx],
          atrP: pctRank(atrPct, idx),
        });
      }
    } catch (e: any) {
      console.log(`${p}: kline fetch failed (${e?.message ?? "?"})`);
    }
  })
);
const getEnr = (t: any) => enriched.get(t._id) ?? enriched.get(`${t.coin}:${t.entryTime}`);
const enrichedCount = rows.filter((t) => getEnr(t)?.rsi != null).length;
console.log(`pairs replayed: ${barsFetched}/${pairs.length}; trades enriched: ${enrichedCount}/${rows.length}\n`);

const withEnr = rows.filter((t) => getEnr(t)?.rsi != null);
console.log(`════ 1. RSI(7) AT ENTRY BAR ════`);
const longs = withEnr.filter((t) => t.type === "LONG");
const shorts = withEnr.filter((t) => t.type === "SHORT");
stats("LONG  RSI7 <= 78 (allowed)", longs.filter((t) => (getEnr(t)!.rsi as number) <= 78));
stats("LONG  RSI7  > 78 (BLOCKED)", longs.filter((t) => (getEnr(t)!.rsi as number) > 78));
for (const cut of [70, 78, 85]) {
  const b = longs.filter((t) => (getEnr(t)!.rsi as number) > cut);
  if (b.length) console.log(`        … RSI>${cut}: ${b.length} tr, PnL ${pnl(b).toFixed(2)}, WR ${wr(b).toFixed(0)}%`);
}
stats("SHORT RSI7 >= 22 (allowed)", shorts.filter((t) => (getEnr(t)!.rsi as number) >= 22));
stats("SHORT RSI7  < 22 (BLOCKED)", shorts.filter((t) => (getEnr(t)!.rsi as number) < 22));
for (const cut of [10, 22, 30]) {
  const b = shorts.filter((t) => (getEnr(t)!.rsi as number) < cut);
  if (b.length) console.log(`        … RSI<${cut}: ${b.length} tr, PnL ${pnl(b).toFixed(2)}, WR ${wr(b).toFixed(0)}%`);
}

console.log(`\n════ 3. ATR% REGIME (percentile of last 200 bars) ════`);
const withAtr = rows.filter((t) => getEnr(t)?.atrP != null);
stats("ATR < p20  (dead regime)", withAtr.filter((t) => (getEnr(t)!.atrP as number) < 20));
stats("ATR p20-p90 (keep band)", withAtr.filter((t) => (getEnr(t)!.atrP as number) >= 20 && (getEnr(t)!.atrP as number) <= 90));
stats("ATR > p90  (blowoff)", withAtr.filter((t) => (getEnr(t)!.atrP as number) > 90));

console.log(`\n════ COMBINED: union of all three filters ════`);
const blocked = (t: any) => {
  const h = new Date(t.entryTime).getUTCHours();
  const e = getEnr(t);
  const rsiBlock = e?.rsi != null && (t.type === "LONG" ? e.rsi > 78 : e.rsi < 22);
  const atrBlock = e?.atrP != null && (e.atrP < 20 || e.atrP > 90);
  return !KEEP.has(h) || rsiBlock || atrBlock;
};
const kept = rows.filter((t) => !blocked(t));
const removed = rows.filter((t) => blocked(t));
stats("REMOVED by the proposal (union)", removed);
stats("KEPT by the proposal", kept);
for (const wk of ["2026-08-31", "2026-09-07"]) {
  const k = kept.filter((t) => weekOf(t.entryTime) === wk);
  const r = removed.filter((t) => weekOf(t.entryTime) === wk);
  console.log(`  wk ${wk}: kept ${k.length}tr ${pnl(k).toFixed(2)} | removed ${r.length}tr ${pnl(r).toFixed(2)}`);
}
console.log(`\nNET: book ${pnl(rows).toFixed(2)} → ${pnl(kept).toFixed(2)} (Δ ${pnl(kept) - pnl(rows) >= 0 ? "+" : ""}${(pnl(kept) - pnl(rows)).toFixed(2)})`);
console.log(`WR:  ${wr(rows).toFixed(1)}% → ${wr(kept).toFixed(1)}%`);
