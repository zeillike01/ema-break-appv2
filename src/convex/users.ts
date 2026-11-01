import { query } from "./_generated/server";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { operatorEmails } from "../lib/operator-policy";

export { operatorEmails };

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

/**
 * OPERATOR WRITE GATE (2026-11-01).
 *
 * WHY THIS EXISTS. Every state-changing mutation used to be reachable by
 * anyone who knew the deployment URL. "Is signed in" gates nothing because
 * `Anonymous` is an enabled provider: a visitor mints a session with one call.
 *
 * THE FACTOR. Sign-in is now email + password through the
 * `operator-password` provider (`src/convex/auth/operatorPassword.ts`). That
 * provider refuses non-allowlisted emails for both sign-up and sign-in, so an
 * authenticated session with an allowlisted email has already proved the
 * password. This gate re-checks the email and rejects guests; it never relies
 * on a client-supplied email.
 *
 * FAIL CLOSED. With OPERATOR_EMAILS unset, every guarded write is refused. A
 * missing setting must never silently reopen a real-money book.
 *
 * SCOPE. This guards WRITES. Queries stay public so the dashboard renders for a
 * signed-out visitor; nothing here protects the read surface.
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

/** Full write gate: an allowlisted identity that signed in with the password. */
export async function requireOperator(ctx: MutationCtx | QueryCtx) {
  return await requireOperatorEmail(ctx);
}
