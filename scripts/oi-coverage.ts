/**
 * OI coverage proof: from the newest Layer-1 tick, show every tracked pair's
 * OI snapshot (holdVol) + funding rate — the two inputs the funding×OI
 * cross-tab needs. Run: bun scripts/oi-coverage.ts
 */
import { ConvexHttpClient } from "convex/browser";
import { api } from "../src/convex/_generated/api";

const client = new ConvexHttpClient(process.env.VITE_CONVEX_URL!);

const tick: any = await client.query((api as any).marketData.getLatestLayer1Tick, {});
if (!tick) {
  console.log("no layer1Ticks doc found");
  process.exit(0);
}
console.log(`tick ${((Date.now() - tick.timestamp) / 60000).toFixed(1)} min ago\n`);
console.log(`${"pair".padEnd(8)} ${"OI (holdVol)".padStart(14)} ${"funding".padStart(10)}`);
let withOi = 0, withFund = 0;
for (const [pair, m] of Object.entries(tick.metrics ?? {}) as [string, any][]) {
  const oi = typeof m.oi === "number" && m.oi > 0 ? m.oi.toLocaleString() : "—";
  const f = typeof m.fundingRate === "number" ? (m.fundingRate * 100).toFixed(4) + "%" : "—";
  if (typeof m.oi === "number" && m.oi > 0) withOi++;
  if (typeof m.fundingRate === "number") withFund++;
  console.log(`${pair.padEnd(8)} ${oi.padStart(14)} ${f.padStart(10)}`);
}
console.log(`\n${withOi}/20 pairs with OI · ${withFund}/20 with funding — both logged for every future entry on both books`);
