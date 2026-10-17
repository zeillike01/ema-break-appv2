/**
 * TAKER-DEAL ACCUMULATOR — store side (queries + mutations).
 *
 * Split out of shortTakerVolume.ts on 2026-10-16: that file carries
 * `"use node"` (MEXC's WAF blocks the default Convex runtime's fetch
 * fingerprint — verified 403 on contract.mexc.com from the default runtime,
 * 200 under Node), and Convex rejects queries/mutations in Node-runtime
 * modules ("Only actions can be defined in Node.js"). The poll ACTIONS stay
 * in shortTakerVolume.ts; everything that touches the database lives here.
 */
import { v } from "convex/values";
import { internalMutation, query } from "./_generated/server";
import {
  emptyAccumulator,
  ingestDeals,
  pruneAccumulator,
  type AccumulatorState,
  type Deal,
} from "../lib/short-entry/deals-accumulator";

const KEEP_MS = 24 * 60 * 60 * 1000;

export const stateValidator = v.object({
  m15: v.record(v.string(), v.object({ buy: v.number(), sell: v.number() })),
  h4: v.record(v.string(), v.object({ buy: v.number(), sell: v.number() })),
  seenIds: v.array(v.string()),
});

/**
 * Fold deals into the stored state for a coin. Creates the doc on first poll.
 * The dedupe lives in the pure accumulator, so overlapping polls are safe.
 */
export const ingest = internalMutation({
  args: { coin: v.string(), deals: v.array(v.any()) },
  handler: async (ctx, args) => {
    const doc = await ctx.db
      .query("shortTakerVolume")
      .withIndex("by_coin", (q) => q.eq("coin", args.coin))
      .first();
    const state: AccumulatorState = doc
      ? (doc.state as unknown as AccumulatorState)
      : emptyAccumulator();
    const before = Object.keys(state.h4).length;
    ingestDeals(state, args.deals as Deal[]);
    pruneAccumulator(state, Date.now(), KEEP_MS);
    const after = Object.keys(state.h4).length;
    if (doc) {
      await ctx.db.patch(doc._id, {
        state: state as never,
        updatedAt: Date.now(),
      });
    } else {
      await ctx.db.insert("shortTakerVolume", {
        coin: args.coin,
        state: state as never,
        updatedAt: Date.now(),
      });
    }
    return { before, after, m15Keys: Object.keys(state.m15).length };
  },
});

/**
 * Read the accumulated splits for a coin, for the engine to pass into
 * `buildNetVolumeSeries`. Returns null when the coin has never been polled.
 */
export const getSplits = query({
  args: { coin: v.string() },
  handler: async (ctx, args) => {
    const doc = await ctx.db
      .query("shortTakerVolume")
      .withIndex("by_coin", (q) => q.eq("coin", args.coin))
      .first();
    if (!doc) return null;
    return {
      state: doc.state,
      updatedAt: doc.updatedAt,
    };
  },
});

/** Exported for tests: the shape the query returns matches the pure state. */
export type SplitsSnapshot = {
  state: AccumulatorState;
  updatedAt: number;
};

export { H4_MS, M15_MS } from "../lib/short-entry/deals-accumulator";
