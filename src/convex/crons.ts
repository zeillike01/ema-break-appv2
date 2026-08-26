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

// SHADOW BOOK — sweep + reclaim. 5-min cadence: it acts on closed 15m bars,
// so a 5-min poll catches every signal bar with ≤5 min entry delay. Cut from
// 1-min after the shared-plan function-call limit was hit (43.2k → 8.6k/mo).
crons.interval(
  "mexc-shadow-sweep-tick",
  { minutes: 5 },
  api.paperTrading.shadowScan,
  {},
);

// BOOK 4 — retest-v1 data-collection book. 5-min cadence (same reasoning).
crons.interval(
  "mexc-retest-tick",
  { minutes: 5 },
  api.book45.retestScan,
  {},
);

// BOOK 5 — meanrev-v2 data-collection book. 5-min cadence (same reasoning).
crons.interval(
  "mexc-meanrev-tick",
  { minutes: 5 },
  api.book45.meanRevScan,
  {},
);

// VOLUME SPIKE BOOK — 5-min cadence (same reasoning). Note: this is the
// budget-driven cadence, not a strategy choice — it was 1-min when it won.
crons.interval(
  "mexc-volume-spike-tick",
  { minutes: 5 },
  api.paperTrading.volumeSpikeScan,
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
