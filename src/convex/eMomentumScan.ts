/**
 * EMA Momentum + Order Flow + Order Book Strategy — Convex Scan
 *
 * Book name: "e-momentum"
 * Timeframe: 1m (fast signals)
 * Data: order book depth, recent trades, funding rate, 1m candles
 */

import { v } from "convex/values";
import { action, mutation, query } from "./_generated/server";
import { api } from "./_generated/api";
import { buildSnapshot, fetchTicker } from "../lib/mexc/fetcher";
import { computeSignal, DEFAULT_SETTINGS, bookMetrics, flowMetrics } from "../lib/mexc/strategy";
import { computeAtrPct, candleRangePct, movePct } from "../lib/mexc/indicators";
import { getSession } from "../lib/mexc/session";
import type { Side } from "../lib/mexc/types";

// ── Constants ──

const MEXC_TAKER_FEE_PCT = 0.06;
const EM_RISK_PCT = 0.025;
const EM_LEVERAGE = 50;
const EM_FEE_RATE = MEXC_TAKER_FEE_PCT / 100;
const EM_COOLDOWN_MS = 2 * 60_000;
const EM_STALE_MS = 60_000;
const EM_MAX_OPEN = 10;

const EM_PAIRS = [
  "BTC", "ETH", "SOL", "XRP", "DOGE", "ADA", "AVAX", "LINK",
  "DOT", "MATIC", "UNI", "ATOM", "FIL", "NEAR", "APT", "ARB",
  "OP", "SUI", "PEPE", "WIF", "INJ", "FET", "RENDER", "TIA",
  "SEI", "JTO", "PENDLE", "ENA", "FLOKI", "WLD", "GRASS",
];

const BOOK = "e-momentum";

// ── Queries ──

export const getEMomentumAccount = query({
  args: {},
  handler: async (ctx) => {
    return await ctx.db
      .query("paperAccount")
      .withIndex("by_name", (q) => q.eq("name", BOOK))
      .first();
  },
});

export const getEMomentumTrades = query({
  args: {},
  handler: async (ctx) => {
    const all = await ctx.db.query("paperTrades").collect();
    return all
      .filter((t: any) => t.book === BOOK)
      .sort((a: any, b: any) => (b.entryTime ?? 0) - (a.entryTime ?? 0));
  },
});

// ── Mutations ──

export const ensureEMomentumAccount = mutation({
  args: {},
  handler: async (ctx) => {
    const existing = await ctx.db
      .query("paperAccount")
      .withIndex("by_name", (q) => q.eq("name", BOOK))
      .first();
    if (existing) return existing;
    const balance = 150;
    const _id = await ctx.db.insert("paperAccount", {
      name: BOOK,
      balance,
      startBalance: balance,
      enabled: true,
      pairs: EM_PAIRS,
      lastScanTime: 0,
      lastSignalTimes: {},
    });
    return await ctx.db.get(_id);
  },
});

export const setEMomentumEnabled = mutation({
  args: { enabled: v.boolean() },
  handler: async (ctx, args) => {
    const acc = await ctx.db
      .query("paperAccount")
      .withIndex("by_name", (q) => q.eq("name", BOOK))
      .first();
    if (!acc) throw new Error("e-momentum account not found");
    await ctx.db.patch(acc._id, { enabled: args.enabled });
  },
});

export const insertEMTrade = mutation({
  args: {
    coin: v.string(),
    side: v.string(),
    entryPrice: v.number(),
    slPrice: v.number(),
    tpPrice: v.number(),
    sizeCoin: v.number(),
    leverage: v.number(),
    entryTime: v.number(),
    session: v.string(),
    atrPct: v.number(),
    spreadPct: v.number(),
    longScore: v.number(),
    shortScore: v.number(),
    imbalance: v.number(),
    flowBias: v.number(),
    fundingRate: v.number(),
  },
  handler: async (ctx, args) => {
    const acc = await ctx.db
      .query("paperAccount")
      .withIndex("by_name", (q) => q.eq("name", BOOK))
      .first();
    if (!acc) throw new Error("e-momentum account not found");
    return await ctx.db.insert("paperTrades", {
      coin: args.coin,
      type: args.side,
      entryPrice: args.entryPrice,
      slPrice: args.slPrice,
      tpPrice: args.tpPrice,
      sizeCoin: args.sizeCoin,
      leverage: args.leverage,
      status: "open",
      entryTime: args.entryTime,
      book: BOOK,
      session: args.session,
      volPct: args.atrPct,
      spreadPct: args.spreadPct,
      volRatioAtEntry: 0,
      fundingRate: args.fundingRate,
      bidAskImbalance: args.imbalance,
      mfeR: 0,
      maeR: 0,
      // Store scores and flow bias in optional fields
      atrPctAtEntry: args.atrPct,
      dayOfWeek: new Date(args.entryTime).getUTCDay(),
    });
  },
});

