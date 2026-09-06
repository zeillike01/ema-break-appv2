/**
 * HISTORY ARCHIVE — closed-trade detail export + retention pruning.
 *
 * Why this exists (monthly cost/retention protocol, 2026-09):
 *
 *   - Every closed trade row is a detail record (~1.5 KB). The books grow
 *     ~750 rows/month, and whole-book reads (deep analytics, mining exports,
 *     Claude-bound backtest dumps) cost Database I/O proportional to the
 *     stored book. Pruning old detail rows keeps those reads bounded forever.
 *   - The per-book AGGREGATE docs (bookStats for paper / liveStats for live)
 *     are LIFETIME counters and are deliberately NOT touched here: header
 *     stats (Balance / Return / Closed / Win Rate / Realized PnL) keep
 *     counting all-time, so a prune never looks like the account lost money.
 *     Deleting rows only shrinks the detail ledger (list, exports, analytics
 *     over the retained window).
 *   - Workflow this powers (manual, from the UI): once a month click
 *     "Download JSON" to snapshot the stored book for offline/Claude
 *     backtesting, then "Prune" to drop detail rows closed before the
 *     retention window. Open trades are never touched.
 *
 * The two books:
 *   - book = "layer2" → paperTrades (paper workspace, book "layer2")
 *   - book = "live"   → liveTrades (real MEXC ledger)
 */
import { v } from "convex/values";
import { mutation, query } from "./_generated/server";

export const BOOK_VALIDATOR = v.union(v.literal("layer2"), v.literal("live"));

export type Book = "layer2" | "live";

/** Hard floor so a stray caller can never wipe the whole book in one shot. */
export const MIN_RETENTION_DAYS = 7;
/** Hard ceiling. */
export const MAX_RETENTION_DAYS = 365;

async function pageClosed(
  ctx: any,
  book: Book,
  cursor: string | null,
  numItems: number,
): Promise<{ page: any[]; continueCursor: string | null; isDone: boolean }> {
  const base =
    book === "layer2"
      ? ctx.db
          .query("paperTrades")
          .withIndex("by_book_status_entryTime", (q: any) =>
            q.eq("book", "layer2").eq("status", "closed"),
          )
      : ctx.db
          .query("liveTrades")
          .withIndex("by_status_entryTime", (q: any) => q.eq("status", "closed"));
  const result = await base.order("desc").paginate({ numItems, cursor });
  return {
    page: (result.page ?? []) as any[],
    continueCursor: (result.continueCursor as string | null) ?? null,
    isDone: Boolean(result.isDone),
  };
}

/**
 * One keyset-paginated page of CLOSED detail rows (newest first). The export
 * flow in the UI loops this until isDone, assembling the JSON file client-side
 * — so a full-book export costs ~1 MB of reads once per click instead of a
 * standing subscription, and never blows Convex's per-result size limits.
 */
export const getClosedArchivePage = query({
  args: {
    book: BOOK_VALIDATOR,
    cursor: v.union(v.string(), v.null()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const limit = Math.min(Math.max(args.limit ?? 100, 1), 200);
    return await pageClosed(ctx, args.book, args.cursor, limit);
  },
});

/**
 * Delete CLOSED detail rows whose close time (exitTime, falling back to
 * entryTime) is older than `olderThanDays`. Runs as a full cursor scan of the
 * book's closed rows (on demand, monthly — the exact bounded-cost event this
 * file exists for) and deletes matching rows as it goes.
 *
 * Deliberately does NOT touch bookStats / liveStats — those are lifetime
 * aggregates (see header comment). Returns what was scanned/deleted so the UI
 * can report exactly what happened.
 */
export const pruneClosedDetails = mutation({
  args: {
    book: BOOK_VALIDATOR,
    olderThanDays: v.number(),
  },
  handler: async (ctx, args) => {
    const days = Math.min(
      Math.max(Math.floor(args.olderThanDays), MIN_RETENTION_DAYS),
      MAX_RETENTION_DAYS,
    );
    const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
    let scanned = 0;
    let deleted = 0;
    let cursor: string | null = null;

    for (;;) {
      const result = await pageClosed(ctx, args.book, cursor, 200);
      scanned += result.page.length;
      for (const row of result.page) {
        const closeAt = row.exitTime ?? row.entryTime ?? 0;
        if (closeAt > 0 && closeAt < cutoff) {
          await ctx.db.delete(row._id);
          deleted++;
        }
      }
      if (result.isDone || result.page.length === 0) break;
      cursor = result.continueCursor;
    }

    return {
      book: args.book,
      cutoff,
      scanned,
      deleted,
      // Detail rows that remain in the table (closed rows currently stored).
      remainingClosed: scanned - deleted,
    };
  },
});
