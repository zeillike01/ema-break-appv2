/**
 * Convex cron jobs.
 *
 * Intervals:
 *   - paper-tick (main VWAP): 5 min
 *   - vol-spike-tick: 2 min
 *   - fibonacci-tick: 5 min
 *   - session-spike-tick: 2 min
 *   - scalper-tick: DISABLED (paused)
 *   - data-books-slow (scalper): 15 min (bar-aligned)
 *
 * Removed: meanrev (disabled, no cron, losing strategy)
 *
 * Free tier: 1M calls/month. Current estimate: ~645K/month.
 */
import { cronJobs } from "convex/server";
import { api } from "./_generated/api";

const crons = cronJobs();

crons.interval(
  "mexc-paper-trader-tick",
  { minutes: 5 },
  api.paperTrading.paperTick,
  {},
);

// VOLUME SPIKE — 2-min scan for faster entry on 15m volume signals.
crons.interval(
  "mexc-vol-spike-tick",
  { minutes: 2 },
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

// Session Spike — 2-min scan for faster entry on session-filtered volume spikes.
// vol-spike data shows 2.5x+ spikes + London/NY only have edge.
crons.interval(
  "mexc-session-spike-tick",
  { minutes: 2 },
  api.book45.sessionSpikeScan,
  {},
);

// MEANREV — 15-min schedule aligned to 15m bar closes.
crons.cron(
  "mexc-data-books-slow-tick",
  "1,16,31,46 * * * *",
  api.book45.dataBooksSlowTick,
  {},
);

export default crons;
