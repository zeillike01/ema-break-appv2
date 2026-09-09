/**
 * One-off: read the live book's config row (sessions, gates, blocklist) to
 * cross-check which paper entries live is expected to skip. Read-only.
 * Run: bun scripts/live-config-check.ts
 */
import { ConvexHttpClient } from "convex/browser";
import { api } from "../src/convex/_generated/api";

const url = process.env.VITE_CONVEX_URL;
if (!url) {
  console.error("No VITE_CONVEX_URL set");
  process.exit(1);
}
const client = new ConvexHttpClient(url);

const cfg: any = await client.query(api.strategyEngine.getConfig, { book: "live" });
const {
  stopLossPct, takeProfitPct, shortTakeProfitPct, emaFast, emaSlow,
  allowLong, allowShort, longSessions, shortSessions,
  htfGateLong, htfGateShort, htfLongEma, htfShortEma,
  advisorEnabled, advisorMode, advisorLongThreshold, advisorShortThreshold,
  maxEmaStretchPct, blocklist, shortFlowGate,
  riskPct, leverage, ...rest
} = cfg ?? {};
console.log(JSON.stringify({
  emaFast, emaSlow,
  allowLong, allowShort, longSessions, shortSessions,
  htfGateLong, htfGateShort, htfLongEma, htfShortEma,
  advisorEnabled, advisorMode, advisorLongThreshold, advisorShortThreshold,
  maxEmaStretchPct, shortFlowGate,
  stopLossPct, takeProfitPct, shortTakeProfitPct,
  riskPct, leverage, blocklist,
}, null, 2));
console.log("\n(other fields):", Object.keys(rest).join(", "));
