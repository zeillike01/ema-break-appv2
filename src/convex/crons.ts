/**
 * Convex cron jobs.
 *
 * Intervals:
 *   - paper-tick (main VWAP): 5 min
 *   - vol-spike-tick: 2 min
 *   - fibonacci-tick: 5 min
 *   - ravs-tick: 2 min
 *   - scalper-tick: DISABLED (paused)
 *   - data-books-slow (scalper): 15 min (bar-aligned)
 *
 * Removed: meanrev (disabled, no cron, losing strategy)
 * Removed: session-spike (replaced by RAVS)
 *
 * Free tier: 1M calls/month. Current estimate: ~450K/month.
 */
import { cronJobs } from "convex/server";
import { api } from "./_generated/api";

const crons = cronJobs();

// ── TWO-LAYER STRATEGY ENGINE ──
// Layer 1: Market Data Engine — fetches MEXC data, computes fast metrics
// Layer 2: Strategy Engine — reads metrics, scores, qualifies signals
//
// Usage: ~200K calls/month (Layer 1 at 30s + Layer 2 at 15m)

crons.interval(
  "layer1-market-data",
  { seconds: 30 },
  api.marketData.marketDataTick,
  {},
);

crons.interval(
  "layer2-strategy",
  { minutes: 15 },
  api.strategyEngine.strategyTick,
  {},
);

// ── EXISTING BOOKS (volume-spike, fibonacci, ravs) ──
// These continue running independently.

// VOLUME SPIKE — 5-min scan
crons.interval(
  "mexc-vol-spike-tick",
  { minutes: 5 },
  api.paperTrading.volumeSpikeScan,
  {},
);

// FIBONACCI — 5-min scan
crons.interval(
  "mexc-fibonacci-tick",
  { minutes: 5 },
  api.paperTrading.fibScan,
  {},
);

// RAVS — 2-min scan
crons.interval(
  "mexc-ravs-tick",
  { minutes: 2 },
  api.book45.ravsScan,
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
