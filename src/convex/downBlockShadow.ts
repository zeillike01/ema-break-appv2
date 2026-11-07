/**
 * DOWN-BLOCK FORWARD TEST — recorder. RECORD ONLY. (2026-10-25)
 *
 * THE QUESTION
 * The BTC 4h DOWN-BLOCK (`btcRegimeDownBlock`) refuses BOTH sides while BTC's
 * 4h EMA75 slope is below −0.5%. It was wired on a historical cohort (the
 * Jun–Jul grind: SHORT-in-down −84.3R, era +17.9 → +156.3R with the block on).
 * That evidence is in-sample by construction. This module starts a FORWARD
 * record — from the moment it first runs, with nothing backfilled — so the
 * gate can be judged on setups it never saw.
 *
 * WHAT IS ACTUALLY RECORDED (read this before trusting n)
 * `strategySignals` is written by the PAPER scan (`strategyEngine.logRejections`);
 * the live book logs entries and plumbing skips only, so this record prices the
 * PAPER layer2 veto — the same book the historical cohort came from. Two further
 * filters apply and they are not neutral:
 *   · a rejection row exists only for a candidate inside the near-miss band
 *     (NEAR_MISS_BAND in strategyEngine) and under the 60-rows/tick cap;
 *   · the DOWN-BLOCK sits AFTER the advisor and regime-side gates, so a setup
 *     those refused is never labelled DOWN-BLOCK and never enters this record.
 * So the cohort is "candidates that reached the block", not "every setup the
 * block refused". Both are documented on the Live card.
 *
 * THE PIPELINE (two crons, both read-only with respect to every trading gate)
 *   1. captureDownBlockCron → captureDownBlockSignals (:05/:20/:35/:50, after
 *      the :03 entry cluster) reads the tick(s) that just landed in
 *      `strategySignals`, keeps the rows the DOWN-BLOCK refused, and stores the
 *      FIRST print per (pair, side, 4h bucket). That first print is the setup a
 *      trader could have taken; the later repeats in the same bucket are the
 *      same decision re-printed.
 *   2. resolveDownBlockShadow (hourly :11) settles rows whose 4h window has
 *      closed, using the pre-registered bracket in lib/down-block-forward.ts:
 *      1.5% stop, 1R target, 16 closed 15m bars, first touch, stop wins ties.
 *
 * WHY THE PRICE IS FILLED LATE
 * `strategySignals` rejection rows carry `entryPrice: 0` (the log was built for
 * the verdict string, not the number). `signalBarClose` identifies the exact
 * bar, so the resolver recovers the entry as that bar's close — one fetch per
 * pair that actually has something due, never one per candidate.
 *
 * COST (re-measured and re-shaped 2026-10-25, after the first hour of capture)
 * MEASURED INFLOW of the source, not an estimate: `strategySignals` gains
 * ~167 rows/hour (~4,000/day), of which ~118/hour carry a DOWN-BLOCK veto.
 * The dedupe key is per SIDE and per 4h bucket, so the RECORD gains at most one
 * row per (pair, side, bucket): 40 pairs × 2 sides = 80 per bucket when this
 * was measured (2026-10-26 prune to 34 pairs → 68), plus a pair that flips side
 * inside the bucket. Measured first hour: 114 rows. Ceiling ~660/day at 40;
 * ~560/day at 34. The card reports BUCKETS next to n, because ~68 rows in one
 * bucket are one market event, not 68 observations.
 *
 * Capture therefore reads, per tick: the regime doc (1), the tick just landed
 * (~55 rows — the cursor advanced on the previous run), and the dedupe window
 * (~110–220 rows: one bucket plus the tail of the previous one). ~1.6k
 * docs/hour, no MEXC calls.
 *
 * THE ONE READ THAT HAD TO GO (2026-10-25 audit): while the regime is NOT down
 * no row is written, so the cursor sits still and every tick re-scanned the
 * whole 4h clamp — ~670 rows × 96 ticks/day ≈ 64k doc reads/day for a window
 * that cannot contain a DOWN-BLOCK print, because the gate only fires in a down
 * regime. The guard below returns after ONE doc read in that case. It is keyed
 * on the same predicate the gate uses (`btcRegimeDownBlocks` on the same cached
 * verdict), and it never skips on a stale/unreadable cache — miss ⇒ scan.
 *
 * The resolver runs 24×/day, returns before any fetch when nothing is due, and
 * otherwise fetches 96×15m bars per PAIR that has a due row. Due rows arrive in
 * one burst per 4h bucket (~110 rows, ~30 pairs), so that is ~30 calls around
 * each bucket boundary and none between — a few hundred calls/day against the
 * ~19,200 the stack already spends. No prune: the record IS the deliverable, and
 * a forward test that expires cannot answer anything.
 *
 * KNOWN BOUND (stated, not hidden): the 4h lookback means a capture outage
 * longer than 4h loses those prints for good. That is deliberate — the record
 * must never be backfilled after the fact — but it makes the cron's liveness
 * part of the record's integrity.
 *
 * NOTHING READS THIS TABLE. No gate, threshold, size or entry consults it. It
 * is a forward-test record plus the query the Live card renders.
 */
