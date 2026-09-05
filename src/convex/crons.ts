/**
 * Convex cron jobs.
 *
 * Intervals:
 *   - layer1-market-data: 5 min (fetches MEXC data for 20 pairs)
 *   - layer2-strategy: 15 min (reads Layer 1 metrics, scores, enters trades)
 *   - layer2-exit-tick: 5 min (checks SL/TP for open Layer 2 trades)
 *   - live-entry: 15 min (SAME Layer 2 bot, real MEXC orders — only when the
 *     live bot is armed from the /live page AND MEXC creds are configured)
 *   - live-exit: 5 min (manages open live positions to SL/TP; ALWAYS runs so
 *     stopped-bot positions stay protected)
 *   - fibonacci-tick: PAUSED 2026-09 (was 15 min — see block below)
 *   - scalper-tick: DISABLED (paused)
 *
 * Removed: meanrev, ravs, session-spike, volume-spike
 *
 * Free tier: 1M calls/month. Rough monthly estimate (see the 2026-09 I/O
 * audit in the git history / conversation): L1 at 5 min × 20 pairs ≈ 184K
 * function calls, strategy tick ≈ 15K, exit tick ≈ 18K. Fibonacci tick was
 * ≈ 20K calls + ~0.2GB Database I/O per month at its row count — paused
 * 2026-09, so those are gone until the block below is uncommented.
 *
 * I/O: exit tick slowed from 2 min → 5 min (2026-09) because re-reading
 * ~25 open trades every 2 min was ~650MB/month of Database I/O — the single
 * biggest line on the free-tier meter. 5-min checks still resolve exits on
 * the same 15m-bar logic.
 *
 * ── CRON GATE ──
 * The 2026-09 migration tried to move the live bot to a fresh Convex team
 * (zz12/ema-break-bot, deployment handsome-seal-923) to escape the old team's
 * exhausted free-tier meter, and the frontend briefly pinned to it. That
 * migration is unreachable from this environment (no valid CLI token for the
 * zz12 team — the CLI gets AccessTokenInvalid), so the platform's code pushes
 * only ever land on the managed deployment (ayo-kana:trading-bot →
 * tacit-cow-15), which is where the browser client now points. Crons are
 * registered ONLY on deployments where the CRONS_ENABLED env var is set to
 * "1" so a stale deployment receiving a push can't run its own engine in
 * parallel; tacit-cow-15 has CRONS_ENABLED=1 and is the single active engine.
 */
import { cronJobs } from "convex/server";
import { api } from "./_generated/api";
import { internal } from "./_generated/api";

const CRONS_ENABLED = process.env.CRONS_ENABLED === "1";

const crons = cronJobs();

if (CRONS_ENABLED) {
  // ── TWO-LAYER STRATEGY ENGINE ──
  // Layer 1: Market Data Engine — fetches MEXC data, computes fast metrics
  // Layer 2: Strategy Engine — reads metrics, scores, qualifies signals
  //
  // Layer 1 at 5min: the per-pair upsert loop was ~184K calls/month; since
  // 2026-09 marketDataTick writes ONE layer1Ticks doc per tick instead (288
  // writes/month — see marketData.recordLayer1Tick), which is what removed
  // Layer 1 from the top of the function-call meter.

  crons.interval(
    "layer1-market-data",
    { minutes: 5 },
    api.marketData.marketDataTick,
    {},
  );

  crons.interval(
    "layer2-strategy",
    { minutes: 15 },
    api.strategyEngine.strategyTick,
    {},
  );

  // Layer 2 Exit Scanner — checks SL/TP for all open Layer 2 trades every 5 min
  // strategyTick enters; this exits. Separate cron so exits resolve faster.
  crons.interval(
    "layer2-exit-tick",
    { minutes: 5 },
    api.strategyEngine.resolveLayer2Exits,
    {},
  );

  // ── LIVE MEXC ENGINE (separate page/route, same Layer 2 auto-bot) ──
  // Entries mirror paper layer2-strategy (15m cadence, identical scoring
  // inputs); exits mirror layer2-exit-tick (5m). Both early-return cheaply
  // when the live bot is stopped or creds are absent — the tick body gates
  // itself on liveAccount.enabled before any private API call.
  crons.interval(
    "live-entry",
    { minutes: 15 },
    api.liveBroker.liveEntryTick,
    {},
  );
  crons.interval(
    "live-exit",
    { minutes: 5 },
    api.liveBroker.liveExitTick,
    {},
  );

  // ── DAILY DATA PRUNE ──
  // Convex has no TTL index, so history growth is bounded by an explicit
  // scheduled mutation: fibonacci rows older than 7 days get deleted (reads
  // are already capped at the newest 50), and legacy layer1Ticks rows are
  // cleaned up. This keeps the fib book from replicating the growth pattern
  // that blew the free-tier I/O meter.
  crons.interval(
    "cleanup-fib-history",
    { hours: 24 },
    internal.cleanup.pruneFibHistory,
    {},
  );
  crons.interval(
    "cleanup-layer1-ticks",
    { hours: 24 },
    internal.cleanup.pruneLayer1Ticks,
    {},
  );
  // Drain the legacy per-pair marketMetrics rows (no longer written after the
  // batched-tick switch) so the old table doesn't linger forever.
  crons.interval(
    "cleanup-market-metrics",
    { hours: 24 },
    internal.cleanup.pruneMarketMetrics,
    {},
  );
  // Cap the strategySignals audit log (grew unbounded - logSignal writes on
  // every signal attempt, blocked or not).
  crons.interval(
    "cleanup-strategy-signals",
    { hours: 24 },
    internal.cleanup.pruneStrategySignals,
    {},
  );

  // ── FIBONACCI BOOK — PAUSED 2026-09 ──
  // The fib book was paused on request (no cron activity; the fibonacci
  // paperAccount was also set enabled=false). The engine (api.paperTrading
  // fibScan + the FibonacciBookPanel) is kept intact — to resume, uncomment
  // this block, then re-enable the account from the panel ("Run") or via
  // `bun convex run fibQueries:setFibEnabled '{"enabled": true}'`.
  // crons.interval(
  //   "mexc-fibonacci-tick",
  //   { minutes: 15 },
  //   api.paperTrading.fibScan,
  //   {},
  // );

  // SCALPER — DISABLED
  // crons.interval(
  //   "mexc-scalper-tick",
  //   { minutes: 2 },
  //   api.book45.ScalperScan,
  //   {},
  // );
}

export default crons;
