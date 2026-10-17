/**
 * LAYER 1 — Market Data Engine
 *
 * Fetches live MEXC data and computes fast-moving metrics:
 *   - Order Book Imbalance (20-level depth)
 *   - Trade Flow Bias (5s aggressive buy/sell)
 *   - Spread quality
 *   - ATR(14) volatility
 *   - Candle range
 *   - Funding rate
 *   - 24h volume
 *
 * Runs every 5 min via cron. Results are stored as ONE `layer1Ticks` doc
 * per tick (all pairs in a single write — the 20-per-pair marketMetrics
 * upserts were the biggest function-call line on the free-tier meter).
 * Layer 2 (strategyEngine.ts) reads the newest layer1Ticks doc.
 *
 * Uses shared fetchers from src/lib/mexc/mexcFetchers.ts.
 */

import { v } from "convex/values";
import { action, mutation, query } from "./_generated/server";
import { api, internal } from "./_generated/api";
import type { ActionCtx } from "./_generated/server";
import {
  relayAllTickers,
  relayContractSize,
  relayDepth,
  relayFundingWithStatus,
  relayKlines,
  relayRecentTrades,
  relayTicker,
} from "./marketFetch";
import {
  computeBookMetrics,
  computeDepthChurn,
  computeFlowMetrics,
  computeAtrPct,
  computeCandleRangePct,
  churnWindowBars,
} from "../lib/mexc/metrics";
import { tryAcquireLease } from "../lib/strategy-utils";

// The tracked universe lives in one shared module (src/lib/tracked-pairs.ts)
// — the backend scanner AND the frontend's Manual Entry picker import it, so
// the picker can never drift from what the crons scan (and the client never
// needs a Convex round-trip to learn the list).
import { LAYER1_PAIRS } from "../lib/tracked-pairs";

// Batch size for MEXC API calls (avoid rate limits)
const BATCH_SIZE = 4;
const BATCH_DELAY_MS = 300;

// Slow-variable cache TTLs (2026-09): funding rates change ~every 8h and
// contract sizes almost never — re-fetching both for all 20 pairs every 5 min
// was ~40 wasted MEXC calls per tick (~33% of Layer 1's network meter). The
// singleton layer1Cache doc holds per-pair entries with these TTLs; only stale
// pairs get re-fetched.
const FUNDING_TTL_MS = 8 * 60 * 60 * 1000;
const CONTRACT_TTL_MS = 24 * 60 * 60 * 1000;
// Bump this when the funding endpoint/normalization changes. Each cached
// entry is then revalidated once, while a legitimate zero rate remains valid.
const FUNDING_CACHE_VERSION = 3;

// Run-guard lease (2026-09): marketDataTick (~100+ MEXC calls + batch delays)
// can outlast the 5-min cron cadence on a slow API day, and the next fire
// would overlap and re-fetch everything. Same lease pattern as strategyTick:
// TTL above the cadence so at most one cron fire is skipped, and a crashed
// tick's lease auto-expires (see acquireLayer1TickLock).
const L1_TICK_LEASE_MS = 8 * 60 * 1000;

// ── Compute Metrics for One Pair ──

