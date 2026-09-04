/**
 * Data-retention prunes — I/O optimization (2026-09).
 *
 * Convex has no TTL index, so history growth has to be bounded by an explicit
 * scheduled mutation. These run once a day via crons.ts (inside the
 * CRONS_ENABLED gate) and keep recurring tables from replicating the growth
 * pattern that blew the free-tier Database I/O meter.
 *
 *   - pruneFibHistory:  fibonacci book rows older than 7 days (the reads in
 *     getFibonacciTrades are already capped at the most recent 50 via the
 *     by_book_entryTime index; this keeps the table itself from growing).
 *   - pruneLayer1Ticks: legacy per-tick layer1Ticks rows — superseded by the
 *     marketMetrics upserts, kept only during the transition.
 *
 * Internal-only: nothing in the dashboard calls these directly.
 */
import { internalMutation } from "./_generated/server";

/** Max age for retained rows (7 days, per the optimization brief). */
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** Safety cap per run — a very large backlog gets drained over a few days. */
const MAX_DELETIONS_PER_RUN = 2_000;

export const pruneFibHistory = internalMutation({
  args: {},
  handler: async (ctx) => {
    const cutoff = Date.now() - MAX_AGE_MS;
    const candidates = await ctx.db
      .query("paperTrades")
      .withIndex("by_book_entryTime", (q) =>
        q.eq("book", "fibonacci").lt("entryTime", cutoff),
      )
      .take(MAX_DELETIONS_PER_RUN);

    // Never delete a trade that is still open — only exit history expires.
    let deleted = 0;
    for (const row of candidates) {
      if (row.status === "closed") {
        await ctx.db.delete(row._id);
        deleted++;
      }
    }
    return { deleted, cutoff };
  },
});

export const pruneLayer1Ticks = internalMutation({
  args: {},
  handler: async (ctx) => {
    const cutoff = Date.now() - MAX_AGE_MS;
    const old = await ctx.db
      .query("layer1Ticks")
      .withIndex("by_timestamp", (q) => q.lt("timestamp", cutoff))
      .take(MAX_DELETIONS_PER_RUN);
    for (const row of old) await ctx.db.delete(row._id);
    return { deleted: old.length, cutoff };
  },
});
