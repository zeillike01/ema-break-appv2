/**
 * EMA CANDIDATE OUTCOMES — exit replay, parity, and the daily backfill.
 *
 * ACTIONS ONLY call MEXC (mutations and queries never do). Scheduled by
 * crons.ts:
 *
 *   candidateOutcomes.backfillCandidates  daily 02:45 UTC — one 1m kline batch
 *     per pair, then replay every pending candidate (taken OR blocked) through
 *     the SAME bracket + r-lock functions the live path uses, at the open of
 *     the first 1m bar after its decision.
 *   candidateOutcomes.checkPaperParity    daily 03:20 UTC — replay a few closed
 *     paper trades at the book's own 5m cadence and at 1m, storing the
 *     sampling error the spec asks to report.
 *
 * THE ONE RULE THIS FILE OBEYS: no new MEXC requests beyond the daily kline
 * batch. Both jobs fetch 1m klines only — the 5m series the parity check needs
 * is AGGREGATED from those same bars, not fetched, so parity adds no traffic.
 *
 * FAIL-OPEN BY CONSTRUCTION. These jobs only write to analytics tables; a
 * failure never touches a trade, and every error is caught, recorded in
 * `replayRuns.errors`, and swallowed. Nothing here gates, scores or sizes.
 */
import { internalAction, internalMutation, internalQuery, query } from "./_generated/server";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import { fetchKlines } from "../lib/mexc/mexcFetchers";
import { resolveConfig, type StrategyConfig } from "../lib/layer2-signal";
import {
  DEFAULT_HORIZON_MS,
  aggregateBars,
  checkParity,
  entryBarAfter,
  replayExit,
  type ReplayBar,
} from "../lib/exit-replay";
import { horizonEnded, planEntry, variantLabel } from "../lib/exit-replay-plan";

/** Bars fetched per pair per day: 72h of 1m (the spec's window), plus slack. */
const FETCH_BARS_1M = 4_440; // 74h
const FETCH_WINDOW_MS = 72 * 60 * 60_000;
/** Pairs fetched per action run; the rest continue in a scheduled follow-up. */
const PAIRS_PER_RUN = 4;
/** Trades replayed per parity run (each needs one small 1m fetch). */
const PARITY_TRADES_PER_RUN = 2;
/**
 * Closed trades pulled as parity CANDIDATES per run. The run replays the
 * oldest still-unchecked trade in this pool, so coverage advances across the
 * book instead of re-replaying the same newest two rows every day forever.
 */
const PARITY_CANDIDATE_POOL = 40;
const PARITY_LOOKBACK_HOURS = 96;
const BOOK_CONFIG_NAME = (book: string) => (book === "live" ? "live" : "ema-momentum");

type Decision = {
  tickTs: number;
  book: string;
  pair: string;
  side: "LONG" | "SHORT";
  taken: boolean;
  blockers: string[];
};

// ── reads ───────────────────────────────────────────────────────────────────

/**
 * Every candidate with a direction in a time window, flattened out of the
 * candidate-log documents. Skips (no direction) are not candidates — a gate
 * that never had a side has nothing to price.
 */
export const pendingDecisions = internalQuery({
  args: { fromTs: v.number(), toTs: v.number(), limit: v.optional(v.number()) },
  handler: async (ctx, args): Promise<Decision[]> => {
    const limit = Math.min(Math.max(args.limit ?? 2000, 1), 6000);
    const docs = await ctx.db
      .query("candidateLog")
      .withIndex("by_tick_book", (q) => q.gte("tickTs", args.fromTs).lt("tickTs", args.toTs))
      .take(limit);
    const out: Decision[] = [];
    for (const d of docs) {
      const rows = (d.rows ?? {}) as Record<string, any>;
      for (const [pair, r] of Object.entries(rows)) {
        const side = r?.sd;
        if (side !== "LONG" && side !== "SHORT") continue;
        out.push({
          tickTs: d.tickTs,
          book: d.book,
          pair,
          side,
          taken: r?.tk === true,
          blockers: Array.isArray(r?.ab) ? (r.ab as string[]) : [],
        });
      }
    }
    return out;
  },
});

