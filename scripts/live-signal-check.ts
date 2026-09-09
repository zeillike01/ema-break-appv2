/**
 * Live-signal diagnostic: reads the most recent rows from strategySignals
 * (the audit log written by BOTH paper strategyTick and liveBroker entries)
 * and the live ticker/ledger tables to explain why live has produced no
 * fresh signals. Read-only — never writes.
 * Run: bun scripts/live-signal-check.ts
 */
import { ConvexHttpClient } from "convex/browser";
import { api } from "../src/convex/_generated/api";

const url = process.env.VITE_CONVEX_URL;
if (!url) {
  console.error("No VITE_CONVEX_URL set — run inside the project env.");
  process.exit(1);
}
const client = new ConvexHttpClient(url);
const now = Date.now();
const fmt = (t: number | undefined) =>
  t ? new Date(t).toISOString() : "undefined";

async function main() {
  // 1. Signal audit log — last 30 entries from BOTH books.
  const signals: any[] = await client.query(api.strategyEngine.getRecentSignals, {
    limit: 30,
  });
  console.log(`\n=== strategySignals (newest 30) @ ${fmt(now)} ===`);
  if (!signals.length) console.log("(empty — nothing logged recently)");
  for (const s of signals) {
    console.log(
      fmt(s.timestamp),
      String(s.pair).padEnd(14),
      String(s.side).padEnd(6),
      `entered=${s.entered}`,
      `L=${Number(s.longScore ?? 0).toFixed(1)}`,
      `S=${Number(s.shortScore ?? 0).toFixed(1)}`,
    );
    if (s.reasons?.length)
      console.log("   reasons:", s.reasons.slice(0, 3).join(" | "));
    if (s.blockers?.length)
      console.log("   blockers:", s.blockers.slice(0, 4).join(" | "));
  }

  // 2. Live ledger — recent rows, newest first.
  const liveTrades: any[] = await client
    .query(api.liveEngine.getLiveTradesRaw, {})
    .catch((e) => {
      console.log("getLiveTradesRaw failed:", e.message);
      return [];
    });
  console.log(`\n=== liveTrades (newest 15) ===`);
  for (const t of (liveTrades ?? []).slice(0, 15)) {
    console.log(
      fmt(t.entryTime),
      String(t.pair).padEnd(14),
      String(t.side).padEnd(6),
      `status=${t.status}`,
      `entry=${t.entryPrice}`,
    );
  }

  // 3. Live account flags.
  const liveAccount: any = await client
    .query(api.liveEngine.getLiveAccount, {})
    .catch((e) => {
      console.log("getLiveAccount failed:", e.message);
      return null;
    });
  console.log(`\n=== liveAccount ===`);
  if (liveAccount) {
    const { pendingSignals, _id, _creationTime, ...rest } = liveAccount;
    console.log(JSON.stringify(rest, null, 2));
  } else {
    console.log("(no row)");
  }
}

main();
