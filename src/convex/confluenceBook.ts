import { v } from "convex/values";
import { action, mutation, query } from "./_generated/server";
import { api } from "./_generated/api";
import { fetchKlines } from "../lib/mexc/mexcFetchers";
import type { Kline } from "../lib/mexc/types";
import { LAYER1_PAIRS } from "../lib/tracked-pairs";
import { computeNvctSeries, NVCT_DEFAULTS } from "../lib/nvct";
import { computeFwmsSeries, FWMS_DEFAULTS } from "../lib/fwms";
import { computeConfluenceSeries, type ConfluenceSignal } from "../lib/confluence";
import { confluenceAdvisorSnapshotAt, type ConfluenceAdvisorSnapshot } from "../lib/confluence-backtest";
import { planConfluenceTrade, simulateConfluenceTrade, type PaperTradePlan } from "../lib/confluence-execution";

export const CONFLUENCE_BOOK_NAME = "confluence-v1";
const SCAN_LEASE_MS = 10 * 60 * 1000;

function emptyAccount() {
  return {
    name: CONFLUENCE_BOOK_NAME, enabled: true, startingBalance: 300, balance: 300,
    createdAt: Date.now(), processedBars: {}, riskPct: 0.01, pairs: LAYER1_PAIRS,
  };
}

export const ensureAccount = mutation({
  args: {},
  handler: async (ctx) => {
    const existing = await ctx.db.query("confluenceBookAccount").withIndex("by_name", (q) => q.eq("name", CONFLUENCE_BOOK_NAME)).first();
    return existing?._id ?? await ctx.db.insert("confluenceBookAccount", emptyAccount());
  },
});

export const getAccount = query({
  args: {},
  handler: async (ctx) => await ctx.db.query("confluenceBookAccount").withIndex("by_name", (q) => q.eq("name", CONFLUENCE_BOOK_NAME)).first(),
});

export const setEnabled = mutation({
  args: { enabled: v.boolean() },
  handler: async (ctx, args) => {
    const id = await ctx.runMutation(api.confluenceBook.ensureAccount, {});
    const account = await ctx.db.get(id) as any;
    if (!account) throw new Error("Confluence account missing");
    await ctx.db.patch(id, { enabled: args.enabled, lastScanResult: args.enabled ? "enabled" : "paused" });
    return true;
  },
});

export const getSignals = query({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, args) => await ctx.db.query("confluenceBookSignals").withIndex("by_anchorClose").order("desc").take(Math.min(Math.max(args.limit ?? 100, 1), 300)),
});

export const getTrades = query({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, args) => await ctx.db.query("confluenceBookTrades").withIndex("by_entryTime").order("desc").take(Math.min(Math.max(args.limit ?? 200, 1), 1000)),
});

export const getPending = query({ args: {}, handler: async (ctx) => await ctx.db.query("confluenceBookPending").collect() });

export const getJournal = query({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, args) => await ctx.db.query("confluenceBookJournal").withIndex("by_createdAt").order("desc").take(Math.min(Math.max(args.limit ?? 100, 1), 300)),
});

export const getLatestBacktest = query({
  args: {},
  handler: async (ctx) => await ctx.db.query("confluenceBacktestReports").withIndex("by_createdAt").order("desc").first(),
});

export const saveBacktestReport = mutation({
  args: { label: v.string(), from: v.optional(v.number()), to: v.optional(v.number()), report: v.any() },
  handler: async (ctx, args) => {
    const id = await ctx.db.insert("confluenceBacktestReports", { ...args, createdAt: Date.now() });
    await ctx.db.insert("confluenceBookJournal", { kind: "review", title: "Backtest report saved", body: `${args.label} is ready in the confluence book.`, tags: ["backtest", args.label], createdAt: Date.now() });
    return id;
  },
});

const advisorFields = (advisor: ConfluenceAdvisorSnapshot) => ({
  advisorLongStatus: advisor.longStatus, advisorLongVotes: advisor.longVotes, advisorLongReasons: advisor.longReasons,
  advisorShortStatus: advisor.shortStatus, advisorShortVotes: advisor.shortVotes, advisorShortReasons: advisor.shortReasons,
  advisorSignals: advisor.signals,
});