/** Config rows by book name (null when the book has never been configured). */
export const configRows = internalQuery({
  args: { names: v.array(v.string()) },
  handler: async (ctx, args) => {
    const out: Record<string, any> = {};
    for (const name of args.names) {
      const row = await ctx.db.query("strategyConfig").withIndex("by_name", (q) => q.eq("name", name)).first();
      out[name] = row ?? null;
    }
    return out;
  },
});

/** Which of these trades already have a parity row (skip re-checks). */
export const parityCheckedIds = internalQuery({
  args: { ids: v.array(v.string()) },
  handler: async (ctx, args) => {
    const checked: string[] = [];
    for (const id of args.ids) {
      const row = await ctx.db
        .query("replayParity")
        .withIndex("by_trade", (q) => q.eq("tradeId", id))
        .first();
      if (row) checked.push(id);
    }
    return checked;
  },
});

/**
 * Closed paper trades inside the parity lookback, OLDEST first so the run
 * advances through the book instead of re-replaying the newest rows forever.
 */
export const recentClosedTrades = internalQuery({
  args: { sinceTs: v.number(), limit: v.number() },
  handler: async (ctx, args) => {
    const rows = await ctx.db
      .query("paperTrades")
      .withIndex("by_book_status", (q) => q.eq("book", "layer2").eq("status", "closed"))
      .order("desc")
      .take(400);
    return rows
      .filter((t) => t.exitTime != null && t.exitTime >= args.sinceTs && (t.exitPrice ?? 0) > 0)
      .sort((a, b) => (a.exitTime as number) - (b.exitTime as number))
      .slice(0, args.limit)
      .map((t) => ({
        id: String(t._id),
        coin: t.coin,
        side: t.type,
        entryTime: t.entryTime,
        entryPrice: t.entryPrice,
        slPrice: t.slPrice,
        tpPrice: t.tpPrice,
        trailStartR: t.trailStartR ?? null,
        trailStepR: t.trailStepR ?? null,
        trailMaxR: t.trailMaxR ?? null,
        exitTime: t.exitTime as number,
        exitPrice: t.exitPrice as number,
        reason: t.reason ?? "",
        realizedR: t.realizedR ?? 0,
      }));
  },
});

// ── writes ──────────────────────────────────────────────────────────────────

const outcomeRow = v.object({
  tickTs: v.number(),
  book: v.string(),
  pair: v.string(),
  side: v.string(),
  variant: v.string(),
  taken: v.boolean(),
  blockers: v.array(v.string()),
  entryTime: v.number(),
  entryPrice: v.number(),
  slPrice: v.number(),
  tpPrice: v.number(),
  riskPx: v.number(),
  exitTime: v.number(),
  exitPrice: v.number(),
  exitReason: v.string(),
  r: v.number(),
  grossR: v.number(),
  costR: v.number(),
  mfeR: v.number(),
  maeR: v.number(),
  barsHeld: v.number(),
  ambiguousBars: v.number(),
  horizonCapped: v.boolean(),
  horizonMs: v.number(),
  klineFrom: v.number(),
  klineTo: v.number(),
});

/** Upsert outcome rows on (tickTs, book, pair, variant) — a retry replaces. */
export const storeOutcomes = internalMutation({
  args: { rows: v.array(outcomeRow) },
  handler: async (ctx, args) => {
    let inserted = 0;
    let replaced = 0;
    for (const row of args.rows) {
      const existing = await ctx.db
        .query("candidateOutcomes")
        .withIndex("by_key", (q) =>
          q.eq("tickTs", row.tickTs).eq("book", row.book).eq("pair", row.pair).eq("variant", row.variant),
        )
        .first();
      const doc = { ...row, computedAt: Date.now() };
      if (existing) {
        await ctx.db.replace(existing._id, doc);
        replaced++;
      } else {
        await ctx.db.insert("candidateOutcomes", doc);
        inserted++;
      }
    }
    return { inserted, replaced };
  },
});

