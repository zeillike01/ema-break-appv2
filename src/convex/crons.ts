/**
 * Convex cron jobs.
 *
 * Intervals:
 *   - layer1-market-data: 2 min (fetches MEXC data for 29 pairs)
 *   - layer2-strategy: 15 min (reads Layer 1 metrics, scores, enters trades)
 *   - layer2-exit-tick: 2 min (checks SL/TP for open Layer 2 trades)
 *   - vol-spike-tick: 5 min
 *   - fibonacci-tick: 5 min
 *   - scalper-tick: DISABLED (paused)
 *
 * Removed: meanrev, ravs, session-spike
 *
 * Free tier: 1M calls/month. Current estimate: ~773K/month.
 */
import { cronJobs } from "convex/server";
import { api } from "./_generated/api";

const crons = cronJobs();

// ── TWO-LAYER STRATEGY ENGINE ──
// Layer 1: Market Data Engine — fetches MEXC data, computes fast metrics
// Layer 2: Strategy Engine — reads metrics, scores, qualifies signals
//
// Layer 1 at 2min: ~626K calls/month (29 pairs × 21,600 ticks)

crons.interval(
  "layer1-market-data",
  { minutes: 2 },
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

// ── EXISTING BOOKS (volume-spike, fibonacci) ──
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

// SCALPER — DISABLED
// crons.interval(
//   "mexc-scalper-tick",
//   { minutes: 2 },
//   api.book45.ScalperScan,
//   {},
// );

export default crons;
