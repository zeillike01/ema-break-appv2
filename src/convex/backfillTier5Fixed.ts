import { v } from "convex/values";
import { mutation } from "./_generated/server";

export const backfillTier5Simple = mutation({
  args: {},
  handler: async (ctx) => {
    const all = await ctx.db.query("paperTrades").collect();
    const closed = all.filter((t: any) => t.status === "closed");
    let patched = 0;
    for (const trade of closed) {
      const u: Record<string, any> = {};
      if (trade.durationBucket == null) {
        const bh = trade.barsHeld ?? Math.round(((trade.exitTime ?? 0) - (trade.entryTime ?? 0)) / 900_000);
        u.durationBucket = bh <= 4 ? "fast" : bh <= 16 ? "medium" : "slow";
      }
      if (trade.mfeCaptureRatio == null && trade.mfeR != null && trade.mfeR !== 0) {
        const risk = Math.abs(trade.entryPrice - trade.slPrice);
        const side = trade.type === "LONG" ? 1 : -1;
        const move = side > 0 ? (trade.exitPrice ?? 0) - trade.entryPrice : trade.entryPrice - (trade.exitPrice ?? 0);
        const rr = risk > 0 ? move / risk : 0;
        u.mfeCaptureRatio = +(rr / trade.mfeR).toFixed(4);
      }
      if (trade.volAtEntry == null && trade.volPct != null) u.volAtEntry = trade.volPct;
      if (Object.keys(u).length > 0) { await ctx.db.patch(trade._id, u); patched++; }
    }
    return { patched, total: closed.length };
  },
});