export const storeParity = internalMutation({
  args: {
    rows: v.array(
      v.object({
        book: v.string(),
        tradeId: v.string(),
        pair: v.string(),
        side: v.string(),
        entryTime: v.number(),
        recordedExitTime: v.number(),
        recordedExitPrice: v.number(),
        recordedReason: v.string(),
        recordedR: v.number(),
        replay5Reason: v.string(),
        replay5R: v.number(),
        replay1Reason: v.string(),
        replay1R: v.number(),
        reasonMatch5: v.boolean(),
        reasonMatch1: v.boolean(),
        reasonClose5: v.optional(v.boolean()),
        samplingErrorR: v.number(),
        // `false` = the replay's bars ran out before the exit, so the recorded
        // reason/R are not a finding. Optional so older rows stay valid.
        complete5: v.optional(v.boolean()),
        complete1: v.optional(v.boolean()),
        mismatch: v.boolean(),
        bars5m: v.number(),
        bars1m: v.number(),
      }),
    ),
  },
  handler: async (ctx, args) => {
    let written = 0;
    let replaced = 0;
    for (const row of args.rows) {
      const existing = await ctx.db
        .query("replayParity")
        .withIndex("by_trade", (q) => q.eq("tradeId", row.tradeId))
        .first();
      const doc = { ...row, checkedAt: Date.now() };
      if (existing) {
        await ctx.db.replace(existing._id, doc);
        replaced++;
      } else {
        await ctx.db.insert("replayParity", doc);
        written++;
      }
    }
    return { written, replaced };
  },
});

export const startRun = internalMutation({
  args: {
    kind: v.string(),
    windowFrom: v.number(),
    windowTo: v.number(),
    notes: v.optional(v.array(v.string())),
  },
  handler: async (ctx, args) => {
    return await ctx.db.insert("replayRuns", {
      kind: args.kind,
      startedAt: Date.now(),
      status: "partial",
      windowFrom: args.windowFrom,
      windowTo: args.windowTo,
      pairs: [],
      barsFetched: 0,
      decisions: 0,
      resolved: 0,
      skippedPending: 0,
      written: 0,
      errors: [],
      notes: args.notes ?? [],
    });
  },
});

export const finishRun = internalMutation({
  args: {
    runId: v.id("replayRuns"),
    status: v.string(),
    pairs: v.array(v.string()),
    barsFetched: v.number(),
    decisions: v.number(),
    resolved: v.number(),
    skippedPending: v.number(),
    written: v.number(),
    errors: v.array(v.string()),
    notes: v.optional(v.array(v.string())),
  },
  handler: async (ctx, args) => {
    // A backfill run is MANY batches (one mutation each, a scheduled follow-up
    // per PAIRS_PER_RUN). This used to blind-patch, so every batch ERASED the
    // previous one's counters and a clean final batch reported `status: "ok"`
    // for a run whose earlier batches had errored — the run record is the only
    // health signal these jobs have, and it was showing the last batch, not the
    // run. Accumulate now: sums for per-batch counts, a union for pairs, and an
    // error list that keeps earlier failures.
    const prev = await ctx.db.get(args.runId);
    const priorErrors = prev?.errors ?? [];
    const errors = [...priorErrors, ...args.errors].slice(0, 20);
    const pairs = [...new Set([...(prev?.pairs ?? []), ...args.pairs])];
    await ctx.db.patch(args.runId, {
      status: priorErrors.length > 0 || args.errors.length > 0 ? "partial" : args.status,
      finishedAt: Date.now(),
      pairs,
      barsFetched: (prev?.barsFetched ?? 0) + args.barsFetched,
      // Per-batch INVARIANTS (every batch re-reads the same decision band) are
      // overwritten, not summed — summing them would multiply by batch count.
      decisions: args.decisions,
      skippedPending: args.skippedPending,
      resolved: (prev?.resolved ?? 0) + args.resolved,
      written: (prev?.written ?? 0) + args.written,
      errors,
      ...(args.notes ? { notes: args.notes } : {}),
    });
    return { ok: true };
  },
});

// ── the daily backfill ──────────────────────────────────────────────────────

/**
 * Settle pending candidates whose full horizon now lies inside the fetched 1m
 * bars. Pairs are processed in batches of PAIRS_PER_RUN, and a batch that has
 * more work left schedules the next one — so a run stays inside the action
 * time budget without dropping pairs.
 */
