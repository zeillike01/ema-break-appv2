/**
 * EMA DAILY ROLLUPS (2026-10-10 audit) — the incremental layer the report reads
 * INSTEAD of rescanning the decision record.
 *
 * THE PROBLEM. `buildDailyReport` needs a 45-day window. A 45-day scan of
 * `candidateLog` is ~8,640 documents at ~35-45 KB each — roughly 300-400 MB
 * read, every single day, to produce one report. The spec asks for
 * "incremental rollups, not full rescans"; the paged reader fixed the
 * truncation bug but not the cost.
 *
 * THE SHAPE. One pass per day, over ONE day: read that day's candidate-log docs
 * (≈192) plus its outcome rows, map them through the SAME row functions the
 * paged reader uses (`emaReports.decisionRowsFromDoc` / `outcomeRowFromDoc`),
 * and store the compact rows as JSON, split across `part` documents so no doc
 * approaches Convex's 1 MB limit. A tiny singleton index records which days are
 * covered, so the report learns coverage from one small read.
 *
 * THE FALLBACK. Rollups only exist from the day this shipped, so the report
 * still pages the live tables for days that are not covered yet — the repair is
 * incremental and the report is correct (just expensive) in the meantime, with
 * the split disclosed in its payload.
 *
 * RECORD-ONLY. Nothing here is read by any trading path.
 * ZERO exchange calls.
 */
import { internalAction, internalMutation, internalQuery } from "./_generated/server";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import { dayKeyOf, windowDayKeys } from "../lib/ema-days";
import { decisionRowsFromDoc, outcomeRowFromDoc } from "./emaReports";
import type { EmaDecision, EmaOutcome } from "../lib/ema-reports";

const DAY_MS = 24 * 60 * 60_000;
/** Rollup docs are split at this serialized size (~half the 1 MB doc limit). */
const ROLLUP_PART_BYTES = 500_000;
/** Caps per day so a pathological day cannot blow up the transaction. A day is
 * ~192 candidate-log docs; a busy day runs ~600-2,400 outcome rows. Hitting a
 * cap marks the day TRUNCATED, which stops it being marked covered. */
const MAX_LOG_DOCS_PER_DAY = 1_000;
const OUTCOME_PAGE = 1_000;
const MAX_OUTCOME_PAGES = 5;

/** Days of rollup history kept (the report reads 45; the rest is slack). */
export const ROLLUP_RETENTION_DAYS = 120;
/** Days rolled up per cron fire — catch-up is paced, never a bulk rescan. */
export const ROLLUP_DAYS_PER_RUN = 8;
/**
 * A day is only rolled up once its outcomes EXIST. A decision's outcome needs
 * its full 48h horizon plus the daily backfill, so day D settles around D+3.
 * Rolling up D on D+1 would mark it covered with its outcomes missing — and
 * "covered but empty" is exactly the silent data loss this layer must not
 * reintroduce. Days inside the lag are read live by the report instead (3 days,
 * cheap) and never marked covered.
 */
export const ROLLUP_LAG_DAYS = 3;
const STATE_NAME = "coverage";

// ── day helpers ─────────────────────────────────────────────────────────────

function dayBounds(dayKey: string): { from: number; to: number } {
  const from = Date.parse(`${dayKey}T00:00:00.000Z`);
  return { from, to: from + DAY_MS };
}

// ── the singleton coverage index ────────────────────────────────────────────

export const coveredDays = internalQuery({
  args: {},
  handler: async (ctx) => {
    const doc = await ctx.db.query("emaRollupState").first();
    return (doc?.days ?? []) as string[];
  },
});

export const markCovered = internalMutation({
  args: { dayKey: v.string(), keep: v.array(v.string()) },
  handler: async (ctx, args) => {
    // Read them ALL, not `.first()`: two overlapping runs can both see no doc
    // and both insert, and a duplicate picker would then hide half the covered
    // days forever (the report would just re-read them live — correct, but not
    // what the index claims). Merging into one and deleting the strays makes
    // that self-healing instead of permanent.
    const docs = await ctx.db.query("emaRollupState").take(5);
    const keep = new Set(args.keep);
    const union = new Set<string>([args.dayKey]);
    for (const d of docs) for (const day of d.days) union.add(day);
    const days = [...union].filter((d) => keep.has(d)).sort();
    const next = { name: STATE_NAME, days, updatedAt: Date.now() };
    if (docs.length) {
      await ctx.db.replace(docs[0]!._id, next);
      for (const extra of docs.slice(1)) await ctx.db.delete(extra._id);
    } else {
      await ctx.db.insert("emaRollupState", next);
    }
    return { days: days.length, merged: docs.length };
  },
});