async function computeMetricsForPair(
  ctx: Pick<ActionCtx, "runAction">,
  coin: string,
  cachedFunding: number | undefined,
  cachedContractSize: number | undefined,
  cachedTicker: { last: number; volume24: number } | undefined,
  // `fetchedAt` is the previous ladder's own stamp, and it is what makes the
  // churn window CORRECT rather than assumed — see churnWindowBars.
  prevLadder: { bids: number[][]; asks: number[][]; fetchedAt?: number } | undefined,
): Promise<{
  pair: string;
  spreadPct: number;
  imbalance: number;
  flowBias: number;
  flowValid?: boolean; // false = empty 5s flow window (see metrics.ts)
  fundingRate: number;
  fundingValid: boolean;
  contractSize: number;
  atrPct: number;
  candleRangePct: number;
  vol24h: number;
  churnPct: number | undefined;
  churnRatio: number | undefined;
  churnTradedUsd: number | undefined;
  /** The window the churn divisor actually covered, in minutes. */
  churnWindowMin: number | undefined;
  depthBids: number[][];
  depthAsks: number[][];
  fetchedAt: number;
} | null> {
  try {
    // Funding + contract size come from the slow-variable cache when fresh
    // (8h / 24h TTLs); undefined means stale/missing → fetch now. Ticker
    // (last/volume24) comes from the batch universe snapshot (2026-09-10);
    // undefined = snapshot failed this tick → per-pair fetch fallback. The
    // remaining fast-moving fetches (depth/trades/klines) run every tick.
    const [depth, trades, klines, ticker, funding, contractSize] = await Promise.all([
      relayDepth(ctx, coin),
      relayRecentTrades(ctx, coin),
      relayKlines(ctx, coin, "1m", 100),
      cachedTicker !== undefined
        ? Promise.resolve(cachedTicker)
        : relayTicker(ctx, coin),
      cachedFunding !== undefined
        ? Promise.resolve({ rate: cachedFunding, ok: true })
        : relayFundingWithStatus(ctx, coin),
      cachedContractSize !== undefined ? Promise.resolve(cachedContractSize) : relayContractSize(ctx, coin),
    ]);

    const book = computeBookMetrics(depth.bids, depth.asks, contractSize);
    const flow = computeFlowMetrics(trades);
    const atrPctVal = computeAtrPct(klines, 14);
    const lastCandle = klines[klines.length - 1];
    const rangePct = lastCandle ? computeCandleRangePct(lastCandle) : 0;

    // Persist only what the strategy engine actually reads. The intermediate
    // fields (bestBid/ask, depths, 5s buy/sell, lastPrice, klineCount) are
    // still computed in-memory to derive spread/imbalance/flowBias, but
    // storing them just bloated every doc read+write by ~25% for zero use.
    // DEPTH CHURN (2026-09-16): diff vs the previous tick's ladder ÷ the
    // traded notional OVER THE SAME WINDOW.
    // Fail-open: no previous ladder → undefined (engine treats as no signal).
    let churnPct: number | undefined;
    let churnRatio: number | undefined;
    // Traded notional (USDT) over the churn window: trailing CLOSED 1m bars
    // covering the ACTUAL gap since the previous ladder, not a hardcoded 5.
    // `vol` is contracts (× price × contractSize → USDT); `amount` would
    // double-convert. Computed once, reused for both churnRatio and
    // churnTradedUsd. Before 2026-09-22 this was a fixed `slice(-5)`, which
    // silently inflated the ratio whenever a tick was skipped (the run-guard
    // lease skips the successor of a slow run) and would have tripled it on
    // any cadence change — see churnWindowBars.
    let churnTradedUsd: number | undefined;
    let churnWindowMin: number | undefined;
    if (prevLadder && prevLadder.bids.length + prevLadder.asks.length > 0) {
      const windowBars = churnWindowBars(
        prevLadder.fetchedAt ? Date.now() - prevLadder.fetchedAt : NaN,
        klines.length,
      );
      churnWindowMin = windowBars;
      const tradedNotional = klines
        .slice(-windowBars)
        .reduce((s, k) => s + k.close * k.volume * contractSize, 0);
      const churn = computeDepthChurn(
        {
          bids: prevLadder.bids.map(([price, size]) => ({ price, size })),
          asks: prevLadder.asks.map(([price, size]) => ({ price, size })),
        },
        depth,
        contractSize,
        tradedNotional,
      );
      if (churn) {
        churnPct = churn.churnPct;
        churnRatio = churn.churnRatio;
        churnTradedUsd = tradedNotional;
      }
    }
    return {
      pair: coin,
      spreadPct: book.spreadPct,
      imbalance: book.imbalance,
      flowBias: flow.bias,
      // SILENCE vs BALANCE (2026-09-22): `false` means the 5s flow window
      // caught no trades, so flowBias is the 0 default rather than a reading.
      // Without this the engine cannot distinguish "balanced flow" from "no
      // data", and the short-flow gate was vetoing on the latter.
      flowValid: flow.valid,
      fundingRate: funding.rate,
      fundingValid: funding.ok,
      contractSize,
      atrPct: atrPctVal,
      candleRangePct: rangePct,
      vol24h: ticker.volume24,
      churnPct,
      churnRatio,
      churnTradedUsd,
      churnWindowMin,
      depthBids: depth.bids.map((l) => [l.price, l.size]),
      depthAsks: depth.asks.map((l) => [l.price, l.size]),
      fetchedAt: Date.now(),
    };
  } catch {
    return null; // never block Layer 1 on a single pair failure
  }
}

