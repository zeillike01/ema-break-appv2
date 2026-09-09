/**
 * Dump the layer2 paperAccount doc verbatim + the 6 most recent closed
 * layer2 trades, to pin down the exact pre-refill balance state.
 * Run: bun scripts/refill-dump.ts
 */
import { ConvexHttpClient } from "convex/browser";
import { api } from "../src/convex/_generated/api";

const client = new ConvexHttpClient(process.env.VITE_CONVEX_URL!);

const acc: any = await client.query((api as any).paperTrading.getLayer2Account, {});
console.log("=== layer2 paperAccount doc ===");
console.log(JSON.stringify(acc, null, 2));

const trades: any[] = await client.query((api as any).paperTrading.getAllTradesRaw, {});
const closed = trades
  .filter((t) => t.book === "layer2" && t.status === "closed")
  .sort((a, b) => (b.exitTime ?? b.closedAt ?? 0) - (a.exitTime ?? a.closedAt ?? 0));

console.log("\n=== last 6 closed layer2 trades (newest first) ===");
for (const t of closed.slice(0, 6)) {
  const at = t.exitTime ?? t.closedAt ?? 0;
  console.log(
    `${t.coin.padEnd(6)} ${t.type.padEnd(5)} pnl=${(Number(t.pnlUsd) || 0).toFixed(2).padStart(7)}  closed=${new Date(at).toISOString()}`
  );
}
console.log("total closed layer2 trades:", closed.length);
