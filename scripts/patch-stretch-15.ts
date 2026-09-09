/**
 * One-off: stored strategyConfig rows override DEFAULT_CONFIG via `??`, so the
 * earlier code-level change of maxEmaStretchPct → 1.5 never reached the books.
 * Patch both stored rows to 1.5 (user config 2026-09-09).
 * Run: bun scripts/patch-stretch-15.ts
 */
import { ConvexHttpClient } from "convex/browser";
import { api } from "../src/convex/_generated/api";

const url = process.env.VITE_CONVEX_URL;
if (!url) {
  console.error("No VITE_CONVEX_URL set");
  process.exit(1);
}
const client = new ConvexHttpClient(url);

for (const book of ["paper", "live"] as const) {
  const res: any = await client.mutation(api.strategyEngine.updateConfig, {
    book,
    maxEmaStretchPct: 1.5,
  });
  const cfg: any = res?.config;
  console.log(`${book}: patched → maxEmaStretchPct=${cfg?.maxEmaStretchPct}`);
}