// ── Queries ──
// Layer 1 single source of truth is the NEWEST layer1Ticks doc (one write per
// tick, all pairs). The old per-pair marketMetrics table is legacy — the cron
// no longer writes there; rows are drained by cleanup:pruneMarketMetrics.

export const getLatestLayer1Tick = query({
  args: {},
  handler: async (ctx) => {
    return await ctx.db
      .query("layer1Ticks")
      .withIndex("by_timestamp")
      .order("desc")
      .first();
  },
});

/**
 * Depth-churn gauges for one pair at a specific moment (2026-09-23).
 *
 * The batched L1 export (exportLayer1Ticks) carries only the nine scoring
 * fields, so the churn gauges were unreachable by time — which is why the
 * live book could record churn at entry (from the scan's own metrics) but had
 * no way to record it at the close. This resolves the newest tick at or before
 * `atMs` and returns that pair's churn trio, so a backfill that runs hours
 * later still reads the window the close actually saw rather than today's tape.
 * Returns null when the tick or the pair's reading is absent — a missing
 * reading is never rendered as zero.
 */
export const getLayer1ChurnAt = query({
  args: { pair: v.string(), atMs: v.number() },
  handler: async (ctx, args) => {
    const tick: any = await ctx.db
      .query("layer1Ticks")
      .withIndex("by_timestamp", (q) => q.lte("timestamp", args.atMs))
      .order("desc")
      .first();
    const m: any = tick?.metrics?.[args.pair];
    if (!m) return null;
    return {
      timestamp: tick.timestamp,
      churnPct: m.churnPct,
      churnRatio: m.churnRatio,
      churnTradedUsd: m.churnTradedUsd,
      churnWindowMin: m.churnWindowMin,
    };
  },
});

export const getMarketMetrics = query({
  args: { pair: v.string() },
  handler: async (ctx, args) => {
    const tick = await ctx.db
      .query("layer1Ticks")
      .withIndex("by_timestamp")
      .order("desc")
      .first();
    const m = tick?.metrics?.[args.pair];
    if (m) return { pair: args.pair, ...m, fetchedAt: tick.timestamp };
    return null;
  },
});

export const getAllMarketMetrics = query({
  args: {},
  handler: async (ctx) => {
    const tick = await ctx.db
      .query("layer1Ticks")
      .withIndex("by_timestamp")
      .order("desc")
      .first();
    if (!tick) return [];
    return Object.entries(tick.metrics).map(([pair, m]) => ({
      pair,
      ...m,
      fetchedAt: tick.timestamp,
    }));
  },
});

export const getStaleMetrics = query({
  args: { maxAgeMs: v.number() },
  handler: async (ctx, args) => {
    const cutoff = Date.now() - args.maxAgeMs;
    const all = await ctx.db.query("marketMetrics").collect();
    return all.filter((m) => m.fetchedAt < cutoff);
  },
});

/**
 * EXPORT THE L1 SNAPSHOT ARCHIVE for the entry audit (2026-09-11).
 *
 * The entry score is dominated by the ±22-point order-book-imbalance and
 * taker-flow terms. Those inputs only ever exist as live 5-min snapshots, so
 * the entry has always been described as "untestable" — but cleanup.ts keeps
 * layer1Ticks for 60 days (L1_MAX_AGE_MS), so 60 days of the full entry
 * function IS reconstructable. This query is the bridge: it pages the raw
 * ticks out in a COMPACT payload so a lab script can join them to 15m candles
 * and score with the real computeLayer2Signal.
 *
 * Compact shape (keeps the payload ~10x smaller than the raw docs):
 *   rows: [ timestamp, [ [pair, imbalance, flowBias, spreadPct, atrPct,
 *                         candleRangePct, vol24h, fundingRate, fundingValid], ... ] ]
 * fundingValid is 0/1 (Convex numbers) so the caller can apply
 * resolveFundingRate()'s fail-closed rule without a second field.
 *
 * Page with `nextStart` until it returns null. Ascending order so a single
 * pass produces a sorted tick series. Bounded take() keeps every call under
 * the read limit; the lab walks days, not the whole window at once.
 */
