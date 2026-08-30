/**
 * Convex cron jobs.
 *
 * Intervals:
 *   - paper-tick (main VWAP): 5 min
 *   - vol-spike-tick: 2 min
 *   - fibonacci-tick: 5 min
 *   - scalper-tick (5m+1m): 2 min — DISABLED (paused)
 *   - data-books-slow (ORB + meanrev): 15 min (bar-aligned)
 *
 * Free tier supports 1-minute crons (8 concurrent, 1M calls/month).
 * ~2,300 calls/day estimated.
 *
 * Respects the account's `enabled` flag, so Start/Stop on the
 * dashboard still controls it.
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
  api.paperTrading.shadowScan,
  {},
);

// SCALPER — DISABLED (book paused, saving ~720 calls/day)
// crons.interval(
//   "mexc-scalper-tick",
//   { minutes: 2 },
//   api.book45.ScalperScan,
//   {},
// );

// ORB — 2-min scan for faster entry on session-filtered volume spikes.
// vol-spike data shows 2.5x+ spikes + London/NY only have edge.
crons.interval(
  "mexc-orb-tick",
  { minutes: 2 },
  api.book45.orbScan,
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