export const backfillCandidates = internalAction({
  args: { cursor: v.optional(v.string()), runId: v.optional(v.id("replayRuns")) },
  handler: async (ctx, args): Promise<{
    decisions: number;
    resolved: number;
    written: number;
    pairs: string[];
    more: boolean;
  }> => {
    const now = Date.now();
    const fromTs = now - FETCH_WINDOW_MS;
    // Only decisions whose 48h horizon has ALREADY closed can be resolved, and
    // the oldest subject is one FETCH_WINDOW_MS old — so the readable band is
    // [now − 72h, now − 48h]. Reading up to `now` (as this used to) fetched
    // three times the docs and then discarded two thirds of them as
    // `skippedPending`, on every one of the ~8 pair batches per day.
    const decisionToTs = now - (DEFAULT_HORIZON_MS || 0);
    const errors: string[] = [];
    const runId =
      args.runId ??
      (await ctx.runMutation(internal.candidateOutcomes.startRun, {
        kind: "backfill",
        windowFrom: fromTs,
        windowTo: now,
      }));

    let decisions: Decision[] = [];
    try {
      decisions = await ctx.runQuery(internal.candidateOutcomes.pendingDecisions, {
        fromTs,
        toTs: decisionToTs > fromTs ? decisionToTs : now,
        limit: 6000,
      });
    } catch (e) {
      errors.push(`decisions: ${msgOf(e)}`);
    }

    const settled = decisions.filter((d) => horizonEnded({ decisionTs: d.tickTs, now }));
    const skippedPending = decisions.length - settled.length;
    const allPairs = [...new Set(settled.map((d) => d.pair))].sort();
    const startAt = args.cursor ? allPairs.indexOf(args.cursor) : 0;
    const batch = allPairs.slice(startAt < 0 ? 0 : startAt, (startAt < 0 ? 0 : startAt) + PAIRS_PER_RUN);
    const remaining = allPairs.slice((startAt < 0 ? 0 : startAt) + PAIRS_PER_RUN);

    // Book configs, resolved through the SAME resolver the engines use.
    let cfgByBook: Record<string, any> = {};
    try {
      cfgByBook = await ctx.runQuery(internal.candidateOutcomes.configRows, {
        names: ["ema-momentum", "live"],
      });
    } catch (e) {
      errors.push(`config: ${msgOf(e)}`);
    }

    const rows: any[] = [];
    const fetchedPairs: string[] = [];
    let barsFetched = 0;
    let skipped = 0;

    for (const pair of batch) {
      let bars: ReplayBar[] = [];
      try {
        // ONE batch per pair — the only MEXC traffic these jobs add.
        bars = (await fetchKlines(pair, "1m", FETCH_BARS_1M)) as ReplayBar[];
        barsFetched += bars.length;
        fetchedPairs.push(pair);
      } catch (e) {
        errors.push(`${pair}: ${msgOf(e)}`);
        continue;
      }
      if (bars.length === 0) {
        errors.push(`${pair}: no bars`);
        continue;
      }
      const klineFrom = bars[0]!.openTime;
      const klineTo = bars[bars.length - 1]!.closeTime;

      for (const d of settled.filter((x) => x.pair === pair)) {
        const rawCfg = cfgByBook[BOOK_CONFIG_NAME(d.book)];
        if (!rawCfg) {
          skipped++;
          errors.push(`no config row for book ${d.book}`);
          continue;
        }
        const cfg = resolveConfig(rawCfg) as StrategyConfig;
        const plan = planEntry({ cfg, side: d.side, decisionTs: d.tickTs, bars });
        if (!plan) {
          skipped++;
          continue;
        }
        for (const variant of plan.variants) {
          const out = replayExit({
            side: d.side,
            entryPrice: plan.entryPrice,
            slPrice: variant.slPrice,
            tpPrice: variant.tpPrice,
            lock: variant.lock,
            riskPx: variant.riskPx,
            bars,
            // MUST be the entry bar's open. `bars` is the whole ~74h fetch, so
            // omitting this made replayExit fall back to bars[0].openTime —
            // 74h before the decision — and price pre-entry bars against the
            // bracket while measuring the 48h horizon from the wrong instant.
            entryTime: plan.entryTime,
            horizonMs: DEFAULT_HORIZON_MS,
          });
          // An incomplete series must never be stored as an outcome.
          if (!out.complete) {
            skipped++;
            continue;
          }
          rows.push({
            tickTs: d.tickTs,
            book: d.book,
            pair,
            side: d.side,
            variant: variantLabel(variant),
            taken: d.taken,
            blockers: d.blockers,
            entryTime: out.entryTime,
            entryPrice: out.entryPrice,
            slPrice: variant.slPrice,
            tpPrice: variant.tpPrice,
            riskPx: variant.riskPx,
            exitTime: out.exitTime,
            exitPrice: out.exitPrice,
            exitReason: out.exitReason,
            r: round4(out.r),
            grossR: round4(out.grossR),
            costR: round4(out.costR),
            mfeR: round4(out.mfeR),
            maeR: round4(out.maeR),
            barsHeld: out.barsHeld,
            ambiguousBars: out.ambiguousBars,
            horizonCapped: out.horizonCapped,
            horizonMs: DEFAULT_HORIZON_MS,
            klineFrom,
            klineTo,
          });
        }
      }
    }

    let written = 0;
    try {
      if (rows.length) {
        const r = await ctx.runMutation(internal.candidateOutcomes.storeOutcomes, { rows });
        written = r.inserted + r.replaced;
      }
    } catch (e) {
      errors.push(`store: ${msgOf(e)}`);
    }

    const notes: string[] = [];
    if (skipped > 0) notes.push(`${skipped} candidates could not be planned/incomplete`);
    if (remaining.length) notes.push(`continuing with ${remaining.length} pairs`);

    await ctx.runMutation(internal.candidateOutcomes.finishRun, {
      runId,
      status: errors.length === 0 ? "ok" : "partial",
      pairs: fetchedPairs,
      barsFetched,
      decisions: decisions.length,
      resolved: rows.length,
      skippedPending,
      written,
      errors: errors.slice(0, 20),
      notes,
    });

    const more = remaining.length > 0;
    if (more) {
      await ctx.scheduler.runAfter(15_000, internal.candidateOutcomes.backfillCandidates, {
        cursor: remaining[0],
        runId,
      });
    }

    return { decisions: decisions.length, resolved: rows.length, written, pairs: fetchedPairs, more };
  },
});