export const exportLayer1Ticks = query({
  args: {
    startMs: v.number(),
    endMs: v.number(),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const limit = Math.min(Math.max(args.limit ?? 288, 1), 576);
    const docs = await ctx.db
      .query("layer1Ticks")
      .withIndex("by_timestamp", (q) =>
        q.gte("timestamp", args.startMs).lt("timestamp", args.endMs),
      )
      .order("asc")
      .take(limit);
    const rows = docs.map((r) => [
      r.timestamp,
      Object.entries(r.metrics).map(([pair, m]) => {
        const x = m as any;
        return [
          pair,
          x.imbalance,
          x.flowBias,
          x.spreadPct,
          x.atrPct,
          x.candleRangePct,
          x.vol24h,
          x.fundingRate,
          x.fundingValid === true ? 1 : 0,
        ];
      }),
    ]);
    const last = docs.length > 0 ? docs[docs.length - 1].timestamp : null;
    return {
      rows,
      count: docs.length,
      nextStart:
        docs.length === limit && last != null && last + 1 < args.endMs
          ? last + 1
          : null,
    };
  },
});

// ── Mutations ──

/**
 * Legacy (2026-09): one row per pair, called 20× per tick — the big
 * function-call line. Kept for manual/backfill tooling; the cron no longer
 * calls it. The batched path is recordLayer1Tick below.
 */
export const upsertMarketMetrics = mutation({
  args: {
    pair: v.string(),
    spreadPct: v.number(),
    imbalance: v.number(),
    flowBias: v.number(),
    fundingRate: v.number(),
    atrPct: v.number(),
    candleRangePct: v.number(),
    vol24h: v.number(),
    fetchedAt: v.number(),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("marketMetrics")
      .withIndex("by_pair", (q) => q.eq("pair", args.pair))
      .first();
    if (existing) {
      await ctx.db.patch(existing._id, args);
    } else {
      await ctx.db.insert("marketMetrics", args);
    }
  },
});

/**
 * OI context for an entry (2026-09-09): the pair's newest OI snapshot from
 * the layer1Ticks series and the oldest snapshot within the trailing ~4h
 * window, plus the % change between them. The engine calls this once per
 * actual entry (not per scan) — one indexed read. Null fields when the
 * series doesn't cover the pair yet (first 4h after deploy).
 */
export const getOiContext = query({
  args: { pair: v.string() },
  handler: async (ctx, args) => {
    const now = Date.now();
    const windowStart = now - 4 * 3600 * 1000 - 15 * 60 * 1000; // 4h + slack
    const ticks = await ctx.db
      .query("layer1Ticks")
      .withIndex("by_timestamp", (q) => q.gte("timestamp", windowStart))
      .order("asc")
      .collect();
    let oiNow: number | undefined;
    let oi4hAgo: number | undefined;
    let oi4hAgoAt = 0;
    for (const t of ticks) {
      const oi = t.metrics?.[args.pair]?.oi;
      if (typeof oi !== "number" || oi <= 0) continue;
      if (oi4hAgo === undefined) {
        oi4hAgo = oi;
        oi4hAgoAt = t.timestamp;
      }
      oiNow = oi;
    }
    if (oiNow == null || oi4hAgo == null || oi4hAgo <= 0) {
      return { oiNow: oiNow ?? null, oi4hAgo: null, deltaPct: null };
    }
    const deltaPct = +(((oiNow - oi4hAgo) / oi4hAgo) * 100).toFixed(3);
    // Sanity guards (2026-09-10 audit):
    // 1. Universe OI never moves ±25% in 4h — a bigger delta means a poisoned
    //    row (pre-fix symbol-mangling bug, a fetch hiccup, or a delisting);
    //    log the snapshot but not a nonsense delta.
    // 2. The oldest sample must be ≥3h old, else "4hAgo" is really "a few
    //    minutes ago" and the near-zero delta washes out the series until
    //    real history accumulates.
    const saneDelta = Math.abs(deltaPct) <= 25 && now - oi4hAgoAt >= 3 * 3600 * 1000;
    return {
      oiNow,
      oi4hAgo,
      deltaPct: saneDelta ? deltaPct : null,
    };
  },
});

/**
 * Layer 1 batched write (2026-09): all pairs' metrics in ONE doc per tick.
 * The strategy engine reads the newest doc, so this single insert replaces
 * the old 20-upsert loop (~5.7k writes/day → 288 writes/day).
 */