import { v } from "convex/values";
import { internalAction, internalMutation, internalQuery, query } from "./_generated/server";
import type { Doc } from "./_generated/dataModel";
import { internal } from "./_generated/api";
import { relayKlines } from "./marketFetch";
import type { Kline } from "../lib/types";
import { BTC_REGIME_TF_MS, btcRegimeCacheValid, btcRegimeDownBlocks, type BtcRegime } from "../lib/btc-regime";
import {
  FORWARD_BUCKET_MS,
  FORWARD_TICK_MS,
  FORWARD_WINDOW_BARS,
  DEPTH_BANDS,
  deepRunSlopeReversal,
  depthBand,
  forwardBucket,
  forwardKey,
  forwardVerdict,
  type ForwardRowLike,
  monitorState,
  regimeFlipAt,
  slopeDirectionBand,
  resolveSignalBar,
  scoreForwardBracket,
  shortAntiChaseCohort,
  shortFlowConfirmed,
  shortFlowSilent,
  summarizeCohort,
} from "../lib/down-block-forward";

const WINDOW_MS = FORWARD_WINDOW_BARS * FORWARD_TICK_MS; // 4h of 15m bars
/**
 * Bars fetched per resolving pair: 96 × 15m = 24h, which covers the full window
 * PLUS the whole retry budget below (a row 16h old still has its 16 window bars
 * inside the series). Raise this with MAX_ATTEMPTS, never on its own.
 */
const RESOLVE_BARS = 96;
/**
 * Hourly settle attempts before a row is closed as "unresolved". 12 = 12h of
 * unreadable bars, which is a dead contract, not a hiccup; it also leaves the
 * oldest row (4h window + 12h) inside RESOLVE_BARS. Transport failures count —
 * a 12-hour MEXC outage is the only way a healthy row dies here.
 */
const MAX_ATTEMPTS = 12;
/**
 * Capture lookback. The cursor alone cannot bound the read: the cursor is the
 * newest STORED decision, so when the regime flips down after a long up spell it
 * can be days old. One bucket of lookback bounds that first catch-up read, and
 * one bucket is enough: the gate can only have fired inside the current bucket
 * (a regime is constant inside a 4h bucket — it is computed from closed 4h bars).
 */
const CAPTURE_LOOKBACK_MS = FORWARD_BUCKET_MS;
/**
 * Hard cap on the signal read. A 4h catch-up window holds ~670 rows at the
 * measured 167/h, and a normal tick window holds ~55. 2,000 keeps the cap out of
 * the way of a doubled inflow; the cap is only paid when the window really holds
 * that many. Hitting it is reported as `truncated` instead of silently losing
 * the newest prints.
 */
const CAPTURE_SCAN_ROWS = 2000;
/**
 * Slack on the dedupe window: one bucket + one tick, and that is exact.
 *
 * The bound: a scanned row has decisionAt ≥ `since`, and its signal bar closed
 * at most one tick earlier, so the bucket of any key this run can produce starts
 * at or after `since − TICK − BUCKET`. A stored row for that key has
 * decisionAt ≥ that bucket start. (The old 2×BUCKET margin bought nothing: it
 * read an extra 4h of the table on every run.)
 */
const CAPTURE_KEY_SLACK_MS = FORWARD_BUCKET_MS + FORWARD_TICK_MS;
/** Hard cap on the dedupe read: 4–5h of a table that gains ≤ ~110 rows/bucket. */
const CAPTURE_KEY_ROWS = 400;
/**
 * Settled rows behind the statistics. The record gains ≤ ~110 per 4h bucket
 * (~660/day at the ceiling), so 1,200 is roughly two hot days — far more than
 * the 30-settled bar needs, and each reactive re-run stays around 400KB. The
 * card discloses saturation via `truncated`.
 */
const SETTLED_LIMIT = 1200;
/**
 * Reversal watch window. Deliberately wider than the card's cut window: the
 * 2026-10-29 reference sits outside the newest 1,200 settled rows. 3,000 keeps
 * roughly the current ten days in view; `truncated` discloses when the record
 * has outgrown it. This read is separate from the aggregate query so opening
 * the watch cannot slow the pre-registered forward test.
 */
const REVERSAL_LIMIT = 3000;
/** Recent reversal buckets shown in the card; the query still counts them all. */
const REVERSAL_RECENT_BUCKETS = 8;
/** Open rows read for the "waiting" count; 3 buckets' worst case is 240. */
const OPEN_LIMIT = 240;
/** Recent decisions shown in the card's tail table. */
const RECENT_LIMIT = 14;
const DOWN_BLOCK_RE = /DOWN-BLOCK/i;

