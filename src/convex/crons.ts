/**
 * Convex cron jobs.
 *
 * Intervals:
 *   - layer1-market-data: 5 min (fetches MEXC data for 29 pairs)
 *   - layer2-strategy: 15 min (reads Layer 1 metrics, scores, enters trades)
 *   - layer2-exit-tick: 2 min (checks SL/TP for open Layer 2 trades)
 *   - fibonacci-tick: 5 min
 *   - scalper-tick: DISABLED (paused)
 *
 * Removed: meanrev, ravs, session-spike, volume-spike
 *
 * Free tier: 1M calls/month. Current estimate: ~292K/month (L1 at 5 min
 * ≈ 260K, exit tick ≈ 22K, strategy ≈ 3K, fib ≈ 9K).
 */
import { cronJobs } from "convex/server";
import { api } from "./_generated/api";

const crons = cronJobs();

// ── TWO-LAYER STRATEGY ENGINE ──
// Layer 1: Market Data Engine — fetches MEXC data, computes fast metrics
// Layer 2: Strategy Engine — reads metrics, scores, qualifies signals
//
// Layer 1 at 5min: ~260K calls/month (29 pairs × 8,640 ticks) — slowed from
// 2 min to stay inside the free-tier Database I/O budget (2-min upserts alone
// would push ~1.5-2.5GB/month of write I/O).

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

// Layer 2 Exit Scanner — checks SL/TP for all open Layer 2 trades every 2 min
// strategyTick enters; this exits. Separate cron so exits resolve faster.
crons.interval(
  "layer2-exit-tick",
  { minutes: 2 },
  api.strategyEngine.resolveLayer2Exits,
  {},
);

// ── EXISTING BOOKS (fibonacci) ──
// These continue running independently.

// FIBONACCI — 5-min scan
crons.interval(
  "mexc-fibonacci-tick",
  { minutes: 5 },
  api.paperTrading.fibScan,
  {},
);

// SCALPER — DISABLED
// crons.interval(
//   "mexc-scalper-tick",
//   { minutes: 2 },
//   api.book45.ScalperScan,
//   {},
// );

export default crons;
