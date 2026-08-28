/**
 * Convex cron jobs.
 *
 * Intervals:
 *   - paper-tick (main VWAP): 5 min
 *   - data-books-fast (vol-spike + fibonacci): 2 min
 *   - scalper-tick (5m+1m): 2 min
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

// VOLUME SPIKE + FIBONACCI — 2-min action runs both books inside a
// single invocation (dataBooksFastTick). Acts on closed 15m bars, so a 2-min
// poll catches every signal bar with ≤2 min entry delay.
crons.interval(
  "mexc-data-books-fast-tick",
  { minutes: 2 },
  api.paperTrading.dataBooksFastTick,
  {},
);

// SCALPER (retest) — 2-min scan for the 5m+1m scalper strategy.
// Runs on its own 2-min interval for faster reaction on 5m signals.
crons.interval(
  "mexc-scalper-tick",
  { minutes: 2 },
  api.book45.retestScan,
  {},
);

// ORB + MEANREV — 15-min schedule aligned to 15m bar closes
// (:01/:16/:31/:46 UTC). Pure data collectors acting on closed 15m bars.
crons.cron(
  "mexc-data-books-slow-tick",
  "1,16,31,46 * * * *",
  api.book45.dataBooksSlowTick,
  {},
);

// LIVE trading tick — DISABLED to save ~43k calls/month. Each tick costs a
// function call even when the live account is disabled. Re-enable (1-min)
// only when the live account is armed for real trading.
// crons.interval(
//   "mexc-live-trader-tick",
//   { minutes: 1 },
//   api.mexcLive.liveTick,
//   {},
// );

export default crons;
