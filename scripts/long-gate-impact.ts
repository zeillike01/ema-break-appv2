/**
 * Long-gate impact check: what would htfGateLong (block LONG when 1H EMA20
 * is DOWN) have done to each week? Uses htfTrend1h logged at entry.
 * Also prints the live book's current gate config.
 * Run: bun scripts/long-gate-impact.ts
 */
import { ConvexHttpClient } from "convex/browser";
import { api } from "../src/convex/_generated/api";

const client = new ConvexHttpClient(process.env.VITE_CONVEX_URL!);
const live: any = await client.query((api as any).strategyEngine.getConfig, { book: "live" });
console.log("=== LIVE config now ===");
console.log(`htfGateShort=${live?.htfGateShort} (EMA${live?.htfShortEma}) · htfGateLong=${live?.htfGateLong} (EMA${live?.htfLongEma}) · advisor=${live?.advisorEnabled}/${live?.advisorMode} short@${live?.advisorShortThreshold}v long@${live?.advisorLongThreshold}v · flowGate=${live?.shortFlowGate}\n`);

const all: any[] = await client.query((api as any).paperTrading.getAllTradesRaw, {});
const rows = all.filter((t) => t.book === "layer2" && t.status === "closed");

const stats = (label: string, s: any[]) => {
  if (!s.length) return console.log(`${label.padEnd(40)}    0 tr`);
  const w = s.filter((t) => (t.pnlUsd ?? 0) > 0);
  const p = s.reduce((a, t) => a + (t.pnlUsd ?? 0), 0);
  console.log(
    `${label.padEnd(40)} ${String(s.length).padStart(3)} tr  WR ${((w.length / s.length) * 100).toFixed(0).padStart(3)}%  PnL ${p.toFixed(2).padStart(8)}  exp ${(p / s.length).toFixed(2)}`
  );
};

const weekOf = (ms: number) => {
  const d = new Date(ms);
  const mon = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  mon.setUTCDate(mon.getUTCDate() - ((mon.getUTCDay() + 6) % 7));
  return mon.toISOString().slice(0, 10);
};

console.log("=== htfGateLong impact: LONG trades by live 1H EMA-20 read ===");
for (const wk of ["2026-08-31", "2026-09-07"]) {
  const wkRows = rows.filter((t) => weekOf(t.entryTime) === wk);
  const longs = wkRows.filter((t) => t.type === "LONG");
  console.log(`\n--- week of ${wk} (LONGs: ${longs.length}) ---`);
  stats("LONG 1h UP", longs.filter((t) => t.htfTrend1h === "up"));
  stats("LONG 1h DOWN  ← gate blocks these", longs.filter((t) => t.htfTrend1h === "down"));
  stats("LONG 1h flat/unknown", longs.filter((t) => t.htfTrend1h !== "up" && t.htfTrend1h !== "down"));
  const blocked = longs.filter((t) => t.htfTrend1h === "down");
  if (blocked.length) {
    const p = blocked.reduce((a, t) => a + (t.pnlUsd ?? 0), 0);
    console.log(`  → gate would have removed ${blocked.length} longs worth ${p >= 0 ? "+" : ""}${p.toFixed(2)} (${p >= 0 ? "COSTS you money" : "SAVES you money"})`);
  }
  // also shorts for context under the short gate
  const shorts = wkRows.filter((t) => t.type === "SHORT");
  const blockedShorts = shorts.filter((t) => t.htfTrend1h === "up");
  if (blockedShorts.length) {
    const p = blockedShorts.reduce((a, t) => a + (t.pnlUsd ?? 0), 0);
    console.log(`  → short gate would have removed ${blockedShorts.length} shorts worth ${p >= 0 ? "+" : ""}${p.toFixed(2)} (${p >= 0 ? "COSTS you money" : "SAVES you money"})`);
  }
}