/**
 * Capture the DOWN-BLOCK refusals from the tick(s) that just landed.
 *
 * Window = max(newest stored decisionAt, now − 4h): the cursor normally points at
 * the previous tick, so the read is one tick; the 4h clamp only binds on the
 * first tick after the regime flips into "down" (or after a capture outage).
 * Idempotent: the key is the (pair, side, 4h bucket) triple, checked against a
 * single range read of existing keys AND against this run's own inserts.
 *
 * Order of work is the audit's: guard (1 read) → scan → filter → dedupe → insert.
 * The dedupe read is skipped unless this tick actually produced a refusal.
 */
export const captureDownBlockSignals = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();

    // ── GATE GUARD (2026-10-25 audit; see COST in the header) ──
    // The veto only fires in a "down" regime, so there is nothing to capture
    // otherwise — and while the regime is NOT down the cursor below cannot
    // advance, which used to make every tick re-scan the whole 4h clamp (~670
    // rows). Same predicate as the gate, on the same cached verdict the gate
    // read. A missing or stale cache NEVER skips: it falls through to the scan,
    // so a cache miss costs reads and can never cost a row.
    const cache = await ctx.db.query("btcRegimeCache").first();
    const regimeFresh = cache != null && btcRegimeCacheValid(cache.barOpenTime, now, BTC_REGIME_TF_MS);
    if (regimeFresh && !btcRegimeDownBlocks(cache.regime as BtcRegime["regime"])) {
      return {
        skipped: "regime-not-down" as const,
        regime: cache.regime,
        scanned: 0,
        inserted: 0,
        existing: 0,
        notDownBlock: 0,
        unreadable: 0,
        truncated: false,
        since: 0,
      };
    }

    const newest = await ctx.db
      .query("downBlockShadow")
      .withIndex("by_decisionAt")
      .order("desc")
      .first();
    // Empty table = the test starts NOW: two ticks back is enough to pick up the
    // cluster that just landed, and nothing older is admitted (no backfill).
    const since = newest
      ? Math.max(newest.decisionAt, now - CAPTURE_LOOKBACK_MS)
      : now - 2 * FORWARD_TICK_MS;

    const rows = await ctx.db
      .query("strategySignals")
      .withIndex("by_timestamp", (q) => q.gte("timestamp", since))
      .take(CAPTURE_SCAN_ROWS);
    // Hitting the cap would drop the NEWEST prints (the index reads ascending),
    // so it is reported rather than swallowed.
    const truncated = rows.length >= CAPTURE_SCAN_ROWS;

    // Filter BEFORE the dedupe read: no refusal in this tick (the common case,
    // since a refusal needs a scored near-miss candidate) means the record is not
    // touched at all. This is the second half of the audit saving.
    const candidates: Array<{
      key: string;
      row: Doc<"strategySignals">;
      barClose: number;
      gate: "refused" | "passed";
    }> = [];
    let notDownBlock = 0;
    let unreadable = 0;
    for (const r of rows) {
      if (r.side !== "LONG" && r.side !== "SHORT") continue;
      const vetoed = DOWN_BLOCK_RE.test(String(r.veto ?? ""));
      // RECORD-ONLY MARKER (2026-11-07): with the gate switched off nothing is
      // vetoed, so the engine stamps `downBlockShadow` on every decision the
      // block WOULD have refused. Without this the fine-tuning record went
      // blind for the whole length of a disabled experiment.
      const marked = r.downBlockShadow === true;
      if (!vetoed && !marked) {
        notDownBlock++;
        continue;
      }
      // With the gate ON an entered row is a bug, never a setup. With the gate
      // OFF an entry is the normal outcome — it is the trade the block would
      // have cost, and precisely the row the fine-tune split needs.
      if (r.entered && !marked) continue;
      const barClose = resolveSignalBar(r.signalBarClose, r.timestamp);
      if (barClose == null) {
        unreadable++; // no bar identity → a row that could never be priced
        continue;
      }
      candidates.push({
        key: forwardKey(r.pair, r.side, barClose),
        row: r,
        barClose,
        gate: vetoed ? "refused" : "passed",
      });
    }

    if (!candidates.length) {
      return {
        skipped: null,
        regime: cache?.regime ?? null,
        scanned: rows.length,
        inserted: 0,
        existing: 0,
        notDownBlock,
        unreadable,
        truncated,
        since,
      };
    }

    // One range read replaces one point lookup per candidate; the window is
    // CAPTURE_KEY_SLACK_MS (one bucket + one tick), which is the exact bound —
    // see its note above.
    const existing = await ctx.db
      .query("downBlockShadow")
      .withIndex("by_decisionAt", (q) => q.gte("decisionAt", since - CAPTURE_KEY_SLACK_MS))
      .take(CAPTURE_KEY_ROWS);
    const keys = new Set(existing.map((r) => r.key));

    let inserted = 0;
    let existingCount = 0;
    for (const c of candidates) {
      if (keys.has(c.key)) {
        existingCount++;
        continue;
      }
      const r = c.row;
      await ctx.db.insert("downBlockShadow", {
        key: c.key,
        pair: r.pair,
        side: r.side,
        signalBarClose: c.barClose,
        decisionAt: r.timestamp,
        resolveAt: c.barClose + WINDOW_MS,
        status: "open",
        shortScore: Number(r.shortScore ?? 0),
        longScore: Number(r.longScore ?? 0),
        flowBias: Number(r.flowBias ?? 0),
        rsi7: typeof r.shadowRsi7 === "number" ? r.shadowRsi7 : undefined,
        btcSlopePct: cache?.slopePct,
        // FINE-TUNE AXES (2026-10-28): fixed at capture time from the same
        // cached verdict the gate read, so depth/direction cannot drift later.
        btcRegimeRunBars: typeof cache?.runBars === "number" ? cache.runBars : undefined,
        btcSlopeDeltaPct:
          typeof cache?.slopeDeltaPct === "number" ? cache.slopeDeltaPct : undefined,
        // 4H PARTICIPATION (2026-11-06, record-only): snapshot the same closed
        // bar the regime verdict used. These fields never feed a gate.
        btcQuoteVolume:
          typeof cache?.quoteVolume === "number" ? cache.quoteVolume : undefined,
        btcVolumeRatio20:
          typeof cache?.volumeRatio20 === "number" ? cache.volumeRatio20 : undefined,
        btcCloseLocation:
          typeof cache?.closeLocation === "number" ? cache.closeLocation : undefined,
        // FAST EMA (2026-11-06, record-only): the same cached 4h snapshot. No
        // gate, entry or size reads these.
        btcFastEma: typeof cache?.fastEma === "number" ? cache.fastEma : undefined,
        btcFastEmaSlopePct:
          typeof cache?.fastEmaSlopePct === "number" ? cache.fastEmaSlopePct : undefined,
        btcFastSlowSpreadPct:
          typeof cache?.fastSlowSpreadPct === "number" ? cache.fastSlowSpreadPct : undefined,
        btcPriceVsFastPct:
          typeof cache?.priceVsFastPct === "number" ? cache.priceVsFastPct : undefined,
        // Anti-chase readings, copied from the decision row so the split is
        // fixed at capture time and cannot drift with later price.
        emaSpreadPct:
          typeof r.emaFast === "number" &&
          typeof r.emaSlow === "number" &&
          Number.isFinite(r.emaFast) &&
          Number.isFinite(r.emaSlow) &&
          r.emaSlow > 0
            ? ((r.emaFast - r.emaSlow) / r.emaSlow) * 100
            : undefined,
        h4RangePct:
          typeof r.shadowH4RangePct === "number" && Number.isFinite(r.shadowH4RangePct)
            ? r.shadowH4RangePct
            : undefined,
        veto: String(r.veto ?? ""),
        gate: c.gate,
        attempts: 0,
      });
      keys.add(c.key); // a duplicate inside this batch must not insert twice
      inserted++;
    }

    return {
      skipped: null,
      regime: cache?.regime ?? null,
      scanned: rows.length,
      inserted,
      existing: existingCount,
      notDownBlock,
      unreadable,
      truncated,
      since,
    };
  },
});

