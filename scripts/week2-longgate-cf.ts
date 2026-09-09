/**
 * Week-2 counterfactual: what if htfGateLong had been ON during the week of
 * 2026-09-07? Removes LONG trades whose htfTrend1h === "down" (the exact set
 * the live gate would block) and recomputes the week's stats, day by day,
 * plus the counterfactual equity path.
 * Run: bun scripts/week2-longgate-cf.ts
 */
import { ConvexHttpClient } from "convex/browser";
import { api } from "../src/convex/_generated/api";

const client = new ConvexHttpClient(process.env.VITE_CONVEX_URL!);
const all: any[] = await client.query((api as any).paperTrading.getAllTradesRaw, {});
const rows = all
  .filter((t) => t.book === "layer2" && t.status === "closed")
  .sort((a, b) => a.entryTime - b.entryTime);

const WEEK_START = Date.UTC(2026, 8, 7); // Sep 7 2026, UTC
const week2 = rows.filter((t) => t.entryTime >= WEEK_START && t.entryTime < WEEK_START + 7 * 864e5);

const blocked = week2.filter((t) => t.type === "LONG" && t.htfTrend1h === "down");
const kept = week2.filter((t) => !(t.type === "LONG" && t.htfTrend1h === "down"));

const pnl = (s: any[]) => s.reduce((a, t) => a + (t.pnlUsd ?? 0), 0);
const wr = (s: any[]) => (s.length ? (s.filter((t) => (t.pnlUsd ?? 0) > 0).length / s.length) * 100 : 0);

console.log("=== WEEK OF 2026-09-07 — actual vs long-gate-ON counterfactual ===\n");
console.log(`ACTUAL     : ${week2.length} trades  WR ${wr(week2).toFixed(1)}%  PnL ${pnl(week2).toFixed(2)}`);
console.log(`WITH GATE  : ${kept.length} trades  WR ${wr(kept).toFixed(1)}%  PnL ${pnl(kept).toFixed(2)}`);
console.log(`gate removes ${blocked.length} longs worth ${pnl(blocked).toFixed(2)} → saves ${(-pnl(blocked)).toFixed(2)}`);
console.log(`\nBUT: blocked longs WR ${wr(blocked).toFixed(1)}% vs allowed longs WR ${wr(kept.filter((t) => t.type === "LONG")).toFixed(1)}% — the gate removes the BETTER long bucket in this week\n`);

// day-by-day
console.log("=== Day by day (UTC) ===");
const days = [...new Set(week2.map((t) => new Date(t.entryTime).toISOString().slice(0, 10)))];
for (const d of days) {
  const dayAll = week2.filter((t) => new Date(t.entryTime).toISOString().slice(0, 10) === d);
  const dayBlocked = blocked.filter((t) => new Date(t.entryTime).toISOString().slice(0, 10) === d);
  if (!dayBlocked.length) {
    console.log(`${d}  actual ${pnl(dayAll).toFixed(2).padStart(8)}  → gate: no change (0 blocked)`);
  } else {
    console.log(
      `${d}  actual ${pnl(dayAll).toFixed(2).padStart(8)}  → gate ${pnl(dayAll) - pnl(dayBlocked) >= 0 ? "+" : ""}${(pnl(dayAll) - pnl(dayBlocked)).toFixed(2)}  (${dayBlocked.length} blocked, worth ${pnl(dayBlocked).toFixed(2)})`
    );
  }
}

// counterfactual equity path (starts from $150 seed for the whole book replay)
let eqA = 150, eqG = 150, peakA = 150, peakG = 150, ddA = 0, ddG = 0;
for (const t of rows) {
  const isWeek2 = t.entryTime >= WEEK_START && t.entryTime < WEEK_START + 7 * 864e5;
  eqA += t.pnlUsd ?? 0;
  peakA = Math.max(peakA, eqA); ddA = Math.max(ddA, peakA - eqA);
  if (!isWeek2 || !(t.type === "LONG" && t.htfTrend1h === "down")) {
    eqG += t.pnlUsd ?? 0;
    peakG = Math.max(peakG, eqG); ddG = Math.max(ddG, peakG - eqG);
  }
}
console.log(`\n=== Book-wide counterfactual (all-time replay) ===`);
console.log(`actual      : equity ${eqA.toFixed(2)}  maxDD ${ddA.toFixed(2)}`);
console.log(`long gate ON: equity ${eqG.toFixed(2)}  maxDD ${ddG.toFixed(2)}`);
console.log(`difference  : ${eqG - eqA >= 0 ? "+" : ""}${(eqG - eqA).toFixed(2)} equity, ${ddG - ddA >= 0 ? "+" : ""}${(ddG - ddA).toFixed(2)} drawdown`);
