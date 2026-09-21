#!/usr/bin/env bun
/**
 * 15M RSI PULLBACK LAB (2026-09-21).
 *
 * QUESTION IT ANSWERS
 *   Does the 15m RSI — read on the just-closed signal bar — carry enough
 *   information to be a SCORING TERM (or a gate) that avoids "entering into a
 *   pullback"? And if so, which period / which band is the sweet spot?
 *
 * METHOD (same discipline as run-advisor-latch-lab.ts)
 *   1. Trades are the book's REAL entries, read from a JSON snapshot on disk
 *      (one Convex read, no writes):
 *          bunx convex run paperTrading:getLayer2Trades '{}' > /tmp/rsi-paper.json
 *          bunx convex run liveEngine:getLiveTradesRaw '{}'  > /tmp/rsi-live.json
 *   2. Bars are the REAL MEXC 15m bars, fetched through the shipped fetcher.
 *      The signal bar is the last bar whose closeTime <= entryTime (the engine
 *      stamps signalTime as the signal bar's CLOSE and fills ~3 min later —
 *      aligning on openTime would shift every reading by one bar).
 *   3. RSI is Wilder-smoothed via the SHIPPED `rsiSeries` (htf-advisor.ts) —
 *      the same construction the engine's RSI(7) wick guard uses.
 *
 * WHAT IT MEASURES
 *   A. Separation: at entry, do winners and losers look different?
 *      (rsi level, 3-bar slope, 50-bar percentile, pullback depth from the
 *      10-bar RSI high, rebound off the 10-bar RSI low)
 *   B. Counterfactual: what does each candidate rule do to the book?
 *      Rules only BLOCK entries the engine already took, so delta = -R(blocked)
 *      and the paired-day t is the repo's promotion statistic.
 *
 * USAGE
 *   bun run backtest:rsipullback
 *   bun run backtest:rsipullback -- --trades=/tmp/rsi-paper.json --label=paper
 */

import * as fs from "node:fs";
import { rsiSeries } from "./htf-advisor";
import { fetchKlines } from "./mexc/mexcFetchers";
import type { Kline } from "./types";

const BAR_MS = 900_000; // 15m
const DAY_MS = 86_400_000;
const WARMUP_BARS = 90;
/** Need this many bars of history before a rule may judge a signal bar. */
const MIN_PRIOR = 60;

type Side = "LONG" | "SHORT";

interface Trade {
  coin: string;
  side: Side;
  entryTime: number;
  r: number;
}

interface Features {
  rsi: number;
  prev: number;
  slope1: number;
  slope3: number;
  pctile50: number; // fraction of the last 50 bars whose RSI was <= current
  dip10: number; // max(RSI, last 10 bars) - RSI   → pullback depth for a LONG
  rise10: number; // RSI - min(RSI, last 10 bars)  → rebound for a SHORT
}

function parseArgs(argv: string[]) {
  const get = (name: string, fallback: string) => {
    const hit = argv.find((a) => a.startsWith(`--${name}=`));
    return hit ? hit.slice(name.length + 3) : fallback;
  };
  return {
    trades: get("trades", "/tmp/rsi-paper.json"),
    label: get("label", "book"),
    periods: get("periods", "2,3,5,7,9,14,21")
      .split(",")
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n) && n >= 2),
    json: argv.includes("--json"),
  };
}

function loadTrades(path: string): Trade[] {
  const raw = JSON.parse(fs.readFileSync(path, "utf8")) as any[];
  return raw
    .filter((t) => t.status === "closed" && t.coin && Number.isFinite(t.entryTime))
    .map((t) => ({
      coin: String(t.coin),
      side: ((t.type ?? t.side) === "SHORT" ? "SHORT" : "LONG") as Side,
      entryTime: Number(t.entryTime),
      r: Number(t.realizedR ?? 0),
    }));
}

