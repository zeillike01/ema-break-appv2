/**
 * Convex cron jobs.
 *
 * MEXC paper trader — ADAPTIVE scanning, 24/7, no browser needed:
 *   - Cron ticks every minute (near-zero cost when idle)
 *   - Full scan every ~1 min (regular cadence, gated by REGULAR_SCAN_MS)
 *   - Full scan EVERY tick while a signal awaits its 3m EMA 31 break
 *     (fast mode — catches the entry moment within ~1 min)
 *
 * Free tier supports 1-minute crons (8 concurrent, 1M calls/month).
 * Actual cadence may be ~2 min due to scan lock contention (scans take
 * 30-60s for 16 MEXC API calls).
 *
 * Respects the account's `enabled` flag, so Start/Stop on the
 * dashboard still controls it.
 */
import { cronJobs } from "convex/server";
import { api } from "./_generated/api";

const crons = cronJobs();

crons.interval(
  "mexc-paper-trader-tick",
  { minutes: 1 },
  api.paperTrading.paperTick,
  {},
);

// SHADOW (sweep) + VOLUME SPIKE — ONE 5-min action runs both books inside a
// single invocation (dataBooksFastTick). Acts on closed 15m bars, so a 5-min
// poll catches every signal bar with ≤5 min entry delay.
crons.interval(
  "mexc-data-books-fast-tick",
  { minutes: 5 },
  api.paperTrading.dataBooksFastTick,
  {},
);

// SCALPER (retest) — 5-min scan for the 5m+1m scalper strategy.
// Runs on its own 5-min interval since it needs faster reaction than 15m.
crons.interval(
  "mexc-scalper-tick",
  { minutes: 5 },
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
