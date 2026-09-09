/** Live 1H gate state for paper book + per-pair 1H trend right now. Run: bun scripts/gate-state.ts */
import { ConvexHttpClient } from "convex/browser";
import { api } from "../src/convex/_generated/api";
import { fetchKlines } from "../src/lib/mexc/mexcFetchers";
import { htfTrendFromCloses } from "../src/lib/layer2-signal";

const client = new ConvexHttpClient(process.env.VITE_CONVEX_URL!);
const cfg: any = await client.query((api as any).strategyEngine.getConfig, { book: "paper" });
const live: any = await client.query((api as any).strategyEngine.getConfig, { book: "live" });
const acc: any = await client.query((api as any).paperTrading.getLayer2Account, {});

console.log("=== PAPER BOOK — 1H GATE CONFIG ===");
console.log(`htfGateShort : ${cfg?.htfGateShort}  (block SHORT when 1H EMA${cfg?.htfShortEma} is UP)`);
console.log(`htfGateLong  : ${cfg?.htfGateLong}  (block LONG when 1H EMA${cfg?.htfLongEma} is DOWN)`);
console.log(`advisor      : enabled=${cfg?.advisorEnabled} mode=${cfg?.advisorMode} short@${cfg?.advisorShortThreshold}v long@${cfg?.advisorLongThreshold}v`);
console.log(`shortFlowGate: ${cfg?.shortFlowGate}`);
console.log("\n=== LIVE BOOK — same knobs ===");
console.log(`htfGateShort : ${live?.htfGateShort} · htfGateLong : ${live?.htfGateLong} · advisor: ${live?.advisorEnabled}/${live?.advisorMode} short@${live?.advisorShortThreshold}v · flowGate: ${live?.shortFlowGate}`);

const LAYER1 = acc?.pairs ?? [];
console.log(`\n=== LIVE 1H TREND (EMA${cfg?.htfShortEma}/EMA${cfg?.htfLongEma}) — ${LAYER1.length} pairs ===`);
const counts: Record<string, number> = { up: 0, down: 0, flat: 0 };
const down: string[] = [];
const up: string[] = [];
await Promise.all(
  LAYER1.map(async (p: string) => {
    try {
      const k = await fetchKlines(p, "1h", 60);
      const s15 = htfTrendFromCloses(k.map((x: any) => x.close), cfg?.htfShortEma ?? 15);
      const s20 = htfTrendFromCloses(k.map((x: any) => x.close), cfg?.htfLongEma ?? 20);
      counts[s15] = (counts[s15] ?? 0) + 1;
      if (s15 === "down") down.push(p);
      if (s15 === "up") up.push(p);
      console.log(`${p.padEnd(10)} EMA${cfg?.htfShortEma}=${s15.padEnd(5)} EMA${cfg?.htfLongEma}=${s20}`);
    } catch (e: any) {
      console.log(`${p}: fetch failed`);
    }
  })
);
console.log(`\ntally (EMA${cfg?.htfShortEma}): up ${counts.up} · down ${counts.down} · flat ${counts.flat}`);
console.log(`1H-down (shorts allowed by this gate): ${down.join(", ") || "none"}`);
console.log(`1H-up   (shorts BLOCKED by this gate): ${up.join(", ") || "none"}`);