export const closeEMTrade = mutation({
  args: {
    tradeId: v.id("paperTrades"),
    exitPrice: v.number(),
    exitTime: v.number(),
    reason: v.string(),
    mfeR: v.number(),
    maeR: v.number(),
  },
  handler: async (ctx, args) => {
    const trade = await ctx.db.get(args.tradeId);
    if (!trade) throw new Error("trade not found");
    const side = trade.type === "LONG" ? 1 : -1;
    const grossPnl = (args.exitPrice - trade.entryPrice) * trade.sizeCoin * side;
    const estFees = trade.entryPrice * trade.sizeCoin * EM_FEE_RATE * 2;
    const netPnl = grossPnl - estFees;
    const riskDist = Math.abs(trade.entryPrice - trade.slPrice);
    const durationMs = args.exitTime - trade.entryTime;

    let durationBucket = "normal";
    if (durationMs < 5 * 60_000) durationBucket = "fast";
    else if (durationMs > 60 * 60_000) durationBucket = "slow";

    let mfeCaptureRatio = 0;
    if (args.mfeR > 0 && riskDist > 0) {
      const actualR = side === 1
        ? (args.exitPrice - trade.entryPrice) / riskDist
        : (trade.entryPrice - args.exitPrice) / riskDist;
      mfeCaptureRatio = actualR / args.mfeR;
    }

    await ctx.db.patch(args.tradeId, {
      exitPrice: args.exitPrice,
      exitTime: args.exitTime,
      status: "closed",
      reason: args.reason,
      pnlUsd: netPnl,
      pnlPercent: (trade.entryPrice * trade.sizeCoin / trade.leverage) > 0
        ? (netPnl / (trade.entryPrice * trade.sizeCoin / trade.leverage)) * 100
        : 0,
      mfeR: args.mfeR,
      maeR: args.maeR,
      totalFeesUsd: estFees,
      durationBucket,
      mfeCaptureRatio,
      barsHeld: Math.floor(durationMs / (15 * 60_000)),
    });

    const acc = await ctx.db
      .query("paperAccount")
      .withIndex("by_name", (q) => q.eq("name", BOOK))
      .first();
    if (acc) {
      await ctx.db.patch(acc._id, { balance: (acc.balance ?? 0) + netPnl + (trade.sizeCoin * trade.entryPrice / trade.leverage) });
    }
  },
});

export const updateEMScanMeta = mutation({
  args: {
    lastSignalTimes: v.record(v.string(), v.number()),
  },
  handler: async (ctx, args) => {
    const acc = await ctx.db
      .query("paperAccount")
      .withIndex("by_name", (q) => q.eq("name", BOOK))
      .first();
    if (acc) {
      await ctx.db.patch(acc._id, {
        lastScanTime: Date.now(),
        lastSignalTimes: args.lastSignalTimes,
      });
    }
  },
});

// ── Main Scan (action) ──

