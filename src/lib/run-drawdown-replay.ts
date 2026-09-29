/**
 * DRAWDOWN REPLAY (2026-09-29) — backtest the CURRENT implemented strategy
 * over the drawdown window since 2026-09-28.
 *
 * The local Convex backend is not persistent, so live trade rows since 09-28
 * are not queryable in this workspace. This script reconstructs what the
 * shipped engine WOULD have taken over the window, using the fresh
 * `data/klines/` caches (15m + 4h, last written 2026-09-29 01:51), so the
 * drawdown can be attributed to the strategy rather than to data loss.
 *
 * Config mirrors the LIVE book (src/convex/strategyEngine.ts + layer2-signal):
 *   SL 1.5% · 60x · r-lock start 1.5 / step 0.25 / max 8R · 1% risk
 *   4h EMA75 gate (the harness's HTF filter) · 1h per-pair cooldown
 *   vol floor atrFloorPctLong 0.60 (the 2026-09-27 addition)
 *
 * Arms:
 *   BOOK       — the shipped config, all cached pairs
 *   NOFLOOR    — identical minus the ATR% floor (is the 09-27 floor
 *                responsible for the recent bleed, or was it already there?)
 *   TOP n/day  — entry-frequency cap at the live book's realized cadence
 *
 * Reported per arm: n, WR, net R, R/trade, PF, maxDD (R), exit mix, and the
 * worst per-pair books — the shape of the drawdown, not a promotion claim
 * (2-day window, no paired-day t possible).
 */

import type { Kline } from "./types";
import { getCachedKlines, type CachedKline } from "./kline-cache";
import { runBacktest, type BacktestConfig } from "./backtest";
import { SEP11_25_SNAPSHOT } from "./tracked-pairs";

const WINDOW_START = Date.parse("2026-09-28T00:00:00Z");
const WINDOW_END = Date.now();
const BAR_MS = 900_000;
const WARMUP_15M_BARS = 300;
const WARMUP_4H_BARS = 300;
const SL_PCT = 1.5;
const LEVERAGE = 60; // live: 60x (liq ≈1.67% vs 1.5% stop)
const RISK_FRACTION = 0.01; // live: 1% risk/trade
const R_POINTS = SL_PCT * LEVERAGE; // 90 leveraged-pnl points = 1R (live normalisation)

const BASE: Partial<BacktestConfig> = {
  pivotLookback: 5,
  stopLossPercent: SL_PCT,
  takeProfitPercent: SL_PCT * 2,
  filterType: "ema",
  ema15m: 50,
  leverage: LEVERAGE,
  startingCapital: 300,
  riskPct: RISK_FRACTION,
  tpMode: "rlock",
  lockStartR: 1.5,
  lockStepR: 0.25,
  maxTargetR: 8,
  cooldownMin: 60, // live: 1h per-pair cooldown
  cooldownOnlyAfterLoss: true, // live arms it on losers (revenge-trading guard)
  minAtrPct: 0.60, // live atrFloorPctLong = 0.60 (2026-09-27)
};

type Row = { pair: string; reason: string; r: number; day: number; entryTime: number; hour: number };

function toK(bars: CachedKline[]): Kline[] {
  return bars.map((x) => ({ ...x, quoteVolume: x.volume, trades: 0, isClosed: true }) as Kline);
}

function runUniverse(cfg: Partial<BacktestConfig>, data: Map<string, { k15: Kline[]; k4h: Kline[] }>): Row[] {
  const rows: Row[] = [];
  for (const [pair, { k15, k4h }] of data) {
    const res = runBacktest(k15, k4h, cfg);
    for (const t of res.trades) {
      if (t.entryTime < WINDOW_START || t.entryTime >= WINDOW_END) continue;
      rows.push({
        pair,
        reason: t.reason ?? "?",
        r: (t.pnlPercent ?? 0) / R_POINTS,
        day: Math.floor(t.entryTime / 86_400_000),
        entryTime: t.entryTime,
        hour: new Date(t.entryTime).getUTCHours(),
      });
    }
  }
  return rows;
}

function stats(rows: Row[]) {
  const n = rows.length;
  if (!n) return { n: 0, wr: NaN, net: 0, perT: NaN, pf: NaN, maxDDr: 0, best: NaN, worst: NaN };
  const chrono = [...rows].sort((a, b) => a.entryTime - b.entryTime);
  let cum = 0, peak = 0, maxDDr = 0;
  for (const t of chrono) {
    cum += t.r;
    if (cum > peak) peak = cum;
    if (peak - cum > maxDDr) maxDDr = peak - cum;
  }
  const wins = rows.filter((t) => t.r > 0);
  const gp = wins.reduce((a, t) => a + t.r, 0);
  const gl = Math.abs(rows.filter((t) => t.r <= 0).reduce((a, t) => a + t.r, 0));
  return {
    n,
    wr: (wins.length / n) * 100,
    net: cum,
    perT: cum / n,
    pf: gl > 0 ? gp / gl : NaN,
    maxDDr,
    best: Math.max(...rows.map((t) => t.r)),
    worst: Math.min(...rows.map((t) => t.r)),
  };
}