export const insertSignal = mutation({
  args: {
    coin: v.string(), anchorOpenTime: v.number(), anchorCloseTime: v.number(), pattern: v.string(), direction: v.string(),
    conviction: v.string(), htfBias: v.string(), htfAlignment: v.string(), nvctSignal: v.optional(v.string()),
    fwmsEvent: v.optional(v.string()), fwmsClassification: v.optional(v.string()), weight: v.number(), tension: v.number(),
    notes: v.string(), tradeEligible: v.boolean(), advisorLongStatus: v.string(), advisorLongVotes: v.number(),
    advisorLongReasons: v.array(v.string()), advisorShortStatus: v.string(), advisorShortVotes: v.number(), advisorShortReasons: v.array(v.string()),
    advisorSignals: v.optional(v.array(v.object({ id: v.string(), side: v.string(), active: v.boolean(), weight: v.number(), reasons: v.array(v.string()) }))),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db.query("confluenceBookSignals").withIndex("by_coin_anchor", (q) => q.eq("coin", args.coin).eq("anchorOpenTime", args.anchorOpenTime)).first();
    if (existing) return { id: existing._id, inserted: false };
    const id = await ctx.db.insert("confluenceBookSignals", { ...args, createdAt: Date.now() });
    await ctx.db.insert("confluenceBookJournal", { kind: "signal", title: `${args.coin} ${args.pattern} ${args.direction}`, body: args.notes, coin: args.coin, tags: ["confluence", args.pattern, args.htfAlignment], createdAt: Date.now() });
    return { id, inserted: true };
  },
});

export const insertPending = mutation({
  args: { coin: v.string(), anchorOpenTime: v.number(), anchorCloseTime: v.number(), signalId: v.id("confluenceBookSignals"), direction: v.string(), pattern: v.string(), expiresAt: v.number() },
  handler: async (ctx, args) => {
    const existing = await ctx.db.query("confluenceBookPending").withIndex("by_coin_anchor", (q) => q.eq("coin", args.coin).eq("anchorOpenTime", args.anchorOpenTime)).first();
    return existing?._id ?? await ctx.db.insert("confluenceBookPending", { ...args, createdAt: Date.now() });
  },
});

export const deletePending = mutation({ args: { id: v.id("confluenceBookPending") }, handler: async (ctx, args) => { await ctx.db.delete(args.id); return true; } });

export const insertTrade = mutation({
  args: {
    coin: v.string(), direction: v.string(), pattern: v.string(), anchorOpenTime: v.number(), anchorCloseTime: v.number(), signalId: v.optional(v.id("confluenceBookSignals")),
    entryTime: v.number(), entryPrice: v.number(), stopPrice: v.number(), targetPrice: v.number(), riskPrice: v.number(), riskUsd: v.number(), riskFraction: v.number(), entryMode: v.string(),
    htfBias: v.string(), htfAlignment: v.string(), nvctSignal: v.optional(v.string()), fwmsEvent: v.optional(v.string()), weight: v.number(), tension: v.number(), notes: v.string(),
    advisorLongStatus: v.string(), advisorLongVotes: v.number(), advisorLongReasons: v.array(v.string()), advisorShortStatus: v.string(), advisorShortVotes: v.number(), advisorShortReasons: v.array(v.string()),
    advisorSignals: v.optional(v.array(v.object({ id: v.string(), side: v.string(), active: v.boolean(), weight: v.number(), reasons: v.array(v.string()) }))),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db.query("confluenceBookTrades").withIndex("by_coin_anchor", (q) => q.eq("coin", args.coin).eq("anchorOpenTime", args.anchorOpenTime)).first();
    if (existing) return { id: existing._id, inserted: false };
    const id = await ctx.db.insert("confluenceBookTrades", { ...args, status: "open", openedAt: Date.now() });
    await ctx.db.insert("confluenceBookJournal", { kind: "entry", title: `${args.coin} ${args.direction} opened`, body: `${args.pattern} paper entry at ${args.entryPrice}.`, coin: args.coin, tradeId: id, tags: ["confluence", "entry", args.pattern], createdAt: Date.now() });
    return { id, inserted: true };
  },
});

