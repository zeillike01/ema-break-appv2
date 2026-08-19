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
  },
  {
    schemaValidation: false,
  },
);

export default schema;
