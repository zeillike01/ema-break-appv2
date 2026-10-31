/**
 * Ops reminders — the MEXC API key's 90-day clock.
 *
 * A MEXC API key that is not IP-bound expires 90 days after it was created, and
 * the ONLY way to extend it is a manual action in the MEXC web UI
 * (My API Key → Action → Renew). That action opens 5 days before the expiry and
 * adds another 90 days — the exchange never pushes the date to us, and a lapsed
 * key breaks the live book silently at the next entry (or worse, at the next
 * close of an open position).
 *
 * So the date lives here, as one operator-owned record, and the workspace header
 * renders its countdown on every page load. The reminder is therefore a
 * property of the app rather than of anyone's memory: no bookmark, no note, no
 * calendar entry to lose.
 *
 * `markMexcKeyRenewed` applies the exchange's own rule (+90 days from the
 * current expiry) so the clock rolls forward on one click instead of being
 * re-typed, and `mexcKeyExpiryTick` runs daily on the managed deployment so the
 * derived level is a stored fact even on days nobody opens the app.
 *
 * The level is always DERIVED from the date — the stored `keyAlertLevel` is a
 * convenience stamp, never the authority.
 */
import { internalMutation, mutation, query } from "./_generated/server";
import { v } from "convex/values";

const DAY_MS = 24 * 60 * 60 * 1000;
/** MEXC's unbound-key lifetime, and what each Renew adds. */
const KEY_LIFETIME_DAYS = 90;
/** MEXC opens the renewal window 5 days before expiry. */
const RENEW_WINDOW_DAYS = 5;
/** Earliest the banner says anything: a quiet two-week heads-up. */
const WATCH_WINDOW_DAYS = 14;

function levelFor(expiresAt: number | undefined, now: number): string {
  if (!expiresAt) return "unset";
  const daysLeft = (expiresAt - now) / DAY_MS;
  if (daysLeft <= 0) return "expired";
  if (daysLeft <= RENEW_WINDOW_DAYS) return "critical";
  if (daysLeft <= WATCH_WINDOW_DAYS) return "watch";
  return "ok";
}

/**
 * The banner's input. `now` is returned so the client can paint a countdown
 * before its own clock ticks — and so the first paint never needs an impure
 * `Date.now()` during render.
 */
export const getOpsState = query({
  args: {},
  handler: async (ctx) => {
    const doc = await ctx.db
      .query("opsState")
      .withIndex("by_name", (q) => q.eq("name", "main"))
      .first();
    const now = Date.now();
    return {
      mexcKeyExpiresAt: doc?.mexcKeyExpiresAt ?? null,
      mexcKeyRenewedAt: doc?.mexcKeyRenewedAt ?? null,
      keyAlertLevel: levelFor(doc?.mexcKeyExpiresAt, now),
      lastKeyCheckAt: doc?.lastKeyCheckAt ?? null,
      now,
    };
  },
});

/**
 * Set (or correct) the expiry date. The only place a date is ever typed in:
 * seeding this deployment, or fixing it after MEXC shows a different one.
 */
export const setMexcKeyExpiry = mutation({
  args: { expiresAt: v.number() },
  handler: async (ctx, { expiresAt }) => {
    const now = Date.now();
    const patch = {
      mexcKeyExpiresAt: expiresAt,
      keyAlertLevel: levelFor(expiresAt, now),
      lastKeyCheckAt: now,
      updatedAt: now,
    };
    const doc = await ctx.db
      .query("opsState")
      .withIndex("by_name", (q) => q.eq("name", "main"))
      .first();
    if (doc) await ctx.db.patch(doc._id, patch);
    else await ctx.db.insert("opsState", { name: "main", ...patch });
    return { expiresAt, level: patch.keyAlertLevel };
  },
});

/**
 * Record a completed renewal: expiry + 90 days, exactly what MEXC's Renew does.
 * `renewedAt` is kept separately so the record still shows when the clock was
 * last rolled, not just where it now points.
 */
export const markMexcKeyRenewed = mutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    const doc = await ctx.db
      .query("opsState")
      .withIndex("by_name", (q) => q.eq("name", "main"))
      .first();
    // Renewing early adds to the existing date (the exchange's rule); renewing
    // after a lapse restarts from today rather than from a past date.
    const from = Math.max(doc?.mexcKeyExpiresAt ?? now, now);
    const expiresAt = from + KEY_LIFETIME_DAYS * DAY_MS;
    const patch = {
      mexcKeyExpiresAt: expiresAt,
      mexcKeyRenewedAt: now,
      keyAlertLevel: levelFor(expiresAt, now),
      lastKeyCheckAt: now,
      updatedAt: now,
    };
    if (doc) await ctx.db.patch(doc._id, patch);
    else await ctx.db.insert("opsState", { name: "main", ...patch });
    return { expiresAt };
  },
});

/**
 * Daily heartbeat for the clock (cron `mexc-key-expiry-check`). It changes no
 * behavior — the banner counts down from the stored date on its own — but it
 * keeps a daily stamp on the record and makes the alert level a durable fact
 * the moment the renewal window opens, which is the hook any future
 * out-of-app notification would read.
 */
export const mexcKeyExpiryTick = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    const doc = await ctx.db
      .query("opsState")
      .withIndex("by_name", (q) => q.eq("name", "main"))
      .first();
    if (!doc) return { level: "unset", expiresAt: null };
    const level = levelFor(doc.mexcKeyExpiresAt, now);
    await ctx.db.patch(doc._id, { keyAlertLevel: level, lastKeyCheckAt: now });
    return { level, expiresAt: doc.mexcKeyExpiresAt ?? null };
  },
});
