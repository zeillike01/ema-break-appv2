/**
 * One-shot: restore the Layer 2 paper balance to its ledger value
 * (START_BALANCE + sum of closed PnL) after the accidental refill trim.
 * Run: bun scripts/restore-balance.ts
 */
import { ConvexHttpClient } from "convex/browser";
import { api } from "../src/convex/_generated/api";

const client = new ConvexHttpClient(process.env.VITE_CONVEX_URL!);

const before: any = await client.query((api as any).paperTrading.getLayer2Account, {});
console.log("balance before restore:", before?.balance?.toFixed?.(2) ?? before?.balance);

const result: any = await client.mutation(
  (api as any).paperTrading.restoreLayer2Balance,
  {}
);
console.log("restore result:", JSON.stringify(result));

const after: any = await client.query((api as any).paperTrading.getLayer2Account, {});
console.log("balance after restore: ", after?.balance?.toFixed?.(2) ?? after?.balance);
