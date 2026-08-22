/**
 * Convex cron jobs.
 *
 * MEXC paper trader — ADAPTIVE scanning, 24/7, no browser needed:
 *   - Cron ticks every minute (near-zero cost when idle)
 *   - Full scan every ~5 min (regular cadence)
 *   - Full scan EVERY tick while a signal awaits its 3m EMA 31 break
 *     (fast mode — catches the entry moment within ~1 min)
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

export default crons;
