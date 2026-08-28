/**
 * Convex cron jobs.
 *
 * ALL CRONS DISABLED — uncomment to re-enable.
 *
 * Original intervals:
 *   - paper-tick (main VWAP): 5 min
 *   - vol-spike-tick: 2 min
 *   - fibonacci-tick: 5 min
 *   - scalper-tick (5m+1m): 2 min
 *   - data-books-slow (ORB + meanrev): 15 min (bar-aligned)
 */
import { cronJobs } from "convex/server";
import { api } from "./_generated/api";

const crons = cronJobs();

// ── ALL CRONS DISABLED ──
// Uncomment to re-enable individual jobs.

// crons.interval(
//   "mexc-paper-trader-tick",
//   { minutes: 5 },
//   api.paperTrading.paperTick,
//   {},
// );

// crons.interval(
//   "mexc-vol-spike-tick",
//   { minutes: 2 },
//   api.paperTrading.volumeSpikeScan,
//   {},
// );

// crons.interval(
//   "mexc-fibonacci-tick",
//   { minutes: 5 },
//   api.paperTrading.shadowScan,
//   {},
// );

// crons.interval(
//   "mexc-scalper-tick",
//   { minutes: 2 },
//   api.book45.ScalperScan,
//   {},
// );

// crons.cron(
//   "mexc-data-books-slow-tick",
//   "1,16,31,46 * * * *",
//   api.book45.dataBooksSlowTick,
//   {},
// );

export default crons;
