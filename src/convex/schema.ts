import { authTables } from "@convex-dev/auth/server";
import { defineSchema, defineTable } from "convex/server";
import { Infer, v } from "convex/values";

// default user roles. can add / remove based on the project as needed
export const ROLES = {
  ADMIN: "admin",
  USER: "user",
  MEMBER: "member",
} as const;

export const roleValidator = v.union(
  v.literal(ROLES.ADMIN),
  v.literal(ROLES.USER),
  v.literal(ROLES.MEMBER),
);
export type Role = Infer<typeof roleValidator>;

const schema = defineSchema(
  {
    // default auth tables using convex auth.
    ...authTables, // do not remove or modify

    // the users table is the default users table that is brought in by the authTables
    users: defineTable({
      name: v.optional(v.string()), // name of the user. do not remove
      image: v.optional(v.string()), // image of the user. do not remove
      email: v.optional(v.string()), // email of the user. do not remove
      emailVerificationTime: v.optional(v.number()), // email verification time. do not remove
      isAnonymous: v.optional(v.boolean()), // is the user anonymous. do not remove

      role: v.optional(roleValidator), // role of the user. do not remove
    }).index("email", ["email"]), // index for the email. do not remove or modify

    // Bot state — tracks the automated trading bot (single shared record)
    botState: defineTable({
      name: v.string(),            // unique bot name, e.g. "main" — all sessions share this
      userId: v.string(),          // who created it (kept for backward compat)
      enabled: v.boolean(),
      exchange: v.optional(v.string()),       // "okx" | "mexc" | "hyperliquid"
      pairs: v.optional(v.array(v.string())),  // e.g. ["BTC", "ETH", "HYPE"]
      leverage: v.string(),        // e.g. "50"
      orderSize: v.string(),       // number of contracts, e.g. "1"
      lastSignalTime: v.optional(v.number()), // legacy: last executed signal timestamp
      lastSignalType: v.optional(v.string()),  // legacy: "LONG" or "SHORT"
      lastSignalTimes: v.optional(v.record(v.string(), v.number())), // per-pair: { BTC: 123, ETH: 456 }
      lastScanTime: v.optional(v.number()),    // when scanAndTrade last ran
      lastScanResult: v.optional(v.string()),  // summary of what happened
      totalScans: v.optional(v.number()),      // total scan cycles completed
      totalTrades: v.optional(v.number()),     // total trades placed
      startTime: v.optional(v.number()),       // when bot was first enabled
    })
      .index("by_user", ["userId"])
      .index("by_name", ["name"]),

    // Paper trading account (MEXC live data, simulated funds — single shared record)
    paperAccount: defineTable({
      name: v.string(),            // "main"
      balance: v.number(),         // realized balance, starts at 300
      startBalance: v.number(),    // 300
      enabled: v.boolean(),        // scan loop on/off
      pairs: v.optional(v.array(v.string())),
      lastSignalTimes: v.optional(v.record(v.string(), v.number())),
      lastScanTime: v.optional(v.number()),
      lastScanResult: v.optional(v.string()),
      totalScans: v.optional(v.number()),
      fastScanUntil: v.optional(v.number()),   // scan every tick while a signal awaits confirmation
      pendingSignals: v.optional(v.record(v.string(), v.number())), // pair → signal time awaiting 3m EMA 31 break
      scanLockUntil: v.optional(v.number()),   // prevents overlapping scans (cron tick + manual button)
      enabledSince: v.optional(v.number()),    // when the current run started (ms epoch)
      totalEnabledMs: v.optional(v.number()),  // accumulated bot runtime across all runs
      firstEnabledAt: v.optional(v.number()),  // very first time the bot was started
    }).index("by_name", ["name"]),

    // ── LIVE TRADING (MEXC futures — real money) ──
    liveAccount: defineTable({
      name: v.string(),                          // "main"
      enabled: v.boolean(),                      // scan loop on/off
      armed: v.boolean(),                        // REAL ORDERS ALLOWED — default false
      pairs: v.optional(v.array(v.string())),
      riskPct: v.optional(v.number()),           // risk per trade as decimal (0.01 = 1%)
      leverage: v.optional(v.number()),          // uniform leverage
      lastScanTime: v.optional(v.number()),
      lastScanResult: v.optional(v.string()),
      totalScans: v.optional(v.number()),
      scanLockUntil: v.optional(v.number()),
      enabledSince: v.optional(v.number()),
      totalEnabledMs: v.optional(v.number()),
      firstEnabledAt: v.optional(v.number()),
      lastSignalTimes: v.optional(v.record(v.string(), v.number())),
      baseEquity: v.optional(v.number()),          // equity at first live scan (ladder baseline)
    }).index("by_name", ["name"]),

    liveTrades: defineTable({
      coin: v.string(),
      type: v.string(),                          // "LONG" | "SHORT"
      entryPrice: v.number(),
      slPrice: v.number(),                       // initial -1R stop
      maxTargetPrice: v.number(),                // 8R full-exit level
      sizeCoin: v.number(),
      contracts: v.number(),                     // MEXC contract count for the order
      leverage: v.number(),
      entryTime: v.number(),
      status: v.string(),                        // "open" | "closed"
      entryOrderId: v.optional(v.string()),
      slTriggerId: v.optional(v.string()),       // current exchange-side stop trigger
      trailPeakR: v.optional(v.number()),
      trailLockPrice: v.optional(v.number()),
      exitPrice: v.optional(v.number()),
      exitTime: v.optional(v.number()),
      reason: v.optional(v.string()),
      pnlUsd: v.optional(v.number()),
      pnlPercent: v.optional(v.number()),
    }).index("by_status", ["status"]),

    // Paper trades (simulated — no orders ever placed)
    paperTrades: defineTable({
      coin: v.string(),
      type: v.string(),            // "LONG" | "SHORT"
      entryPrice: v.number(),
      slPrice: v.number(),
      tpPrice: v.number(),
      sizeCoin: v.number(),
      leverage: v.number(),
      // R-lock trailing exit state (tpMode rlock)
      trailPeakR: v.optional(v.number()),     // best R multiple reached since entry
      trailLockPrice: v.optional(v.number()), // current locked exit price (0 = not locked yet)
      status: v.string(),          // "open" | "closed"
      entryTime: v.number(),
      exitPrice: v.optional(v.number()),
      exitTime: v.optional(v.number()),
      pnlUsd: v.optional(v.number()),
      pnlPercent: v.optional(v.number()),
      reason: v.optional(v.string()), // "Take Profit" | "Stop Loss"
    }).index("by_status", ["status"]),
  },
  {
    schemaValidation: false,
  },
);

export default schema;
