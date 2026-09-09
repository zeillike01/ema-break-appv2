/**
 * LDN-NY session mining: all trades whose ENTRY session tag is "ldn-ny"
 * (13:00–17:00 UTC overlap). Prints the full trade table plus aggregate
 * stats — win rate, expectancy, MFE/MAE excursion profile, per-coin and
 * per-side breakdowns.
 * Run: bun scripts/ldnny-trades.ts
 */
import { ConvexHttpClient } from "convex/browser";
import { api } from "../src/convex/_generated/api";

const client = new ConvexHttpClient(process.env.VITE_CONVEX_URL!);

const trades: any[] = await client.query((api as any).paperTrading.getAllTradesRaw, {});
const rows = trades
  .filter((t) => t.session === "ldn-ny" && t.status === "closed" && t.book === "layer2")
  .sort((a, b) => (b.exitTime ?? 0) - (a.exitTime ?? 0));

const n = rows.length;
const wins = rows.filter((t) => (t.pnlUsd ?? 0) > 0);
const losses = rows.filter((t) => (t.pnlUsd ?? 0) <= 0);
const pnl = rows.reduce((s, t) => s + (t.pnlUsd ?? 0), 0);
const avgWin = wins.length ? wins.reduce((s, t) => s + t.pnlUsd, 0) / wins.length : 0;
const avgLoss = losses.length ? losses.reduce((s, t) => s + t.pnlUsd, 0) / losses.length : 0;
const wr = n ? (wins.length / n) * 100 : 0;
const expectancy = n ? pnl / n : 0;
const rLocked = rows.filter((t) => typeof t.realizedR === "number");
const avgR = rLocked.length ? rLocked.reduce((s, t) => s + t.realizedR, 0) / rLocked.length : null;
const mfeOf = rows.filter((t) => typeof t.mfeR === "number");
const avgMfe = mfeOf.length ? mfeOf.reduce((s, t) => s + t.mfeR, 0) / mfeOf.length : null;
const maeOf = rows.filter((t) => typeof t.maeR === "number");
const avgMae = maeOf.length ? maeOf.reduce((s, t) => s + t.maeR, 0) / maeOf.length : null;

console.log("=== LDN-NY (13:00-17:00 UTC entry) closed trades:", n, "===");
console.log(
  `win rate: ${wr.toFixed(1)}%  (${wins.length}W / ${losses.length}L)  total PnL: ${pnl.toFixed(2)}`
);
console.log(
  `avg win: ${avgWin.toFixed(2)}  avg loss: ${avgLoss.toFixed(2)}  expectancy/trade: ${expectancy.toFixed(2)}`
);
if (avgR !== null) console.log(`avg realized R: ${avgR.toFixed(2)}`);
if (avgMfe !== null || avgMae !== null)
  console.log(
    `avg MFE: ${avgMfe?.toFixed(2) ?? "—"}R  avg MAE: ${avgMae?.toFixed(2) ?? "—"}R`
  );

const bySide = (side: string) => {
  const s = rows.filter((t) => t.type === side);
  const w = s.filter((t) => (t.pnlUsd ?? 0) > 0);
  return `${s.length} trades, ${s.length ? ((w.length / s.length) * 100).toFixed(0) : "—"}% WR, PnL ${s
    .reduce((acc, t) => acc + (t.pnlUsd ?? 0), 0)
    .toFixed(2)}`;
};
console.log("\nLONG :", bySide("LONG"));
console.log("SHORT:", bySide("SHORT"));

const coins = [...new Set(rows.map((t) => t.coin))].sort();
console.log("\n=== Per coin ===");
for (const c of coins) {
  const s = rows.filter((t) => t.coin === c);
  const w = s.filter((t) => (t.pnlUsd ?? 0) > 0);
  console.log(
    `${c.padEnd(9)} ${String(s.length).padStart(3)} trades  ${s.length ? ((w.length / s.length) * 100).toFixed(0).padStart(3) : " —"}% WR  PnL ${s
      .reduce((acc, t) => acc + (t.pnlUsd ?? 0), 0)
      .toFixed(2)
      .padStart(8)}`
  );
}

console.log("\n=== Trade log (newest first) ===");
for (const t of rows) {
  const d = (ms: number | undefined) => (ms ? new Date(ms).toISOString().slice(5, 16).replace("T", " ") : "—");
  console.log(
    `${d(t.entryTime)} → ${d(t.exitTime)}  ${t.coin.padEnd(9)} ${t.type.padEnd(5)} ` +
      `pnl=${(t.pnlUsd ?? 0).toFixed(2).padStart(7)}  R=${t.realizedR?.toFixed(2) ?? "—"}  ` +
      `MFE=${t.mfeR?.toFixed(2) ?? "—"}R MAE=${t.maeR?.toFixed(2) ?? "—"}R  ${t.reason ?? ""}`
  );
}
