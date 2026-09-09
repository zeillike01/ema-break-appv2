/** Check the paper book's current session/short config. Run: bun scripts/cfg-check.ts */
import { ConvexHttpClient } from "convex/browser";
import { api } from "../src/convex/_generated/api";

const c = new ConvexHttpClient(process.env.VITE_CONVEX_URL!);
const p: any = await c.query((api as any).strategyEngine.getConfig, { book: "paper" });
console.log(
  JSON.stringify(
    {
      allowShort: p?.allowShort,
      longSessions: p?.longSessions,
      shortSessions: p?.shortSessions,
      rrr: p?.riskRewardRatio ?? p?.rrRatio,
      tpMode: p?.tpMode,
    },
    null,
    1
  )
);
