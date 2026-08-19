/**
 * Bot state management — queries and mutations for the automated trading bot.
 */
import { v } from "convex/values";
import { query, mutation } from "./_generated/server";

/** Get bot state for the current user */
export const getBotState = query({
  args: {},
  handler: async (ctx) => {
    const userId = (await ctx.auth.getUserIdentity())?.subject;
    if (!userId) return null;

    const state = await ctx.db
      .query("botState")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .first();

    return state ?? null;
  },
});

/** Upsert bot state (enable/disable, update config) */
export const upsertBotState = mutation({
  args: {
    enabled: v.boolean(),
    leverage: v.string(),
    orderSize: v.string(),
  },
  handler: async (ctx, args) => {
    const userId = (await ctx.auth.getUserIdentity())?.subject;
    if (!userId) throw new Error("Not authenticated");

    const existing = await ctx.db
      .query("botState")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .first();

    if (existing) {
      await ctx.db.patch(existing._id, {
        enabled: args.enabled,
        leverage: args.leverage,
        orderSize: args.orderSize,
      });
    } else {
      await ctx.db.insert("botState", {
        userId,
        enabled: args.enabled,
        leverage: args.leverage,
        orderSize: args.orderSize,
      });
    }
  },
});

/** Record a completed bot scan cycle */
export const recordScan = mutation({
  args: {
    lastSignalTime: v.optional(v.number()),
    lastSignalType: v.optional(v.string()),
    lastScanResult: v.string(),
  },
  handler: async (ctx, args) => {
    const userId = (await ctx.auth.getUserIdentity())?.subject;
    if (!userId) return;

    const existing = await ctx.db
      .query("botState")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .first();

    if (existing) {
      await ctx.db.patch(existing._id, {
        lastScanTime: Date.now(),
        lastScanResult: args.lastScanResult,
        ...(args.lastSignalTime !== undefined && {
          lastSignalTime: args.lastSignalTime,
          lastSignalType: args.lastSignalType,
        }),
      });
    }
  },
});
