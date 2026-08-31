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

// PAPER TRADER (main) — PAUSED (saving ~86K calls/month)
// crons.interval(
//   "mexc-paper-trader-tick",
//   { minutes: 5 },
//   api.paperTrading.paperTick,
//   {},
// );

// VOLUME SPIKE — 5-min scan (slowed from 2-min to save calls).
crons.interval(
  "mexc-vol-spike-tick",
  { minutes: 5 },
  api.paperTrading.volumeSpikeScan,
  {},
);

// FIBONACCI — 5-min scan for Fibonacci pullback signals.
crons.interval(
  "mexc-fibonacci-tick",
  { minutes: 5 },
  api.paperTrading.fibScan,
  {},
);

// SCALPER — DISABLED (book paused, saving ~720 calls/day)
// crons.interval(
//   "mexc-scalper-tick",
//   { minutes: 2 },
//   api.book45.ScalperScan,
//   {},
// );

// RAVS — 2-min scan for regime-aligned volume spike signals.
// 4H regime filter + vol 2.5-5x + 1.3R TP + no trail floor.
crons.interval(
  "mexc-ravs-tick",
  { minutes: 2 },
  api.book45.ravsScan,
  {},
);

// scalper slow tick removed

export default crons;