export const closeTrade = mutation({
  args: { id: v.id("confluenceBookTrades"), exitTime: v.number(), exitPrice: v.number(), grossR: v.number(), feesR: v.number(), netR: v.number(), pnlUsd: v.number(), reason: v.string() },
  handler: async (ctx, args) => {
    const trade = await ctx.db.get(args.id);
    if (!trade || trade.status === "closed") return false;
    await ctx.db.patch(args.id, { status: "closed", exitTime: args.exitTime, exitPrice: args.exitPrice, grossR: args.grossR, feesR: args.feesR, netR: args.netR, pnlUsd: args.pnlUsd, reason: args.reason, closedAt: Date.now() });
    const accountId = await ctx.runMutation(api.confluenceBook.ensureAccount, {});
    const account = await ctx.db.get(accountId) as any;
    if (account) await ctx.db.patch(accountId, { balance: account.balance + args.pnlUsd });
    await ctx.db.insert("confluenceBookJournal", { kind: "exit", title: `${trade.coin} ${trade.direction} closed`, body: `${args.reason} at ${args.exitPrice} (${args.netR.toFixed(2)}R).`, coin: trade.coin, tradeId: args.id, tags: ["confluence", "exit", args.reason], createdAt: Date.now() });
    return true;
  },
});

export const addJournal = mutation({
  args: { kind: v.string(), title: v.string(), body: v.string(), coin: v.optional(v.string()), tradeId: v.optional(v.id("confluenceBookTrades")), tags: v.optional(v.array(v.string())) },
  handler: async (ctx, args) => await ctx.db.insert("confluenceBookJournal", { ...args, createdAt: Date.now() }),
});

export const beginScan = mutation({
  args: {},
  handler: async (ctx): Promise<any> => {
    const existing = await ctx.db.query("confluenceBookAccount").withIndex("by_name", (q) => q.eq("name", CONFLUENCE_BOOK_NAME)).first();
    const id = existing?._id ?? await ctx.db.insert("confluenceBookAccount", emptyAccount());
    const account = await ctx.db.get(id) as any;
    if (!account || !account.enabled || (account.scanLockUntil ?? 0) > Date.now()) return null;
    await ctx.db.patch(id, { scanLockUntil: Date.now() + SCAN_LEASE_MS });
    return account;
  },
});

export const finishScan = mutation({
  args: { processedBars: v.record(v.string(), v.number()), lastBarClose: v.optional(v.number()), result: v.string() },
  handler: async (ctx, args) => {
    const id = await ctx.runMutation(api.confluenceBook.ensureAccount, {});
    await ctx.db.patch(id, { processedBars: args.processedBars, lastScanBarClose: args.lastBarClose, lastScanAt: Date.now(), lastScanResult: args.result, scanLockUntil: 0 });
    return true;
  },
});

function tradeArgs(coin: string, signal: ConfluenceSignal, signalId: any, plan: PaperTradePlan, balance: number, advisor: ConfluenceAdvisorSnapshot, entryTime: number) {
  return {
    coin, direction: plan.direction, pattern: signal.pattern, anchorOpenTime: signal.anchorOpenTime, anchorCloseTime: signal.anchorCloseTime,
    signalId, entryTime, entryPrice: plan.entryPrice ?? 0, stopPrice: plan.stopPrice, targetPrice: plan.targetPrice, riskPrice: plan.riskPrice,
    riskUsd: balance * plan.riskFraction, riskFraction: plan.riskFraction, entryMode: plan.entryMode, htfBias: signal.htfBias,
    htfAlignment: signal.htfAlignment, nvctSignal: signal.nvctSignal ?? undefined, fwmsEvent: signal.fwmsEvent ?? undefined,
    weight: signal.weight, tension: signal.tension, notes: signal.notes, ...advisorFields(advisor),
  };
}