// ── parity: replay a recorded trade at 5m and at 1m ─────────────────────────

export const checkPaperParity = internalAction({
  args: {},
  handler: async (ctx): Promise<{ checked: number; mismatches: number; errors: number }> => {
    const now = Date.now();
    const sinceTs = now - PARITY_LOOKBACK_HOURS * 60 * 60_000;
    const errors: string[] = [];
    const runId = await ctx.runMutation(internal.candidateOutcomes.startRun, {
      kind: "parity",
      windowFrom: sinceTs,
      windowTo: now,
    });

    let trades: any[] = [];
    const notes: string[] = [];
    try {
      const pool = (await ctx.runQuery(internal.candidateOutcomes.recentClosedTrades, {
        sinceTs,
        limit: PARITY_CANDIDATE_POOL,
      })) as any[];
      let checked: string[] = [];
      try {
        checked = (await ctx.runQuery(internal.candidateOutcomes.parityCheckedIds, {
          ids: pool.map((t) => t.id),
        })) as string[];
      } catch (e) {
        errors.push(`checked-ids: ${msgOf(e)}`);
      }
      const unchecked = pool.filter((t) => !checked.includes(t.id));
      const backlog = Math.max(0, unchecked.length - PARITY_TRADES_PER_RUN);
      if (backlog > 0) notes.push(`${backlog} closed trades still unchecked parity`);
      // Newest unchecked first: those are the trades most likely to still be
      // inside a usable 1m window, and each check removes it from the backlog.
      trades = unchecked.slice(-PARITY_TRADES_PER_RUN).reverse();
      if (trades.length === 0 && pool.length > 0) {
        notes.push("every closed trade in the lookback is already parity-checked");
      }
    } catch (e) {
      errors.push(`trades: ${msgOf(e)}`);
    }

    const rows: any[] = [];
    let barsFetched = 0;
    const pairs: string[] = [];
    for (const t of trades) {
      try {
        // Small window: entry → exit + 30m of follow-through.
        const need = Math.min(Math.ceil((t.exitTime - t.entryTime) / 60_000) + 40, 3_000);
        const bars1m = (await fetchKlines(t.coin, "1m", need, t.exitTime + 30 * 60_000)) as ReplayBar[];
        barsFetched += bars1m.length;
        pairs.push(t.coin);
        if (!bars1m.length) {
          errors.push(`${t.coin}: no bars`);
          continue;
        }
        const bars5m = aggregateBars(bars1m, 5);
        // Snap the replay to the first real 1m bar at/after the recorded entry
        // (the fetch starts ~10 minutes early to give the aggregator a clean
        // head, so the recorded stamp is not necessarily a bar boundary).
        const entryBar = entryBarAfter(bars1m, t.entryTime) ?? entryBarAfter(bars5m, t.entryTime);
        const lock = t.trailStartR != null && t.trailStartR > 0
          ? { startR: t.trailStartR, stepR: t.trailStepR ?? 1, maxR: t.trailMaxR ?? 0 }
          : null;
        const res = checkParity({
          side: t.side === "SHORT" ? "SHORT" : "LONG",
          entryPrice: t.entryPrice,
          slPrice: t.slPrice,
          tpPrice: t.tpPrice,
          lock,
          riskPx: Math.abs(t.entryPrice - t.slPrice) || null,
          recordedExitTime: t.exitTime,
          recordedExitPrice: t.exitPrice,
          recordedReason: t.reason,
          recordedR: t.realizedR,
          bars5m,
          bars1m,
          // Same reason as the backfill: bars1m starts ~10 minutes BEFORE the
          // entry, so an unset entryTime would price pre-entry bars.
          entryTime: entryBar?.openTime ?? t.entryTime,
        });
        rows.push({
          book: "layer2",
          tradeId: t.id,
          pair: t.coin,
          side: t.side,
          entryTime: t.entryTime,
          recordedExitTime: t.exitTime,
          recordedExitPrice: t.exitPrice,
          recordedReason: t.reason,
          recordedR: t.realizedR,
          replay5Reason: res.replay5Reason,
          replay5R: res.replay5R,
          replay1Reason: res.replay1Reason,
          replay1R: res.replay1R,
          reasonMatch5: res.reasonMatch5,
          reasonMatch1: res.reasonMatch1,
          reasonClose5: res.reasonClose5,
          samplingErrorR: res.samplingErrorR,
          complete5: res.complete5,
          complete1: res.complete1,
          mismatch: res.mismatch,
          bars5m: bars5m.length,
          bars1m: bars1m.length,
        });
      } catch (e) {
        errors.push(`${t.coin}: ${msgOf(e)}`);
      }
    }

    let written = 0;
    try {
      if (rows.length) written = (await ctx.runMutation(internal.candidateOutcomes.storeParity, { rows })).written;
    } catch (e) {
      errors.push(`store: ${msgOf(e)}`);
    }

    await ctx.runMutation(internal.candidateOutcomes.finishRun, {
      runId,
      status: errors.length === 0 ? "ok" : "partial",
      pairs,
      barsFetched,
      decisions: trades.length,
      resolved: rows.length,
      skippedPending: trades.length - rows.length,
      written,
      errors: errors.slice(0, 20),
      notes,
    });

    return { checked: rows.length, mismatches: rows.filter((r) => r.mismatch).length, errors: errors.length };
  },
});

