/**
 * WEEKLY REPORT — full performance review of the Layer 2 paper book,
 * grouped by entry week (Mon-Sun). Pulls every logged context dimension
 * into per-week tables: PnL / WR / expectancy, side split, session split,
 * top & bottom coins, BTC-regime split, advisor interaction, excursion
 * profile (MFE/MAE), streaks and drawdown trajectory.
 *
 * Run: bun scripts/weekly-report.ts
 */
import { ConvexHttpClient } from "convex/browser";
import { api } from "../src/convex/_generated/api";

const client = new ConvexHttpClient(process.env.VITE_CONVEX_URL!);
const all: any[] = await client.query((api as any).paperTrading.getAllTradesRaw, {});
const rows = all
  .filter((t) => t.book === "layer2" && t.status === "closed")
  .sort((a, b) => a.entryTime - b.entryTime);

// ISO week key (Monday start)
const weekKey = (ms: number) => {
  const d = new Date(ms);
  const mon = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  mon.setUTCDate(mon.getUTCDate() - ((mon.getUTCDay() + 6) % 7));
  return mon.toISOString().slice(0, 10);
};

const weeks = new Map<string, any[]>();
for (const t of rows) {
  const k = weekKey(t.entryTime);
  if (!weeks.has(k)) weeks.set(k, []);
  weeks.get(k)!.push(t);
}

const pnl = (s: any[]) => s.reduce((a, t) => a + (t.pnlUsd ?? 0), 0);
const wr = (s: any[]) => (s.length ? (s.filter((t) => (t.pnlUsd ?? 0) > 0).length / s.length) * 100 : 0);
const stats = (label: string, s: any[]) => {
  if (!s.length) return;
  const p = pnl(s);
  const r = s.filter((t) => typeof t.realizedR === "number");
  const avgR = r.length ? r.reduce((a, t) => a + t.realizedR, 0) / r.length : null;
  console.log(
    `${label.padEnd(30)} ${String(s.length).padStart(4)} tr  WR ${wr(s).toFixed(0).padStart(3)}%  PnL ${p
      .toFixed(2)
      .padStart(9)}  exp ${(p / s.length).toFixed(2).padStart(6)}${avgR !== null ? `  R ${avgR.toFixed(2)}` : ""}`
  );
};

// equity curve + drawdown
let eq = 150;
let peak = 150;
let maxDd = 0;
const equity = rows.map((t) => {
  eq += t.pnlUsd ?? 0;
  peak = Math.max(peak, eq);
  maxDd = Math.max(maxDd, peak - eq);
  return { time: t.exitTime ?? t.entryTime, eq };
});

console.log("╔══════════════════════════════════════════════════════════════╗");
console.log("║          LAYER 2 PAPER BOOK — WEEKLY REPORT (all-time)       ║");
console.log("╚══════════════════════════════════════════════════════════════╝");
console.log(
  `\nBook: ${rows.length} closed trades · equity $150.00 → $${eq.toFixed(2)} (${(((eq - 150) / 150) * 100).toFixed(1)}%) · max drawdown $${maxDd.toFixed(2)}\n`
);

for (const [wk, s] of [...weeks.entries()].sort()) {
  const wins = s.filter((t) => (t.pnlUsd ?? 0) > 0);
  const losses = s.filter((t) => (t.pnlUsd ?? 0) <= 0);
  const avgWin = wins.length ? pnl(wins) / wins.length : 0;
  const avgLoss = losses.length ? pnl(losses) / losses.length : 0;
  const pf = Math.abs(avgWin * wins.length / (avgLoss * losses.length || -1));
  const wks = new Map<string, number>();
  for (const t of s) {
    const k = weekKey(t.entryTime);
    wks.set(k, (wks.get(k) ?? 0) + (t.pnlUsd ?? 0));
  }
  // open positions carried from the week (informational)
  console.log("───────────────────────────────────────────────────────────────");
  console.log(`WEEK OF ${wk}  (${s.length} trades, ${new Date(s[0].entryTime).toISOString().slice(5, 10)} → ${new Date(s[s.length - 1].entryTime).toISOString().slice(5, 10)})`);
  console.log(
    `  PnL ${pnl(s).toFixed(2).padStart(9)}  WR ${wr(s).toFixed(1)}%  avgWin ${avgWin.toFixed(2)}  avgLoss ${avgLoss.toFixed(2)}  PF ${isFinite(pf) ? pf.toFixed(2) : "—"}`
  );

  console.log("  --- by side ---");
  stats("  LONG", s.filter((t) => t.type === "LONG"));
  stats("  SHORT", s.filter((t) => t.type === "SHORT"));

  console.log("  --- by session ---");
  for (const ses of ["asia", "london", "ldn-ny", "ny", "late"]) {
    stats(`  ${ses}`, s.filter((t) => (t.session ?? "") === ses));
  }

  console.log("  --- by BTC regime at entry ---");
  for (const r of ["up", "down", "chop"]) stats(`  btc ${r}`, s.filter((t) => t.btcTrendAtEntry === r));

  const coins = [...new Set(s.map((t) => t.coin))];
  const coinPnl = coins
    .map((c) => ({ c, p: pnl(s.filter((t) => t.coin === c)), n: s.filter((t) => t.coin === c).length }))
    .sort((a, b) => b.p - a.p);
  const top = coinPnl.slice(0, 3);
  const bot = coinPnl.slice(-3).reverse();
  console.log(
    `  top coins   : ${top.map((x) => `${x.c} ${x.p >= 0 ? "+" : ""}${x.p.toFixed(2)} (${x.n})`).join(" · ")}`
  );
  console.log(
    `  worst coins : ${bot.map((x) => `${x.c} ${x.p >= 0 ? "+" : ""}${x.p.toFixed(2)} (${x.n})`).join(" · ")}`
  );

  // exit reason split + excursion profile
  const tp = s.filter((t) => t.reason === "Take Profit");
  const sl = s.filter((t) => (t.reason ?? "").startsWith("Stop"));
  const mfeWin = wins.filter((t) => typeof t.mfeR === "number");
  const losers = losses.filter((t) => typeof t.maeR === "number");
  const reachedHalfR = losses.filter((t) => (t.mfeR ?? 0) >= 0.5).length;
  console.log(
    `  exits: TP ${tp.length} · SL ${sl.length}   |   losers that reached +0.5R first: ${reachedHalfR}/${losses.length}   |   winners MFE capture: ${
      mfeWin.length ? (wins.reduce((a, t) => a + (t.mfeCaptureRatio ?? 0), 0) / Math.max(1, wins.filter((t) => t.mfeCaptureRatio !== undefined).length)).toFixed(2) : "—"
    }`
  );

  // streaks within the week
  let cur = 0, best = 0, worst = 0;
  for (const t of s) {
    if ((t.pnlUsd ?? 0) > 0) cur = cur >= 0 ? cur + 1 : 1;
    else cur = cur <= 0 ? cur - 1 : -1;
    best = Math.max(best, cur);
    worst = Math.min(worst, cur);
  }
  console.log(`  streaks: best +${best}W · worst ${worst}L\n`);
}

console.log("───────────────────────────────────────────────────────────────");
console.log("WEEK-OVER-WEEK SUMMARY");
for (const [wk, s] of [...weeks.entries()].sort()) {
  console.log(
    `  ${wk}  ${String(s.length).padStart(4)} tr  WR ${wr(s).toFixed(0).padStart(3)}%  PnL ${pnl(s).toFixed(2).padStart(9)}`
  );
}