/** What one capture pass did — also the cron's log line. */
type CaptureSummary = {
  skipped: string | null;
  regime: string | null;
  scanned: number;
  inserted: number;
  existing: number;
  notDownBlock: number;
  unreadable: number;
  truncated: boolean;
  since: number;
};

/**
 * The CRON entry for capture — stamps liveness, then runs the DB-only mutation.
 *
 * A mutation cannot record a heartbeat (the recorder is a mutation, and only an
 * action can call one across the function boundary — see src/lib/heartbeat.ts),
 * so the stamp has to come from an action. Without this the panel would
 * show no row at all for the job that decides whether the forward record keeps
 * collecting: a dead capture and a quiet tape look identical on the card, which
 * is exactly what the heartbeat exists to separate. The stamp is written before
 * the delegate runs, so a pass that then throws still proves the clock fired.
 */
export const captureDownBlockCron = internalAction({
  args: {},
  handler: async (ctx): Promise<CaptureSummary> => {
    await ctx.runMutation(internal.heartbeat.record, { job: "down-block-shadow-capture" }).catch(
      () => {},
    );
    return await ctx.runMutation(internal.downBlockShadow.captureDownBlockSignals, {});
  },
});

/** Open rows whose 4h window has closed, oldest first (no starvation). */
export const getDue = internalQuery({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const limit = Math.min(Math.max(args.limit ?? 40, 1), 80);
    return await ctx.db
      .query("downBlockShadow")
      .withIndex("by_status_resolveAt", (q) => q.eq("status", "open").lte("resolveAt", Date.now()))
      .take(limit);
  },
});

