/**
 * Convex cron jobs.
 *
 * MEXC paper trader: scans live market data every 5 minutes, 24/7 —
 * no browser needs to be open. Respects the account's `enabled` flag,
 * so Start/Stop on the dashboard still controls it.
 */
import { cronJobs } from "convex/server";
import { api } from "./_generated/api";

const crons = cronJobs();

crons.interval(
  "mexc-paper-trader-scan",
  { minutes: 5 },
  api.paperTrading.paperScan,
  {},
);

export default crons;