/** Features at the trade's signal bar, or null when history is too short. */
function featuresAt(klines: Kline[], rsi: number[], entryTime: number, period: number): Features | null {
  // Signal bar = last CLOSED bar at or before the entry.
  let i = -1;
  for (let j = klines.length - 1; j >= 0; j--) {
    if (klines[j].closeTime <= entryTime) {
      i = j;
      break;
    }
  }
  if (i < 0) return null;
  if (i < Math.max(period + 2, MIN_PRIOR)) return null;
  const v = rsi[i];
  const prev = rsi[i - 1];
  const p3 = rsi[i - 3];
  if (!Number.isFinite(v) || !Number.isFinite(prev) || !Number.isFinite(p3)) return null;
  let below = 0;
  let hi10 = -Infinity;
  let lo10 = Infinity;
  for (let j = i - 49; j <= i; j++) {
    if (Number.isFinite(rsi[j]) && rsi[j] <= v) below++;
  }
  for (let j = i - 9; j <= i; j++) {
    if (!Number.isFinite(rsi[j])) continue;
    if (rsi[j] > hi10) hi10 = rsi[j];
    if (rsi[j] < lo10) lo10 = rsi[j];
  }
  return {
    rsi: v,
    prev,
    slope1: v - prev,
    slope3: v - p3,
    pctile50: below / 50,
    dip10: hi10 - v,
    rise10: v - lo10,
  };
}

function mean(xs: number[]): number {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;
}

/** Paired-day t on the blocked set's R (the repo's promotion statistic). */
function pairedDayT(blocked: Trade[], all: Trade[]): { t: number; days: number } {
  const byDay = new Map<number, number>();
  for (const t of all) byDay.set(Math.floor(t.entryTime / DAY_MS), 0);
  for (const t of blocked) {
    const d = Math.floor(t.entryTime / DAY_MS);
    byDay.set(d, (byDay.get(d) ?? 0) - t.r);
  }
  const deltas = [...byDay.values()];
  const n = deltas.length;
  if (n < 2) return { t: 0, days: n };
  const m = mean(deltas);
  const sd = Math.sqrt(deltas.reduce((a, x) => a + (x - m) ** 2, 0) / (n - 1));
  return { t: sd === 0 ? 0 : m / (sd / Math.sqrt(n)), days: n };
}

const signed = (n: number, d = 2) => `${n >= 0 ? "+" : ""}${n.toFixed(d)}`;
const R = (xs: Trade[]) => xs.reduce((a, t) => a + t.r, 0);

/** ── RULE CATALOGUE ───────────────────────────────────────────────────────
 *  Each rule is a BLOCK condition on one side. `test` returns true = block.
 *  Templates are written once and re-evaluated for every period. */
interface RuleTemplate {
  key: string;
  side: Side;
  note: string;
  test: (f: Features) => boolean;
}

const LONG_RULES: RuleTemplate[] = [
  { key: "blowoff>60", side: "LONG", note: "block LONG when RSI > 60", test: (f) => f.rsi > 60 },
  { key: "blowoff>65", side: "LONG", note: "RSI > 65", test: (f) => f.rsi > 65 },
  { key: "blowoff>70", side: "LONG", note: "RSI > 70", test: (f) => f.rsi > 70 },
  { key: "blowoff>75", side: "LONG", note: "RSI > 75", test: (f) => f.rsi > 75 },
  { key: "blowoff>80", side: "LONG", note: "RSI > 80", test: (f) => f.rsi > 80 },
  { key: "broken<30", side: "LONG", note: "RSI < 30 (downtrend tape)", test: (f) => f.rsi < 30 },
  { key: "broken<40", side: "LONG", note: "RSI < 40", test: (f) => f.rsi < 40 },
  { key: "broken<50", side: "LONG", note: "RSI < 50", test: (f) => f.rsi < 50 },
  { key: "band 40-70", side: "LONG", note: "outside [40,70]", test: (f) => f.rsi < 40 || f.rsi > 70 },
  { key: "band 45-75", side: "LONG", note: "outside [45,75]", test: (f) => f.rsi < 45 || f.rsi > 75 },
  { key: "band 35-65", side: "LONG", note: "outside [35,65]", test: (f) => f.rsi < 35 || f.rsi > 65 },
  { key: "falling1", side: "LONG", note: "RSI falling on the signal bar", test: (f) => f.slope1 < 0 },
  { key: "falling3", side: "LONG", note: "RSI lower than 3 bars ago", test: (f) => f.slope3 < 0 },
  { key: "reclaim50", side: "LONG", note: "not crossing up through 50", test: (f) => !(f.rsi > 50 && f.prev <= 50) },
  { key: "shallow<2", side: "LONG", note: "no pullback (dip10 < 2)", test: (f) => f.dip10 < 2 },
  { key: "shallow<5", side: "LONG", note: "dip10 < 5", test: (f) => f.dip10 < 5 },
  { key: "deep>15", side: "LONG", note: "dip10 > 15 (deep pullback)", test: (f) => f.dip10 > 15 },
  { key: "pos<0.5", side: "LONG", note: "RSI below its 50-bar median", test: (f) => f.pctile50 < 0.5 },
];