// ── writing one day ────────────────────────────────────────────────────────

/** Split compact rows into JSON payload parts under ROLLUP_PART_BYTES. */
export function splitParts<T>(rows: T[], maxBytes = ROLLUP_PART_BYTES): string[] {
  const parts: string[] = [];
  let buf: T[] = [];
  for (const row of rows) {
    buf.push(row);
    if (JSON.stringify(buf).length > maxBytes) {
      // The row that tipped it over starts the next part.
      const last = buf.pop()!;
      // Never emit an empty part: a single oversized row would otherwise leave
      // a useless `[]` document behind.
      if (buf.length) parts.push(JSON.stringify(buf));
      buf = [last];
    }
  }
  if (buf.length) parts.push(JSON.stringify(buf));
  return parts;
}

/**
 * Roll up ONE UTC day: decisions and outcomes, grouped by book, split into
 * parts. Idempotent — re-running a day replaces its rows rather than appending.
 */
export const rollupDay = internalMutation({
  args: { dayKey: v.string(), now: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const { from, to } = dayBounds(args.dayKey);
    const now = args.now ?? Date.now();

    // A day is 2 books × 96 ticks = ~192 docs; the cap only exists so a
    // pathological day cannot blow up the transaction — and if it is reached the
    // day is reported as TRUNCATED rather than silently half-rolled.
    const logDocs = await ctx.db
      .query("candidateLog")
      .withIndex("by_tick_book", (q) => q.gte("tickTs", from).lt("tickTs", to))
      .take(MAX_LOG_DOCS_PER_DAY + 1);
    let truncated = logDocs.length > MAX_LOG_DOCS_PER_DAY;
    const decisionRows: EmaDecision[] = [];
    for (const d of logDocs.slice(0, MAX_LOG_DOCS_PER_DAY)) decisionRows.push(...decisionRowsFromDoc(d));

    // Outcome rows are paged: a busy day can approach MAX_OUTCOME_ROWS, and a
    // bare `.take(3000)` (what this used to be) would have dropped the tail and
    // still marked the day covered — the same silent-loss pattern the rollup
    // layer exists to eliminate.
    const outcomeRows: EmaOutcome[] = [];
    const seenOutcomeIds = new Set<string>();
    let outcomeCursor: number | null = null;
    for (let page = 0; page < MAX_OUTCOME_PAGES; page++) {
      const batch = await ctx.db
        .query("candidateOutcomes")
        .withIndex("by_key", (q) =>
          outcomeCursor == null
            ? q.gte("tickTs", from).lt("tickTs", to)
            : q.gte("tickTs", outcomeCursor).lt("tickTs", to),
        )
        .take(OUTCOME_PAGE);
      for (const row of batch) {
        if (seenOutcomeIds.has(String(row._id))) continue;
        seenOutcomeIds.add(String(row._id));
        outcomeRows.push(outcomeRowFromDoc(row));
      }
      if (batch.length < OUTCOME_PAGE) break;
      outcomeCursor = batch[batch.length - 1]!.tickTs;
      if (page === MAX_OUTCOME_PAGES - 1) truncated = true;
    }

    let written = 0;
    for (const kind of ["decisions", "outcomes"] as const) {
      // Drop the previous run's rows for this day (idempotent re-run).
      const existing = await ctx.db
        .query("emaRollup")
        .withIndex("by_kind_day", (q) => q.eq("kind", kind).eq("dayKey", args.dayKey))
        .take(60);
      for (const row of existing) {
        await ctx.db.delete(row._id);
        written--;
      }
      const rows = (kind === "decisions" ? decisionRows : outcomeRows) as Array<
        EmaDecision | EmaOutcome
      >;
      for (const book of [...new Set(rows.map((r) => r.book))].sort()) {
        const byBook = rows.filter((r) => r.book === book);
        const parts = splitParts(byBook);
        for (let part = 0; part < parts.length; part++) {
          await ctx.db.insert("emaRollup", {
            kind,
            dayKey: args.dayKey,
            book,
            part,
            n: byBook.length,
            payload: parts[part]!,
            computedAt: now,
          });
          written++;
        }
      }
    }
    return {
      dayKey: args.dayKey,
      logDocs: logDocs.length,
      decisions: decisionRows.length,
      outcomes: outcomeRows.length,
      docsWritten: written,
      truncated,
    };
  },
});

// ── the driver ─────────────────────────────────────────────────────────────

