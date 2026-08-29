/**
 * Fibonacci Book — query / mutation / action aliases.
 *
 * The Fibonacci strategy stores trades under book="fibonacci".
 * These functions query that book and expose cleaner names to the
 * React frontend.
 */
import { v } from "convex/values";
import { action, mutation, query } from "./_generated/server";
import { api } from "./_generated/api";

const MEXC_FUTURES_BASE = "https://contract.mexc.com";
const START_BALANCE = 150;
const SCAN_LEVERAGE = 50;
const MAKER = 0.02, TAKER = 0.06, FUND_8H = 0.0001;

// ─── Account ─────────────────────────────────────────────────────────────────

export const getFibAccount = query({
  args: {},
  handler: async (ctx) => {
    // Try fibonacci first, fall back to shadow (legacy)
    let acc = await ctx.db
      .query("paperAccount")
      .withIndex("by_name", (q) => q.eq("name", "fibonacci"))
      .first();
    if (!acc) {
      acc = await ctx.db
        .query("paperAccount")
        .withIndex("by_name", (q) => q.eq("name", "shadow"))
        .first();
    }
    return acc;
  },
});

// ─── Trades ──────────────────────────────────────────────────────────────────

export const getFibTrades = query({
  args: {},
  handler: async (ctx) => {
    const all = await ctx.db.query("paperTrades").collect();
    return all.filter((t) => t.book === "fibonacci" || t.book === "shadow").sort((a, b) => b.entryTime - a.entryTime);
  },
});

// ─── Mutations ───────────────────────────────────────────────────────────────

export const setFibEnabled = mutation({
  args: { enabled: v.boolean() },
  handler: async (ctx, args) => {
    let acc = await ctx.db
      .query("paperAccount")
      .withIndex("by_name", (q) => q.eq("name", "fibonacci"))
      .first();
    if (!acc) acc = await ctx.db
      .query("paperAccount")
      .withIndex("by_name", (q) => q.eq("name", "shadow"))
      .first();
    if (!acc) throw new Error("Fibonacci account not initialized");
    await ctx.db.patch(acc._id, { enabled: args.enabled });
  },
});

export const setFibPairs = mutation({
  args: { pairs: v.array(v.string()) },
  handler: async (ctx, args) => {
    let acc = await ctx.db
      .query("paperAccount")
      .withIndex("by_name", (q) => q.eq("name", "fibonacci"))
      .first();
    if (!acc) acc = await ctx.db
      .query("paperAccount")
      .withIndex("by_name", (q) => q.eq("name", "shadow"))
      .first();
    if (!acc) throw new Error("Fibonacci account not initialized");
    await ctx.db.patch(acc._id, { pairs: args.pairs });
    return { pairs: args.pairs };
  },
});

export const refillFibBalance = mutation({
  args: {},
  handler: async (ctx) => {
    let acc = await ctx.db
      .query("paperAccount")
      .withIndex("by_name", (q) => q.eq("name", "fibonacci"))
      .first();
    if (!acc) acc = await ctx.db
      .query("paperAccount")
      .withIndex("by_name", (q) => q.eq("name", "shadow"))
      .first();
    if (!acc) throw new Error("Fibonacci account not initialized");
    await ctx.db.patch(acc._id, { balance: START_BALANCE, startBalance: START_BALANCE });
    return START_BALANCE;
  },
});

export const setFibBalance = mutation({
  args: { balance: v.number() },
  handler: async (ctx, args) => {
    let acc = await ctx.db
      .query("paperAccount")
      .withIndex("by_name", (q) => q.eq("name", "fibonacci"))
      .first();
    if (!acc) acc = await ctx.db
      .query("paperAccount")
      .withIndex("by_name", (q) => q.eq("name", "shadow"))
      .first();
    if (!acc) throw new Error("Fibonacci account not initialized");
    await ctx.db.patch(acc._id, { balance: args.balance });
    return { balance: args.balance };
  },
});

// ─── Live PnL ────────────────────────────────────────────────────────────────