async function openPlannedTrade(ctx: any, coin: string, signal: ConfluenceSignal, signalId: any, plan: PaperTradePlan, k15: readonly Kline[], balance: number, advisor: ConfluenceAdvisorSnapshot) {
  const entryBar = k15[plan.entryIndex!];
  if (!entryBar) return { opened: false, id: null };
  const result = await ctx.runMutation(api.confluenceBook.insertTrade, tradeArgs(coin, signal, signalId, plan, balance, advisor, entryBar.openTime)) as { id: any; inserted: boolean };
  return { opened: result.inserted, id: result.id };
}

async function resolveOpenTrade(ctx: any, trade: any, k15: readonly Kline[]) {
  const entryIndex = k15.findIndex((k) => k.openTime >= trade.entryTime);
  if (entryIndex < 0) return false;
  const plan: PaperTradePlan = { direction: trade.direction, entryIndex, entryPrice: trade.entryPrice, stopPrice: trade.stopPrice, targetPrice: trade.targetPrice, riskPrice: trade.riskPrice, riskFraction: trade.riskFraction, entryMode: trade.entryMode };
  const outcome = simulateConfluenceTrade(plan, k15);
  if (!outcome || outcome.status !== "closed") return false;
  return await ctx.runMutation(api.confluenceBook.closeTrade, {
    id: trade._id, exitTime: outcome.exitTime!, exitPrice: outcome.exitPrice!,
    grossR: outcome.grossR!, feesR: outcome.feesR!, netR: outcome.netR!,
    pnlUsd: trade.riskUsd * outcome.netR!, reason: outcome.reason!,
  });
}

async function forEachBatch<T>(items: T[], worker: (item: T) => Promise<void>, size = 4) {
  for (let i = 0; i < items.length; i += size) await Promise.all(items.slice(i, i + size).map(worker));
}

