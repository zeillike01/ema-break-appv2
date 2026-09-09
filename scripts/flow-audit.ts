/**
 * Flow-quality audit: does "flow participation" at entry discriminate winners
 * from losers across ALL layer2 closed trades? Tests OI delta, order-book
 * imbalance alignment, funding, liquidation proximity, BTC trend, and the
 * rolling regime (WR by week) to answer: is pure price-flow trading the
 * problem, or the absence of flow confirmation?
 * Run: bun scripts/flow-audit.ts
 */
import { ConvexHttpClient } from "convex/browser";
import { api } from "../src/convex/_generated/api";

const client = new ConvexHttpClient(process.env.VITE_CONVEX_URL!);
const all: any[] = await client.query((api as any).paperTrading.getAllTradesRaw, {});
const rows = all
  .filter((t) => t.book === "layer2" && t.status === "closed")
  .sort((a, b) => a.entryTime - b.entryTime);

const stats = (label: string, s: any[]) => {
  if (!s.length) return;
  const w = s.filter((t) => (t.pnlUsd ?? 0) > 0);
  const pnl = s.reduce((a, t) => a + (t.pnlUsd ?? 0), 0);
  const r = s.filter((t) => typeof t.realizedR === "number");
  const avgR = r.length ? r.reduce((a, t) => a + t.realizedR, 0) / r.length : null;
  console.log(
    `${label.padEnd(38)} ${String(s.length).padStart(3)} tr  WR ${((w.length / s.length) * 100)
      .toFixed(0)
      .padStart(3)}%  PnL ${pnl.toFixed(2).padStart(9)}  exp ${(pnl / s.length)
      .toFixed(2)
      .padStart(6)}${avgR !== null ? `  R ${avgR.toFixed(2)}` : ""}`
  );
};

console.log(`=== ALL closed layer2 trades: ${rows.length} ===\n`);

// Populate-rate of the flow fields we're testing
const filled = (k: string) => rows.filter((t) => t[k] !== undefined && t[k] !== null && t[k] !== 0).length;
console.log("--- Field population (of", rows.length, "trades) ---");
for (const k of ["openInterestDelta", "bidAskImbalance", "fundingRate", "liquidationProx", "volRatioAtEntry", "btcSlopeRaw"])
  console.log(`${k.padEnd(20)} ${filled(k)}`);
console.log("");

// Regime drift: WR/PnL by entry week
console.log("--- WR by entry week (regime drift) ---");
const weeks = new Map<string, any[]>();
for (const t of rows) {
  const d = new Date(t.entryTime);
  const thu = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  thu.setUTCDate(thu.getUTCDate() - ((thu.getUTCDay() + 6) % 7) + 3);
  const wk = thu.toISOString().slice(0, 10);
  if (!weeks.has(wk)) weeks.set(wk, []);
  weeks.get(wk)!.push(t);
}
for (const [wk, s] of [...weeks.entries()].sort()) {
  stats(wk, s);
}

console.log("\n--- OI delta (flow participation) ---");
const oi = rows.filter((t) => typeof t.openInterestDelta === "number");
if (oi.length) {
  const sorted = oi.map((t) => t.openInterestDelta).sort((a, b) => a - b);
  const q = (p: number) => sorted[Math.floor(sorted.length * p)];
  const q1 = q(0.33), q2 = q(0.66);
  stats(`OI contracting (<= ${q1.toFixed(2)}%)`, oi.filter((t) => t.openInterestDelta <= q1));
  stats(`OI flat`, oi.filter((t) => t.openInterestDelta > q1 && t.openInterestDelta <= q2));
  stats(`OI expanding (> ${q2.toFixed(2)}%)`, oi.filter((t) => t.openInterestDelta > q2));
  stats(`OI expanding + LONG`, oi.filter((t) => t.openInterestDelta > q2 && t.type === "LONG"));
  stats(`OI contracting + SHORT`, oi.filter((t) => t.openInterestDelta <= q1 && t.type === "SHORT"));
}

console.log("\n--- Order-book imbalance (entry-time pressure) ---");
const bi = rows.filter((t) => typeof t.bidAskImbalance === "number");
if (bi.length) {
  stats(`buy pressure (imb > 0.55)`, bi.filter((t) => t.bidAskImbalance > 0.55));
  stats(`balanced (0.45-0.55)`, bi.filter((t) => t.bidAskImbalance >= 0.45 && t.bidAskImbalance <= 0.55));
  stats(`sell pressure (imb < 0.45)`, bi.filter((t) => t.bidAskImbalance < 0.45));
  stats(`imb ALIGNED with side`, bi.filter((t) => (t.bidAskImbalance > 0.55 && t.type === "LONG") || (t.bidAskImbalance < 0.45 && t.type === "SHORT")));
  stats(`imb AGAINST side`, bi.filter((t) => (t.bidAskImbalance < 0.45 && t.type === "LONG") || (t.bidAskImbalance > 0.55 && t.type === "SHORT")));
}

console.log("\n--- Liquidation proximity (magnet/squeeze risk) ---");
const lp = rows.filter((t) => typeof t.liquidationProx === "number" && t.liquidationProx > 0);
if (lp.length) {
  const sorted = lp.map((t) => t.liquidationProx).sort((a, b) => a - b);
  const med = sorted[Math.floor(sorted.length / 2)];
  stats(`close to liq cluster (<= ${med.toFixed(2)}%)`, lp.filter((t) => t.liquidationProx <= med));
  stats(`far from clusters (> ${med.toFixed(2)}%)`, lp.filter((t) => t.liquidationProx > med));
}

console.log("\n--- BTC trend at entry (all sessions) ---");
for (const tr of ["up", "down", "chop"]) {
  stats(`btc ${tr} (all)`, rows.filter((t) => t.btcTrendAtEntry === tr));
  stats(`btc ${tr} LONG`, rows.filter((t) => t.btcTrendAtEntry === tr && t.type === "LONG"));
  stats(`btc ${tr} SHORT`, rows.filter((t) => t.btcTrendAtEntry === tr && t.type === "SHORT"));
}

console.log("\n--- Flow-exhaustion signature: losers that ran before dying ---");
const losers = rows.filter((t) => (t.pnlUsd ?? 0) <= 0);
for (const cut of [0.5, 1.0]) {
  const reached = losers.filter((t) => (t.mfeR ?? 0) >= cut).length;
  console.log(`losers reaching +${cut.toFixed(1)}R first: ${reached}/${losers.length}`);
}
const winners = rows.filter((t) => (t.pnlUsd ?? 0) > 0);
const capWin = winners.filter((t) => typeof t.mfeR === "number" && t.mfeR > 0);
if (capWin.length)
  console.log(
    `winners' MFE capture ratio: ${(capWin.reduce((a, t) => a + (t.mfeCaptureRatio ?? t.realizedR / t.mfeR), 0) / capWin.length).toFixed(2)}`
  );
