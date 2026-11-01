/**
 * OPERATOR POLICY (2026-11-01).
 *
 * The deployment owns the allowlist. A sign-in is only accepted for an email
 * in `OPERATOR_EMAILS`, and that same email/password is the one factor that
 * authorizes writes. Fail closed when the allowlist is unset.
 *
 * This module is server-only: it reads `process.env` and is imported by the
 * Convex auth provider and the write gate, never by the browser bundle.
 */
export const OPERATOR_PASSWORD_MIN_LENGTH = 12;
export const OPERATOR_PASSWORD_MAX_LENGTH = 200;

export function operatorEmails(
  raw: string | undefined = process.env.OPERATOR_EMAILS,
): string[] {
  return (raw ?? "")
    .split(",")
    .map((email) => email.trim().toLowerCase())
    .filter((email) => email.length > 0);
}