/** Write the settle pass. Rows with `result` unset and `unresolved` false retry. */
export const settle = internalMutation({
  args: {
    results: v.array(
      v.object({
        id: v.id("downBlockShadow"),
        attempts: v.number(),
        unresolved: v.optional(v.boolean()),
        entryPx: v.optional(v.number()),
        result: v.optional(v.string()),
        r: v.optional(v.number()),
        mfePct: v.optional(v.number()),
        maePct: v.optional(v.number()),
        markPct: v.optional(v.number()),
        settlePx: v.optional(v.number()),
        barsUsed: v.optional(v.number()),
      }),
    ),
  },
  handler: async (ctx, args) => {
    const now = Date.now();
    let settled = 0;
    let waiting = 0;
    let dropped = 0;
    for (const r of args.results) {
      if (r.unresolved) {
        await ctx.db.patch(r.id, { status: "settled", result: "unresolved", settledAt: now, attempts: r.attempts });
        dropped++;
        continue;
      }
      if (!r.result) {
        await ctx.db.patch(r.id, { attempts: r.attempts });
        waiting++;
        continue;
      }
      await ctx.db.patch(r.id, {
        status: "settled",
        result: r.result,
        r: r.r,
        mfePct: r.mfePct,
        maePct: r.maePct,
        markPct: r.markPct,
        settlePx: r.settlePx,
        barsUsed: r.barsUsed,
        entryPx: r.entryPx,
        settledAt: now,
        attempts: r.attempts,
      });
      settled++;
    }
    return { settled, waiting, dropped };
  },
});

/**
 * Settle what is due. One klines fetch per PAIR (not per row): a pair can hold
 * several due buckets, and every one of them is scored from the same series.
 */
/** What one row's settle attempt reports back to the mutation. */
type SettleResult = {
  id: Doc<"downBlockShadow">["_id"];
  attempts: number;
  unresolved?: boolean;
  entryPx?: number;
  result?: string;
  r?: number;
  mfePct?: number;
  maePct?: number;
  markPct?: number;
  settlePx?: number;
  barsUsed?: number;
};

export const resolveDownBlockShadow = internalAction({
  args: {},
  handler: async (ctx) => {
    // Liveness first (src/lib/heartbeat.ts): a settle pass that finds nothing due
    // is still a live clock, and a stalled resolver is otherwise invisible — the
    // card would just show an ever-growing "open" count with no reason given.
    await ctx
      .runMutation(internal.heartbeat.record, { job: "down-block-shadow-resolve" })
      .catch(() => {});

    // Explicit annotation: without it the return type of this action depends on
    // the query's own generated return type and TS reports a circular inference.
    const due: Doc<"downBlockShadow">[] = await ctx.runQuery(internal.downBlockShadow.getDue, {});
    if (!due.length) return { due: 0, resolved: 0, fetched: 0, pending: 0, dropped: 0 };

    const byPair = new Map<string, Doc<"downBlockShadow">[]>();
    for (const row of due) byPair.set(row.pair, [...(byPair.get(row.pair) ?? []), row]);

    let resolved = 0;
    let pending = 0;
    let dropped = 0;
    let fetched = 0;
    for (const [pair, rows] of byPair) {
      let bars: Kline[] | null = null;
      try {
        bars = await relayKlines(ctx, pair, "15m", RESOLVE_BARS);
        fetched++;
      } catch {
        bars = null; // transport failure: retry next hour, never guess
      }

      const results: SettleResult[] = [];
      const giveUp = (row: Doc<"downBlockShadow">) => {
        const attempts = (row.attempts ?? 0) + 1;
        // A row at the attempt ceiling is CLOSED, not pending — the old counter
        // reported it as waiting, so a run that dropped rows looked like a run
        // that merely hadn't settled them yet.
        const unresolved = attempts >= MAX_ATTEMPTS;
        results.push({ id: row._id, attempts, unresolved });
        if (unresolved) dropped++;
        else pending++;
      };

      for (const row of rows) {
        if (!bars || !bars.length) {
          giveUp(row);
          continue;
        }
        const idx = bars.findIndex((b) => b.closeTime === row.signalBarClose);
        if (idx < 0) {
          // The bar is outside the fetched window (delisted pair, long outage).
          // `resolveAt` was 4h after the bar, so this is exceptional.
          giveUp(row);
          continue;
        }
        const entryPx = bars[idx]!.close;
        const window = bars
          .slice(idx + 1, idx + 1 + FORWARD_WINDOW_BARS)
          .filter((b) => b.isClosed !== false);
        // A short window means bars are MISSING, not that the window is still
        // open — resolveAt already sits past the 16th bar's close. Wait rather
        // than settle a `time` mark on a partial window: MEXC backfills gaps,
        // and a short window can only under-report a stop or a target.
        if (window.length < FORWARD_WINDOW_BARS) {
          giveUp(row);
          continue;
        }
        const score = scoreForwardBracket(row.side === "LONG" ? "LONG" : "SHORT", entryPx, window);
        if (!score) {
          giveUp(row);
          continue;
        }
        results.push({
          id: row._id,
          attempts: (row.attempts ?? 0) + 1,
          entryPx,
          result: score.result,
          r: score.r,
          mfePct: score.mfePct,
          maePct: score.maePct,
          markPct: score.markPct,
          settlePx: score.settlePx,
          barsUsed: score.barsUsed,
        });
        resolved++;
      }
      if (results.length) await ctx.runMutation(internal.downBlockShadow.settle, { results });
    }

    return { due: due.length, resolved, fetched, pending, dropped };
  },
});

