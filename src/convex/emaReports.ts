/**
 * EMA REPORTS — Stage 4 producers (2026-10-10).
 *
 *   emaReports.buildDailyReport   daily 04:10 UTC — reads the decision record
 *     (`candidateLog`), the counterfactual outcomes (`candidateOutcomes`) and
 *     the parity rows, runs the PURE builder in `src/lib/ema-reports.ts`, and
 *     stores the result on `reports`. The dashboard only ever reads that row,
 *     so a report is computed once and never recomputed per page view.
 *
 *   configHistory / systemEvents / experiments — the three records the tuning
 *     workflow needs and the engine never kept: what changed (and who), what
 *     happened to the system, and every hypothesis that was tested — including
 *     the ones that FAILED, which is the whole point of the table.
 *
 * EXTENDED, NOT DUPLICATED: EMA config history lives in its OWN table
 * (`emaConfigHistory`) because the shape genuinely differs, and reports go
 * to the SHARED `reports` table via the `kind`/`dayKey` columns.
 *
 * NOTHING HERE CAN CHANGE A TRADE. Every writer is analytics-only; the only
 * hooks in the trading path (config change, breaker trip, stale metrics, lease
 * collision) schedule their event through `recordSystemEvent`, which never
 * throws into its caller.
 */
import { internalAction, internalMutation, internalQuery, query, type MutationCtx } from "./_generated/server";
import type { ActionCtx } from "./_generated/server";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import { SEP11_25_SNAPSHOT } from "../lib/tracked-pairs";
import { dayKeyOf, windowDayKeys } from "../lib/ema-days";
import { CANDIDATE_LOG_RETENTION_DAYS } from "./candidateLog";
import {
  buildEmaReport,
  configDelta,
  nextConfigVersion,
  type EmaDecision,
  type EmaOutcome,
} from "../lib/ema-reports";

const DAY_MS = 24 * 60 * 60_000;
/** Window the daily report analyses (long enough for the 20-day floors). */
export const REPORT_WINDOW_DAYS = 45;
/**
 * Pages per reader per report run. 45 days × 2 books × 96 ticks/day ≈ 8,640
 * candidate-log docs, so 60 × 200 = 12,000 leaves headroom; hitting the cap is
 * disclosed in the payload rather than silently shaping the result.
 */
/** Pages read per uncovered day, per reader (a day is ~192 log docs). */
const MAX_PAGES_PER_DAY = 8;
/**
 * Query budget for the live fallback. Steady state uses ZERO of it (the
 * rollups cover the window); during the initial catch-up it bounds the run so
 * a 45-day fallback cannot become the very rescan this layer exists to avoid.
 */
const MAX_FALLBACK_QUERIES = 150;

async function requireUser(ctx: { auth: { getUserIdentity: () => Promise<unknown> } }) {
  const identity = await ctx.auth.getUserIdentity();
  if (!identity) throw new Error("Authentication required");
  return identity as { email?: string; subject?: string };
}

// ── shape mapping (ONE source of truth for both readers) ────────────────────
//
// The paged live reader and the daily rollup writer must produce IDENTICAL rows
// or the rollup silently changes the report the day it starts covering. Both
// call these.