export const eMomentumScan = action({
  args: {},
  handler: async (ctx) => {
    const acc: any = await ctx.runMutation(api.eMomentumScan.ensureEMomentumAccount);
    if (!acc?.enabled) return { status: "disabled" };

    if ((acc.lastScanTime ?? 0) > Date.now() - 90_000) {
      return { status: "skip", detail: "cooldown" };
    }

    const pairs = (acc.pairs ?? EM_PAIRS).filter((p: string) => EM_PAIRS.includes(p));
    const results: Array<{ pair: string; action: string; detail?: string; score?: number }> = [];
    const lastSignalTimes: Record<string, number> = {
      ...(acc.lastSignalTimes ?? {}),
    };

    // ── 1. Resolve open positions ──
    const allTrades: any[] = await ctx.runQuery(api.eMomentumScan.getEMomentumTrades);
    const open = allTrades.filter((t: any) => t.status === "open");

    for (const trade of open) {
      try {
        const ticker = await fetchTicker(trade.coin);
        const price = ticker.last;
        if (!price || price <= 0) continue;

        const now = Date.now();
        const side = trade.type as Side;
        const entry = trade.entryPrice;
        const sl = trade.slPrice;
        const tp = trade.tpPrice;
        const riskDist = Math.abs(entry - sl);

        const fav = side === "LONG" ? (price - entry) / riskDist : (entry - price) / riskDist;
        const adv = side === "LONG" ? (entry - price) / riskDist : (price - entry) / riskDist;
        const mfeR = Math.max(trade.mfeR ?? 0, fav);
        const maeR = Math.max(trade.maeR ?? 0, adv);

        if (side === "LONG") {
          if (price <= sl) {
            await ctx.runMutation(api.eMomentumScan.closeEMTrade, {
              tradeId: trade._id, exitPrice: sl, exitTime: now, reason: "Stop Loss", mfeR, maeR,
            });
            results.push({ pair: trade.coin, action: "closed", detail: "Stop Loss" });
            continue;
          }
          if (price >= tp) {
            await ctx.runMutation(api.eMomentumScan.closeEMTrade, {
              tradeId: trade._id, exitPrice: tp, exitTime: now, reason: "Take Profit", mfeR, maeR,
            });
            results.push({ pair: trade.coin, action: "closed", detail: "Take Profit" });
            continue;
          }
        } else {
          if (price >= sl) {
            await ctx.runMutation(api.eMomentumScan.closeEMTrade, {
              tradeId: trade._id, exitPrice: sl, exitTime: now, reason: "Stop Loss", mfeR, maeR,
            });
            results.push({ pair: trade.coin, action: "closed", detail: "Stop Loss" });
            continue;
          }
          if (price <= tp) {
            await ctx.runMutation(api.eMomentumScan.closeEMTrade, {
              tradeId: trade._id, exitPrice: tp, exitTime: now, reason: "Take Profit", mfeR, maeR,
            });
            results.push({ pair: trade.coin, action: "closed", detail: "Take Profit" });
            continue;
          }
        }

        // Time exit: 45 min max, only if in profit
        const durationMs = now - trade.entryTime;
        const currentPnl = movePct(side, entry, price);
        if (durationMs > 45 * 60_000 && currentPnl > 0) {
          await ctx.runMutation(api.eMomentumScan.closeEMTrade, {
            tradeId: trade._id, exitPrice: price, exitTime: now, reason: "Time Exit", mfeR, maeR,
          });
          results.push({ pair: trade.coin, action: "closed", detail: "Time Exit (45m)" });
          continue;
        }

        results.push({ pair: trade.coin, action: "holding" });
      } catch (e: any) {
        results.push({ pair: trade.coin, action: "resolve-error", detail: e.message });
      }
    }

    // ── 2. Check open count ──
    const openAfter: any[] = await ctx.runQuery(api.eMomentumScan.getEMomentumTrades);
    const stillOpen = openAfter.filter((t: any) => t.status === "open");
    if (stillOpen.length >= EM_MAX_OPEN) {
      return { status: "skip", detail: `max positions (${stillOpen.length}/${EM_MAX_OPEN})`, results };
    }

    // ── 3. Balance ──
    const balance = acc.balance ?? 150;

    // ── 4. Scan for signals (batched) ──
    const BATCH = 4;
    const openCoins = new Set(stillOpen.map((t: any) => t.coin));

    for (let b = 0; b < pairs.length; b += BATCH) {
      const batch = pairs.slice(b, b + BATCH);

      await Promise.all(batch.map(async (pair: string) => {
        try {
          if (openCoins.has(pair)) {
            results.push({ pair, action: "skip", detail: "position open" });
            return;
          }

          const last = lastSignalTimes[pair];
          if (last && Date.now() - last < EM_COOLDOWN_MS) {
            results.push({ pair, action: "cooldown" });
            return;
          }

          const snap = await buildSnapshot(pair);
          if (Date.now() - snap.meta.fetchedAt > EM_STALE_MS) {
            results.push({ pair, action: "stale" });
            return;
          }

          const book = bookMetrics(snap.depth, snap.meta.contractSize);
          const flow = flowMetrics(snap.recentTrades);
          const atrPct = computeAtrPct(snap.candles.slice(-21));
          const currentRange = snap.candles.length > 0
            ? candleRangePct(snap.candles[snap.candles.length - 1])
            : 0;

          const sig = computeSignal(
            snap.candles, book, flow, snap.fundingRate,
            atrPct, currentRange, snap.ticker.volume24, DEFAULT_SETTINGS,
          );

          if (!sig.side) {
            results.push({
              pair, action: "no-signal",
              score: sig.longScore > sig.shortScore ? sig.longScore : sig.shortScore,
            });
            return;
          }

          const side = sig.side;
          const entryPrice = side === "LONG" ? book.bestAsk : book.bestBid;
          if (!entryPrice || entryPrice <= 0) {
            results.push({ pair, action: "skip", detail: "no best bid/ask" });
            return;
          }

          const atrVal = (atrPct / 100) * entryPrice;
          const stopDist = atrVal * 1.5;
          const slPrice = side === "LONG" ? entryPrice - stopDist : entryPrice + stopDist;
          const tpPrice = side === "LONG" ? entryPrice + stopDist * 2 : entryPrice - stopDist * 2;

          const notionalUsd = (balance * EM_RISK_PCT) / (stopDist / entryPrice);
          const margin = notionalUsd / EM_LEVERAGE;
          if (margin > balance * 0.95) {
            results.push({ pair, action: "skip", detail: "insufficient margin" });
            return;
          }
          const qtyCoin = notionalUsd / entryPrice;
          const now = Date.now();

          await ctx.runMutation(api.eMomentumScan.insertEMTrade, {
            coin: pair,
            side,
            entryPrice,
            slPrice,
            tpPrice,
            sizeCoin: qtyCoin,
            leverage: EM_LEVERAGE,
            entryTime: now,
            session: getSession(now),
            atrPct,
            spreadPct: book.spreadPct,
            longScore: sig.longScore,
            shortScore: sig.shortScore,
            imbalance: book.imbalance,
            flowBias: flow.bias,
            fundingRate: snap.fundingRate,
          });

          lastSignalTimes[pair] = now;
          results.push({
            pair, action: "entered",
            detail: `${side} @ ${entryPrice.toFixed(6)} SL:${slPrice.toFixed(6)} TP:${tpPrice.toFixed(6)} L:${sig.longScore}/S:${sig.shortScore}`,
            score: sig.longScore > sig.shortScore ? sig.longScore : sig.shortScore,
          });
        } catch (e: any) {
          results.push({ pair, action: "error", detail: e.message });
        }
      }));

      if (b + BATCH < pairs.length) {
        await new Promise((r) => setTimeout(r, 300));
      }
    }

    await ctx.runMutation(api.eMomentumScan.updateEMScanMeta, { lastSignalTimes });

    return {
      status: "ok",
      entered: results.filter((r) => r.action === "entered").length,
      noSignal: results.filter((r) => r.action === "no-signal").length,
      errors: results.filter((r) => r.action === "error" || r.action === "resolve-error").length,
      results,
    };
  },
});