const SHORT_RULES: RuleTemplate[] = [
  { key: "blowoff<40", side: "SHORT", note: "block SHORT when RSI < 40", test: (f) => f.rsi < 40 },
  { key: "blowoff<35", side: "SHORT", note: "RSI < 35", test: (f) => f.rsi < 35 },
  { key: "blowoff<30", side: "SHORT", note: "RSI < 30", test: (f) => f.rsi < 30 },
  { key: "blowoff<25", side: "SHORT", note: "RSI < 25", test: (f) => f.rsi < 25 },
  { key: "blowoff<20", side: "SHORT", note: "RSI < 20", test: (f) => f.rsi < 20 },
  { key: "hot>70", side: "SHORT", note: "RSI > 70 (uptrend tape)", test: (f) => f.rsi > 70 },
  { key: "hot>60", side: "SHORT", note: "RSI > 60", test: (f) => f.rsi > 60 },
  { key: "hot>50", side: "SHORT", note: "RSI > 50", test: (f) => f.rsi > 50 },
  { key: "band 30-60", side: "SHORT", note: "outside [30,60]", test: (f) => f.rsi < 30 || f.rsi > 60 },
  { key: "band 25-55", side: "SHORT", note: "outside [25,55]", test: (f) => f.rsi < 25 || f.rsi > 55 },
  { key: "band 35-65", side: "SHORT", note: "outside [35,65]", test: (f) => f.rsi < 35 || f.rsi > 65 },
  { key: "rising1", side: "SHORT", note: "RSI rising on the signal bar", test: (f) => f.slope1 > 0 },
  { key: "rising3", side: "SHORT", note: "RSI higher than 3 bars ago", test: (f) => f.slope3 > 0 },
  { key: "reclaim50", side: "SHORT", note: "not crossing down through 50", test: (f) => !(f.rsi < 50 && f.prev >= 50) },
  { key: "shallow<2", side: "SHORT", note: "no bounce (rise10 < 2)", test: (f) => f.rise10 < 2 },
  { key: "shallow<5", side: "SHORT", note: "rise10 < 5", test: (f) => f.rise10 < 5 },
  { key: "deep>15", side: "SHORT", note: "rise10 > 15 (deep bounce)", test: (f) => f.rise10 > 15 },
  { key: "pos>0.5", side: "SHORT", note: "RSI above its 50-bar median", test: (f) => f.pctile50 > 0.5 },
];

