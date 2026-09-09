/**
 * Refill audit: the user accidentally hit "Refill $150" on the Layer 2 paper book.
 * The refill mutation sets balance = 150 (default target), adds `added` to
 * `deposits`, and stamps `lastRefillAt`. This script reconstructs the
 * pre-refill balance two independent ways so we can see exactly what changed:
 *
 *   A) Balance math:   pre-refill = current balance − deposits (added capital)
 *   B) P&L ledger:     seed(150) + sum(closed PnL) + nothing else
 *
 * It also reports the last closed trade and how many trades settled after
 * lastRefillAt (those legitimately moved the balance post-refill).
 *
 * Run: bun scripts/refill-audit.ts
 */
import { ConvexHttpClient } from "convex/browser";
import { api } from "../src/convex/_generated/api";

const url = process.env.VITE_CONVEX_URL;
if (!url) {
  console.error("VITE_CONVEX_URL not set — run from the project root with the dev env loaded.");
  process.exit(1);
}
const client = new ConvexHttpClient(url);

const acc: any = await client.query((api as any).paperTrading.getLayer2Account, {});
if (!acc) {
  console.error("No layer2 paperAccount doc found.");
  process.exit(1);
}

const trades: any[] = await client.query((api as any).paperTrading.getAllTradesRaw, {});
const layer2 = trades.filter((t) => t.book === "layer2");
const closed = layer2.filter((t) => t.status === "closed");
const open = layer2.filter((t) => t.status === "open");

const sumPnl = closed.reduce((s, t) => s + (Number(t.pnlUsd) || 0), 0);
const lastRefillAt = acc.lastRefillAt ?? null;
const deposits = acc.deposits ?? 0;

// Trades that settled AFTER the refill — they moved the balance since then.
const closedAfterRefill = lastRefillAt
  ? closed.filter((t) => (t.exitTime ?? t.closedAt ?? 0) > lastRefillAt)
  : [];
const pnlAfterRefill = closedAfterRefill.reduce((s, t) => s + (Number(t.pnlUsd) || 0), 0);

const preRefillA = acc.balance - deposits;
const preRefillB = 150 + sumPnl;

console.log("=== Layer 2 paperAccount ===");
console.log("balance now:          ", acc.balance?.toFixed(2));
console.log("deposits (injected):  ", deposits.toFixed(2));
console.log("lastRefillAt:         ", lastRefillAt ? new Date(lastRefillAt).toISOString() : "— (no refill on record)");
console.log("");
console.log("=== Pre-refill balance reconstruction ===");
console.log("A) balance − deposits =", preRefillA.toFixed(2));
console.log("B) seed 150 + closedPnL =", (150 + sumPnl).toFixed(2), `(sum closed PnL = ${sumPnl.toFixed(2)})`);
console.log("");
console.log("=== Post-refill activity ===");
console.log("closed trades since refill:", closedAfterRefill.length, "→ PnL", pnlAfterRefill.toFixed(2));
if (lastRefillAt) {
  const first = closedAfterRefill[closedAfterRefill.length - 1];
  if (first) {
    console.log(
      "earliest post-refill close:",
      first.coin,
      first.type,
      "PnL",
      (Number(first.pnlUsd) || 0).toFixed(2),
      "at",
      new Date(first.exitTime ?? first.closedAt).toISOString()
    );
  }
}
console.log("");
console.log("=== Cross-checks ===");
console.log("open positions:", open.length, "(their PnL is NOT in balance)");
const refills = deposits > 0 ? deposits / (150 - 0) : 0;
console.log("implied full refills at $150 target:", refills.toFixed(2), "(1.00 = a single top-up to 150)");
await client.close();
