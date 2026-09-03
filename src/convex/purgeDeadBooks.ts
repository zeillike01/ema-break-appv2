/**
 * One-time purge: delete paper trades belonging to books whose engines have
 * been removed (volume-spike, retest, ravs, meanrev, session-spike).
 *
 * These ~267 rows were copied to the new backend (zz12/ema-break-bot) with the
 * Sep 2026 migration snapshot and only bloat the DB / mining exports — no
 * active cron manages them anymore.
 *
 * Run with:
 *   CONVEX_DEPLOY_KEY=... bun convex run purgeDeadBooks:purgeDeadBookTrades '{}'
 *
 * Safe to re-run (idempotent — deletes whatever still matches).
 */
import { v } from "convex/values";
import { mutation } from "./_generated/server";

const DEAD_BOOKS = [
  "volume-spike",
  "retest",
  "ravs",
  "meanrev",
  "session-spike",
];

export const purgeDeadBookTrades = mutation({
  args: { books: v.optional(v.array(v.string())) },
  handler: async (ctx, args) => {
    const books = args.books ?? DEAD_BOOKS;
    let deleted = 0;
    for (const book of books) {
      const rows = await ctx.db
        .query("paperTrades")
        .withIndex("by_book", (q) => q.eq("book", book))
        .collect();
      for (const row of rows) {
        await ctx.db.delete(row._id);
        deleted++;
      }
    }
    return { deleted, books };
  },
});