/**
 * THE FORWARD RECORD — settled rows only.
 *
 * Cohorts are pre-committed because they are the question that matters: the
 * DOWN-BLOCK fires before the SHORT flow gate, so most SHORT refusals would ALSO
 * have died one step later on a silent flow window. Splitting SHORT rows into
 * `flow-confirmed` and `silent` shows whether the block is doing real work or
 * merely getting there first.
 *
 * That split is SHORT-ONLY (2026-10-25 audit): the flow gate is short-only, so a
 * LONG refusal cannot die at it. The first cut filtered the whole cohort on
 * `flowBias < 0` and labelled the result "the honest one" — which mixed 21%
 * LONGs into a cohort about a gate they never reach. See shortFlowConfirmed.
 *
 * Split from the tail ON PURPOSE (2026-10-25 audit). One reactive query over
 * the newest rows re-read the whole window on every CAPTURE insert — 96×/day
 * against a table that gains up to 480 rows/day. This query's read set is
 * settled rows, so it only re-runs when a settle lands (hourly); the live tail
 * (`getDownBlockTail`) is the cheap part that rides the capture.
 *
 * The read is bounded and says so via `truncated`: a pre-registered test must
 * never quietly turn into "the last N rows".
 */
export const getDownBlockForward = query({
  args: {},
  handler: async (ctx) => {
    const settledRows = await ctx.db
      .query("downBlockShadow")
      .withIndex("by_status_resolveAt", (q) => q.eq("status", "settled"))
      .order("desc")
      .take(SETTLED_LIMIT);

    const settled = settledRows.filter((r) => typeof r.r === "number");
    const unresolved = settledRows.filter((r) => r.result === "unresolved").length;

    // PRE-REGISTERED BASIS (2026-11-07, corrected). `refused` is every row the
    // GATE turned away: the cohort every number below has always described, and
    // the only one the verdict may read. A row captured while the gate was
    // switched off (`gate === "passed"`) is evidence about what the block COST,
    // not a refusal it made — letting it into `all` would silently redefine the
    // pre-registered test mid-run, which is the one thing a forward record must
    // never do. `gatePassed` below carries that cohort as its own row.
    const refused = settled.filter((r) => r.gate !== "passed");
    const all = summarizeCohort(refused as any);
    const shorts = summarizeCohort(refused.filter((r) => r.side === "SHORT") as any);
    const longs = summarizeCohort(refused.filter((r) => r.side === "LONG") as any);
    const confirmed = summarizeCohort(refused.filter(shortFlowConfirmed) as any);
    const silent = summarizeCohort(refused.filter(shortFlowSilent) as any);
    // ANTI-CHASE SPLIT (2026-10-26): the aggregate hides the losers — see
    // shortAntiChaseCohort's note. Rows captured before the split existed carry
    // neither reading and land in neither cohort, so these start later than
    // `shorts`; the card states that with their smaller bucket counts.
    // WHICH SIDE OF THE SWITCH (2026-11-07, record-only). `refused` is the
    // pre-registered cohort the verdict reads; `passed` is what the block cost
    // while it was switched off. Comparing the two is the whole point of a
    // disabled experiment, and the pre-registered `all`/verdict still read only
    // what the gate did.
    const gateRefused = summarizeCohort(refused as unknown as ForwardRowLike[]);
    const gatePassed = summarizeCohort(settled.filter((r) => r.gate === "passed") as unknown as ForwardRowLike[]);
    const antiChaseClean = summarizeCohort(
      refused.filter((r) => shortAntiChaseCohort(r) === "clean"),
    );
    const antiChaseExtended = summarizeCohort(
      refused.filter((r) => shortAntiChaseCohort(r) === "extended"),
    );

    // FINE-TUNE CUTS (2026-10-28). Both splits are SIDE-AWARE and returned as
    // one row per band so the card can price the block's own refusal cohort on
    // the axes the replay found. Rows captured before this date carry neither
    // reading, so these totals start later than `all` — the card says so.
    const byCut = (match: (r: (typeof settled)[number]) => boolean, band: string) => ({
      band,
      short: summarizeCohort(refused.filter((r) => r.side === "SHORT" && match(r)) as any),
      long: summarizeCohort(refused.filter((r) => r.side === "LONG" && match(r)) as any),
    });
    const depth = DEPTH_BANDS.map((b) =>
      byCut((r) => depthBand(r.btcRegimeRunBars) === b.label, `run ${b.label}`),
    );
    const slope = (["falling", "flat", "rising"] as const).map((dir) =>
      byCut((r) => slopeDirectionBand(r.btcSlopeDeltaPct) === dir, `slope ${dir}`),
    );

    return {
      firstAt: settledRows.length ? settledRows[settledRows.length - 1]!.decisionAt : null,
      lastAt: settledRows.length ? settledRows[0]!.decisionAt : null,
      truncated: settledRows.length >= SETTLED_LIMIT,
      unresolved,
      all,
      shorts,
      longs,
      confirmed,
      silent,
      antiChaseClean,
      antiChaseExtended,
      gateRefused,
      gatePassed,
      depth,
      slope,
      verdict: forwardVerdict(all),
      verdictConfirmed: forwardVerdict(confirmed),
    };
  },
});

