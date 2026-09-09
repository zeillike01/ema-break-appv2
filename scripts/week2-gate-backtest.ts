/**
 * WEEK-2 GATE BACKTEST — run this when the trading week closes (Sunday
 * 22:00 UTC / when the last week-2 trade settles, any time after Sep 14).
 *
 * Compares the two books over the same week-2 window:
 *   • LIVE  (htfGateShort=ON, htfGateLong=ON, advisor, flow gate)
 *   • PAPER (gates off — the ungated baseline)
 * and answers: did the 1H gates + advisor combo actually lose less money
 * in the real downtrend, at what cost to bounce-week profits later?
 *
 * Also prints the paper-only counterfactual: how the week's paper trades
 * would have looked with each gate applied in isolation, so the three
 * layers (short gate / long gate / advisor) can be separated.
 *
 * Run: bun scripts/week2-gate-backtest.ts
 */
import { ConvexHttpClient } from "convex/browser";
import { api } from "../src/convex/_generated/api";

const client = new ConvexHttpClient(process.env.VITE_CONVEX_URL!);

const WEEK_START = Date.UTC(2026, 8, 7);
const WEEK_END = WEEK_START + 7 * 864e5;

const inWindow = (ms: number) => ms >= WEEK_START && ms < WEEK_END;

const stats = (label: string, s: any[]) => {
  if (!s.length) {
    console.log(`${label.padEnd(34)}    0 tr`);
    return;
  }
  const w = s.filter((t) => (t.pnlUsd ?? 0) > 0);
  const p = s.reduce((a, t) => a + (t.pnlUsd ?? 0), 0);
  const r = s.filter((t) => typeof t.realizedR === "number");
  const avgR = r.length ? r.reduce((a, t) => a + t.realizedR, 0) / r.length : null;
  console.log(
    `${label.padEnd(34)} ${String(s.length).padStart(3)} tr  WR ${((w.length / s.length) * 100).toFixed(0).padStart(3)}%  PnL ${p.toFixed(2).padStart(9)}  exp ${(p / s.length).toFixed(2).padStart(6)}${avgR !== null ? `  R ${avgR.toFixed(2)}` : ""}`
  );
};

const paper: any[] = await client.query((api as any).paperTrading.getAllTradesRaw, {});
const live: any[] = await client.query((api as any).liveEngine.getLiveTradesRaw, {});

const paperWeek = paper.filter((t) => t.book === "layer2" && t.status === "closed" && inWindow(t.entryTime));
const liveWeek = live.filter((t) => t.status === "closed" && inWindow(t.entryTime ?? t.entryTime));

console.log("╔════════════════════════════════════════════════════════════╗");
console.log("║   WEEK-2 GATE BACKTEST — live (gated) vs paper (ungated)   ║");
console.log("╚════════════════════════════════════════════════════════════╝");
console.log(`window: ${new Date(WEEK_START).toISOString().slice(0, 10)} → ${new Date(WEEK_END).toISOString().slice(0, 10)}\n`);

console.log("=== REAL RESULTS (same window, same signals source) ===");
stats("LIVE  — gated (both 1H gates on)", liveWeek);
stats("PAPER — ungated (gates off)", paperWeek);

console.log("\n=== PAPER COUNTERFACTUALS (which layer earns its keep?) ===");
stats("paper: short gate only", paperWeek.filter((t) => !(t.type === "SHORT" && t.htfTrend1h === "up")));
stats("paper: long gate only", paperWeek.filter((t) => !(t.type === "LONG" && t.htfTrend1h === "down")));
stats("paper: both gates", paperWeek.filter((t) => !(t.type === "SHORT" && t.htfTrend1h === "up") && !(t.type === "LONG" && t.htfTrend1h === "down")));

const blockedShorts = paperWeek.filter((t) => t.type === "SHORT" && t.htfTrend1h === "up");
const blockedLongs = paperWeek.filter((t) => t.type === "LONG" && t.htfTrend1h === "down");
console.log(`\nshort gate removes: ${blockedShorts.length} shorts, PnL ${pnlOf(blockedShorts).toFixed(2)} → saves ${(-pnlOf(blockedShorts)).toFixed(2)}`);
console.log(`long gate removes : ${blockedLongs.length} longs, PnL ${pnlOf(blockedLongs).toFixed(2)} → saves ${(-pnlOf(blockedLongs)).toFixed(2)}`);

// advisor layer on the same window, from the scorecard method
console.log("\n=== ADVISOR ON WEEK 2 (replay) ===");
console.log("(see scripts/advisor-scorecard.ts — rerun it after the week closes; it already covers new trades automatically)");

console.log("\n=== SIDE/SESSION CROSSTAB (paper, the full story) ===");
for (const ses of ["asia", "london", "ldn-ny", "ny", "late"]) {
  stats(`paper ${ses} LONG`, paperWeek.filter((t) => (t.session ?? "") === ses && t.type === "LONG"));
  stats(`paper ${ses} SHORT`, paperWeek.filter((t) => (t.session ?? "") === ses && t.type === "SHORT"));
}

console.log("\n=== INTERPRETATION GUIDE ===");
console.log("• live beat paper on PnL → the gates paid for themselves in this regime; consider keeping both on");
console.log("• live lost less but paper made more → gates are regime insurance only; consider regime-conditional gating");
console.log("• blockedShorts/longs 'saves' numbers → the direct dollar value of each gate in the real downtrend");

function pnlOf(s: any[]) {
  return s.reduce((a, t) => a + (t.pnlUsd ?? 0), 0);
}