// ── dashboard reads (auth-protected) ────────────────────────────────────────

async function requireUser(ctx: { auth: { getUserIdentity: () => Promise<unknown> } }) {
  const identity = await ctx.auth.getUserIdentity();
  if (!identity) throw new Error("Authentication required");
}

/** Aggregate outcome stats per (book, variant) over a window. */
export const outcomeSummary = query({
  args: { book: v.optional(v.string()), sinceTs: v.optional(v.number()), limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    await requireUser(ctx);
    const since = args.sinceTs ?? Date.now() - 14 * 24 * 60 * 60_000;
    const limit = Math.min(Math.max(args.limit ?? 4000, 1), 8000);
    // PAGED ASCENDING, not `.take(limit)`. `by_key` is (tickTs, book, pair,
    // variant) — ascending — so a bare take returned the OLDEST `limit` rows of
    // the window: a "14-day" summary was silently the first ~3 days while the
    // caller had no way to tell. (Same defect that was fixed in the report
    // readers.) Walking the window and disclosing the cap means a partial read
    // can never again look like a complete one.
    const PAGE = 1000;
    const docs: Array<{ [k: string]: any }> = [];
    const seen = new Set<string>();
    let cursor: number | null = null;
    let truncated = false;
    while (docs.length < limit) {
      const want = Math.min(PAGE, limit - docs.length);
      const batch = await ctx.db
        .query("candidateOutcomes")
        .withIndex(args.book ? "by_book_tick" : "by_key", (q: any) =>
          args.book
            ? cursor == null
              ? q.eq("book", args.book).gte("tickTs", since)
              : q.eq("book", args.book).gte("tickTs", cursor)
            : cursor == null
              ? q.gte("tickTs", since)
              : q.gte("tickTs", cursor),
        )
        .take(want);
      for (const d of batch) {
        const key = String(d._id);
        if (seen.has(key)) continue;
        seen.add(key);
        docs.push(d);
      }
      if (batch.length < want) break;
      // Inclusive cursor: a page can end mid-tick, and rows sharing that tickTs
      // are re-read — the id set is what keeps them counted once.
      cursor = batch[batch.length - 1]!.tickTs;
      if (docs.length >= limit) truncated = true;
    }

    const groups = new Map<string, { n: number; sumR: number; wins: number; taken: number; ambiguous: number }>();
    for (const d of docs) {
      const key = `${d.book}|${d.variant}`;
      const g = groups.get(key) ?? { n: 0, sumR: 0, wins: 0, taken: 0, ambiguous: 0 };
      g.n++;
      g.sumR += d.r;
      if (d.r > 0) g.wins++;
      if (d.taken) g.taken++;
      if (d.ambiguousBars > 0) g.ambiguous++;
      groups.set(key, g);
    }
    const summary = [...groups.entries()].map(([key, g]) => {
      const [book, variant] = key.split("|");
      return {
        book,
        variant,
        n: g.n,
        taken: g.taken,
        winRate: g.n ? round4(g.wins / g.n) : 0,
        expectancyR: g.n ? round4(g.sumR / g.n) : 0,
        totalR: round4(g.sumR),
        ambiguousBars: g.ambiguous,
      };
    });
    return {
      groups: summary,
      // Rows actually aggregated, and whether the cap cut the window short.
      scanned: docs.length,
      truncated,
      sinceTs: since,
      coveredToTs: docs.length ? docs[docs.length - 1]!.tickTs : since,
    };
  },
});

