import { mutation, query } from "./_generated/server";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { v } from "convex/values";
import {
  OPERATOR_PASSWORD_MAX_LENGTH,
  OPERATOR_PASSWORD_MIN_LENGTH,
  OPERATOR_PASSWORD_ROUNDS,
  hashOperatorPassword,
  newOperatorSalt,
  verifyOperatorPassword,
} from "../lib/operator-password";

/** Current signed-in user (frontend auth hook depends on this). */
export const currentUser = query({
  args: {},
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return null;
    return {
      subject: identity.subject,
      name: identity.name ?? null,
      email: identity.email ?? null,
      image: identity.pictureUrl ?? null,
    };
  },
});

const OPERATOR_SCOPE = "operator";
const SESSION_MS = 12 * 60 * 60_000;
const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_MS = 15 * 60_000;

/**
 * OPERATOR GATE (2026-10-30; password added 2026-10-31).
 *
 * WHY THIS EXISTS. Every state-changing mutation used to be reachable by
 * anyone who knew the deployment URL. Two weaker checks were tried and both
 * failed:
 *   - "is signed in" gates nothing, because `Anonymous` is an enabled sign-in
 *     provider (src/convex/auth.ts): a visitor mints a session with one call
 *     and the old `requireLiveOwner` waved them through;
 *   - "has a verified email" gates nothing either: anyone can complete the OTP
 *     flow at an address they control.
 *
 * TWO FACTORS. Writes now require BOTH:
 *   1. an email on the deployment-owned allowlist (`OPERATOR_EMAILS`), and
 *   2. a password unlocked for this signed-in subject (12h session).
 * The password is set once in the workspace, stored only as a salted hash in
 * Convex, and is never returned by any query.
 *
 * FAIL CLOSED. With OPERATOR_EMAILS unset, no password configured, or no valid
 * unlock session, every guarded write is refused. A missing setting must never
 * silently reopen a real-money book.
 *
 * SCOPE. This guards WRITES. Queries stay public so the dashboard renders for a
 * signed-out visitor; nothing here protects the read surface.
 */
export function operatorEmails(
  raw: string | undefined = process.env.OPERATOR_EMAILS,
): string[] {
  return (raw ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length > 0);
}

/**
 * First factor only: signed-in identity plus the email allowlist. Used by the
 * status query, the unlock mutation itself, and `requireOperator` below.
 */
export async function requireOperatorEmail(ctx: MutationCtx | QueryCtx) {
  const identity = await ctx.auth.getUserIdentity();
  if (!identity) throw new Error("Sign in before changing trading settings");
  const email = (identity.email ?? "").trim().toLowerCase();
  if (!email) {
    throw new Error(
      "Guest sessions are read-only — sign in with your operator email to change trading settings",
    );
  }
  const allowed = operatorEmails();
  if (allowed.length === 0) {
    throw new Error(
      "Writes are disabled: OPERATOR_EMAILS is not set on this deployment (comma-separated operator emails)",
    );
  }
  if (!allowed.includes(email)) {
    throw new Error(`${email} is not an operator on this deployment`);
  }
  return { subject: identity.subject, email };
}

type OperatorDb = MutationCtx | QueryCtx;

async function credentialRow(ctx: OperatorDb) {
  return await ctx.db
    .query("operatorCredentials")
    .withIndex("by_scope", (q) => q.eq("scope", OPERATOR_SCOPE))
    .first();
}

async function sessionRow(ctx: OperatorDb, subject: string) {
  return await ctx.db
    .query("operatorSessions")
    .withIndex("by_subject", (q) => q.eq("subject", subject))
    .first();
}

/**
 * Full write gate: allowlisted email AND an unexpired, unlocked session.
 * Every trading mutation calls this, so forgetting the second factor is a
 * compile-time/runtime failure rather than a silently weaker path.
 */
export async function requireOperator(ctx: MutationCtx | QueryCtx) {
  const identity = await requireOperatorEmail(ctx);
  const credential = await credentialRow(ctx);
  if (!credential) {
    throw new Error(
      "Operator password is not set — open the workspace header and set it before changing trading settings",
    );
  }
  const session = await sessionRow(ctx, identity.subject);
  if (!session || session.email !== identity.email || session.expiresAt <= Date.now()) {
    throw new Error(
      "Operator password required — unlock with your operator password before changing trading settings",
    );
  }
  return identity;
}

/** Safe, read-only state for the unlock banner. Never exposes the hash. */
export const getOperatorStatus = query({
  args: {},
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    const email = (identity?.email ?? "").trim().toLowerCase();
    const allowed = operatorEmails();
    const credential = await credentialRow(ctx);
    const session = identity ? await sessionRow(ctx, identity.subject) : null;
    const now = Date.now();
    return {
      signedIn: !!identity,
      email: email || null,
      allowlistConfigured: allowed.length > 0,
      allowlisted: !!email && allowed.includes(email),
      passwordConfigured: !!credential,
      unlocked:
        !!session &&
        !!email &&
        session.email === email &&
        session.expiresAt > now,
      expiresAt: session?.expiresAt ?? null,
      lockedUntil: session?.lockedUntil ?? null,
    };
  },
});