// Single source of truth for one pair's Layer-1 metrics object — used by the
// recordLayer1Tick args validator below and pinned against the layer1Ticks
// schema by src/lib/__tests__/layer1tick-validator.test.ts. Convex validators
// THROW on undeclared fields, so a field added to the tick writer but not to
// this object would reject EVERY tick write, all pairs at once (P0 caught
// 2026-09-16: the churn fields were added to computeMetricsForPair but not
// here — the fix and the regression test land together).
export const layer1MetricsValidator = v.object({
  spreadPct: v.number(),
  imbalance: v.number(),
  flowBias: v.number(),
  flowValid: v.optional(v.boolean()), // false = empty 5s flow window (see metrics.ts)
  fundingRate: v.number(),
  fundingValid: v.optional(v.boolean()),
  atrPct: v.number(),
  candleRangePct: v.number(),
  vol24h: v.number(),
  oi: v.optional(v.number()), // MEXC holdVol snapshot (contracts)
  churnPct: v.optional(v.number()), // Depth churn (cancel-to-trade gauge)
  churnRatio: v.optional(v.number()), // Churned ÷ traded notional
  churnTradedUsd: v.optional(v.number()), // Traded notional over the window
  churnWindowMin: v.optional(v.number()), // …and the window it actually covered
});

export const recordLayer1Tick = mutation({
  args: {
    timestamp: v.number(),
    metrics: v.record(v.string(), layer1MetricsValidator),
  },
  handler: async (ctx, args) => {
    await ctx.db.insert("layer1Ticks", args);
  },
});

// ── Layer 1 slow-variable cache + run-guard lease (2026-09) ──
// Singleton layer1Cache doc (see schema). The tick reads it once and re-fetches
// only stale funding/contract entries, then patches the maps in one write.
// (The run-guard lease used to live here too — see layer1Lock below.)

export const getLayer1Cache = query({
  args: {},
  handler: async (ctx) => {
    return await ctx.db.query("layer1Cache").first();
  },
});

/**
 * Run-guard lease for marketDataTick (the pure rule is in strategy-utils).
 *
 * 2026-09-16 (Database I/O audit): this lease used to be a field ON the
 * layer1Cache singleton, so every acquire/release loaded that entire document
 * — ~26 KB, of which ~22 KB is the 31-pair depth ladder — purely to read or
 * clear ONE number. Both mutations were in the deployment's top-6 Database I/O
 * consumers despite doing nothing but a `first()` read (~450 MB/month
 * combined, the two biggest purely-recurring lines after the tick's own work).
 * The lease now has its own single-field document; `tryAcquireLease` semantics
 * are unchanged, so the lease still guarantees exactly one tick at a time and
 * still auto-expires if a tick crashes mid-run.
 */
export const acquireLayer1TickLock = mutation({
  args: { leaseMs: v.number() },
  handler: async (ctx, args): Promise<{ locked: boolean; reason?: string }> => {
    const doc = await ctx.db.query("layer1Lock").first();
    if (!doc) {
      // First tick ever — create the singleton already holding the lease.
      await ctx.db.insert("layer1Lock", { lockedUntil: Date.now() + args.leaseMs });
      return { locked: true };
    }
    const expiry = tryAcquireLease(doc.lockedUntil, Date.now(), args.leaseMs);
    if (expiry == null) return { locked: false, reason: "in-flight" };
    await ctx.db.patch(doc._id, { lockedUntil: expiry });
    return { locked: true };
  },
});

/** Release the Layer 1 run-guard lease (see acquireLayer1TickLock). */
export const releaseLayer1TickLock = mutation({
  args: {},
  handler: async (ctx) => {
    const doc = await ctx.db.query("layer1Lock").first();
    if (doc) await ctx.db.patch(doc._id, { lockedUntil: 0 });
  },
});

/**
 * Merge freshly fetched slow variables into the singleton cache doc — one
 * write for the whole tick. Only called when a tick actually re-fetched
 * something; maps are merged (spread), never replaced, so concurrent ticks
 * can't drop each other's entries (not that the lease allows concurrency).
 *
 * 2026-09-16 (Database I/O audit): the tick passes BOTH the doc `_id` and the
 * already-merged maps, because it read this singleton earlier in the same run.
 * Passing the id skips this mutation's own `first()` read — the saving is
 * caller-side (58.5 KB → 29.3 KB per tick measured). The id path requires ALL
 * three sections (see the guard) so a partial call can never drop state; the
 * read-then-merge path is retained for partial callers and the first tick.
 */