export const confluenceTick = action({
  args: { cron: v.optional(v.boolean()) },
  handler: async (ctx) => {
    const account = await ctx.runMutation(api.confluenceBook.beginScan, {}) as any;
    if (!account) return { status: "disabled-or-busy", signals: 0, trades: 0, closed: 0 };
    const processed: Record<string, number> = { ...(account.processedBars ?? {}) };
    let signalCount = 0;
    let tradeCount = 0;
    let closedCount = 0;
    let latestClose = 0;
    try {
      const openTrades = await ctx.runQuery(api.confluenceBook.getTrades, { limit: 1000 }) as any[];
      const pending = await ctx.runQuery(api.confluenceBook.getPending, {}) as any[];
      const pairs: string[] = Array.isArray(account.pairs) && account.pairs.length ? account.pairs : LAYER1_PAIRS;
      await forEachBatch(pairs, async (coin) => {
        const [k15, h4] = await Promise.all([fetchKlines(coin, "15m", 800), fetchKlines(coin, "4h", 320)]);
        if (k15.length < 100 || h4.length < 30) return;
        latestClose = Math.max(latestClose, k15[k15.length - 1]!.closeTime);
        const nvct = computeNvctSeries(k15, NVCT_DEFAULTS);
        const fwms15 = computeFwmsSeries(k15, FWMS_DEFAULTS);
        const fwms4 = computeFwmsSeries(h4, FWMS_DEFAULTS);
        const signals = computeConfluenceSeries(k15, nvct, fwms15, fwms4).filter((s): s is ConfluenceSignal => s != null);
        const byAnchor = new Map(signals.map((s) => [s.anchorOpenTime, s]));
        const balance = ((await ctx.runQuery(api.confluenceBook.getAccount, {})) as any)?.balance ?? account.balance;
        const riskPct = Number(account.riskPct ?? 0.01);
        const openTradeIds = new Set(openTrades.filter((t) => t.coin === coin && t.status === "open").map((t) => String(t._id)));

        for (const row of openTrades.filter((t) => t.coin === coin && t.status === "open")) {
          const fresh = (await ctx.runQuery(api.confluenceBook.getTrades, { limit: 1000 }) as any[]).find((t) => t._id === row._id);
          if (fresh && await resolveOpenTrade(ctx, fresh, k15)) {
            openTradeIds.delete(String(row._id));
            closedCount++;
          }
        }
        for (const item of pending.filter((p) => p.coin === coin)) {
          const signal = byAnchor.get(item.anchorOpenTime);
          if (!signal) { if (item.expiresAt <= Date.now()) await ctx.runMutation(api.confluenceBook.deletePending, { id: item._id }); continue; }
          const advisor = confluenceAdvisorSnapshotAt(h4, signal.anchorCloseTime);
          const planned = planConfluenceTrade(signal, k15, fwms15, { riskPct });
          if (planned.status === "ready" && planned.plan) {
            const opened = await openPlannedTrade(ctx, coin, signal, item.signalId, planned.plan, k15, balance, advisor);
            if (opened.opened) { tradeCount++; openTradeIds.add(String(opened.id)); }
            await ctx.runMutation(api.confluenceBook.deletePending, { id: item._id });
          } else if (item.expiresAt <= Date.now()) await ctx.runMutation(api.confluenceBook.deletePending, { id: item._id });
        }
        const cursor = processed[coin];
        const startIndex = cursor == null ? k15.length - 1 : k15.findIndex((k) => k.closeTime > cursor);
        for (const signal of signals) {
          if (startIndex >= 0 && signal.anchorIndex < startIndex) continue;
          if (cursor != null && signal.anchorCloseTime <= cursor) continue;
          const advisor = confluenceAdvisorSnapshotAt(h4, signal.anchorCloseTime);
          const inserted = await ctx.runMutation(api.confluenceBook.insertSignal, {
            coin, anchorOpenTime: signal.anchorOpenTime, anchorCloseTime: signal.anchorCloseTime, pattern: signal.pattern, direction: signal.direction,
            conviction: signal.conviction, htfBias: signal.htfBias, htfAlignment: signal.htfAlignment, nvctSignal: signal.nvctSignal ?? undefined,
            fwmsEvent: signal.fwmsEvent ?? undefined, fwmsClassification: signal.fwmsClassification ?? undefined, weight: signal.weight,
            tension: signal.tension, notes: signal.notes, tradeEligible: signal.tradeEligible, ...advisorFields(advisor),
          }) as { id: any; inserted: boolean };
          if (!inserted.inserted) continue;
          signalCount++;
          if (signal.tradeEligible && signal.direction !== "none" && openTradeIds.size === 0) {
            const planned = planConfluenceTrade(signal, k15, fwms15, { riskPct });
            if (planned.status === "ready" && planned.plan) {
              const opened = await openPlannedTrade(ctx, coin, signal, inserted.id, planned.plan, k15, balance, advisor);
              if (opened.opened) { tradeCount++; openTradeIds.add(String(opened.id)); }
            } else if (planned.status === "pending") {
              await ctx.runMutation(api.confluenceBook.insertPending, { coin, anchorOpenTime: signal.anchorOpenTime, anchorCloseTime: signal.anchorCloseTime, signalId: inserted.id, direction: signal.direction, pattern: signal.pattern, expiresAt: signal.anchorCloseTime + 32 * 15 * 60 * 1000 });
            }
          }
        }
        processed[coin] = k15[k15.length - 1]!.closeTime;
      });
      await ctx.runMutation(api.confluenceBook.finishScan, { processedBars: processed, lastBarClose: latestClose || undefined, result: `${signalCount} signals, ${tradeCount} entries` });
      return { status: "ok", signals: signalCount, trades: tradeCount, closed: closedCount };
    } catch (error) {
      await ctx.runMutation(api.confluenceBook.finishScan, { processedBars: processed, lastBarClose: latestClose || undefined, result: `error: ${String(error).slice(0, 180)}` });
      throw error;
    }
  },
});