/**
 * DEEP-RUN SLOPE REVERSAL WATCH (2026-11-05) — read-only.
 *
 * The 2026-10-29 reference event is the reason this exists: two adjacent 4h
 * buckets, 28–29 bars into the down run, where the slope stopped falling. The
 * block's LONG refusals won +52.47R and its SHORT refusals lost −34.38R, a net
 * +18.10R cost to the block. One broad reversal, not an edge.
 *
 * This query groups settled rows that pass deepRunSlopeReversal by 4h bucket so
 * the card can show whether a similar cluster is recurring. Flat (the 10/29
 * shape) and rising (a turn) are returned separately: combining them would hide
 * the rare stall inside the much larger rising cohort. It is deliberately
 * separate from getDownBlockForward: the reference event is outside that
 * query's 1,200-row window, and a watch must not enlarge the pre-registered
 * test's read set. Nothing here feeds a gate, a size or an entry.
 */
export const getDownBlockReversals = query({
  args: {},
  handler: async (ctx) => {
    const rows = await ctx.db
      .query("downBlockShadow")
      .withIndex("by_status_resolveAt", (q) => q.eq("status", "settled"))
      .order("desc")
      .take(REVERSAL_LIMIT);

    const scored = rows.filter((r) => typeof r.r === "number" && deepRunSlopeReversal(r));
    const flat = scored.filter((r) => slopeDirectionBand(r.btcSlopeDeltaPct) === "flat");
    const rising = scored.filter((r) => slopeDirectionBand(r.btcSlopeDeltaPct) === "rising");
    const byBucket = new Map<number, Doc<"downBlockShadow">[]>();
    for (const r of scored) {
      const bucket = forwardBucket(r.signalBarClose);
      byBucket.set(bucket, [...(byBucket.get(bucket) ?? []), r]);
    }

    const buckets = [...byBucket.entries()]
      .map(([bucketAt, bucketRows]) => {
        const rs = bucketRows.map((r) => r.r as number);
        const longs = bucketRows.filter((r) => r.side === "LONG");
        const shorts = bucketRows.filter((r) => r.side === "SHORT");
        const runs = bucketRows
          .map((r) => r.btcRegimeRunBars)
          .filter((n): n is number => typeof n === "number" && Number.isFinite(n));
        const latest = bucketRows[0]!;
        const direction = slopeDirectionBand(latest.btcSlopeDeltaPct);
        return {
          bucketAt,
          direction: direction === "rising" ? "rising" : "flat",
          n: bucketRows.length,
          netR: rs.reduce((a, b) => a + b, 0),
          meanR: rs.reduce((a, b) => a + b, 0) / rs.length,
          winRate: (100 * rs.filter((r) => r > 0).length) / rs.length,
          longN: longs.length,
          longNetR: longs.reduce((a, r) => a + (r.r as number), 0),
          shortN: shorts.length,
          shortNetR: shorts.reduce((a, r) => a + (r.r as number), 0),
          slopeDeltaPct: typeof latest.btcSlopeDeltaPct === "number" ? latest.btcSlopeDeltaPct : null,
          runBarsMin: runs.length ? Math.min(...runs) : null,
          runBarsMax: runs.length ? Math.max(...runs) : null,
        };
      })
      .sort((a, b) => a.bucketAt - b.bucketAt);

    return {
      window: REVERSAL_LIMIT,
      truncated: rows.length >= REVERSAL_LIMIT,
      firstAt: rows.length ? rows[rows.length - 1]!.decisionAt : null,
      lastAt: rows.length ? rows[0]!.decisionAt : null,
      all: summarizeCohort(scored as any),
      flat: summarizeCohort(flat as any),
      rising: summarizeCohort(rising as any),
      long: summarizeCohort(scored.filter((r) => r.side === "LONG") as any),
      short: summarizeCohort(scored.filter((r) => r.side === "SHORT") as any),
      bucketCount: buckets.length,
      buckets: buckets.slice(-REVERSAL_RECENT_BUCKETS),
    };
  },
});