/** Which of the report window's days still need a rollup, oldest first. */
export const missingDays = internalQuery({
  args: { windowDays: v.array(v.string()) },
  handler: async (ctx, args) => {
    const doc = await ctx.db.query("emaRollupState").first();
    const covered = new Set(doc?.days ?? []);
    return args.windowDays.filter((d) => !covered.has(d));
  },
});

/**
 * Catch up on missing rollups, oldest day first, at most ROLLUP_DAYS_PER_RUN
 * per fire. Each day is its own mutation, so one unreadable day cannot take the
 * whole run down and the transaction stays small.
 */
export const rollupDaily = internalAction({
  args: { days: v.optional(v.number()), now: v.optional(v.number()) },
  handler: async (
    ctx,
    args,
  ): Promise<{ rolled: number; remaining: number; errors: string[] }> => {
    const now = args.now ?? Date.now();
    const days = args.days ?? 45;
    // Only days whose outcomes have settled (see ROLLUP_LAG_DAYS).
    const windowDays = windowDayKeys(now - ROLLUP_LAG_DAYS * DAY_MS, days);
    const missing = (await ctx.runQuery(internal.emaRollups.missingDays, { windowDays })) as string[];
    const errors: string[] = [];
    let rolled = 0;
    for (const dayKey of missing.slice(0, ROLLUP_DAYS_PER_RUN)) {
      try {
        const res = (await ctx.runMutation(internal.emaRollups.rollupDay, { dayKey, now })) as {
          truncated?: boolean;
        };
        if (res?.truncated) {
          // Do NOT mark it covered: the report reads it live instead. A day
          // marked covered with a missing tail is silent data loss.
          errors.push(`${dayKey}: hit a per-day cap (truncated) — left uncovered`);
          continue;
        }
        await ctx.runMutation(internal.emaRollups.markCovered, {
          dayKey,
          keep: windowDays,
        });
        rolled++;
      } catch (e) {
        errors.push(`${dayKey}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return { rolled, remaining: Math.max(0, missing.length - rolled), errors };
  },
});

// ── reading a window ───────────────────────────────────────────────────────

/**
 * The report's rollup reader: one small state read to learn coverage, then one
 * index range over the covered days. Returns `coveredDays` so the caller knows
 * exactly which days it must still read from the live tables.
 */
export const collectRollupRows = internalQuery({
  args: { fromDay: v.string(), toDay: v.string() },
  handler: async (
    ctx,
    args,
  ): Promise<{ decisions: EmaDecision[]; outcomes: EmaOutcome[]; coveredDays: string[] }> => {
    const state = await ctx.db.query("emaRollupState").first();
    const coveredDays = ((state?.days ?? []) as string[])
      .filter((d) => d >= args.fromDay && d <= args.toDay)
      .sort();
    const decisions: EmaDecision[] = [];
    const outcomes: EmaOutcome[] = [];
    for (const kind of ["decisions", "outcomes"] as const) {
      const rows = await ctx.db
        .query("emaRollup")
        .withIndex("by_kind_day", (q) =>
          q.eq("kind", kind).gte("dayKey", args.fromDay).lte("dayKey", args.toDay),
        )
        // 45 days × 2 books × parts per kind; 900 leaves headroom so a busy
        // window cannot silently drop the tail of the report's own input.
        .take(900);
      for (const row of rows) {
        const parsed = JSON.parse(row.payload) as Array<EmaDecision | EmaOutcome>;
        if (kind === "decisions") decisions.push(...(parsed as EmaDecision[]));
        else outcomes.push(...(parsed as EmaOutcome[]));
      }
    }
    return { decisions, outcomes, coveredDays };
  },
});

// ── retention ──────────────────────────────────────────────────────────────

/** Drop rollup docs older than ROLLUP_RETENTION_DAYS (batched, self-draining). */
export const pruneRollups = internalMutation({
  args: { now: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const cutoff = dayKeyOf((args.now ?? Date.now()) - ROLLUP_RETENTION_DAYS * DAY_MS);
    let deleted = 0;
    while (deleted < 5000) {
      const old = await ctx.db
        .query("emaRollup")
        .withIndex("by_day", (q) => q.lt("dayKey", cutoff))
        .take(500);
      if (old.length === 0) break;
      for (const row of old) await ctx.db.delete(row._id);
      deleted += old.length;
      if (old.length < 500) break;
    }
    // Same trim for the coverage index.
    const state = await ctx.db.query("emaRollupState").first();
    if (state) {
      const days = state.days.filter((d) => d >= cutoff);
      if (days.length !== state.days.length) {
        await ctx.db.patch(state._id, { days, updatedAt: Date.now() });
      }
    }
    return { deleted, cutoff };
  },
});
