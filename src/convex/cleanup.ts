/**
 * Data-retention prunes — I/O optimization (2026-09).
 *
 * Convex has no TTL index, so history growth has to be bounded by an explicit
 * scheduled mutation. These run once a day via crons.ts (inside the
 * CRONS_ENABLED gate) and keep recurring tables from replicating the growth
 * pattern that blew the free-tier Database I/O meter.
 *
 *   - pruneLayer1Ticks: old layer1Ticks rows — the batched per-tick doc
 *     (marketData.recordLayer1Tick, 2026-09) is now Layer 1's only write;
 *     history is capped to MAX_AGE_MS so the table can't grow unbounded.
 *   - pruneMarketMetrics: legacy per-pair table — the cron no longer writes
 *     to it after the batched-tick switch, so rows simply age out.
 *
 * Internal-only: nothing in the dashboard calls these directly.
 */
import { internalMutation } from "./_generated/server";

/** Max age for retained rows (7 days, per the optimization brief). */
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
// strategySignals keep longer (2026-09-09): the signal log is the ONLY
// record of the score's flow/book/spread snapshots — the 7-day cap made
// backtests longer than a week impossible. 60 days of signals ≈ ~25k rows
// (≈2,900/week), well within free-tier bounds.
const SIGNAL_MAX_AGE_MS = 60 * 24 * 60 * 60 * 1000;
// layer1Ticks keep as long as the signal log (2026-09-09): the L1 snapshots
// are the only *real* flowBias/imbalance/spread source that predates a
// signal, so the 7-day cap limited the flow gate's backtest to the same
// window as the old log. 60 days ≈ ~17k docs (288/day × 20 pairs), fine.
const L1_MAX_AGE_MS = 60 * 24 * 60 * 60 * 1000;

/** Safety cap per run — a very large backlog gets drained over a few days. */
const MAX_DELETIONS_PER_RUN = 2_000;

export const pruneLayer1Ticks = internalMutation({
  args: {},
  handler: async (ctx) => {
    const cutoff = Date.now() - L1_MAX_AGE_MS;
    const old = await ctx.db
      .query("layer1Ticks")
      .withIndex("by_timestamp", (q) => q.lt("timestamp", cutoff))
      .take(MAX_DELETIONS_PER_RUN);
    for (const row of old) await ctx.db.delete(row._id);
    return { deleted: old.length, cutoff };
  },
});

/**
 * Drain the legacy per-pair marketMetrics rows (no longer written since the
 * batched layer1Ticks switch). No timestamp index exists on that table, so
 * scan-and-filter with a per-run cap like the other prunes.
 */
export const pruneMarketMetrics = internalMutation({
  args: {},
  handler: async (ctx) => {
    const cutoff = Date.now() - MAX_AGE_MS;
    const rows = await ctx.db.query("marketMetrics").take(MAX_DELETIONS_PER_RUN);
    let deleted = 0;
    for (const row of rows) {
      if ((row.fetchedAt ?? 0) < cutoff) {
        await ctx.db.delete(row._id);
        deleted++;
      }
    }
    return { deleted, cutoff };
  },
});

/**
 * Cap the strategySignals audit log.
 *
 * NOTE (updated 2026-09-17): the log now carries BOTH entry rows (logSignal,
 * written only when a trade actually opened) and the veto journal (logVeto —
 * ONE batched row per tick, side="VETO", entered=false, blockers = the
 * tick's "PAIR SIDE: reason" veto list). Quiet stretches are therefore
 * auditable; a tick with zero qualified candidates writes nothing. Veto rows
 * are pruned by this same pass, same retention.
 * Indexed by timestamp, so same shape as pruneLayer1Ticks.
 */
export const pruneStrategySignals = internalMutation({
  args: {},
  handler: async (ctx) => {
    const cutoff = Date.now() - SIGNAL_MAX_AGE_MS;
    const old = await ctx.db
      .query("strategySignals")
      .withIndex("by_timestamp", (q) => q.lt("timestamp", cutoff))
      .take(MAX_DELETIONS_PER_RUN);
    for (const row of old) await ctx.db.delete(row._id);
    return { deleted: old.length, cutoff };
  },
});

/**
 * Rejection rows keep SHORTER (2026-09-23).
 *
 * The decision record (logRejections) writes one row per EVALUATED candidate
 * per tick, so it outnumbers the entry log by roughly two orders of magnitude:
 * ~29 pairs × 96 ticks/day ≈ 2,800/day against ~34 entries/day. Holding those
 * at the 60-day entry retention would be ~170k extra docs, so they get their
 * own 21-day cap — still ~59k rows, and long enough to cover a full
 * walk-forward window on a book whose entire history is 10 days.
 *
 * Only rows carrying `veto` are deleted here, so this pass can never eat an
 * entry row: entry rows are identified by `entered: true` and are left to
 * pruneStrategySignals above. The two prunes are order-independent.
 */
const REJECTION_MAX_AGE_MS = 21 * 24 * 60 * 60 * 1000;

export const pruneStrategyRejections = internalMutation({
  args: {},
  handler: async (ctx) => {
    const cutoff = Date.now() - REJECTION_MAX_AGE_MS;
    const old = await ctx.db
      .query("strategySignals")
      .withIndex("by_timestamp", (q) => q.lt("timestamp", cutoff))
      .take(MAX_DELETIONS_PER_RUN);
    let deleted = 0;
    for (const row of old) {
      if (row.veto != null) {
        await ctx.db.delete(row._id);
        deleted++;
      }
    }
    return { deleted, cutoff };
  },
});
