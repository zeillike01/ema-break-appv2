/**
 * WOLFE TUNING LAYER — storage only. No entry or exit decision lives here.
 *
 * The detection journal is main's `wolfeSignals` (extended with tuning fields;
 * written by the tick via logWolfeSignal) and the run log is `wolfeTickRuns`.
 * This module owns what main's layer lacks: configVersions, per-trade tuning
 * records (`trades`, linked to the journal), precomputed `reports`, and the
 * `logErrors` self-monitoring log.
 *
 * Writes are INTERNAL mutations (tick/sync actions only — the browser cannot
 * write). Reads are signed-in, paginated queries. Mutations and queries never
 * call exchange APIs.
 */
import { v } from "convex/values";
import { internalMutation, internalQuery, query } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import { buildSeedRows } from "../lib/wolfe-seed";

const outcomeV = v.object({ mfeR: v.number(), maeR: v.number(), complete: v.boolean() });

// ── configVersions ─────────────────────────────────────────────────────────
export const createConfigVersion = internalMutation({
  args: {
    configHash: v.string(),
    codeVersion: v.string(),
    gitCommit: v.string(),
    swingLength: v.string(),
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

// ── journal patch (tuning-owned fields only; detection + 24h stay with main) ─
/** Writes the 48h outcome tombstone or value. Never touches detection/24h fields. */
export const patchOutcome48 = internalMutation({
  args: { signalId: v.id("wolfeSignals"), outcome48: outcomeV },
  handler: async (ctx, args) => {
    await ctx.db.patch(args.signalId, { outcome48: args.outcome48 });
  },
});

// ── trades ─────────────────────────────────────────────────────────────────
export const logTrade = internalMutation({
  args: {
    signalId: v.id("wolfeSignals"),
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

/** Journal rows with no 48h outcome yet (any age — caller bounds by bar retention). */
export const internalOutcomePending = internalQuery({
  args: { limit: v.number() },
  handler: async (ctx, args) => {
    const rows = await ctx.db
      .query("wolfeSignals")
      .withIndex("by_book", (q) => q.eq("book", "wolfe"))
      .collect();
    return rows.filter((r) => !r.outcome48).slice(0, args.limit);
  },
});

/**
 * Fetch journal rows by id, tolerating pre-merge links. Trades rows written
 * before the 2026-10-09 merge point at the retired `signals` table, whose ids
 * fail the v.id("wolfeSignals") validator — so ids arrive as strings and each
 * get is attempted individually. Unresolvable ids are skipped; callers treat a
 * missing signal as unknown-dims (close/report still book, never crash).
 */
export const internalSignalsByIds = internalQuery({
  args: { ids: v.array(v.string()) },
  handler: async (ctx, args) => {
    const out: Record<string, Doc<"wolfeSignals">> = {};
    for (const id of args.ids.slice(0, 500)) {
      try {
        const row = await ctx.db.get(id as Id<"wolfeSignals">);
        if (row) out[id] = row as Doc<"wolfeSignals">;
      } catch {
        /* wrong-table or orphaned-table id: skip, caller degrades */
      }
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

export const internalJournalPage = internalQuery({
  args: { configVersionId: v.id("configVersions"), paginationOpts: v.any() },
  handler: async (ctx, args) =>
    await ctx.db
      .query("wolfeSignals")
      .withIndex("by_config", (q) => q.eq("configVersionId", args.configVersionId))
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
    entered: v.optional(v.boolean()),
    direction: v.optional(v.string()), // "long" | "short" (journal stores LONG | SHORT)
    confirmation: v.optional(v.string()),
    paginationOpts: v.any(),
  },
  handler: async (ctx, args) => {
    await requireUser(ctx);
    let q = ctx.db
      .query("wolfeSignals")
      .withIndex("by_config", (x) => x.eq("configVersionId", args.configVersionId))
      .order("desc");
    if (args.entered !== undefined)
      q = q.filter((x) => x.eq(x.field("entered"), args.entered as boolean));
    if (args.direction)
      q = q.filter((x) =>
        x.eq(x.field("type"), (args.direction as string) === "long" ? "LONG" : "SHORT"),
      );
    if (args.confirmation)
      q = q.filter((x) => x.eq(x.field("confirmation"), args.confirmation as string));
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
 * Inserts deterministic fake configVersion + journal rows + closed trades so
 * the whole pipeline (report action, dashboard) can be exercised. Refuses to
 * run without the explicit confirm literal. Fake journal rows carry
 * codeVersion "fake-seed" so they are easy to delete; the linked trades have
 * no paperTradeId.
 *   npx convex run wolfeLog:seedFakeWolfe '{"confirm":"FAKE","count":120}'
 */
export const seedFakeWolfe = internalMutation({
  args: { confirm: v.literal("FAKE"), count: v.number() },
  handler: async (ctx, args) => {
    const rows = buildSeedRows(args.count);
    const versionId: Id<"configVersions"> = await ctx.db.insert("configVersions", {
      configHash: "fake-seed-" + args.count,
      codeVersion: "fake-seed",
      gitCommit: "fake",
      swingLength: "fake",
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
      const sigId = await ctx.db.insert("wolfeSignals", { ...r.journal, configVersionId: versionId });
      if (r.trade) {
        await ctx.db.insert("trades", { ...r.trade, signalId: sigId, configVersionId: versionId });
      }
    }
    return { signals: rows.length, trades: rows.filter((r) => r.trade).length };
  },
});

/**
 * Deletes ONLY fake-seed rows: journal rows with codeVersion "fake-seed", the
 * trades/reports/versions linked to the fake configVersion. Real journal rows
 * (different codeVersion) are untouched.
 *   npx convex run wolfeLog:deleteFakeSeed '{"confirm":"FAKE-DELETE"}'
 */
export const deleteFakeSeed = internalMutation({
  args: { confirm: v.literal("FAKE-DELETE") },
  handler: async (ctx) => {
    const versions = await ctx.db.query("configVersions").collect();
    const fake = new Set(
      versions.filter((r) => r.codeVersion === "fake-seed").map((r) => r._id),
    );
    let journal = 0, trades = 0, reports = 0, versionRows = 0;
    const all = await ctx.db
      .query("wolfeSignals")
      .withIndex("by_book", (q) => q.eq("book", "wolfe"))
      .collect();
    for (const j of all) {
      if ((j.codeVersion === "fake-seed" || (j.configVersionId && fake.has(j.configVersionId)))) {
        await ctx.db.delete(j._id);
        journal++;
      }
    }
    for (const t of await ctx.db.query("trades").collect()) {
      if (fake.has(t.configVersionId)) { await ctx.db.delete(t._id); trades++; }
    }
    for (const r of await ctx.db.query("reports").collect()) {
      if (r.configVersionId && fake.has(r.configVersionId)) { await ctx.db.delete(r._id); reports++; }
    }
    for (const ver of versions) {
      if (fake.has(ver._id)) { await ctx.db.delete(ver._id); versionRows++; }
    }
    return { journal, trades, reports, versions: versionRows };
  },
});