/** Parity status: mismatch count and the mean exit-sampling error. */
export const paritySummary = query({
  args: { sinceTs: v.optional(v.number()) },
  handler: async (ctx, args) => {
    await requireUser(ctx);
    const since = args.sinceTs ?? Date.now() - 30 * 24 * 60 * 60_000;
    const rows = await ctx.db
      .query("replayParity")
      .withIndex("by_checked", (q) => q.gte("checkedAt", since))
      .take(2000);
    const n = rows.length;
    const mismatches = rows.filter((r) => r.mismatch);
    const errs = rows.map((r) => r.samplingErrorR).filter((x) => Number.isFinite(x));
    return {
      checked: n,
      mismatches: mismatches.length,
      // Reason mismatches whose R still landed inside the tolerance — visible
      // here so a reader can tell "different exit, same money" from noise.
      closeOnly: rows.filter((r) => !r.reasonMatch5 && r.reasonClose5 === true).length,
      // Rows whose replay could not reach the exit (short kline series). They are
      // NOT mismatches — nothing was established about them — but a reader has to
      // be able to see them, or "0 mismatches" would overstate the evidence.
      // No mismatch AND the replay never reached an exit = nothing established
      // either way. (A row that judged the trade and agreed is `mismatch: false`
      // WITH complete5 true, or with complete5 false but coverage through the
      // recorded exit — those are agreements, not gaps.)
      notEvaluated: rows.filter((r) => r.mismatch === false && r.complete5 === false).length,
      parityOk: n === 0 ? null : mismatches.length === 0,
      meanSamplingErrorR: errs.length ? round4(errs.reduce((a, b) => a + b, 0) / errs.length) : 0,
      worst: mismatches.slice(0, 10).map((r) => ({
        pair: r.pair,
        recorded: r.recordedReason,
        replay5: r.replay5Reason,
        recordedR: r.recordedR,
        replay5R: r.replay5R,
        checkedAt: r.checkedAt,
      })),
    };
  },
});