function mix(rows: Row[]): string {
  const h = new Map<string, number>();
  for (const t of rows) h.set(t.reason, (h.get(t.reason) ?? 0) + 1);
  return [...h.entries()].sort((a, b) => b[1] - a[1]).map(([r, n]) => `${r} ${n}`).join(" · ") || "—";
}

const r3 = (v: number) => (Number.isFinite(v) ? `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(2)}` : "—");
const num = (v: number, d = 2) => (Number.isFinite(v) ? v.toFixed(d) : "—");
const stamp = (ms: number) => new Date(ms).toISOString().slice(5, 16).replace("T", " ");

async function main(): Promise<void> {
  const t0 = Date.now();
  console.log(`═══ DRAWDOWN REPLAY · 2026-09-28 00:00 UTC → now · current live config (r-lock 1.5/0.25/8R, SL 1.5%, 60x, ATR floor 0.60%) ═══`);

  const since15 = WINDOW_START - WARMUP_15M_BARS * BAR_MS;
  const since4h = WINDOW_START - WARMUP_4H_BARS * 4 * 3_600_000;
  const data = new Map<string, { k15: Kline[]; k4h: Kline[] }>();
  const loaded: string[] = [];
  for (const pair of SEP11_25_SNAPSHOT) {
    try {
      const [b15, b4h] = await Promise.all([
        getCachedKlines(pair, "15m", { startMs: since15, endMs: WINDOW_END }),
        getCachedKlines(pair, "4h", { startMs: since4h, endMs: WINDOW_END }),
      ]);
      const k15 = toK(b15), k4h = toK(b4h);
      if (k15.length < 200 || k4h.length < 90) continue;
      data.set(pair, { k15, k4h });
      loaded.push(pair);
    } catch { /* skip */ }
  }
  console.log(`loaded ${data.size}/${SEP11_25_SNAPSHOT.length} pairs from cache · ${((Date.now() - t0) / 1000).toFixed(1)}s\n`);
  if (data.size === 0) {
    console.error("No cached pairs cover the window — run a cache refresh first (bun run cache:*).");
    process.exit(1);
  }

  const book = runUniverse(BASE, data);
  const noFloor = runUniverse({ ...BASE, minAtrPct: undefined }, data);
  // Entry-frequency cap: keep the first N entries per pair per 6h bucket (live book cadence proxy)
  const capped = (() => {
    const perBucket = new Map<string, number>();
    return book.filter((t) => {
      const key = `${t.pair}|${Math.floor(t.entryTime / (6 * 3_600_000))}`;
      const c = perBucket.get(key) ?? 0;
      if (c >= 2) return false;
      perBucket.set(key, c + 1);
      return true;
    });
  })();

  console.log("arm         n     WR      net R    R/t      PF    maxDD(R)  best    worst");
  for (const [label, rows] of [["BOOK", book], ["NOFLOOR", noFloor], ["TOP2/6h", capped]] as const) {
    const s = stats(rows);
    console.log(
      `${label.padEnd(11)} ${String(s.n).padStart(4)} ${num(s.wr, 0).padStart(5)}% ${r3(s.net).padStart(8)} ${r3(s.perT).padStart(8)} ` +
      `${num(s.pf, 2).padStart(6)} ${num(s.maxDDr, 2).padStart(8)} ${r3(s.best).padStart(7)} ${r3(s.worst).padStart(7)}`,
    );
  }

  console.log("\n── BOOK exit mix ──");
  console.log(mix(book));

  console.log("\n── BOOK equity curve (chronological, cumulative R) ──");
  const chrono = [...book].sort((a, b) => a.entryTime - b.entryTime);
  let cum = 0;
  for (const t of chrono) {
    cum += t.r;
    console.log(`${stamp(t.entryTime)}  ${t.pair.padEnd(10)} ${t.reason.padEnd(12)} ${r3(t.r).padStart(7)}   cum ${r3(cum)}`);
  }

  console.log("\n── per-pair damage (BOOK, worst 12 by net R) ──");
  const perPair = new Map<string, { n: number; net: number }>();
  for (const t of book) {
    const p = perPair.get(t.pair) ?? { n: 0, net: 0 };
    p.n++; p.net += t.r;
    perPair.set(t.pair, p);
  }
  const worst = [...perPair.entries()].sort((a, b) => a[1].net - b[1].net).slice(0, 12);
  for (const [pair, p] of worst) console.log(`${pair.padEnd(10)} n=${String(p.n).padStart(3)}  net ${r3(p.net)}`);

  console.log("\n── BOOK entry hour histogram (UTC) ──");
  const hours = new Array(24).fill(0);
  for (const t of book) hours[t.hour]++;
  console.log(hours.map((c, h) => (c ? `${String(h).padStart(2)}:00 ${c}` : null)).filter(Boolean).join(" · "));

  console.log(`\nwrites: none · elapsed ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