/** Record a failed attempt and lock the subject after five misses. */
async function recordUnlockFailure(
  ctx: MutationCtx,
  subject: string,
  email: string,
): Promise<{ lockedUntil: number | null; attempts: number }> {
  const now = Date.now();
  const existing = await sessionRow(ctx, subject);
  const attempts = (existing?.failedAttempts ?? 0) + 1;
  const lockedUntil =
    attempts >= MAX_FAILED_ATTEMPTS ? now + LOCKOUT_MS : (existing?.lockedUntil ?? null);
  const fields = {
    email,
    failedAttempts: attempts,
    lockedUntil: lockedUntil ?? undefined,
  };
  if (existing) await ctx.db.patch(existing._id, fields);
  else {
    await ctx.db.insert("operatorSessions", {
      subject,
      unlockedAt: 0,
      expiresAt: 0,
      ...fields,
    });
  }
  return { lockedUntil, attempts };
}

/**
 * Unlock writes for 12 hours. This is intentionally a mutation (not an action):
 * the password check is pure JS and Convex mutations can read the credential
 * and update the session atomically, so a correct password can never race a
 * password change.
 */
export const unlockOperator = mutation({
  args: { password: v.string() },
  handler: async (ctx, args) => {
    const identity = await requireOperatorEmail(ctx);
    const credential = await credentialRow(ctx);
    if (!credential) {
      throw new Error("Operator password is not set — set it before unlocking");
    }
    const now = Date.now();
    const existing = await sessionRow(ctx, identity.subject);
    if (existing?.lockedUntil && existing.lockedUntil > now) {
      const minutes = Math.max(1, Math.ceil((existing.lockedUntil - now) / 60_000));
      throw new Error(`Too many failed attempts — try again in ${minutes} minute(s)`);
    }
    if (!verifyOperatorPassword(args.password, credential)) {
      const failed = await recordUnlockFailure(ctx, identity.subject, identity.email);
      if (failed.lockedUntil && failed.lockedUntil > now) {
        throw new Error(
          `Incorrect operator password — locked for 15 minutes after ${MAX_FAILED_ATTEMPTS} attempts`,
        );
      }
      throw new Error("Incorrect operator password");
    }

    const expiresAt = now + SESSION_MS;
    if (existing) {
      await ctx.db.patch(existing._id, {
        email: identity.email,
        unlockedAt: now,
        expiresAt,
        failedAttempts: 0,
        lockedUntil: undefined,
      });
    } else {
      await ctx.db.insert("operatorSessions", {
        subject: identity.subject,
        email: identity.email,
        unlockedAt: now,
        expiresAt,
        failedAttempts: 0,
      });
    }
    return { ok: true, expiresAt };
  },
});

/**
 * Set the first password, or rotate it by supplying the current one. A
 * password reset without the current password is refused once a password
 * exists, so an email OTP alone cannot silently replace the second factor.
 */
export const setOperatorPassword = mutation({
  args: {
    password: v.string(),
    currentPassword: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const identity = await requireOperatorEmail(ctx);
    if (
      args.password.length < OPERATOR_PASSWORD_MIN_LENGTH ||
      args.password.length > OPERATOR_PASSWORD_MAX_LENGTH
    ) {
      throw new Error(
        `Operator password must be ${OPERATOR_PASSWORD_MIN_LENGTH}–${OPERATOR_PASSWORD_MAX_LENGTH} characters`,
      );
    }
    const credential = await credentialRow(ctx);
    if (credential) {
      if (!args.currentPassword || !verifyOperatorPassword(args.currentPassword, credential)) {
        throw new Error("Current operator password is incorrect");
      }
    }

    const salt = newOperatorSalt();
    const hash = hashOperatorPassword(args.password, salt);
    const now = Date.now();
    if (credential) {
      await ctx.db.patch(credential._id, {
        email: identity.email,
        salt,
        hash,
        rounds: OPERATOR_PASSWORD_ROUNDS,
        updatedAt: now,
        updatedBy: identity.subject,
      });
    } else {
      await ctx.db.insert("operatorCredentials", {
        scope: OPERATOR_SCOPE,
        email: identity.email,
        salt,
        hash,
        rounds: OPERATOR_PASSWORD_ROUNDS,
        updatedAt: now,
        updatedBy: identity.subject,
      });
    }

    // A password change invalidates every other browser immediately.
    const sessions = await ctx.db.query("operatorSessions").collect();
    for (const session of sessions) await ctx.db.delete(session._id);

    const expiresAt = now + SESSION_MS;
    await ctx.db.insert("operatorSessions", {
      subject: identity.subject,
      email: identity.email,
      unlockedAt: now,
      expiresAt,
      failedAttempts: 0,
    });
    return { ok: true, expiresAt };
  },
});

/** Explicitly lock this browser without changing the password. */
export const lockOperator = mutation({
  args: {},
  handler: async (ctx) => {
    const identity = await requireOperatorEmail(ctx);
    const session = await sessionRow(ctx, identity.subject);
    if (session) await ctx.db.delete(session._id);
    return { ok: true };
  },
});
