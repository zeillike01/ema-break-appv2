/**
 * CANDIDATE LOG — one document per (tick, book) with the full decision surface.
 *
 * RECORD-ONLY (2026-10-10). Producers call `writeTick` through
 * `ctx.scheduler.runAfter(0, internal.candidateLog.writeTick, …)` so a logging
 * failure can never block, alter, or roll back a trade: the tick's own work has
 * already committed by the time this runs, and every call site wraps the
 * schedule in `.catch(() => {})`.
 *
 * KEYING / IDEMPOTENCY. (tickTs, book) is the natural key: a retried tick
 * (Convex write conflict, overlapping cron, manual re-run) finds the existing
 * row and replaces it instead of inserting a second copy. Same pattern as
 * layer1Ticks, one document per tick covering all pairs.
 *
 * VOLUME (at 30 pairs × 96 ticks/day/book): ~35-45 KB per doc for the two
 * books ≈ 3-4 MB/day, pruned to CANDIDATE_LOG_RETENTION_DAYS (30) by the
 * daily cleanup cron — a ~100-120 MB steady-state ceiling. Short field names
 * and state codes keep each document far below Convex's 1 MB limit.
 */
import { internalMutation, query } from "./_generated/server";
import { v } from "convex/values";

/** Days of candidate log retained by cleanup.pruneCandidateLog. */
export const CANDIDATE_LOG_RETENTION_DAYS = 30;

const gateEval = v.object({
  s: v.string(), // P | B | O | FO | FC | NF
  v: v.optional(v.union(v.number(), v.string(), v.null())),
  n: v.optional(v.string()),
});

const candidateRow = v.object({
  sd: v.union(v.literal("LONG"), v.literal("SHORT"), v.null()),
  ls: v.number(),
  ss: v.number(),
  c: v.array(v.any()),
  g: v.record(v.string(), gateEval),
  fb: v.union(v.string(), v.null()),
  ab: v.array(v.string()),
  m: v.any(),
  st: v.array(v.any()),
  tk: v.boolean(),
  ap: v.optional(v.boolean()),
  cf: v.optional(v.string()),
});

export const writeTick = internalMutation({
  args: {
    tickTs: v.number(),
    book: v.string(), // "layer2" | "live" | "aplus"
    barTs: v.optional(v.number()),
    ctx: v.any(),
    notes: v.optional(v.array(v.string())),
    counts: v.any(),
    rows: v.record(v.string(), candidateRow),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("candidateLog")
      .withIndex("by_tick_book", (q) => q.eq("tickTs", args.tickTs).eq("book", args.book))
      .first();
    const doc = {
      tickTs: args.tickTs,
      book: args.book,
      barTs: args.barTs,
      writtenAt: Date.now(),
      ctx: args.ctx,
      notes: args.notes ?? [],
      counts: args.counts,
      rows: args.rows,
    };
    if (existing) {
      await ctx.db.replace(existing._id, doc);
      return { replaced: true, id: existing._id };
    }
    const id = await ctx.db.insert("candidateLog", doc);
    return { replaced: false, id };
  },
});

/**
 * Newest candidate-log document for a book (dashboard read). Auth-protected
 * like every EMA analytics read — see emaAnalytics.assertSignedIn.
 */
export const latest = query({
  args: { book: v.string() },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Authentication required");
    const doc = await ctx.db
      .query("candidateLog")
      .withIndex("by_book_tick", (q) => q.eq("book", args.book))
      .order("desc")
      .first();
    return doc;
  },
});

/**
 * Newest-first page for deep inspection; `beforeTick` walks backwards through
 * history one page at a time.
 */
export const page = query({
  args: { book: v.string(), beforeTick: v.optional(v.number()), limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Authentication required");
    const limit = Math.min(Math.max(args.limit ?? 20, 1), 100);
    const q = ctx.db
      .query("candidateLog")
      .withIndex("by_book_tick", (ix) => {
        const base = ix.eq("book", args.book);
        return args.beforeTick != null ? base.lt("tickTs", args.beforeTick) : base;
      })
      .order("desc");
    const docs = await q.take(limit);
    return docs.map((d) => ({
      tickTs: d.tickTs,
      book: d.book,
      rows: Object.keys(d.rows).length,
      counts: d.counts,
    }));
  },
});

/**
 * Daily retention pass (called by the cleanup cron).
 *
 * Drains in batches up to a cap instead of deleting one batch of 200. Inflow is
 * ~192 docs/day, so a single 200-row batch sat one bad tick away from falling
 * behind forever; a real backlog now shows up as `remaining: true`.
 */
const PRUNE_BATCH = 400;
const PRUNE_CAP = 8000;

export const pruneOld = internalMutation({
  args: { now: v.optional(v.number()), keepMs: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const keepMs = args.keepMs ?? CANDIDATE_LOG_RETENTION_DAYS * 24 * 60 * 60_000;
    const cutoff = (args.now ?? Date.now()) - keepMs;
    let deleted = 0;
    let remaining = false;
    while (deleted < PRUNE_CAP) {
      const old = await ctx.db
        .query("candidateLog")
        .withIndex("by_tick_book", (q) => q.lt("tickTs", cutoff))
        .take(PRUNE_BATCH);
      if (old.length === 0) break;
      for (const d of old) await ctx.db.delete(d._id);
      deleted += old.length;
      if (old.length < PRUNE_BATCH) break;
      if (deleted >= PRUNE_CAP) remaining = true;
    }
    return { deleted, cutoff, remaining };
  },
});
