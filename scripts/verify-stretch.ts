/**
 * Verify stored config rows: maxEmaStretchPct should now be 1.5 on both books.
 * Run: bun scripts/verify-stretch.ts
 */
import { ConvexHttpClient } from "convex/browser";
import { api } from "../src/convex/_generated/api";

const client = new ConvexHttpClient(process.env.VITE_CONVEX_URL!);
const live: any = await client.query(api.strategyEngine.getConfig, { book: "live" });
const paper: any = await client.query(api.strategyEngine.getConfig, { book: "paper" });
console.log("live  maxEmaStretchPct =", live?.maxEmaStretchPct);
console.log("paper maxEmaStretchPct =", paper?.maxEmaStretchPct);
