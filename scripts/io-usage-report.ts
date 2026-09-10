/**
 * 24h I/O usage report: counts rows written per table in the last 24h and
 * estimates layer1Ticks doc size — the two drivers of the Database I/O meter
 * (function-call counts are known from the cron schedule).
 * Run: bun scripts/io-usage-report.ts
 */
import { ConvexHttpClient } from "convex/browser";
import { api } from "../src/convex/_generated/api";

const client = new ConvexHttpClient(process.env.VITE_CONVEX_URL!);
const DAY = Date.now() - 24 * 3600 * 1000;

const tickCount: any = await client.query((api as any).marketData.getLatestLayer1Tick, {});
const l1 = await client.query((api as any).cleanup.debugCountLayer1Ticks, { since: DAY }).catch(() => null);
const sig = await client.query((api as any).cleanup.debugCountStrategySignals, { since: DAY }).catch(() => null);
const paper: any[] = await client.query((api as any).paperTrading.getAllTradesRaw, {});
const trades24 = paper.filter((t) => (t.entryTime ?? 0) > DAY).length;
const closed24 = paper.filter((t) => (t.exitTime ?? 0) > DAY).length;

// Estimate the latest tick doc size (bytes via JSON length).
const tickBytes = JSON.stringify(tickCount ?? {}).length;

console.log("=== Last-24h row writes ===");
console.log(`layer1Ticks docs:        ${l1 ?? "n/a (no debug query)"}`);
console.log(`strategySignals:         ${sig ?? "n/a (no debug query)"}`);
console.log(`paperTrades inserts:     ${trades24}`);
console.log(`paperTrades closes/patches: ~${closed24} (closes) + trail patches on open trades`);
console.log(`\nlatest layer1Ticks doc size: ~${(tickBytes / 1024).toFixed(1)} KB`);
