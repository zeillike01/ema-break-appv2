/**
 * WOLFE LOGGING LAYER — storage only. No entry or exit decision lives here.
 *
 * Writes are INTERNAL mutations: only the Wolfe actions (wolfeTick, wolfeOutcomes)
 * can call them, so the browser cannot write. Reads are public Convex queries
 * that require a signed-in identity (ctx.auth) and are paginated — the dashboard
 * never collect()s an unbounded table.
 */
import { v } from "convex/values";
import { internalMutation, internalQuery, query } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import { buildSeedRows } from "../lib/wolfe-seed";

const point = v.object({ ts: v.number(), price: v.number() });
const outcomeV = v.object({ mfeR: v.number(), maeR: v.number(), complete: v.boolean() });

/** Shared feature validator — mirrors SignalFeatures in src/lib/wolfe-analytics.ts. */
export const signalFeatureArgs = {
  symbol: v.string(),
  direction: v.string(),
  configVersionId: v.id("configVersions"),
  ts: v.number(),
  p1: point, p2: point, p3: point, p4: point, p5: point,
  waveBars: v.array(v.number()),
  waveSlopesAtr: v.array(v.number()),
  symmetryRatio: v.optional(v.number()),
  channelWidthAtr: v.optional(v.number()),
  overshootAtr: v.optional(v.number()),
  sweetZone: v.boolean(),
  epaPrice: v.optional(v.number()),
  entryToEpaAtr: v.optional(v.number()),
  entryToEpaR: v.optional(v.number()),
  projectedEtaBars: v.optional(v.number()),
  confirmation: v.string(),
  barsP5ToEntry: v.number(),
  trend4h: v.optional(v.string()),
  withTrend: v.optional(v.string()),
  atr14: v.number(),
  atrPercentile: v.optional(v.number()),
  volVsAvg20: v.optional(v.number()),
  session: v.string(),
  dayOfWeek: v.number(),
  distanceToKeyLevelAtr: v.optional(v.number()),
  entryPrice: v.number(),
  atrPctAtEntry: v.number(),
};

// ── configVersions ─────────────────────────────────────────────────────────
export const createConfigVersion = internalMutation({
  args: {
    configHash: v.string(),
    codeVersion: v.string(),
    gitCommit: v.string(),
    swingLength: v.number(),
    symmetryRule: v.string(),
    stopRule: v.string(),
    targetRule: v.string(),
    exitRule: v.string(),
    riskPerTrade: v.number(),
    confirmationRule: v.string(),
    backtestExpectancyR: v.number(),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("configVersions")
      .withIndex("by_hash", (q) => q.eq("configHash", args.configHash))
      .first();
    if (existing) return existing._id;
    return await ctx.db.insert("configVersions", { ...args, startedAt: Date.now() });
  },
});

// ── signals ────────────────────────────────────────────────────────────────
/** Journals one detected pattern. Idempotent per (symbol, bar, direction). */
export const logSignal = internalMutation({
  args: signalFeatureArgs,
  handler: async (ctx, args) => {
    const dup = await ctx.db
      .query("signals")
      .withIndex("by_symbol_ts", (q) => q.eq("symbol", args.symbol).eq("ts", args.ts))
      .collect();
    const found = dup.find((s) => s.direction === args.direction);
    if (found) return found._id;
    return await ctx.db.insert("signals", {
      ...args,
      taken: false,
      loggedAt: Date.now(),
      outcomePending: true,
    });
  },
});

export const markSignalTaken = internalMutation({
  args: { signalId: v.id("signals"), paperTradeId: v.id("paperTrades") },
  handler: async (ctx, args) => {
    await ctx.db.patch(args.signalId, { taken: true, paperTradeId: args.paperTradeId, skipReason: undefined });
  },
});

export const markSignalSkipped = internalMutation({
  args: { signalId: v.id("signals"), skipReason: v.string() },
  handler: async (ctx, args) => {
    const row = await ctx.db.get(args.signalId);
    if (!row || row.taken) return;
    await ctx.db.patch(args.signalId, { taken: false, skipReason: args.skipReason });
  },
});

/** Writes the 24h/48h outcome. Clears the pending flag once 48h is final (or it can never be computed). */
export const patchOutcomes = internalMutation({
  args: {
    signalId: v.id("signals"),
    outcome24: v.optional(outcomeV),
    outcome48: v.optional(outcomeV),
    pending: v.boolean(),
  },
  handler: async (ctx, args) => {
    const patch: Record<string, unknown> = { outcomePending: args.pending };
    if (args.outcome24) patch.outcome24 = args.outcome24;
    if (args.outcome48) patch.outcome48 = args.outcome48;
    await ctx.db.patch(args.signalId, patch);
  },
});