export const saveLayer1Cache = mutation({
  args: {
    id: v.optional(v.id("layer1Cache")),
    funding: v.optional(
      v.record(
        v.string(),
        v.object({
          rate: v.number(),
          fetchedAt: v.number(),
          version: v.optional(v.number()),
        }),
      ),
    ),
    contractSize: v.optional(
      v.record(v.string(), v.object({ size: v.number(), fetchedAt: v.number() })),
    ),
    // Previous tick's depth ladders (the churn gauge's "before" snapshots).
    depthLadder: v.optional(
      v.record(
        v.string(),
        v.object({
          bids: v.array(v.array(v.number())),
          asks: v.array(v.array(v.number())),
          fetchedAt: v.number(),
        }),
      ),
    ),
  },
  handler: async (ctx, args) => {
    const patch: {
      funding?: Record<string, { rate: number; fetchedAt: number; version?: number }>;
      contractSize?: Record<string, { size: number; fetchedAt: number }>;
      depthLadder?: Record<string, { bids: number[][]; asks: number[][]; fetchedAt: number }>;
    } = {};
    if (args.funding) patch.funding = args.funding;
    if (args.contractSize) patch.contractSize = args.contractSize;
    // Ladders REPLACE (not merge) — each tick's ladders supersede the last
    // entirely; merging stale pairs would create false multi-window diffs.
    if (args.depthLadder) patch.depthLadder = args.depthLadder;

    // Fast path: caller already read the singleton earlier in the same run and
    // passes the FULL merged maps. Measured 2026-09-17: the saving is entirely
    // caller-side — passing `id` skips the mutation's own `first()` read, so
    // this mutation meters ONE 29 KB read instead of two (58.5 KB → 29.3 KB
    // per tick). replace() vs patch() meter IDENTICALLY here (both load the
    // stored doc to version the write — verified on live logs), so this uses
    // patch(): same bytes, and it can never delete a section a caller failed
    // to pass. GUARD: the id path only runs when all three sections arrived;
    // a partial call falls through to the read-merge path below, so a future
    // caller can never wipe funding/contract/ladder state by omission.

    if (args.id && args.funding !== undefined && args.contractSize !== undefined && args.depthLadder !== undefined) {
      // All three sections arrived → the maps ARE the full document state;
      // patch verbatim (same metered bytes as replace, cannot delete a field).
      if (patch.funding || patch.contractSize || patch.depthLadder) {
        await ctx.db.patch(args.id, patch);
      }
      return;
    }

    const doc = await ctx.db.query("layer1Cache").first();
    if (doc) {
      const merged: typeof patch = {};
      if (patch.funding) merged.funding = { ...doc.funding, ...patch.funding };
      if (patch.contractSize) merged.contractSize = { ...doc.contractSize, ...patch.contractSize };
      if (patch.depthLadder) merged.depthLadder = patch.depthLadder;
      if (merged.funding || merged.contractSize || merged.depthLadder) {
        await ctx.db.patch(doc._id, merged);
      }
    } else {
      await ctx.db.insert("layer1Cache", patch);
    }
  },
});

// ── Main Action: Layer 1 Tick ──

