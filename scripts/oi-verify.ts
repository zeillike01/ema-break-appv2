/**
 * OI pipeline verification: checks that (1) the newest layer1Ticks doc stamps
 * `oi` (holdVol) for the tracked pairs, and (2) marketData.getOiContext
 * returns a delta for at least one pair (only after ~4h of tick history).
 * Read-only. Run: bun scripts/oi-verify.ts
 */
import { ConvexHttpClient } from "convex/browser";
import { api } from "../src/convex/_generated/api";

const client = new ConvexHttpClient(process.env.VITE_CONVEX_URL!);

const tick: any = await client.query((api as any).marketData.getLatestLayer1Tick, {});
if (!tick) {
  console.log("no layer1Ticks doc found");
  process.exit(0);
}
const ageMin = ((Date.now() - tick.timestamp) / 60000).toFixed(1);
const entries = Object.entries(tick.metrics ?? {}) as [string, any][];
const withOi = entries.filter(([, m]) => typeof m.oi === "number" && m.oi > 0);
console.log(`latest tick: ${ageMin} min ago · ${entries.length} pairs · ${withOi.length} with oi stamped`);
for (const [p, m] of withOi.slice(0, 6)) console.log(`  ${p.padEnd(8)} holdVol=${m.oi}`);
if (withOi.length === 0) console.log("  (cron hasn't fired with the new code yet — check again after the next 5-min tick)");

const probe = ["BTC", "ETH", "SOL", "XRP", "RENDER", "WLD"];
for (const pair of probe) {
  const ctx: any = await client.query((api as any).marketData.getOiContext, { pair });
  if (ctx?.oiNow != null) {
    console.log(
      `getOiContext ${pair.padEnd(8)} now=${ctx.oiNow}  4hAgo=${ctx.oi4hAgo}  delta=${ctx.deltaPct ?? "null"}%`
    );
  }
}