// ── trades ─────────────────────────────────────────────────────────────────
export const logTrade = internalMutation({
  args: {
    signalId: v.id("signals"),
    paperTradeId: v.id("paperTrades"),
    configVersionId: v.id("configVersions"),
    symbol: v.string(),
    direction: v.string(),
    intendedEntry: v.number(),
    actualEntry: v.number(),
    slippageBps: v.number(),
    sizeCoin: v.number(),
    sizeUsd: v.number(),
    initialRiskUsd: v.number(),
    entryTs: v.number(),
    decisionLatencyMs: v.number(),
    apiErrors: v.number(),
    missedCandles: v.number(),
  },
  handler: async (ctx, args) => {
    const dup = await ctx.db
      .query("trades")
      .withIndex("by_paper", (q) => q.eq("paperTradeId", args.paperTradeId))
      .first();
    if (dup) return dup._id;
    return await ctx.db.insert("trades", {
      ...args,
      isClosed: false,
      rejectedOrders: 0, // paper book: no exchange orders exist to reject
      partialFills: 0,
    });
  },
});

export const closeTrade = internalMutation({
  args: {
    paperTradeId: v.id("paperTrades"),
    exitTs: v.number(),
    exitPrice: v.number(),
    exitReason: v.string(),
    rMultiple: v.number(),
    mfeR: v.number(),
    maeR: v.number(),
    barsHeld: v.number(),
    pctToEpa: v.optional(v.number()),
    targetBeforeEta: v.optional(v.boolean()),
    feesUsd: v.number(),
    fundingUsd: v.number(),
  },
  handler: async (ctx, args) => {
    const row = await ctx.db
      .query("trades")
      .withIndex("by_paper", (q) => q.eq("paperTradeId", args.paperTradeId))
      .first();
    if (!row || row.isClosed) return null;
    await ctx.db.patch(row._id, {
      isClosed: true,
      exitTs: args.exitTs,
      exitPrice: args.exitPrice,
      exitReason: args.exitReason,
      rMultiple: args.rMultiple,
      mfeR: args.mfeR,
      maeR: args.maeR,
      barsHeld: args.barsHeld,
      pctToEpa: args.pctToEpa,
      targetBeforeEta: args.targetBeforeEta,
      feesUsd: args.feesUsd,
      fundingUsd: args.fundingUsd,
    });
    return row._id;
  },
});

// ── logErrors ──────────────────────────────────────────────────────────────
export const logError = internalMutation({
  args: { where: v.string(), message: v.string(), payload: v.optional(v.string()) },
  handler: async (ctx, args) => {
    await ctx.db.insert("logErrors", { ts: Date.now(), ...args });
  },
});

// ── reports ────────────────────────────────────────────────────────────────
/** Stores a report and keeps the newest 30 per configVersion. */
export const putReport = internalMutation({
  args: { configVersionId: v.id("configVersions"), tradeCount: v.number(), payload: v.string() },
  handler: async (ctx, args) => {
    await ctx.db.insert("reports", { ...args, generatedAt: Date.now() });
    const old = await ctx.db
      .query("reports")
      .withIndex("by_version_generated", (q) => q.eq("configVersionId", args.configVersionId))
      .order("desc")
      .collect();
    for (const r of old.slice(30)) await ctx.db.delete(r._id);
  },
});

// ── internal reads (used by the Wolfe actions) ─────────────────────────────
export const internalConfigVersions = internalQuery({
  args: {},
  handler: async (ctx) => await ctx.db.query("configVersions").collect(),
});

export const internalPendingOutcomes = internalQuery({
  args: { cutoffTs: v.number(), limit: v.number() },
  handler: async (ctx, args) =>
    await ctx.db
      .query("signals")
      .withIndex("by_pending_ts", (q) => q.eq("outcomePending", true).lt("ts", args.cutoffTs))
      .take(args.limit),
});

export const internalSignalsByIds = internalQuery({
  args: { ids: v.array(v.id("signals")) },
  handler: async (ctx, args) => {
    const out: Record<string, Doc<"signals">> = {};
    for (const id of args.ids.slice(0, 500)) {
      const row = await ctx.db.get(id);
      if (row) out[id] = row;
    }
    return out;
  },
});

export const internalOpenTradeRows = internalQuery({
  args: { limit: v.number() },
  handler: async (ctx, args) =>
    await ctx.db
      .query("trades")
      .withIndex("by_open", (q) => q.eq("isClosed", false))
      .take(args.limit),
});

export const internalPaperTrade = internalQuery({
  args: { id: v.id("paperTrades") },
  handler: async (ctx, args) => await ctx.db.get(args.id),
});

export const internalTradesPage = internalQuery({
  args: { configVersionId: v.id("configVersions"), paginationOpts: v.any() },
  handler: async (ctx, args) =>
    await ctx.db
      .query("trades")
      .withIndex("by_config_entry", (q) => q.eq("configVersionId", args.configVersionId))
      .order("asc")
      .paginate(args.paginationOpts),
});

export const internalSignalsPage = internalQuery({
  args: { configVersionId: v.id("configVersions"), paginationOpts: v.any() },
  handler: async (ctx, args) =>
    await ctx.db
      .query("signals")
      .withIndex("by_config_ts", (q) => q.eq("configVersionId", args.configVersionId))
      .order("asc")
      .paginate(args.paginationOpts),
});