/**
 * THE MONITOR STATE (2026-10-28) — collecting, draining, parked, or stale.
 *
 * The capture job already returns without scanning while the label is not
 * `down`; this query is what makes that pause VISIBLE, so a deliberate park
 * cannot be mistaken for a dead cron and the operator never has to toggle
 * anything by hand. The state is derived from the same cached verdict the gate
 * reads (label + run length), so it resumes on its own at the next `down` bar.
 *
 * Freshness is computed with the CAPTURE job's own predicate (`btcRegimeCacheValid`),
 * not a looser one: capture falls through and still scans on a stale cache, so this
 * query must report `stale` in that window instead of claiming `parked`.
 *
 * Small and bounded: one regime doc, the open rows (≤ OPEN_LIMIT), and the
 * newest row. Nothing here reads the settled record.
 */
export const getDownBlockMonitor = query({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    const cache = await ctx.db.query("btcRegimeCache").first();
    const openRows = await ctx.db
      .query("downBlockShadow")
      .withIndex("by_status_resolveAt", (q) => q.eq("status", "open"))
      .take(OPEN_LIMIT);
    const newest = await ctx.db
      .query("downBlockShadow")
      .withIndex("by_decisionAt")
      .order("desc")
      .first();

    const label = cache?.regime ?? null;
    // Same predicate as captureDownBlockSignals' skip guard. A stale verdict
    // never skips the scan, so `parked` would be a false claim there.
    const regimeFresh =
      cache != null && btcRegimeCacheValid(cache.barOpenTime, now, BTC_REGIME_TF_MS);
    const state = monitorState(label, openRows.length, regimeFresh);
    return {
      state,
      label,
      regimeFresh,
      /** Recent 4h labels as runs (oldest → newest) — the park/resume sequence. */
      runs: (cache?.recentRuns ?? []).slice(-10),
      slopePct: typeof cache?.slopePct === "number" ? cache.slopePct : null,
      runBars: typeof cache?.runBars === "number" ? cache.runBars : null,
      // Record-only fast EMA from the same cached closed bar.
      ema: typeof cache?.ema === "number" ? cache.ema : null,
      fastEma: typeof cache?.fastEma === "number" ? cache.fastEma : null,
      fastEmaSlopePct:
        typeof cache?.fastEmaSlopePct === "number" ? cache.fastEmaSlopePct : null,
      fastSlowSpreadPct:
        typeof cache?.fastSlowSpreadPct === "number" ? cache.fastSlowSpreadPct : null,
      priceVsFastPct:
        typeof cache?.priceVsFastPct === "number" ? cache.priceVsFastPct : null,
      // Record-only 4h participation from the same cached closed bar.
      quoteVolume: typeof cache?.quoteVolume === "number" ? cache.quoteVolume : null,
      volumeRatio20: typeof cache?.volumeRatio20 === "number" ? cache.volumeRatio20 : null,
      closeLocation: typeof cache?.closeLocation === "number" ? cache.closeLocation : null,
      /** When the CURRENT label began — null unless genuinely paused. */
      since:
        state === "draining" || state === "parked"
          ? regimeFlipAt(cache?.barOpenTime, cache?.runBars)
          : null,
      open: openRows.length,
      openAtLeast: openRows.length >= OPEN_LIMIT,
      lastRecordAt: newest?.decisionAt ?? null,
    };
  },
});

/**
 * THE LIVE TAIL — what is waiting, and the newest decisions.
 *
 * Bounded on both sides (240 open, 14 recent) so a capture insert re-runs a
 * ~250-document read instead of the whole record. `openAtLeast` says the count
 * is a floor, because a backlog that big is itself the finding.
 */
export const getDownBlockTail = query({
  args: {},
  handler: async (ctx) => {
    const open = await ctx.db
      .query("downBlockShadow")
      .withIndex("by_status_resolveAt", (q) => q.eq("status", "open"))
      .take(OPEN_LIMIT);
    const recent = await ctx.db
      .query("downBlockShadow")
      .withIndex("by_decisionAt")
      .order("desc")
      .take(RECENT_LIMIT);

    return {
      open: open.length,
      openAtLeast: open.length >= OPEN_LIMIT,
      lastPrintAt: recent[0]?.decisionAt ?? null,
      recent: recent.map((r) => ({
        _id: r._id,
        pair: r.pair,
        side: r.side,
        signalBarClose: r.signalBarClose,
        decisionAt: r.decisionAt,
        status: r.status,
        result: r.result ?? null,
        r: r.r ?? null,
        mfePct: r.mfePct ?? null,
        maePct: r.maePct ?? null,
        entryPx: r.entryPx ?? null,
        shortScore: r.shortScore,
        flowBias: r.flowBias,
      })),
    };
  },
});
