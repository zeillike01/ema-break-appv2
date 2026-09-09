/**
 * LDN-NY profit autopsy: slice the 70 ldn-ny closed trades by every context
 * dimension we log, to find which filter would make the overlap profitable.
 * Run: bun scripts/ldnny-autopsy.ts
 */
import { ConvexHttpClient } from "convex/browser";
import { api } from "../src/convex/_generated/api";

const client = new ConvexHttpClient(process.env.VITE_CONVEX_URL!);
const all: any[] = await client.query((api as any).paperTrading.getAllTradesRaw, {});
const rows = all.filter(
  (t) => t.book === "layer2" && t.status === "closed" && t.session === "ldn-ny"
);

const stats = (label: string, s: any[]) => {
  if (!s.length) return;
  const w = s.filter((t) => (t.pnlUsd ?? 0) > 0);
  const pnl = s.reduce((a, t) => a + (t.pnlUsd ?? 0), 0);
  const exp = pnl / s.length;
  console.log(
    `${label.padEnd(34)} ${String(s.length).padStart(3)} tr  WR ${(
      (w.length / s.length) * 100
    )
      .toFixed(0)
      .padStart(3)}%  PnL ${pnl.toFixed(2).padStart(8)}  exp ${exp.toFixed(2).padStart(6)}`
  );
};

console.log(`=== LDN-NY slices (n=${rows.length}) ===\n`);

console.log("--- By entry hour (UTC) ---");
for (const h of [13, 14, 15, 16]) stats(`${h}:00-${h + 1}:00`, rows.filter((t) => new Date(t.entryTime).getUTCHours() === h));

console.log("\n--- By hour + side (the killer combo) ---");
for (const h of [13, 14, 15, 16]) {
  stats(`${h}:00 LONG`, rows.filter((t) => new Date(t.entryTime).getUTCHours() === h && t.type === "LONG"));
  stats(`${h}:00 SHORT`, rows.filter((t) => new Date(t.entryTime).getUTCHours() === h && t.type === "SHORT"));
}

console.log("\n--- BTC trend at entry ---");
for (const tr of ["up", "down", "chop"]) stats(`btc ${tr}`, rows.filter((t) => t.btcTrendAtEntry === tr));
console.log("  … and by side:");
for (const tr of ["up", "down", "chop"]) {
  stats(`btc ${tr} LONG`, rows.filter((t) => t.btcTrendAtEntry === tr && t.type === "LONG"));
  stats(`btc ${tr} SHORT`, rows.filter((t) => t.btcTrendAtEntry === tr && t.type === "SHORT"));
}

console.log("\n--- Regime (4H EMA50 slope) ---");
for (const r of ["trend-up", "trend-down", "chop"]) stats(r, rows.filter((t) => t.regime === r));

console.log("\n--- Volatility (ATR% at entry, terciles) ---");
const vols = rows.map((t) => t.volAtEntry ?? t.volPct ?? 0).sort((a, b) => a - b);
const t1 = vols[Math.floor(vols.length / 3)] ?? 0;
const t2 = vols[Math.floor((2 * vols.length) / 3)] ?? 0;
stats(`low vol  (<=${t1.toFixed(2)}%)`, rows.filter((t) => (t.volAtEntry ?? t.volPct ?? 0) <= t1));
stats(`mid vol  (${t1.toFixed(2)}-${t2.toFixed(2)}%)`, rows.filter((t) => (t.volAtEntry ?? t.volPct ?? 0) > t1 && (t.volAtEntry ?? t.volPct ?? 0) <= t2));
stats(`high vol (> ${t2.toFixed(2)}%)`, rows.filter((t) => (t.volAtEntry ?? t.volPct ?? 0) > t2));

console.log("\n--- Volume spike (vol ratio at entry) ---");
const vr = rows.map((t) => t.volRatioAtEntry ?? 0).sort((a, b) => a - b);
const v1 = vr[Math.floor(vr.length / 2)] ?? 0;
stats(`quiet (ratio<=${v1.toFixed(2)})`, rows.filter((t) => (t.volRatioAtEntry ?? 0) <= v1));
stats(`spiky (ratio> ${v1.toFixed(2)})`, rows.filter((t) => (t.volRatioAtEntry ?? 0) > v1));

console.log("\n--- Funding rate at entry ---");
stats(`funding >= 0 (crowd long)`, rows.filter((t) => (t.fundingRate ?? 0) >= 0));
stats(`funding <  0 (crowd short)`, rows.filter((t) => (t.fundingRate ?? 0) < 0));

console.log("\n--- 1H HTF trend alignment ---");
stats(`1h up`, rows.filter((t) => t.htfTrend1h === "up"));
stats(`1h down`, rows.filter((t) => t.htfTrend1h === "down"));
stats(`1h up + LONG`, rows.filter((t) => t.htfTrend1h === "up" && t.type === "LONG"));
stats(`1h down + SHORT`, rows.filter((t) => t.htfTrend1h === "down" && t.type === "SHORT"));

console.log("\n--- MFE profile: how far did losers run before dying? ---");
const losers = rows.filter((t) => (t.pnlUsd ?? 0) <= 0);
for (const cut of [0.3, 0.5, 0.8, 1.0]) {
  const reached = losers.filter((t) => (t.mfeR ?? 0) >= cut).length;
  console.log(`losers that reached +${cut.toFixed(1)}R before reversing: ${String(reached).padStart(2)}/${losers.length}`);
}

console.log("\n--- Day of week ---");
const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
for (let d = 0; d < 7; d++) stats(days[d], rows.filter((t) => t.dayOfWeek === d));