/** Newest runs per kind, for the dashboard's health strip. */
export const latestRuns = query({
  args: { kind: v.optional(v.string()), limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    await requireUser(ctx);
    const limit = Math.min(Math.max(args.limit ?? 10, 1), 50);
    const q = ctx.db.query("replayRuns");
    const rows = args.kind
      ? await q.withIndex("by_kind_started", (ix) => ix.eq("kind", args.kind!)).order("desc").take(limit)
      : await q.order("desc").take(limit);
    return rows.map((r) => ({
      kind: r.kind,
      status: r.status,
      startedAt: r.startedAt,
      finishedAt: r.finishedAt ?? null,
      pairs: r.pairs.length,
      decisions: r.decisions,
      resolved: r.resolved,
      skippedPending: r.skippedPending,
      written: r.written,
      errors: r.errors,
      notes: r.notes ?? [],
    }));
  },
});

// ── helpers ─────────────────────────────────────────────────────────────────

function msgOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function round4(x: number): number {
  return Number.isFinite(x) ? +x.toFixed(4) : 0;
}

// ── retention ───────────────────────────────────────────────────────────────

/** Days of outcome rows kept (reports read months of history, so longer here). */
export const OUTCOME_RETENTION_DAYS = 180;
/** Rows deleted per underlying read; the drain loops until it hits the cap. */
const PRUNE_BATCH = 500;
/**
 * Hard cap per table per fire — comfortably above the daily inflow.
 *
 * ALL THREE DRAINS RUN IN ONE MUTATION, so the caps ADD UP against Convex's
 * per-mutation limit of 16,000 documents written (docs.convex.dev/production/
 * state/limits). 5000 + 5000 + 5000 = 15,000 was a 6% margin: one big backlog
 * and the mutation would fail outright, freezing retention rather than draining
 * it. Outcomes is the only table that really accumulates (~1,000-1,500 rows a
 * day), so it keeps the large budget and the two small tables get a cap they
 * will never reach anyway.
 */
const PRUNE_CAP_OUTCOMES = 5000;
const PRUNE_CAP_SMALL = 1000;
const PARITY_RETENTION_DAYS = 120;
const RUN_RETENTION_DAYS = 60;

/**
 * Bounded retention for the three Stage 2 tables. Batched (Convex has no TTL
 * index); the daily cron drains a batch per fire, and nothing reads rows this
 * old — the report rollups are what the dashboard reads.
 */
export const pruneReplayTables = internalMutation({
  args: { now: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const now = args.now ?? Date.now();
    const day = 24 * 60 * 60_000;
    const cut = {
      outcomes: now - OUTCOME_RETENTION_DAYS * day,
      parity: now - PARITY_RETENTION_DAYS * day,
      runs: now - RUN_RETENTION_DAYS * day,
    };

    const drainTable = async (
      query: () => Promise<{ _id: any }[]>,
      cap: number,
    ): Promise<{ deleted: number; remaining: boolean }> => {
      let deleted = 0;
      while (deleted < cap) {
        const batch = await query();
        if (batch.length === 0) return { deleted, remaining: false };
        for (const d of batch) await ctx.db.delete(d._id);
        deleted += batch.length;
        if (batch.length < PRUNE_BATCH) return { deleted, remaining: false };
      }
      return { deleted, remaining: true };
    };

    const outcomes = await drainTable(
      () =>
        ctx.db
          .query("candidateOutcomes")
          .withIndex("by_key", (q) => q.lt("tickTs", cut.outcomes))
          .take(PRUNE_BATCH) as unknown as Promise<{ _id: any }[]>,
      PRUNE_CAP_OUTCOMES,
    );
    const parity = await drainTable(
      () =>
        ctx.db
          .query("replayParity")
          .withIndex("by_checked", (q) => q.lt("checkedAt", cut.parity))
          .take(PRUNE_BATCH) as unknown as Promise<{ _id: any }[]>,
      PRUNE_CAP_SMALL,
    );
    const runs = await drainTable(
      () =>
        ctx.db
          .query("replayRuns")
          .withIndex("by_started", (q) => q.lt("startedAt", cut.runs))
          .take(PRUNE_BATCH) as unknown as Promise<{ _id: any }[]>,
      PRUNE_CAP_SMALL,
    );

    return {
      outcomes: outcomes.deleted,
      parity: parity.deleted,
      runs: runs.deleted,
      cutoffs: cut,
      backlog: outcomes.remaining || parity.remaining || runs.remaining,
    };
  },
});
