/**
 * BOOK-CHECK RUNNER — same engine as run-90d-mexc-detail.ts (the runner behind
 * the quoted INJ/TIA figures), with EMA41 forced for every candidate so coins
 * without a PAIR_CONFIGS entry are tested identically to the reference rows.
 *
 *   structure variant | EMA 41 | 4H MACD filter | 3m EMA31 confirm (when data
 *   exists) | fixed rlock ratchet (lock ≥3R, full exit 8R) | x20 | $150.
 *
 * Usage: bun run src/lib/run-bookcheck.ts [COIN ...]   (default: INJ TIA ZEC NEAR DASH ONDO UNI)
 */
import { runBacktest } from "./backtest";
import { fetchMexc, STEP_SEC } from "./run-daily-behavior";
import * as fs from "fs";
import * as path from "path";

type Kline = { openTime: number; open: number; high: number; low: number; close: number; closeTime: number; volume: number; trades: number; quoteVolume: number; isClosed: boolean };
const CACHE = "/tmp/bookcheck";
const STEP_MS: Record<string, number> = { Min15: 900_000, Min1: 60_000, Hour4: 14_400_000 };
const LEV = 20;

function enrich(k: { openTime: number; open: number; high: number; low: number; close: number }[], interval: string): Kline[] {
  return k.map((b) => ({
    ...b,
    closeTime: b.openTime + STEP_MS[interval],
    volume: 0, trades: 0, quoteVolume: 0, isClosed: true,
  }));
}

async function cached(coin: string, tf: "15m" | "1m" | "4h"): Promise<Kline[]> {
  const p = path.join(CACHE, `${coin}-${tf}.json`);
  const nowSec = Math.floor(Date.now() / 1000);
  const days = tf === "4h" ? 120 : 90;
  const interval = tf === "15m" ? "Min15" : tf === "1m" ? "Min1" : "Hour4";
  if (fs.existsSync(p)) {
    const raw = JSON.parse(fs.readFileSync(p, "utf-8")) as any[];
    return raw.length && raw[0].closeTime ? (raw as Kline[]) : enrich(raw, interval);
  }
  const raw = await fetchMexc(`${coin}_USDT`, interval, nowSec - days * 86400, nowSec);
  const k = enrich(raw, interval);
  fs.mkdirSync(CACHE, { recursive: true });
  fs.writeFileSync(p, JSON.stringify(k));
  return k;
}

function aggregate3m(k1m: Kline[]): Kline[] {
  const out: Kline[] = [];
  for (let i = 0; i + 3 <= k1m.length; i += 3) {
    const c = k1m.slice(i, i + 3);
    out.push({
      openTime: c[0].openTime, open: c[0].open, high: Math.max(...c.map((k) => k.high)),
      low: Math.min(...c.map((k) => k.low)), close: c[c.length - 1].close,
      closeTime: c[c.length - 1].closeTime, volume: c.reduce((s, k) => s + k.volume, 0),
      trades: 0, quoteVolume: 0, isClosed: true,
    });
  }
  return out;
}

async function main() {
  const argCoins = process.argv.slice(2).map((s) => s.toUpperCase());
  const coins = argCoins.length ? argCoins : ["INJ", "TIA", "ZEC", "NEAR", "DASH", "ONDO", "UNI"];
  console.log(`90-DAY ENGINE CHECK (detail-engine parity: structure | EMA41 | 4H MACD | rlock 3→8R | x${LEV})\n`);

  const rows: any[] = [];
  const failures: string[] = [];
  const queue = [...coins];
  let active = 0;
  await new Promise<void>((resolve) => {
    function next() {
      if (!queue.length && active === 0) return resolve();
      while (active < 2 && queue.length) {
        const coin = queue.shift()!;
        active++;
        (async () => {
          try {
            const [k15, k4h, k1m] = await Promise.all([cached(coin, "15m"), cached(coin, "4h"), cached(coin, "1m")]);
            const k3m = aggregate3m(k1m);
            const res = runBacktest(k15, k4h, {
              stopLossPercent: 0.3,
              takeProfitPercent: 1.2,
              filterType: "macd",
              ema15m: 41,
              leverage: LEV,
              startingCapital: 150,
              klinesConfirm: k3m.length > 40 ? k3m : undefined,
              confirmEma: 31,
              tpMode: "rlock",
              lockStartR: 3,
              maxTargetR: 8,
            });
            const trades = res.trades;
            const wins = trades.filter((t) => (t.pnlPercent ?? 0) > 0);
            const n = trades.length;
            const rOf = (t: (typeof trades)[number]) => (t.pnlPercent ?? 0) / LEV / 0.3;
            const totalR = trades.reduce((s, t) => s + rOf(t), 0);
            const grossW = wins.reduce((s, t) => s + (t.pnlPercent ?? 0), 0);
            const grossL = Math.abs(trades.filter((t) => (t.pnlPercent ?? 0) <= 0).reduce((s, t) => s + (t.pnlPercent ?? 0), 0));
            const pf = grossL > 0 ? grossW / grossL : Infinity;
            const longs = trades.filter((t) => t.entrySignal.type === "LONG");
            const shorts = trades.filter((t) => t.entrySignal.type === "SHORT");
            rows.push({
              coin, n, wr: n ? (wins.length / n) * 100 : 0, totalR, avgR: n ? totalR / n : 0,
              pf, dd: res.maxDrawdown, eq: res.finalEquity, win: wins.length,
              longs: longs.length, shorts: shorts.length,
              lr: longs.reduce((s, t) => s + rOf(t), 0), sr: shorts.reduce((s, t) => s + rOf(t), 0),
            });
            console.log(`  ${coin}: ${n} trades (${k15.length}/15m, ${k4h.length}/4h, ${k3m.length}/3m)`);
          } catch (e: any) { failures.push(`${coin}: ${e.message}`); }
          active--;
          next();
        })();
      }
    }
    next();
  });
  for (const f of failures) console.log(`  [skip] ${f}`);

  console.log(`\n  ${"coin".padEnd(7)} ${"trd".padStart(4)} ${"WR%".padStart(5)} ${"wins".padStart(5)} ${"totalR".padStart(8)} ${"avgR".padStart(7)} ${"PF".padStart(6)} ${"maxDD%".padStart(7)} ${"eq$".padStart(8)}  long/short (R)`);
  for (const r of rows.sort((a, b) => b.totalR - a.totalR)) {
    const pf = r.pf === Infinity ? "∞" : r.pf.toFixed(2);
    console.log(
      `  ${r.coin.padEnd(7)} ${String(r.n).padStart(4)} ${r.wr.toFixed(0).padStart(5)} ${String(r.win).padStart(5)} ` +
      `${(r.totalR >= 0 ? "+" : "") + r.totalR.toFixed(1).padStart(7)} ${(r.avgR >= 0 ? "+" : "") + r.avgR.toFixed(2).padStart(6)} ` +
      `${pf.padStart(6)} ${("-" + r.dd.toFixed(1)).padStart(7)} ${("$" + r.eq.toFixed(0)).padStart(8)}  ` +
      `${r.longs}L ${r.lr >= 0 ? "+" : ""}${r.lr.toFixed(1)}R / ${r.shorts}S ${r.sr >= 0 ? "+" : ""}${r.sr.toFixed(1)}R`,
    );
  }
  console.log("\n  Reference rows (INJ/TIA) should reproduce ≈ +114R / +94R from the earlier run.");
}

if (import.meta.main) main();
