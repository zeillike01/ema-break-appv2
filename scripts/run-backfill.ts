/** Trigger the one-shot live PnL backfill. Run: bun scripts/run-backfill.ts */
import { ConvexHttpClient } from "convex/browser";
import { api } from "../src/convex/_generated/api";

const client = new ConvexHttpClient(process.env.VITE_CONVEX_URL!);
const res: any = await client.action((api as any).liveBroker.backfillLivePnlFromDeals, {});
console.log(`scanned: ${res.scanned}  patched: ${res.patched}  skipped: ${res.skipped}`);
for (const l of res.lines ?? []) console.log(" ", l);
