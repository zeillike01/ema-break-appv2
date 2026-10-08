#!/usr/bin/env bun
// WOLFE MINING — offline cohort analysis over 4Y backtest trade CSVs.
// run-trade-mining.ts mines the live deployment books; this mines the
// luxphase2 4Y artifacts (data/lab/luxalgo/results-4y/<slug>__<COIN>_trades.csv)
// with the same bucket spirit: regime at entry, hold-time, direction.
// Usage:
//   bun run src/lib/run-wolfe-mining.ts --slug=wolfe-waves
//   bun run src/lib/run-wolfe-mining.ts --slug=abcd --out=data/lab/wolfe-mining-abcd.json
import fs from "node:fs";

const arg = (n: string) => {
  const h = process.argv.find((a) => a.startsWith(`--${n}=`));
  return h ? h.slice(n.length + 3) : null;
};
const SLUG = arg("slug") ?? "wolfe-waves";
const RES = "data/lab/luxalgo/results-4y";
const OUT = arg("out") ?? `data/lab/wolfe-mining-${SLUG}.json`;
const COINS = ["BTC", "ETH", "SOL", "ADA", "INJ", "JASMY", "AVAX", "DOT", "DOGE", "LINK", "XRP", "ZEC", "SHIB"];

type T = {
  coin: string; dir: string; pnl: number; pnlPct: number;
  reason: string; regIn: string; regOut: string; holdBars: number;
};

const rows: T[] = [];
for (const coin of COINS) {
  const p = `${RES}/${SLUG}__${coin}_trades.csv`;
  if (!fs.existsSync(p)) { console.error(`missing ${p}`); continue; }
  const lines = fs.readFileSync(p, "utf8").trim().split("\n").slice(1);
  for (const ln of lines) {
    const c = ln.split(",");
    rows.push({
      coin, dir: c[2], pnl: Number(c[7]), pnlPct: Number(c[8]),
      reason: c[9], regIn: c[10], regOut: c[11], holdBars: Number(c[12]),
    });
  }
}

const r2 = (x: number) => Math.round(x * 100) / 100;
function bucket(key: string, rs: T[]) {
  const w = rs.filter((t) => t.pnl > 0);
  const gw = w.reduce((a, t) => a + t.pnl, 0);
  const gl = -rs.filter((t) => t.pnl <= 0).reduce((a, t) => a + t.pnl, 0);
  return {
    key, n: rs.length,
    winRate: rs.length ? r2((100 * w.length) / rs.length) : 0,
    netPnl: r2(rs.reduce((a, t) => a + t.pnl, 0)),
    avgPnlPct: rs.length ? r2(rs.reduce((a, t) => a + t.pnlPct, 0) / rs.length) : 0,
    avgHoldH: rs.length ? r2(rs.reduce((a, t) => a + t.holdBars, 0) / rs.length) : 0,
    profitFactor: gl > 0 ? r2(gw / gl) : gw > 0 ? 99 : 0,
  };
}
const by = (fn: (t: T) => string) => {
  const m = new Map<string, T[]>();
  for (const t of rows) { const k = fn(t); m.set(k, [...(m.get(k) ?? []), t]); }
  return [...m.entries()].map(([k, v]) => bucket(k, v)).sort((a, b) => b.n - a.n);
};
const holdBand = (h: number) =>
  h <= 6 ? "0-6h" : h <= 24 ? "6-24h" : h <= 72 ? "1-3d" : h <= 168 ? "3-7d" : ">7d";

const W = rows.filter((t) => t.pnl > 0), L = rows.filter((t) => t.pnl <= 0);
const report = {
  slug: SLUG, coins: COINS, n: rows.length,
  headline: bucket("all", rows),
  winners: { n: W.length, avgHoldH: r2(W.reduce((a, t) => a + t.holdBars, 0) / Math.max(1, W.length)), avgPnlPct: r2(W.reduce((a, t) => a + t.pnlPct, 0) / Math.max(1, W.length)) },
  losers: { n: L.length, avgHoldH: r2(L.reduce((a, t) => a + t.holdBars, 0) / Math.max(1, L.length)), avgPnlPct: r2(L.reduce((a, t) => a + t.pnlPct, 0) / Math.max(1, L.length)) },
  byRegimeIn: by((t) => t.regIn),
  byRegimeOut: by((t) => t.regOut),
  byHold: by((t) => holdBand(t.holdBars)),
  byDirection: by((t) => t.dir),
  byExit: by((t) => t.reason),
  byCoin: by((t) => t.coin),
};
fs.mkdirSync("data/lab", { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(report, null, 1));

console.log(`=== ${SLUG} n=${rows.length} ===`);
const h = report.headline;
console.log(`headline: WR=${h.winRate}% netPnl=$${h.netPnl} PF=${h.profitFactor} avgHold=${h.avgHoldH}h`);
console.log(`winners: n=${W.length} avgHold=${report.winners.avgHoldH}h avgPnl=${report.winners.avgPnlPct}%`);
console.log(`losers:  n=${L.length} avgHold=${report.losers.avgHoldH}h avgPnl=${report.losers.avgPnlPct}%`);
console.log("--- by regime at entry ---");
for (const b of report.byRegimeIn) console.log(`  ${b.key.padEnd(11)} n=${String(b.n).padStart(5)} WR=${String(b.winRate).padStart(5)}% net=$${String(b.netPnl).padStart(10)} PF=${b.profitFactor} avgHold=${b.avgHoldH}h`);
console.log("--- by hold time ---");
for (const b of report.byHold) console.log(`  ${b.key.padEnd(7)} n=${String(b.n).padStart(5)} WR=${String(b.winRate).padStart(5)}% net=$${String(b.netPnl).padStart(10)} PF=${b.profitFactor}`);
console.log("--- by direction ---");
for (const b of report.byDirection) console.log(`  ${b.key.padEnd(6)} n=${String(b.n).padStart(5)} WR=${String(b.winRate).padStart(5)}% net=$${String(b.netPnl).padStart(10)} PF=${b.profitFactor} avgHold=${b.avgHoldH}h`);
console.log("--- by exit reason ---");
for (const b of report.byExit) console.log(`  ${b.key.padEnd(8)} n=${String(b.n).padStart(5)} WR=${String(b.winRate).padStart(5)}% net=$${String(b.netPnl).padStart(10)}`);
console.log(`report: ${OUT}`);
