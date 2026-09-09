/**
 * Verify JASMY removal: print blocklist for both stored config rows.
 * Run: bun scripts/verify-blocklist.ts
 */
import { ConvexHttpClient } from "convex/browser";
import { api } from "../src/convex/_generated/api";

const client = new ConvexHttpClient(process.env.VITE_CONVEX_URL!);
for (const book of ["paper", "live"] as const) {
  const cfg: any = await client.query(api.strategyEngine.getConfig, { book });
  console.log(`${book} blocklist =`, JSON.stringify(cfg?.blocklist));
}