/** One candidate-log doc → every candidate in it that has a direction. */
export function decisionRowsFromDoc(doc: {
  tickTs: number;
  book: string;
  ctx?: unknown;
  rows?: unknown;
}): EmaDecision[] {
  const ctxAny: any = doc.ctx ?? {};
  const rows = (doc.rows ?? {}) as Record<string, any>;
  const out: EmaDecision[] = [];
  for (const [pair, r] of Object.entries(rows)) {
    const side = r?.sd;
    if (side !== "LONG" && side !== "SHORT") continue;
    const components: Record<string, number | null> = {};
    for (const c of (r?.c ?? []) as any[]) {
      if (c?.k) components[String(c.k)] = typeof c.v === "number" ? c.v : null;
    }
    const gates: Record<string, { state: string; value?: number | string | null }> = {};
    for (const [gate, g] of Object.entries((r?.g ?? {}) as Record<string, any>)) {
      gates[gate] = { state: String(g?.s ?? "NF"), value: (g?.v ?? null) as any };
    }
    out.push({
      tickTs: doc.tickTs,
      book: doc.book,
      pair,
      side: side as "LONG" | "SHORT",
      score: side === "LONG" ? Number(r?.ls ?? 0) : Number(r?.ss ?? 0),
      components,
      blockers: Array.isArray(r?.ab) ? (r.ab as string[]) : [],
      firstBlocker: (r?.fb ?? null) as string | null,
      stateSkips: ((r?.st ?? []) as any[]).map((s) => String(s?.kind ?? s?.k ?? "unknown")),
      gates,
      regime: (ctxAny.btcR ?? null) as string | null,
      taken: r?.tk === true,
    });
  }
  return out;
}

/** One candidateOutcomes doc → the report builder's compact outcome row. */
export function outcomeRowFromDoc(o: any): EmaOutcome {
  return {
    tickTs: o.tickTs,
    book: o.book,
    pair: o.pair,
    variant: o.variant,
    r: o.r,
    taken: o.taken,
    exitReason: o.exitReason,
    mfeR: o.mfeR,
    maeR: o.maeR,
    entryTime: o.entryTime,
    barsHeld: o.barsHeld,
  };
}

// ── reads ───────────────────────────────────────────────────────────────────

/**
 * Decision record → the report builder's input, ONE RESUMEABLE PAGE at a time.
 *
 * This used to `take(600)` in ascending order over the whole 45-day window,
 * which silently returned only the OLDEST ~3 days of a 45-day report — every
 * floor, quintile and Holm test was computed on a stale slice while the report
 * claimed the full window. `nextCursor` lets the action walk the window to the
 * end (or to an explicit doc cap it then DISCLOSES), so coverage can never be
 * silent again.
 */
