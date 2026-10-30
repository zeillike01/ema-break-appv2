"use node";

/**
 * LAYER 1 TICK — Node runtime (2026-10-28).
 *
 * WHY THIS FILE EXISTS. The tick used to run on the default runtime and read
 * MEXC through `./marketFetch` → `./marketRelay`, one relay ACTION per read,
 * because MEXC's WAF returns 403 HTML to the default runtime's fetch
 * (see marketRelay.ts). Three reads per pair × 34 pairs is ~110 relay actions
 * per tick — each billed twice (the caller waits, the callee runs), each
 * carrying a 100-bar kline array across the action boundary. The live book
 * never paid this: liveBrokerRuntime.ts is `"use node"` and fetches in-process.
 * This module gives the Layer 1 tick the same runtime, so the same ~110
 * requests are issued from ONE action execution.
 *
 * WHAT DOES NOT CHANGE — this is a pure transport move:
 *   · the same fetchers (`lib/mexc/mexcFetchers`), hence the same URLs, the
 *     same parsing and the same shared `mexcPacer` (4 in flight, 125 ms apart);
 *   · the same inputs: the batch universe snapshot, the 8h funding / 24h
 *     contract-size cache and its TTLs;
 *   · the same arithmetic (`lib/mexc/metrics`) on the same bars;
 *   · the same DB writes through the same mutations, called from here rather
 *     than from a default-runtime action: acquire the run-guard lease, read the
 *     cache singleton once, write the cache once, write ONE `layer1Ticks` doc,
 *     release the lease in `finally`.
 * Scores, gates, thresholds and cadence are untouched — every consumer still
 * reads the newest `layer1Ticks` doc, written by the same validator.
 *
 * WHY THE BATCH DELAY IS GONE. The tick used to sleep `BATCH_DELAY_MS = 300ms`
 * between groups of 4 pairs, on top of a gate that already spaces every single
 * dispatch 125 ms apart. Two pacers stacked; the 300 ms was pure billed idle
 * (~2.4 s per tick). The gate is the rate limiter — it caps the burst at 8
 * req/s regardless of how the pairs are grouped — so the delay is deleted and
 * the grouping kept, which preserves today's concurrency shape exactly.
 *
 * Runtime note: a Node module may only define actions, which is why the
 * queries, the batched write, the cache and the lease all still live in
 * marketData.ts and are called through `api`/`internal` from here.
 */
import { v } from "convex/values";
import { action } from "./_generated/server";
import { api, internal } from "./_generated/api";
import { LAYER1_PAIRS } from "../lib/tracked-pairs";
import {
  fetchAllTickers,
  fetchContractSize,
  fetchDepth,
  fetchFundingRateWithStatus,
  fetchKlines,
  fetchRecentTrades,
  fetchTicker,
} from "../lib/mexc/mexcFetchers";
import {
  computeAtrPct,
  computeBookMetrics,
  computeCandleRangePct,
  computeFlowMetrics,
} from "../lib/mexc/metrics";

// Pairs per concurrent group. Unchanged from the default-runtime tick: with the
// gate at 4 in flight this keeps at most ~16 requests queued per group.
const BATCH_SIZE = 4;

// Slow-variable cache TTLs (2026-09): funding rates change ~every 8h and
// contract sizes almost never — re-fetching both for every pair every tick was
// ~33% of Layer 1's network meter. The singleton layer1Cache doc holds per-pair
// entries with these TTLs; only stale pairs get re-fetched.
const FUNDING_TTL_MS = 8 * 60 * 60 * 1000;
const CONTRACT_TTL_MS = 24 * 60 * 60 * 1000;
// Bump this when the funding endpoint/normalization changes. Each cached
// entry is then revalidated once, while a legitimate zero rate remains valid.
const FUNDING_CACHE_VERSION = 3;

// Run-guard lease (2026-09): a slow tick can outlast the cron cadence, and the
// next fire would overlap and re-fetch everything. TTL above the cadence so at
// most one cron fire is skipped; a crashed tick's lease auto-expires (see
// acquireLayer1TickLock in marketData.ts).
const L1_TICK_LEASE_MS = 8 * 60 * 1000;

// ── Compute Metrics for One Pair ──

/**
 * Same contract as the default-runtime version, minus the `ctx` it no longer
 * needs: funding/contract size come from the slow-variable cache when fresh,
 * the ticker comes from the batched universe snapshot (falling back to a
 * per-pair fetch when that snapshot failed), and the fast-moving depth / trades
 * / 1m klines are fetched every tick. A failure returns null and never blocks
 * the other pairs.
 */