// ── Open PnL ──

export const getEMomentumOpenPnl = action({
  args: {},
  handler: async (ctx) => {
    const all: any[] = await ctx.runQuery(api.eMomentumScan.getEMomentumTrades);
    const open = all.filter((t: any) => t.status === "open");
    if (open.length === 0) return { positions: [] as any[], totalUnrealized: 0, asOf: Date.now() };

    const positions = await Promise.all(
      open.map(async (t: any) => {
        try {
          const ticker = await fetchTicker(t.coin);
          const price = ticker.last;
          if (!price || price <= 0) throw new Error("no ticker");
          const side = t.type === "LONG" ? 1 : -1;
          const notional = t.entryPrice * t.sizeCoin;
          const grossUsd = (price - t.entryPrice) * t.sizeCoin * side;
          const estFees = notional * ((MEXC_TAKER_FEE_PCT * 2) / 100);
          const pnlUsd = grossUsd - estFees;
          const marginUsd = notional / t.leverage;
          return {
            id: t._id, coin: t.coin, type: t.type,
            entryPrice: t.entryPrice, currentPrice: price,
            pnlUsd, pnlPct: marginUsd > 0 ? (pnlUsd / marginUsd) * 100 : 0, winning: pnlUsd > 0,
          };
        } catch {
          return {
            id: t._id, coin: t.coin, type: t.type,
            entryPrice: t.entryPrice, currentPrice: 0,
            pnlUsd: 0, pnlPct: 0, winning: false,
          };
        }
      }),
    );

    return {
      positions,
      totalUnrealized: positions.reduce((s, p) => s + p.pnlUsd, 0),
      asOf: Date.now(),
    };
  },
});