export const collectDecisions = internalQuery({
  args: {
    fromTs: v.number(),
    toTs: v.number(),
    cursor: v.optional(v.number()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<{ decisions: EmaDecision[]; nextCursor: number | null; docsRead: number }> => {
    const limit = Math.min(Math.max(args.limit ?? 200, 1), 500);
    const docs = await ctx.db
      .query("candidateLog")
      .withIndex("by_tick_book", (q) => q.gte("tickTs", args.cursor ?? args.fromTs).lt("tickTs", args.toTs))
      .take(limit);
    const out: EmaDecision[] = [];
    for (const doc of docs) out.push(...decisionRowsFromDoc(doc));
    // `nextCursor` is inclusive of the last tick read: a page can end mid-tick
    // (two books share a tickTs), and the caller de-duplicates decisions on
    // (book, pair, tickTs), so re-reading the boundary tick is safe and cannot
    // drop a book's row.
    const last = docs[docs.length - 1];
    return {
      decisions: out,
      nextCursor: docs.length === limit && last ? last.tickTs : null,
      docsRead: docs.length,
    };
  },
});

/** Counterfactual outcomes → the report builder's input (same paging contract). */
export const collectOutcomes = internalQuery({
  args: {
    fromTs: v.number(),
    toTs: v.number(),
    cursor: v.optional(v.number()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<{ outcomes: EmaOutcome[]; nextCursor: number | null; docsRead: number }> => {
    const limit = Math.min(Math.max(args.limit ?? 500, 1), 1000);
    const rows = await ctx.db
      .query("candidateOutcomes")
      .withIndex("by_key", (q) => q.gte("tickTs", args.cursor ?? args.fromTs).lt("tickTs", args.toTs))
      .take(limit);
    const last = rows[rows.length - 1];
    const nextCursor = rows.length === limit && last ? last.tickTs : null;
    return { outcomes: rows.map(outcomeRowFromDoc), nextCursor, docsRead: rows.length };
  },
});

/** Parity rows over a window (rule 11's input). */
export const collectParity = internalQuery({
  args: { sinceTs: v.number(), limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const rows = await ctx.db
      .query("replayParity")
      .withIndex("by_checked", (q) => q.gte("checkedAt", args.sinceTs))
      .take(Math.min(Math.max(args.limit ?? 500, 1), 2000));
    // `evaluated` travels with the row: a replay whose bars ran out is evidence
    // of nothing, and rule 11 must not read it as a disagreement.
    return rows.map((r) => ({
      mismatch: r.mismatch,
      samplingErrorR: r.samplingErrorR,
      evaluated: r.complete5 !== false,
    }));
  },
});

/** Config versions and which keys moved (rule 3's input). */
export const configChangeRows = internalQuery({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const limit = Math.min(Math.max(args.limit ?? 200, 1), 500);
    const rows = await ctx.db.query("emaConfigHistory").order("desc").take(limit);
    return rows.map((r) => ({ configVersion: r.configVersion, changedKeys: r.changedKeys }));
  },
});

/** Per-book minScore / target R, straight from the config rows. */
export const reportConfig = internalQuery({
  args: {},
  handler: async (ctx) => {
    const rows = await ctx.db.query("strategyConfig").take(10);
    const minScoreByBook: Record<string, number> = {};
    const targetRByBook: Record<string, number> = {};
    for (const r of rows as any[]) {
      const book = r.name === "live" ? "live" : r.name === "ema-momentum" ? "layer2" : String(r.name);
      minScoreByBook[book] = Number(r.minScore ?? 0);
      const stop = Number(r.stopLossPct ?? 0);
      targetRByBook[book] = stop > 0 ? Number(r.takeProfitPct ?? 2) / stop : 2;
    }
    // Books sharing the paper config (the aplus overlay) read the same floors.
    for (const alias of ["aplus"]) if (minScoreByBook.layer2 != null) minScoreByBook[alias] = minScoreByBook.layer2!;
    return { minScoreByBook, targetRByBook };
  },
});

/** Deterministic FNV-1a hash of a JSON object with sorted keys. */
function configHash(obj: Record<string, unknown>): string {
  const canon = JSON.stringify(obj, Object.keys(obj).sort());
  let h = 0x811c9dc5;
  for (let k = 0; k < canon.length; k++) {
    h ^= canon.charCodeAt(k);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

// ── writes ──────────────────────────────────────────────────────────────────

/** Store one report on the shared `reports` table (upsert on kind+dayKey). */
export const storeReport = internalMutation({
  args: {
    kind: v.string(),
    dayKey: v.string(),
    book: v.optional(v.string()),
    payload: v.string(),
    tradeCount: v.number(),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("reports")
      .withIndex("by_kind_day", (q) => q.eq("kind", args.kind).eq("dayKey", args.dayKey))
      .first();
    const doc = {
      kind: args.kind,
      dayKey: args.dayKey,
      book: args.book,
      payload: args.payload,
      tradeCount: args.tradeCount,
      generatedAt: Date.now(),
    };
    if (existing) {
      await ctx.db.replace(existing._id, doc);
      return { replaced: true };
    }
    await ctx.db.insert("reports", doc);
    return { replaced: false };
  },
});

/**
 * Append a system event. Callers reach this through `recordSystemEvent` and
 * never await a failure into their own path.
 */
export const logSystemEvent = internalMutation({
  args: {
    kind: v.string(), // breaker-trip | breaker-reset | live-loss-pause | stale-metrics | lease-collision | mexc-error-burst | cron-duration | fail-open | fail-closed
    severity: v.string(), // info | warn | error
    book: v.optional(v.string()),
    gate: v.optional(v.string()),
    detail: v.string(),
    value: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const id = await ctx.db.insert("systemEvents", {
      ts: Date.now(),
      kind: args.kind,
      severity: args.severity,
      book: args.book,
      gate: args.gate,
      detail: args.detail,
      value: args.value,
    });
    return { id };
  },
});

/**
 * Record a config change as a new version: full hash, git commit, actor, and
 * the keys that actually moved (rule 3 needs that list to spot a version that
 * changed more than one thing).
 */
export const recordConfigChange = internalMutation({
  args: {
    book: v.string(),
    config: v.any(),
    actor: v.optional(v.string()),
    gitCommit: v.optional(v.string()),
    notes: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const cfg = (args.config ?? {}) as Record<string, unknown>;
    const hash = configHash(cfg);
    const prev = await ctx.db
      .query("emaConfigHistory")
      .withIndex("by_book_version", (q) => q.eq("book", args.book))
      .order("desc")
      .first();
    if (prev && prev.configHash === hash) return { ok: true, unchanged: true, version: prev.configVersion };
    const changedKeys = configDelta((prev?.config ?? null) as Record<string, unknown> | null, cfg);
    const version = nextConfigVersion(prev?.configVersion);
    await ctx.db.insert("emaConfigHistory", {
      book: args.book,
      configVersion: version,
      configHash: hash,
      gitCommit: args.gitCommit ?? process.env.WOLFE_GIT_COMMIT ?? "uncommitted",
      actor: args.actor ?? "unknown",
      changedAt: Date.now(),
      changedKeys,
      config: cfg,
      notes: args.notes,
    });
    await ctx.db.insert("systemEvents", {
      ts: Date.now(),
      kind: "config-change",
      severity: "info",
      book: args.book,
      detail:
        changedKeys.length === 1
          ? `configVersion ${version}: ${changedKeys[0]} changed`
          : `configVersion ${version}: ${changedKeys.length} parameters changed (${changedKeys.join(", ")})`,
      value: version,
    });
    return { ok: true, version, hash, changedKeys };
  },
});

/** Record one hypothesis test — INCLUDING the tests that failed. */
export const recordExperiment = internalMutation({
  args: {
    key: v.string(),
    hypothesis: v.string(),
    kind: v.string(), // gate | parameter | exit-variant
    universe: v.string(),
    windowFrom: v.number(),
    windowTo: v.number(),
    metric: v.string(),
    nTrades: v.number(),
    distinctDays: v.number(),
    dR: v.number(),
    t: v.optional(v.number()),
    pRaw: v.optional(v.number()),
    pHolm: v.optional(v.number()),
    decision: v.string(), // adopt | reject | pending | insufficient-data
    notes: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const id = await ctx.db.insert("experiments", { ...args, decidedAt: Date.now() });
    return { id };
  },
});

// ── the daily producer ──────────────────────────────────────────────────────

/**
 * The daily producer.
 *
 * READS ROLLUPS FIRST (2026-10-10 audit): the incremental `emaRollups` layer
 * covers each day to a compact payload, so the steady-state cost is one small
 * coverage read plus ~2,200 compact docs instead of a ~300-400 MB rescan of 45
 * days of fat candidate-log documents. Days not yet rolled up fall back to the
 * live paged readers, bounded by a query budget, and the split is DISCLOSED in
 * the payload — a partially covered window can never look like a full one.
 */
export const buildDailyReport = internalAction({
  args: { days: v.optional(v.number()), generatedAt: v.optional(v.number()) },
  handler: async (
    ctx,
    args,
  ): Promise<{
    ok: boolean;
    dayKey: string;
    units: number;
    gates: number;
    warnings: number;
    fromRollup: number;
    fromLive: number;
  }> => {
    const generatedAt = args.generatedAt ?? Date.now();
    const days = args.days ?? REPORT_WINDOW_DAYS;
    const windowFrom = generatedAt - days * DAY_MS;
    const windowDays = windowDayKeys(generatedAt, days);
    const firstDay = windowDays[0]!;
    const lastDay = windowDays[windowDays.length - 1]!;

    const decisions: EmaDecision[] = [];
    const outcomes: EmaOutcome[] = [];
    const seenDecisions = new Set<string>();
    const seenOutcomes = new Set<string>();
    let docsRead = 0;
    let fromRollup = 0;
    let fromLive = 0;
    let queries = 0;
    const uncoveredDays: string[] = [];
    // Days the live fallback read that produced NO decision rows at all. A day
    // like that is analysed as absent, not as zero-activity — and it is the
    // expected shape during catch-up, because `candidateLog` retains 30 days
    // (CANDIDATE_LOG_RETENTION_DAYS) while this window is 45, so the oldest 15
    // days of the window simply do not exist yet. Counting them as "read live"
    // made a 30-day analysis look like a 45-day one.
    const emptyDays: string[] = [];

    const addDecisions = (rows: EmaDecision[]) => {
      for (const d of rows) {
        const k = `${d.book}|${d.pair}|${d.tickTs}`;
        if (seenDecisions.has(k)) continue;
        seenDecisions.add(k);
        decisions.push(d);
      }
    };
    const addOutcomes = (rows: EmaOutcome[]) => {
      for (const o of rows) {
        const k = `${o.book}|${o.pair}|${o.tickTs}|${o.variant}`;
        if (seenOutcomes.has(k)) continue;
        seenOutcomes.add(k);
        outcomes.push(o);
      }
    };

    // ── 1. the incremental layer ───────────────────────────────────────────
    const roll = (await ctx.runQuery(internal.emaRollups.collectRollupRows, {
      fromDay: firstDay,
      toDay: lastDay,
    })) as { decisions: EmaDecision[]; outcomes: EmaOutcome[]; coveredDays: string[] };
    queries++;
    addDecisions(roll.decisions);
    addOutcomes(roll.outcomes);
    fromRollup = new Set(roll.coveredDays).size;

    // ── 2. the fallback for days the rollups do not cover yet ──────────────
    const covered = new Set(roll.coveredDays);
    const missingDays = windowDays.filter((d) => !covered.has(d));
    for (const day of missingDays) {
      if (queries >= MAX_FALLBACK_QUERIES) {
        uncoveredDays.push(day);
        continue;
      }
      const dayStart = Date.parse(`${day}T00:00:00.000Z`);
      const dayEnd = dayStart + DAY_MS;
      // Count what the LIVE READ returned, not the size delta of the shared
      // arrays: a day that is rolled up but not marked covered (truncated, or a
      // run that died before markCovered) already contributed its rows, so its
      // live rows are all de-duplicated and a size delta would read as "empty".
      let liveDocs = 0;
      let cursor: number | null = null;
      for (let page = 0; page < MAX_PAGES_PER_DAY; page++) {
        if (cursor == null && page > 0) break;
        const nextCursor: number | null = cursor;
        const dec = (await ctx.runQuery(internal.emaReports.collectDecisions, {
          fromTs: dayStart,
          toTs: dayEnd,
          ...(nextCursor != null ? { cursor: nextCursor } : {}),
        })) as { decisions: EmaDecision[]; nextCursor: number | null; docsRead: number };
        queries++;
        addDecisions(dec.decisions);
        docsRead += dec.docsRead;
        liveDocs += dec.docsRead;
        cursor = dec.nextCursor;
        if (cursor == null) break;
      }
      let ocursor: number | null = null;
      for (let page = 0; page < MAX_PAGES_PER_DAY; page++) {
        if (ocursor == null && page > 0) break;
        const nextCursor: number | null = ocursor;
        const out = (await ctx.runQuery(internal.emaReports.collectOutcomes, {
          fromTs: dayStart,
          toTs: dayEnd,
          limit: 1000,
          ...(nextCursor != null ? { cursor: nextCursor } : {}),
        })) as { outcomes: EmaOutcome[]; nextCursor: number | null; docsRead: number };
        queries++;
        addOutcomes(out.outcomes);
        docsRead += out.docsRead;
        liveDocs += out.docsRead;
        ocursor = out.nextCursor;
        if (ocursor == null) break;
      }
      fromLive++;
      if (liveDocs === 0) emptyDays.push(day);
    }

    const [parityRows, cfg, changeRows] = await Promise.all([
      ctx.runQuery(internal.emaReports.collectParity, { sinceTs: generatedAt - 30 * DAY_MS }),
      ctx.runQuery(internal.emaReports.reportConfig, {}),
      ctx.runQuery(internal.emaReports.configChangeRows, {}),
    ]);

    const report = buildEmaReport({
      decisions,
      outcomes,
      parityRows,
      minScoreByBook: cfg.minScoreByBook,
      targetRByBook: cfg.targetRByBook,
      components: [
        "ema", "gap", "book", "flow", "funding", "spread", "atrSpike", "vol",
        "streak", "stretch", "rsiWick", "rsiBand", "volFloor", "pa", "sr",
      ],
      generatedAt,
      windowFrom,
      windowTo: generatedAt,
      // Rule 5's same-sign test needs the reference universe.
      universe: SEP11_25_SNAPSHOT,
      // Rule 3: one change per version.
      configChangeRows: changeRows,
    });

    // Coverage is part of the payload: a reader must be able to tell a
    // rollup-backed 45-day result from a partially-covered one. (Rule 13 wants
    // the sample size stated.)
    const coverage = {
      windowFrom,
      windowTo: generatedAt,
      requestedDays: days,
      daysFromRollup: fromRollup,
      daysReadLive: fromLive,
      daysUncovered: uncoveredDays,
      daysEmpty: emptyDays.slice(0, 15),
      emptyDayCount: emptyDays.length,
      candidateDocsRead: docsRead,
    };
    if (emptyDays.length) {
      report.warnings.unshift(
        `COVERAGE GAP: ${emptyDays.length} of ${days} days in the window produced NO decision rows (oldest ${emptyDays[0]}) — they are analysed as absent, not as quiet. candidateLog retains ${CANDIDATE_LOG_RETENTION_DAYS} days while the window is ${days}, so the tail of the window only becomes available as emaRollups covers it.`,
      );
    }
    if (uncoveredDays.length) {
      report.warnings.unshift(
        `COVERAGE INCOMPLETE: ${uncoveredDays.length} of ${days} days are not rolled up yet and were not read (budget ${MAX_FALLBACK_QUERIES} queries) — raise the budget or wait for emaRollups.rollupDaily to catch up`,
      );
    }
    (report as unknown as { coverage: unknown }).coverage = coverage;

    await ctx.runMutation(internal.emaReports.storeReport, {
      kind: "ema-daily",
      dayKey: report.dayKey,
      payload: JSON.stringify(report),
      tradeCount: outcomes.filter((o) => o.taken).length,
    });

    return {
      ok: true,
      dayKey: report.dayKey,
      units: report.units.reduce((s, u) => s + u.n, 0),
      gates: report.gates.length,
      warnings: report.warnings.length,
      fromRollup,
      fromLive,
    };
  },
});

// ── dashboard reads (auth-protected) ────────────────────────────────────────

/** Newest EMA report, parsed for the dashboard. */
export const latestReport = query({
  args: {},
  handler: async (ctx) => {
    await requireUser(ctx);
    // The report is ONE combined document covering both books; the old `book`
    // argument did not select anything, it was only echoed back — a filter that
    // silently filters nothing is worse than no filter.
    const row = await ctx.db
      .query("reports")
      .withIndex("by_kind_day", (q) => q.eq("kind", "ema-daily"))
      .order("desc")
      .first();
    if (!row) return null;
    return {
      dayKey: row.dayKey ?? null,
      generatedAt: row.generatedAt,
      tradeCount: row.tradeCount,
      report: JSON.parse(row.payload) as unknown,
    };
  },
});

/** The last N daily reports, headers only. */
export const reportDays = query({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    await requireUser(ctx);
    const rows = await ctx.db
      .query("reports")
      .withIndex("by_kind_day", (q) => q.eq("kind", "ema-daily"))
      .order("desc")
      .take(Math.min(Math.max(args.limit ?? 14, 1), 60));
    return rows.map((r) => ({
      dayKey: r.dayKey ?? null,
      generatedAt: r.generatedAt,
      tradeCount: r.tradeCount,
      warnings: (() => {
        try {
          return (JSON.parse(r.payload).warnings ?? []).length;
        } catch {
          return 0;
        }
      })(),
    }));
  },
});

/**
 * Retention for the EMA rows on the SHARED `reports` table.
 *
 * The EMA report is one row per day, forever: `storeReport` upserts on
 * (kind, dayKey), so nothing ever replaced an old row and nothing pruned one.
 * Kind-scoped to "ema-daily" on purpose — legacy rows of other kinds are
 * never touched by this mutation.
 */
export const REPORT_RETENTION_DAYS = 120;

export const pruneEmaReports = internalMutation({
  args: { now: v.optional(v.number()), keepDays: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const keepDays = args.keepDays ?? REPORT_RETENTION_DAYS;
    const cutoffDay = dayKeyOf((args.now ?? Date.now()) - keepDays * DAY_MS);
    // Ascending dayKey behind `eq(kind)`: the oldest EMA rows come first.
    const rows = await ctx.db
      .query("reports")
      .withIndex("by_kind_day", (q) => q.eq("kind", "ema-daily"))
      .take(400);
    let deleted = 0;
    for (const r of rows) {
      if ((r.dayKey ?? "") >= cutoffDay) continue;
      await ctx.db.delete(r._id);
      deleted++;
    }
    return { deleted, cutoffDay, kept: rows.length - deleted };
  },
});

/** Every hypothesis tested, newest first (failed tests included). */
export const experimentList = query({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    await requireUser(ctx);
    return await ctx.db
      .query("experiments")
      .withIndex("by_decided")
      .order("desc")
      .take(Math.min(Math.max(args.limit ?? 50, 1), 200));
  },
});

/** System events (breaker trips, stale ticks, lease collisions, config changes). */
export const systemEventList = query({
  args: { kind: v.optional(v.string()), limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    await requireUser(ctx);
    const limit = Math.min(Math.max(args.limit ?? 100, 1), 500);
    const rows = await ctx.db
      .query("systemEvents")
      .withIndex("by_ts")
      .order("desc")
      .take(limit);
    // `kind` used to be accepted and ignored, so a filtered view silently
    // showed every event.
    return args.kind ? rows.filter((r) => r.kind === args.kind) : rows;
  },
});

/** Config history for a book, newest first. */
export const configHistoryList = query({
  args: { book: v.string(), limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    await requireUser(ctx);
    const rows = await ctx.db
      .query("emaConfigHistory")
      .withIndex("by_book_version", (q) => q.eq("book", args.book))
      .order("desc")
      .take(Math.min(Math.max(args.limit ?? 20, 1), 100));
    return rows.map((r) => ({
      configVersion: r.configVersion,
      configHash: r.configHash,
      gitCommit: r.gitCommit,
      actor: r.actor,
      changedAt: r.changedAt,
      changedKeys: r.changedKeys,
      notes: r.notes ?? null,
    }));
  },
});

// ── helpers for the trading path ────────────────────────────────────────────

/**
 * Fire-and-forget system event. The trading path calls this; a failure here
 * must never surface as a trade failure, so the schedule is wrapped and the
 * result is discarded.
 */
export async function recordSystemEvent(
  ctx: MutationCtx | ActionCtx,
  args: {
    kind: string;
    severity: "info" | "warn" | "error";
    book?: string;
    gate?: string;
    detail: string;
    value?: number;
  },
): Promise<boolean> {
  try {
    await ctx.scheduler.runAfter(0, internal.emaReports.logSystemEvent, args);
    return true;
  } catch {
    return false;
  }
}

/** Schedule a config-history row for a book's CURRENT config row. */
export async function recordConfigChangeFor(
  ctx: MutationCtx,
  book: string,
  config: Record<string, unknown>,
  actor?: string,
): Promise<boolean> {
  try {
    await ctx.scheduler.runAfter(0, internal.emaReports.recordConfigChange, { book, config, actor });
    return true;
  } catch {
    return false;
  }
}
