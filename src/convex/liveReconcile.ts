"use node";

import { action } from "./_generated/server";
import { api } from "./_generated/api";
import {
  reconcilePendingLiveEntries,
  reconcileLiveCloseIntents,
} from "./liveBroker";

/**
 * Crash-recovery pass for the real-money book. It is deliberately separate
 * from the market-sensitive entry/exit actions: reconciliation is safe to run
 * on a short cadence, while the existing L1/L2/live cadences remain unchanged.
 */
export const reconcileLiveIntents = action({
  args: {},
  handler: async (ctx) => {
    const entries = await reconcilePendingLiveEntries(ctx);
    const closes = await reconcileLiveCloseIntents(ctx);
    const result = {
      status: "ok",
      entries,
      closes,
      pending: entries.pending + closes.pending,
      settled: entries.opened + closes.settled,
      failed: entries.failed + closes.failed,
    };
    await ctx.runMutation(api.liveEngine.setLiveMeta, {
      lastScanAt: Date.now(),
      lastScanResult:
        `INTENT RECONCILIATION — entries ${entries.opened} opened/${entries.pending} pending/${entries.failed} failed · ` +
        `closes ${closes.settled} settled/${closes.pending} pending/${closes.failed} failed`,
    }).catch(() => {});
    return result;
  },
});