export const marketDataTick = action({
  // `cron` is passed ONLY by the cron registration in crons.ts. This action is
  // also wired to the panel's "Run now"; a manual run that moved the heartbeat
  // would light up a dead cron's row. See src/lib/heartbeat.ts.
  args: { cron: v.optional(v.boolean()) },
  handler: async (ctx, args): Promise<{ status: string; pairs: number; errors: number }> => {
    // Stamped only when the SCHEDULER invoked us — proves the cron fired even
    // if this run then throws. Never allowed to break the tick.
    if (args.cron) {
      await ctx.runMutation(internal.heartbeat.record, { job: "layer1-market-data" }).catch(() => {});
    }

    let successCount = 0;
    let errorCount = 0;

    // Run-guard lease (2026-09): mirrors strategyTick. A slow tick (MEXC rate
    // limiting, ~100+ calls + batch delays) can outlast the 5-min cron cadence;
    // without the lease the next fire overlaps and re-fetches everything twice.
    const lease: any = await ctx.runMutation(api.marketData.acquireLayer1TickLock, {
      leaseMs: L1_TICK_LEASE_MS,
    });
    if (!lease.locked) {
      return { status: "skip", pairs: 0, errors: 0 };
    }

    // Full-universe ticker snapshot (2026-09-10, consolidated): ONE batch
    // call now feeds THREE consumers that each used to make their own calls —
    //   1. OI snapshot (holdVol) — the 2026-09-09 full-universe fetch that
    //      already existed here,
    //   2. vol24h — previously a per-pair fetchTicker call inside
    //      computeMetricsForPair (20 extra MEXC calls per tick),
    //   3. entryPrice — the strategy tick's per-pair ticker fetch now reads
    //      this snapshot instead (see strategyEngine.processPair).
    // Best-effort: a failed fetch leaves the maps empty and every consumer
    // falls back to its previous per-pair behavior (fail-open).
    let oiMap: Record<string, number> = {};
    let tickerMap: Record<string, { last: number; volume24: number }> = {};
    try {
      const uni = await relayAllTickers(ctx);
      for (const [coin, t] of uni) {
        tickerMap[coin] = { last: t.last, volume24: t.volume24 };
        if (t.holdVol != null) oiMap[coin] = t.holdVol;
      }
    } catch {
      oiMap = {};
      tickerMap = {};
    }

    try {
      // I/O optimization (2026-09): ONE layer1Ticks doc per 5-min tick instead
      // of 20 per-pair marketMetrics upserts (~5.7k writes/day → 288/day), and
      // funding/contract-size fetched once per TTL instead of every tick. The
      // fast-moving fetches (depth/trades/klines/ticker) are still batched
      // exactly the same — only slow variables are cached and only the DB
      // writes collapse. Readers (strategyEngine) consume the newest tick,
      // same fields.
      const metricsMap: Record<
        string,
        {
          spreadPct: number;
          imbalance: number;
          flowBias: number;
          fundingRate: number;
          fundingValid: boolean;
          atrPct: number;
          candleRangePct: number;
          vol24h: number;
          churnPct?: number;
          churnRatio?: number;
          churnTradedUsd?: number;
          /** Minutes the churn divisor actually covered (not an assumption). */
          churnWindowMin?: number;
        }
      > = {};

      // Load the slow-variable cache once per tick (single doc read).
      const cache: any = await ctx.runQuery(api.marketData.getLayer1Cache, {});
      const fundingCache: Record<string, { rate: number; fetchedAt: number; version?: number }> =
        cache?.funding ?? {};
      const contractCache: Record<string, { size: number; fetchedAt: number }> =
        cache?.contractSize ?? {};
      // Previous tick's depth ladders — the churn gauge's "before" snapshot.
      // `fetchedAt` rides along because the churn denominator has to span the
      // SAME window the ladder did (see churnWindowBars).
      const prevLadders: Record<string, { bids: number[][]; asks: number[][]; fetchedAt?: number }> =
        cache?.depthLadder ?? {};
      const newLadders: Record<string, { bids: number[][]; asks: number[][]; fetchedAt: number }> = {};
      const newFunding: Record<string, { rate: number; fetchedAt: number; version: number }> = {};
      const newContract: Record<string, { size: number; fetchedAt: number }> = {};

      // Process pairs in batches to respect MEXC rate limits
      for (let b = 0; b < LAYER1_PAIRS.length; b += BATCH_SIZE) {
        const batch = LAYER1_PAIRS.slice(b, b + BATCH_SIZE);

        const results = await Promise.all(
          batch.map(async (pair) => {
            try {
              const now = Date.now();
              const funding = fundingCache[pair];
              const contract = contractCache[pair];
              const fundingFresh =
                funding != null &&
                funding.version === FUNDING_CACHE_VERSION &&
                now - funding.fetchedAt < FUNDING_TTL_MS;
              const contractFresh =
                contract != null && now - contract.fetchedAt < CONTRACT_TTL_MS;

              const metrics = await computeMetricsForPair(
                ctx,
                pair,
                fundingFresh ? funding.rate : undefined,
                contractFresh ? contract.size : undefined,
                tickerMap[pair],
                prevLadders?.[pair],
              );
              if (metrics) {
                metricsMap[metrics.pair] = {
                  spreadPct: metrics.spreadPct,
                  imbalance: metrics.imbalance,
                  flowBias: metrics.flowBias,
                  fundingRate: metrics.fundingRate,
                  fundingValid: metrics.fundingValid,
                  atrPct: metrics.atrPct,
                  candleRangePct: metrics.candleRangePct,
                  vol24h: metrics.vol24h,
                  ...(metrics.churnPct !== undefined ? { churnPct: metrics.churnPct } : {}),
                  ...(metrics.churnRatio !== undefined ? { churnRatio: metrics.churnRatio } : {}),
                  ...(metrics.churnTradedUsd !== undefined ? { churnTradedUsd: metrics.churnTradedUsd } : {}),
                  ...(metrics.churnWindowMin !== undefined ? { churnWindowMin: metrics.churnWindowMin } : {}),
                  ...(oiMap[metrics.pair] != null ? { oi: oiMap[metrics.pair] } : {}),
                };
                // Keep this tick's ladder as the next churn "before" snapshot.
                newLadders[pair] = { bids: metrics.depthBids, asks: metrics.depthAsks, fetchedAt: metrics.fetchedAt };
                // Record refetches so they're persisted once, after the loop.
                if (!fundingFresh && metrics.fundingValid) {
                  newFunding[pair] = {
                    rate: metrics.fundingRate,
                    fetchedAt: metrics.fetchedAt,
                    version: FUNDING_CACHE_VERSION,
                  };
                }
                if (!contractFresh) {
                  newContract[pair] = { size: metrics.contractSize, fetchedAt: metrics.fetchedAt };
                }
                return { ok: true };
              }
              return { ok: false };
            } catch {
              return { ok: false };
            }
          }),
        );

        for (const r of results) {
          if (r.ok) successCount++;
          else errorCount++;
        }

        // Delay between batches
        if (b + BATCH_SIZE < LAYER1_PAIRS.length) {
          await new Promise((r) => setTimeout(r, BATCH_DELAY_MS));
        }
      }

      // Persist refetched slow variables + this tick's depth ladders in ONE
      // write (ladders always write — every tick supersedes the last).
      //
      // 2026-09-16/17 (I/O re-audit): the fast path is now genuinely used.
      // The tick read this singleton at the top of the run (fundingCache/
      // contractCache/prevLadders), so it already holds the OLD maps — it
      // spreads them over the fresh entries in memory and passes the FULL
      // merged maps plus the doc id. That skips the mutation's own `first()`
      // read (the actual saving: 2 doc reads per tick → 1; 58.5 KB → 29.3 KB).
      // Patch semantics: the maps merge over stored state — the spreads keep
      // every stored funding/contract entry alive across ladder-only ticks
      // AND satisfy the mutation's all-three-sections guard. Ladders replace
      // by design (each tick supersedes the last); funding/contract merge per
      // pair. Only marketDataTick writes this doc (lease-gated, single
      // writer), so the in-memory snapshot cannot be stale.
      const cacheId = cache?._id as import("./_generated/dataModel").Id<"layer1Cache"> | undefined;
      if (cacheId && (Object.keys(newFunding).length > 0 || Object.keys(newContract).length > 0 || Object.keys(newLadders).length > 0)) {
        await ctx.runMutation(api.marketData.saveLayer1Cache, {
          id: cacheId,
          funding: { ...fundingCache, ...newFunding },
          contractSize: { ...contractCache, ...newContract },
          depthLadder: Object.keys(newLadders).length > 0 ? newLadders : undefined,
        });
      } else if (Object.keys(newFunding).length > 0 || Object.keys(newContract).length > 0 || Object.keys(newLadders).length > 0) {
        // Fallback: cache doc missing (first tick ever) — the mutation's
        // read-merge insert path handles it.
        await ctx.runMutation(api.marketData.saveLayer1Cache, {
          funding: Object.keys(newFunding).length > 0 ? newFunding : undefined,
          contractSize: Object.keys(newContract).length > 0 ? newContract : undefined,
          depthLadder: Object.keys(newLadders).length > 0 ? newLadders : undefined,
        });
      }

      // Single batched write for the whole tick (skip if every pair failed).
      if (Object.keys(metricsMap).length > 0) {
        await ctx.runMutation(api.marketData.recordLayer1Tick, {
          timestamp: Date.now(),
          metrics: metricsMap,
        });
      }

      return {
        status: errorCount === LAYER1_PAIRS.length ? "all-failed" : "ok",
        pairs: successCount,
        errors: errorCount,
      };
    } finally {
      // Release the run-guard lease so the next cron fire can proceed. On a
      // hard crash this is skipped; the lease auto-expires after
      // L1_TICK_LEASE_MS and the following fire steals it.
      await ctx.runMutation(api.marketData.releaseLayer1TickLock, {}).catch(() => {});
    }
  },
});