async function computeMetricsForPair(
  coin: string,
  cachedFunding: number | undefined,
  cachedContractSize: number | undefined,
  cachedTicker: { last: number; volume24: number } | undefined,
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
  fetchedAt: number;
} | null> {
  try {
    const [depth, trades, klines, ticker, funding, contractSize] = await Promise.all([
      fetchDepth(coin),
      fetchRecentTrades(coin),
      fetchKlines(coin, "1m", 100),
      cachedTicker !== undefined ? Promise.resolve(cachedTicker) : fetchTicker(coin),
      cachedFunding !== undefined
        ? Promise.resolve({ rate: cachedFunding, ok: true })
        : fetchFundingRateWithStatus(coin),
      cachedContractSize !== undefined ? Promise.resolve(cachedContractSize) : fetchContractSize(coin),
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
    return {
      pair: coin,
      spreadPct: book.spreadPct,
      imbalance: book.imbalance,
      flowBias: flow.bias,
      // SILENCE vs BALANCE (2026-09-22): `false` means the 5s flow window
      // caught no trades, so flowBias is the 0 default rather than a reading.
      flowValid: flow.valid,
      fundingRate: funding.rate,
      fundingValid: funding.ok,
      contractSize,
      atrPct: atrPctVal,
      candleRangePct: rangePct,
      vol24h: ticker.volume24,
      fetchedAt: Date.now(),
    };
  } catch {
    return null; // never block Layer 1 on a single pair failure
  }
}

// ── Main Action: Layer 1 Tick ──

export const marketDataTick = action({
  // `cron` is passed ONLY by the cron registration in crons.ts. This action is
  // also wired to the panel's "Run now"; a manual run that moved the heartbeat
  // would light up a dead cron's row. See src/lib/heartbeat.ts.
  args: { cron: v.optional(v.boolean()) },
  handler: async (ctx, args): Promise<{ status: string; pairs: number; errors: number }> => {
    // Wall-clock of the whole tick, stamped when it finishes. This is the number
    // action compute is metered on, so it is the only honest before/after.
    const startedAt = Date.now();

    // Stamped only when the SCHEDULER invoked us — proves the cron fired even
    // if this run then throws. Never allowed to break the tick.
    if (args.cron) {
      await ctx.runMutation(internal.heartbeat.record, { job: "layer1-market-data" }).catch(() => {});
    }

    let successCount = 0;
    let errorCount = 0;

    // Run-guard lease (2026-09): mirrors strategyTick, so a slow tick cannot
    // overlap the next fire and re-fetch everything. Auto-expires on a crash.
    const lease: any = await ctx.runMutation(api.marketData.acquireLayer1TickLock, {
      leaseMs: L1_TICK_LEASE_MS,
    });
    if (!lease.locked) {
      return { status: "skip", pairs: 0, errors: 0 };
    }

    // Full-universe ticker snapshot (2026-09-10, consolidated): ONE batch call
    // now feeds THREE consumers that each used to make their own calls —
    //   1. OI snapshot (holdVol),
    //   2. vol24h — previously a per-pair fetchTicker inside
    //      computeMetricsForPair,
    //   3. entryPrice — the strategy tick's per-pair ticker fetch reads this
    //      snapshot instead (see strategyEngine.processPair).
    // Best-effort: a failed fetch leaves the maps empty and every consumer
    // falls back to its previous per-pair behavior (fail-open).
    let oiMap: Record<string, number> = {};
    let tickerMap: Record<string, { last: number; volume24: number }> = {};
    try {
      const uni = await fetchAllTickers();
      for (const [coin, t] of uni) {
        tickerMap[coin] = { last: t.last, volume24: t.volume24 };
        if (t.holdVol != null) oiMap[coin] = t.holdVol;
      }
    } catch {
      oiMap = {};
      tickerMap = {};
    }

    try {
      // I/O optimization (2026-09): ONE layer1Ticks doc per tick instead of one
      // per-pair marketMetrics upsert, and funding/contract-size fetched once
      // per TTL instead of every tick. The fast-moving fetches (depth/trades/
      // klines/ticker) are batched exactly as before.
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
          oi?: number;
        }
      > = {};

      // Load the slow-variable cache once per tick (single doc read).
      const cache: any = await ctx.runQuery(api.marketData.getLayer1Cache, {});
      const fundingCache: Record<string, { rate: number; fetchedAt: number; version?: number }> =
        cache?.funding ?? {};
      const contractCache: Record<string, { size: number; fetchedAt: number }> =
        cache?.contractSize ?? {};
      const newFunding: Record<string, { rate: number; fetchedAt: number; version: number }> = {};
      const newContract: Record<string, { size: number; fetchedAt: number }> = {};

      // Groups are kept only for concurrency shape; the pacer is the rate
      // limiter, so there is deliberately no sleep between them any more.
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
                pair,
                fundingFresh ? funding.rate : undefined,
                contractFresh ? contract.size : undefined,
                tickerMap[pair],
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
                  ...(oiMap[metrics.pair] != null ? { oi: oiMap[metrics.pair] } : {}),
                };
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
      }

      // Persist refetched slow variables in ONE write. The tick read this
      // singleton earlier in the same run, so it already holds the OLD maps —
      // it spreads them over the fresh entries in memory and passes the FULL
      // merged maps plus the doc id, which skips the mutation's own `first()`
      // read (2 doc reads per tick → 1). The id path requires BOTH sections
      // (see saveLayer1Cache), so a partial call can never drop state.
      const cacheId = cache?._id as import("./_generated/dataModel").Id<"layer1Cache"> | undefined;
      if (cacheId && (Object.keys(newFunding).length > 0 || Object.keys(newContract).length > 0)) {
        await ctx.runMutation(api.marketData.saveLayer1Cache, {
          id: cacheId,
          funding: { ...fundingCache, ...newFunding },
          contractSize: { ...contractCache, ...newContract },
        });
      } else if (Object.keys(newFunding).length > 0 || Object.keys(newContract).length > 0) {
        // Fallback: cache doc missing (first tick ever) — the mutation's
        // read-merge insert path handles it.
        await ctx.runMutation(api.marketData.saveLayer1Cache, {
          funding: Object.keys(newFunding).length > 0 ? newFunding : undefined,
          contractSize: Object.keys(newContract).length > 0 ? newContract : undefined,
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
      // Best-effort observability: how long this tick actually took. This is the
      // quantity action compute is billed on, so the panel can show it and a
      // future change can be measured instead of asserted.
      await ctx
        .runMutation(internal.heartbeat.recordDuration, {
          job: "layer1-market-data",
          durationMs: Date.now() - startedAt,
        })
        .catch(() => {});
    }
  },
});
