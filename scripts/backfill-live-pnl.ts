"use node";

/**
 * BACKFILL (2026-09-09): reconstruct REAL pnl for live ledger rows that were
 * closed outside the engine (manual closes on MEXC) and currently read $0.00.
 * Uses MEXC's deal history (fills with realized profit) via liveBroker's
 * fetchRecentDeals, matches each trade's close fills by volume, and patches
 * the row with exitPrice / pnlUsd / realizedR / feesUsd.
 * Idempotent: skips rows that already carry non-null pnlUsd.
 * Run: bun scripts/backfill-live-pnl.ts
 */
import { ConvexHttpClient } from "convex/browser";
import { api } from "../src/convex/_generated/api";
import { anyApi } from "convex/server";
import { fetchRecentDeals } from "../src/convex/liveBroker";

const client = new ConvexHttpClient(process.env.VITE_CONVEX_URL!);

const trades: any[] = await client.query((api as any).liveEngine.getLiveTradesRaw, {});
const zero = trades.filter(
  (t) => t.status === "closed" && (t.pnlUsd === undefined || t.pnlUsd === null)
);
console.log(`live closed rows with missing PnL: ${zero.length}`);

let patched = 0;
for (const t of zero) {
  const isLong = t.type === "LONG";
  const closeSide = isLong ? 4 : 2;
  const since = Math.max(0, t.entryTime - 60_000);
  const deals = (await fetchRecentDeals(t.coin, since)).filter((d) => d.side === closeSide);
  if (!deals.length) {
    console.log(`${t.coin}: no close-side fills found — leaving as $0 (verify on MEXC)`);
    continue;
  }
  const chrono = [...deals].sort((a, b) => a.ts - b.ts);
  let need = t.volContracts ?? 0;
  let pnl = 0, fees = 0, volPxVw = 0, volSum = 0;
  for (const d of chrono) {
    if (need <= 0) break;
    const take = Math.min(need, d.vol);
    const frac = d.vol > 0 ? take / d.vol : 1;
    pnl += d.profit * frac;
    fees += d.fee * frac;
    volPxVw += d.price * take;
    volSum += take;
    need -= take;
  }
  if (volSum <= 0) {
    console.log(`${t.coin}: fills found but volume mismatch (${volSum} vs ${t.volContracts}) — skipped`);
    continue;
  }
  const exitPrice = volPxVw / volSum;
  const slDist = Math.abs(t.entryPrice - t.slPrice);
  const notional = t.notionalUsd ?? volSum * exitPrice;
  const riskUsd = slDist > 0 ? notional * (slDist / t.entryPrice) : notional * 0.02;
  const realizedR = riskUsd > 0 ? pnl / riskUsd : 0;
  await client.mutation(anyApi.liveEngine!.patchLiveTradePnl, {
    id: t._id,
    exitPrice,
    pnlUsd: pnl,
    realizedR,
    feesUsd: fees,
  });
  patched++;
  console.log(
    `${t.coin.padEnd(6)} ${t.type.padEnd(5)} pnl=${pnl >= 0 ? "+" : "−"}$${Math.abs(pnl).toFixed(2)} R=${realizedR.toFixed(2)} exit≈${exitPrice} (${volSum} contracts)`
  );
}
console.log(`\npatched ${patched}/${zero.length} rows`);
