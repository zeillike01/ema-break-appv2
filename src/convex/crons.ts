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

// SHADOW BOOK — sweep + reclaim A/B test. Same 1-min schedule (no extra cron
// job beyond this registration); controlled by the shadow account's `enabled`.
crons.interval(
  "mexc-shadow-sweep-tick",
  { minutes: 1 },
  api.paperTrading.shadowScan,
  {},
);

// BOOK 4 — retest-v1 data-collection book. Same 1-min schedule.
crons.interval(
  "mexc-retest-tick",
  { minutes: 1 },
  api.book45.retestScan,
  {},
);

// BOOK 5 — meanrev-v1 data-collection book. Same 1-min schedule.
crons.interval(
  "mexc-meanrev-tick",
  { minutes: 1 },
  api.book45.meanRevScan,
  {},
);

// VOLUME SPIKE BOOK — volume spike + direction strategy. Same 1-min schedule.
crons.interval(
  "mexc-volume-spike-tick",
  { minutes: 1 },
  api.paperTrading.volumeSpikeScan,
  {},
);

// LIVE trading tick — inert until the live account is enabled AND armed
crons.interval(
  "mexc-live-trader-tick",
  { minutes: 1 },
  api.mexcLive.liveTick,
  {},
);

export default crons;
