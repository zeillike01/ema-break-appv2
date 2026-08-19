import { cronJobs } from "convex/server";
import { api } from "./_generated/api";

const crons = cronJobs();

// Run the bot scan every 60 seconds (15m candles → scan every minute is fine)
crons.interval("bot-scan", { seconds: 60 }, api.bot.botScan);

export default crons;