// ── public, signed-in reads (dashboard) ────────────────────────────────────
async function requireUser(ctx: { auth: { getUserIdentity: () => Promise<unknown> } }) {
  const identity = await ctx.auth.getUserIdentity();
  if (!identity) throw new Error("unauthenticated");
}

export const listConfigVersions = query({
  args: {},
  handler: async (ctx) => {
    await requireUser(ctx);
    const rows = await ctx.db.query("configVersions").collect();
    return rows.sort((a, b) => b.startedAt - a.startedAt);
  },
});

export const listSignals = query({
  args: {
    configVersionId: v.id("configVersions"),
    taken: v.optional(v.boolean()),
    direction: v.optional(v.string()),
    confirmation: v.optional(v.string()),
    paginationOpts: v.any(),
  },
  handler: async (ctx, args) => {
    await requireUser(ctx);
    let q = ctx.db
      .query("signals")
      .withIndex("by_config_ts", (x) => x.eq("configVersionId", args.configVersionId))
      .order("desc");
    if (args.taken !== undefined) q = q.filter((x) => x.eq(x.field("taken"), args.taken as boolean));
    if (args.direction) q = q.filter((x) => x.eq(x.field("direction"), args.direction as string));
    if (args.confirmation) q = q.filter((x) => x.eq(x.field("confirmation"), args.confirmation as string));
    return await q.paginate(args.paginationOpts);
  },
});

export const listTrades = query({
  args: { configVersionId: v.id("configVersions"), paginationOpts: v.any() },
  handler: async (ctx, args) => {
    await requireUser(ctx);
    return await ctx.db
      .query("trades")
      .withIndex("by_config_entry", (q) => q.eq("configVersionId", args.configVersionId))
      .order("desc")
      .paginate(args.paginationOpts);
  },
});

export const latestReport = query({
  args: { configVersionId: v.id("configVersions") },
  handler: async (ctx, args) => {
    await requireUser(ctx);
    return await ctx.db
      .query("reports")
      .withIndex("by_version_generated", (q) => q.eq("configVersionId", args.configVersionId))
      .order("desc")
      .first();
  },
});

// ── SEED (fake data) ───────────────────────────────────────────────────────
/**
 * Inserts deterministic fake configVersion + signals + closed trades so the
 * whole pipeline (report action, dashboard) can be exercised. Refuses to run
 * without the explicit confirm literal. Fake rows have no paperTradeId and
 * carry codeVersion "fake-seed" so they are easy to delete.
 *   npx convex run wolfeLog:seedFakeWolfe '{"confirm":"FAKE","count":120}'
 */
/**
 * Deletes ONLY fake-seed rows (codeVersion "fake-seed"): trades, then signals,
 * then reports, then the version rows. Real journal rows have a different
 * codeVersion and are untouched. One-off cleanup, guarded by confirm literal.
 *   npx convex run wolfeLog:deleteFakeSeed '{"confirm":"FAKE-DELETE"}'
 */
export const deleteFakeSeed = internalMutation({
  args: { confirm: v.literal("FAKE-DELETE") },
  handler: async (ctx) => {
    const versions = await ctx.db.query("configVersions").collect();
    const fake = new Set(
      versions.filter((r) => r.codeVersion === "fake-seed").map((r) => r._id),
    );
    let trades = 0, signals = 0, reports = 0, versionRows = 0;
    for (const t of await ctx.db.query("trades").collect()) {
      if (fake.has(t.configVersionId)) { await ctx.db.delete(t._id); trades++; }
    }
    for (const s of await ctx.db.query("signals").collect()) {
      if (fake.has(s.configVersionId)) { await ctx.db.delete(s._id); signals++; }
    }
    for (const r of await ctx.db.query("reports").collect()) {
      if (r.configVersionId && fake.has(r.configVersionId)) { await ctx.db.delete(r._id); reports++; }
    }
    for (const v of versions) {
      if (fake.has(v._id)) { await ctx.db.delete(v._id); versionRows++; }
    }
    return { trades, signals, reports, versions: versionRows };
  },
});

export const seedFakeWolfe = internalMutation({
  args: { confirm: v.literal("FAKE"), count: v.number() },
  handler: async (ctx, args) => {
    const rows = buildSeedRows(args.count);
    const versionId: Id<"configVersions"> = await ctx.db.insert("configVersions", {
      configHash: "fake-seed-" + args.count,
      codeVersion: "fake-seed",
      gitCommit: "fake",
      swingLength: 5,
      symmetryRule: "fake",
      stopRule: "fake",
      targetRule: "fake",
      exitRule: "fake",
      riskPerTrade: 0.01,
      confirmationRule: "fake",
      backtestExpectancyR: 0.15,
      startedAt: Date.now(),
    });
    for (const r of rows) {
      const sigId = await ctx.db.insert("signals", { ...r.signal, configVersionId: versionId });
      if (r.trade) {
        await ctx.db.insert("trades", { ...r.trade, signalId: sigId, configVersionId: versionId });
      }
    }
    return { signals: rows.length, trades: rows.filter((r) => r.trade).length };
  },
});

