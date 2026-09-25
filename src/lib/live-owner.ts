/**
 * LIVE OWNERSHIP — pure identity helpers for the single live account
 * (NO imports, NO I/O, NO Convex types).
 *
 * Why this module exists (2026-09-25 arming audit):
 *
 * The live book is guarded by `liveAccount.ownerSubject`, compared with plain
 * string equality against `ctx.auth.getUserIdentity().subject`. On this
 * deployment every session is an ANONYMOUS Convex Auth identity — the
 * `users` table holds hundreds of `isAnonymous: true` rows and zero named
 * users — and the platform-issued subject is pipe-joined:
 *
 *     "jx7e38pnaw4k8sn0f0mgpbndw58f304y|jh74fcv5xanfkct34ast1563n98f2ys3"
 *     └─ per-session local anonymous id ─────────┘└─ stable platform id ─┘
 *
 * The first segment is minted fresh whenever the browser loses its auth
 * storage (new tab profile, cleared storage, preview iframe reload). Pinning
 * ownership to that segment made the live book permanently un-armable: the
 * owner check threw "This live account belongs to a different authenticated
 * user" for every new session, and the Live page's arm button hard-fails
 * before it ever reaches the exchange. The crons never notice (they are
 * internal), so the symptom is "the bot is stopped and I cannot start it".
 *
 * `liveOwnerKey` reduces a subject to its STABLE half — the last pipe
 * segment — so one human keeps ownership across session churn, while a
 * genuinely different platform account still gets a different key and is
 * still refused. A subject with no pipe (a plain local account) is its own
 * key, so nothing about non-federated logins changes.
 *
 * Kept dependency-free so it can be unit-tested without a Convex runtime.
 */

/** Separator used by the platform's federated subject. */
const SUBJECT_SEPARATOR = "|";

/**
 * Stable ownership key for an auth subject.
 *
 * - pipe-joined subject → the LAST segment (the stable platform identity;
 *   the leading segment is a per-session anonymous id)
 * - anything else → the subject itself, trimmed
 *
 * Never returns an empty string: an empty subject has no owner identity and
 * must fall back to the raw value so it can only ever match another empty
 * subject (i.e. never match a real one).
 */
export function liveOwnerKey(subject: string | null | undefined): string {
  const raw = (subject ?? "").trim();
  if (!raw) return raw;
  const idx = raw.lastIndexOf(SUBJECT_SEPARATOR);
  if (idx < 0) return raw;
  const tail = raw.slice(idx + 1).trim();
  return tail || raw;
}

/**
 * True when `callerSubject` is allowed to act on an account owned by
 * `storedSubject` / `storedOwnerKey`.
 *
 * Accepts a match on the normalized key from EITHER side, plus the raw
 * stored subject itself. The raw comparison is what keeps rows written
 * before `ownerKey` existed working: their key is backfilled on first read,
 * but a legacy row whose stored subject is still the caller's exact string
 * must not be locked out in the window before that backfill lands.
 */
export function isLiveOwner(args: {
  callerSubject: string | null | undefined;
  storedSubject?: string | null;
  storedOwnerKey?: string | null;
}): boolean {
  const callerRaw = (args.callerSubject ?? "").trim();
  if (!callerRaw) return false;
  const { storedSubject, storedOwnerKey } = args;
  if (!storedSubject && !storedOwnerKey) return true; // unowned → claimable
  if (storedSubject && storedSubject === callerRaw) return true;
  if (storedOwnerKey && storedOwnerKey === liveOwnerKey(callerRaw)) return true;
  if (storedSubject && liveOwnerKey(storedSubject) === liveOwnerKey(callerRaw)) return true;
  return false;
}

/** Message the Live page matches on to offer the take-over flow. */
export const LIVE_OWNER_MISMATCH_MESSAGE =
  "This live account belongs to a different authenticated user";

/** Message the Live page matches on when the account is not in a safe state. */
export function liveClaimBlockedReason(state: {
  enabled: boolean;
  openPositions: number;
  pendingIntents: number;
}): string | null {
  if (state.enabled) {
    return "The live bot is ARMED — stop it before taking over the account.";
  }
  if (state.openPositions > 0) {
    return `${state.openPositions} live position(s) are still open — close them before taking over.`;
  }
  if (state.pendingIntents > 0) {
    return `${state.pendingIntents} order intent(s) are still in flight — wait for them to settle before taking over.`;
  }
  return null;
}
