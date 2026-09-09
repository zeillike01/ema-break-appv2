/** Open positions + account snapshot for the weekly report. Run: bun scripts/weekly-open.ts */
import { ConvexHttpClient } from "convex/browser";
import { api } from "../src/convex/_generated/api";

const client = new ConvexHttpClient(process.env.VITE_CONVEX_URL!);
const open: any[] = await client.query((api as any).paperTrading.getOpenLayer2Trades, {});
const acc: any = await client.query((api as any).paperTrading.getLayer2Account, {});

console.log("account balance:", acc?.balance?.toFixed?.(2));
console.log("open positions:", open.length);
for (const t of open) {
  const d = (ms: number) => new Date(ms).toISOString().slice(5, 16).replace("T", " ");
  console.log(
    `${t.coin.padEnd(9)} ${t.type.padEnd(5)} entry=${t.entryPrice}  sl=${t.slPrice}  tp=${t.tpPrice}  lev=${t.leverage}x  opened=${d(t.entryTime)}  session=${t.session ?? "?"}`
  );
}