export const getFibOpenPnl = action({
  args: {},
  handler: async (ctx) => {
    const all = (await ctx.runQuery(api.fibQueries.getFibTrades)) as any[];
    const open = all.filter((t: any) => t.status === "open");
    if (open.length === 0)
      return { positions: [], totalUnrealized: 0, asOf: Date.now() };

    const positions = await Promise.all(
      open.map(async (t: any) => {
        try {
          const res = await fetch(
            `${MEXC_FUTURES_BASE}/api/v1/contract/ticker?symbol=${t.coin}_USDT`,
          );
          const json = (await res.json()) as any;
          const price = Number(json?.data?.lastPrice ?? 0);
          if (!(price > 0)) throw new Error("no ticker price");
          const side = t.type === "LONG" ? 1 : -1;
          const notional = t.entryPrice * t.sizeCoin;
          const pnlUsd = (price - t.entryPrice) * side * t.sizeCoin;
          const pnlPct =
            notional > 0 ? (pnlUsd / (notional / SCAN_LEVERAGE)) * 100 : 0;
          return {
            id: t._id,
            coin: t.coin,
            type: t.type,
            entryPrice: t.entryPrice,
            currentPrice: price,
            pnlUsd,
            pnlPct,
            winning: pnlUsd > 0,
            progressPct: 0,
            distToSlPct: 0,
            distToTpPct: 0,
          };
        } catch {
          return {
            id: t._id,
            coin: t.coin,
            type: t.type,
            entryPrice: t.entryPrice,
            currentPrice: 0,
            pnlUsd: 0,
            pnlPct: 0,
            winning: false,
            progressPct: 0,
            distToSlPct: 0,
            distToTpPct: 0,
          };
        }
      }),
    );
    const totalUnrealized = positions.reduce(
      (s: number, p: any) => s + p.pnlUsd,
      0,
    );
    return { positions, totalUnrealized, asOf: Date.now() };
  },
});

// ─── Force Close All Fib Trades ──────────────────────────────────────────────

export const closeAllFibTrades = mutation({
  args: {},
  handler: async (ctx) => {
    const all = await ctx.db.query("paperTrades").collect();
    const open = all.filter(
      (t: any) =>
        t.status === "open" &&
        (t.book === "fibonacci" || t.book === "shadow" || t.variant === "fib-v1"),
    );
    if (open.length === 0) return { closed: 0 };

    const closed: Array<{ coin: string; type: string; pnlUsd: number }> = [];

    for (const trade of open) {
      try {
        const res = await fetch(
          `${MEXC_FUTURES_BASE}/api/v1/contract/ticker?symbol=${trade.coin}_USDT`,
        );
        const json = (await res.json()) as any;
        const price = Number(json?.data?.lastPrice ?? 0);
        if (!(price > 0)) throw new Error("no ticker price");

        const side = trade.type === "LONG" ? 1 : -1;
        const notional = trade.entryPrice * trade.sizeCoin;
        const exitFee = TAKER / 100;
        const fees = notional * ((TAKER + exitFee) / 100);
        const windows = Math.floor(
          (Date.now() - trade.entryTime) / (8 * 3_600_000),
        );
        const funding = windows * FUND_8H * notional;
        const pnl = (price - trade.entryPrice) * trade.sizeCoin * side - fees - funding;
        const margin = notional / trade.leverage;

        await ctx.runMutation(api.paperTrading.closeTrade, {
          id: trade._id,
          exitPrice: price,
          exitTime: Date.now(),
          reason: "Force Close",
          pnlUsd: pnl,
          pnlPercent: (pnl / margin) * 100,
          mfeR: 0,
          maeR: 0,
        });

        closed.push({ coin: trade.coin, type: trade.type, pnlUsd: +pnl.toFixed(2) });
      } catch (e: any) {
        closed.push({ coin: trade.coin, type: trade.type, pnlUsd: 0 });
      }
    }

    return { closed: closed.length, trades: closed };
  },
});