function featureMeans(fs: Features[]) {
  return {
    n: fs.length,
    rsi: mean(fs.map((f) => f.rsi)),
    slope3: mean(fs.map((f) => f.slope3)),
    pctile50: mean(fs.map((f) => f.pctile50)),
    dip10: mean(fs.map((f) => f.dip10)),
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const trades = loadTrades(args.trades);
  if (trades.length === 0) {
    console.log(`No closed trades in ${args.trades}.`);
    return;
  }
  const t0 = Math.min(...trades.map((t) => t.entryTime));
  const t1 = Math.max(...trades.map((t) => t.entryTime));
  const spanDays = (t1 - t0) / DAY_MS;
  const f = (ms: number) => new Date(ms).toISOString().replace("T", " ").slice(0, 16);

  console.log(`\n═══ ${args.label.toUpperCase()} · 15m RSI PULLBACK LAB ═══`);
  console.log(`Ledger: ${trades.length} closed trades · ${new Set(trades.map((t) => t.coin)).size} coins · ` +
    `${f(t0)} → ${f(t1)} (~${spanDays.toFixed(1)} days)`);
  console.log(`  LONG ${trades.filter((t) => t.side === "LONG").length} · ` +
    `SHORT ${trades.filter((t) => t.side === "SHORT").length} · net ${signed(R(trades))}R`);
  if (spanDays < 30) console.log(`  ⚠ span < 30 days — directional evidence, NOT a promotion-bar verdict.`);

  const coins = [...new Set(trades.map((t) => t.coin))].sort();
  const barsNeeded = Math.min(3000, Math.ceil((Date.now() - t0) / BAR_MS) + WARMUP_BARS + 20);
  const klinesByCoin: Record<string, Kline[]> = {};
  for (const coin of coins) {
    try {
      klinesByCoin[coin] = await fetchKlines(coin, "15m", barsNeeded);
    } catch (e) {
      console.error(`  (${coin}: 15m fetch failed — ${(e as Error).message})`);
    }
  }
  console.log(`Fetched 15m bars for ${Object.keys(klinesByCoin).length}/${coins.length} coins ` +
    `(~${barsNeeded} bars each)\n`);

  const results: any[] = [];
  for (const period of args.periods) {
    // RSI per coin, computed once per period.
    const rsiByCoin: Record<string, number[]> = {};
    for (const [coin, k] of Object.entries(klinesByCoin)) {
      rsiByCoin[coin] = rsiSeries(k.map((b) => b.close), period);
    }
    // Feature per trade.
    const scored: { t: Trade; feat: Features }[] = [];
    for (const t of trades) {
      const k = klinesByCoin[t.coin];
      const rsi = rsiByCoin[t.coin];
      if (!k || !rsi) continue;
      const feat = featuresAt(k, rsi, t.entryTime, period);
      if (!feat) continue;
      scored.push({ t, feat });
    }

    const longs = scored.filter((s) => s.t.side === "LONG");
    const shorts = scored.filter((s) => s.t.side === "SHORT");
    const winL = featureMeans(longs.filter((s) => s.t.r > 0).map((s) => s.feat));
    const losL = featureMeans(longs.filter((s) => s.t.r <= 0).map((s) => s.feat));
    const winS = featureMeans(shorts.filter((s) => s.t.r > 0).map((s) => s.feat));
    const losS = featureMeans(shorts.filter((s) => s.t.r <= 0).map((s) => s.feat));

    const rules = [...LONG_RULES, ...SHORT_RULES].map((tmpl) => {
      const pool = scored.filter((s) => s.t.side === tmpl.side);
      const blocked = pool.filter((s) => tmpl.test(s.feat));
      const { t, days } = pairedDayT(blocked.map((s) => s.t), pool.map((s) => s.t));
      return {
        key: tmpl.key,
        side: tmpl.side,
        note: tmpl.note,
        pool: pool.length,
        blocked: blocked.length,
        blockedR: R(blocked.map((s) => s.t)),
        delta: -R(blocked.map((s) => s.t)),
        t,
        days,
        winners: blocked.filter((s) => s.t.r > 0).length,
        losers: blocked.filter((s) => s.t.r <= 0).length,
      };
    });

    results.push({ period, scored: scored.length, longs: longs.length, shorts: shorts.length, winL, losL, winS, losS, rules });
  }

  if (args.json) {
    console.log(JSON.stringify(results, null, 2));
    return;
  }

  // ── A. Separation ──────────────────────────────────────────────────────
  console.log("── A. SEPARATION AT ENTRY (means; diff = winner − loser) ──────────────");
  console.log("period  side   n(win/los)  rsi            slope3          pctile50        dip10/rise10");
  for (const r of results) {
    const fmt = (w: any, l: any) => {
      const d = (a: number, b: number, dp = 2) => `${a.toFixed(dp)} vs ${b.toFixed(dp)} (${signed(a - b, 2)})`;
      return (
        String(r.period).padEnd(8) +
        d(w.rsi, l.rsi, 1).padEnd(24) +
        d(w.slope3, l.slope3, 1).padEnd(16) +
        d(w.pctile50, l.pctile50, 2).padEnd(16) +
        d(w.dip10, l.dip10, 1)
      );
    };
    console.log(`LONG  ` + `n=${r.winL.n}/${r.losL.n}`.padEnd(8) + `${r.period}`.padEnd(8) + fmt(r.winL, r.losL));
    console.log(`SHORT ` + `n=${r.winS.n}/${r.losS.n}`.padEnd(8) + `${r.period}`.padEnd(8) + fmt(r.winS, r.losS));
  }

  // ── B. Counterfactual rules ────────────────────────────────────────────
  for (const side of ["LONG", "SHORT"] as Side[]) {
    const keys = [...new Set(results.flatMap((r: any) => r.rules.filter((x: any) => x.side === side).map((x: any) => x.key)))];
    console.log(`\n── B. COUNTERFACTUAL — ${side} rules (delta = −R blocked; + is better) ──`);
    console.log("rule".padEnd(13) + results.map((r: any) => `p${r.period}`.padStart(13)).join(""));
    for (const key of keys) {
      let line = key.padEnd(13);
      for (const r of results) {
        const rule = r.rules.find((x: any) => x.side === side && x.key === key);
        if (!rule) {
          line += "".padStart(13);
          continue;
        }
        const cell = `${rule.blocked}n ${signed(rule.delta, 1)}R`;
        line += cell.padStart(13);
      }
      console.log(line);
    }
    // Paired-day t for the same grid (sign = direction of the improvement).
    console.log(`  t-stat (same grid; |t| ≥ 2 = clears the promotion bar):`);
    console.log("rule".padEnd(13) + results.map((r: any) => `p${r.period}`.padStart(13)).join(""));
    for (const key of keys) {
      let line = key.padEnd(13);
      for (const r of results) {
        const rule = r.rules.find((x: any) => x.side === side && x.key === key);
        line += (rule ? signed(rule.t, 1) : "").padStart(13);
      }
      console.log(line);
    }
  }

  // ── C. Autopsy of the best rule ────────────────────────────────────────
  const flat = results.flatMap((r: any) => r.rules.map((x: any) => ({ ...x, period: r.period })));
  const best = [...flat].sort((a, b) => b.delta - a.delta).slice(0, 6);
  console.log(`\n── C. TOP 6 RULES BY DELTA ────────────────────────────────────────────`);
  console.log("period  side   rule           blocked  blockedR    delta     t     W/L");
  for (const b of best) {
    console.log(
      String(b.period).padEnd(8) + b.side.padEnd(7) + b.key.padEnd(15) +
      String(b.blocked).padEnd(9) + signed(b.blockedR).padStart(8) + "  " +
      signed(b.delta).padStart(8) + "  " + signed(b.t).padStart(6) + "  " +
      `${b.winners}/${b.losers}`,
    );
  }
  const rows = results.map((r: any) => {
    const longRules = r.rules.filter((x: any) => x.side === "LONG");
    const shortRules = r.rules.filter((x: any) => x.side === "SHORT");
    return {
      period: r.period,
      scored: r.scored,
      longs: r.longs,
      shorts: r.shorts,
      bestLong: longRules.reduce((a: any, b: any) => (b.delta > a.delta ? b : a), longRules[0]),
      bestShort: shortRules.reduce((a: any, b: any) => (b.delta > a.delta ? b : a), shortRules[0]),
    };
  });
  console.log(`\n── D. BEST-ARM SUMMARY ───────────────────────────────────────────────`);
  console.log("period  scored  best LONG rule        delta    t   | best SHORT rule       delta    t");
  for (const r of rows) {
    console.log(
      String(r.period).padEnd(8) + String(r.scored).padEnd(8) +
      r.bestLong.key.padEnd(22) + signed(r.bestLong.delta, 1).padStart(6) + signed(r.bestLong.t, 1).padStart(7) + "  | " +
      r.bestShort.key.padEnd(22) + signed(r.bestShort.delta, 1).padStart(6) + signed(r.bestShort.t, 1).padStart(7),
    );
  }
  console.log("");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
