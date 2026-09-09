/**
 * Live tick heartbeat check: is liveEntryTick still firing every 15m?
 * Read-only. Run: bun scripts/live-heartbeat-check.ts
 */
import { ConvexHttpClient } from "convex/browser";
import { api } from "../src/convex/_generated/api";

const client = new ConvexHttpClient(process.env.VITE_CONVEX_URL!);
const iso = (t?: number) => (t ? new Date(t).toISOString() : "—");

const acct: any = await client.query(api.liveEngine.getLiveAccount, {});
if (!acct) {
  console.log("no live account row");
  process.exit(0);
}
const now = Date.now();
console.log("now                 =", iso(now));
console.log("lastScanAt          =", iso(acct.lastScanAt), `(${Math.round((now - acct.lastScanAt) / 60000)}m ago)`);
console.log("lastExitAt          =", iso(acct.lastExitAt), `(${Math.round((now - acct.lastExitAt) / 60000)}m ago)`);
console.log("lastScanResult      =", acct.lastScanResult);
console.log("lastExitResult      =", acct.lastExitResult);
console.log("scanLockUntil       =", iso(acct.scanLockUntil));
console.log("totalEntryErrors    =", acct.totalEntryErrors);
console.log("entryErrors         =", JSON.stringify(acct.entryErrors?.slice(-5) ?? [], null, 2));
console.log("pendingSignals      =", JSON.stringify(acct.pendingSignals));
console.log("lastSignalTimes     =",
  Object.entries(acct.lastSignalTimes ?? {})
    .map(([k, v]) => `${k}:${iso(v as number)}`)
    .join("  "));
