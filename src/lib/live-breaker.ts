/**
 * LIVE CIRCUIT BREAKER (2026-09-10, manual re-arm 2026-10-22).
 *
 * Trigger the user asked for: N consecutive LOSSES disarm the live bot —
 * every entry signal is vetoed. Two release rules:
 *
 *   MANUAL (default, `liveBreakerManualReArm: true`): the trip is a HARD
 *   disarm — it survives restarts, ticks and config saves. Two things release
 *   it, both of which clear the stamp, set triggeredAt = now and move
 *   streakResetAt = now:
 *     (a) the operator clicking Re-arm, and
 *     (b) SESSION-BUCKET OPEN evidence (2026-11-15, `liveBreakerRearmOnSession`,
 *         default ON). Only the opening 60 minutes of a bucket that STARTED
 *         AFTER the disarm is judged, and the evidence is that ONE bucket's
 *         own paper record over the session-gate lookback (default 14 days),
 *         both sides summed. It must close at least `sessionBreakerMinTrades`
 *         (10) trades AND at least +5R net (2026-11-15) — merely green is not
 *         enough to re-arm a live-money book. The bucket the trip happened in
 *         can never release the book. Adjacent buckets are never merged: a red
 *         bucket must not be rescued by a green neighbour. A red, thin or
 *         under-5R bucket leaves the book disarmed and the NEXT bucket's open
 *         is judged.
 *   The evidence is read from the PAPER ledger, not the live one: a disarmed
 *   book takes no entries, so it produces no records to judge — gating on
 *   live P&L deadlocks the moment the positions opened before the trip close.
 *   Paper keeps trading, which is the same paper-measures / live-acts split as
 *   the session breaker (src/lib/session-breaker.ts), and the reason this rule
 *   cannot deadlock.
 *
 *   COOLDOWN (opt-out): the legacy timed pause. Entries resume after
 *   liveBreakerCooldownMin, unless the streak still holds AND includes a loss
 *   that closed AFTER the trigger (fresh evidence of a still-broken tape
 *   re-trips immediately; a streak made only of pre-pause losses does not
 *   chain pauses). The bucket-open release never fires in this mode.
 *
 * Unlike the paper breaker (stateless WR20 + daily loss), this one NEEDS
 * persisted state in BOTH modes: the streak that tripped it is still >= N
 * while the book takes no trades, so a stateless check would either re-trip
 * forever (cooldown mode) or re-arm on the very next tick (manual mode). The
 * engine therefore persists { liveBreakerPausedUntil, liveBreakerTriggeredAt,
 * liveBreakerManualDisarmedAt, liveBreakerStreakResetAt } on the liveAccount
 * doc when a trip begins. Manual/automatic re-arm clears the disarm and stamps
 * triggeredAt = now, which marks the existing streak as pre-trigger history so
 * it cannot immediately re-trip.
 *
 * Pure logic — unit-tested in src/lib/__tests__/live-breaker.test.ts.
 */

import {
  SESSION_BUCKET_LABELS,
  SESSION_BUCKET_START_MIN,
  sessionBucketOf,
} from "./trade-context";

export interface LiveBreakerConfig {
  liveBreakerEnabled: boolean;
  liveBreakerMaxLossStreak: number; // consecutive losses that trip the breaker (6)
  liveBreakerCooldownMin: number;   // pause length in minutes (720 = 12h) — cooldown mode only
  /** true (default) = a trip disarms until a manual re-arm; false = timed cooldown. */
  liveBreakerManualReArm?: boolean;
  /**
   * true (default) = a manual-mode disarm also releases at a session bucket
   * open whose own paper record is profitable (see the header). false
   * restores the pure latch: only the operator re-arms it.
   */
  liveBreakerRearmOnSession?: boolean;
  /** Session-gate evidence knobs — the same knobs the profit gate reads. */
  sessionBreakerMinTrades?: number;
  sessionBreakerLookbackDays?: number;
}

export interface LiveBreakerTrade {
  /** null/undefined = unreconciled close. Counted as a LOSS for the streak
   *  (2026-09-11 audit fix): an exchange outage / manual close / liquidation
   *  leaves pnl unknown, and ignoring those hid real losses from the breaker
   *  exactly when infrastructure was degraded. Conservative by design. */
  pnlUsd?: number;
  exitTime?: number;
}

export interface LiveBreakerPersisted {
  pausedUntil?: number | null;
  triggeredAt?: number | null;
  /** Stamped when the breaker disarms in manual mode; cleared ONLY by re-arm. */
  disarmedAt?: number | null;
  /**
   * Floor for the DERIVED streak. Re-arm stamps it, so closes that exited
   * before the operator took responsibility stop counting. History is never
   * edited — only this counter stops seeing those rows.
   */
  streakResetAt?: number | null;
}

export interface LiveBreakerState {
  paused: boolean;
  shouldTrip: boolean;        // true ONLY when a NEW pause must be persisted now
  pausedUntil: number | null; // active/pending pause expiry (ms); null in manual mode
  triggeredAt: number | null;
  disarmedAt: number | null;  // set (and persisted) in manual mode, null otherwise
  lossStreak: number;         // current consecutive-loss count (0 if none)
  reason: string;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/**
 * Consecutive losses scanning newest-first by EXIT time. UNRECONCILED closes
 * (pnlUsd null/undefined) count as losses — see LiveBreakerTrade. Only a
 * confirmed WIN ends the streak. `streakResetAt` is the derived-count floor:
 * a close that exited before it is written off.
 */
export function computeLiveLossStreak(
  recentClosed: LiveBreakerTrade[],
  streakResetAt?: number | null,
): number {
  const floor = streakResetAt ?? null;
  const closed = recentClosed
    .filter((t) => t.exitTime !== undefined && (floor == null || t.exitTime >= floor))
    .sort((a, b) => (b.exitTime ?? 0) - (a.exitTime ?? 0));
  let streak = 0;
  for (const t of closed) {
    if (t.pnlUsd != null && t.pnlUsd > 0) break; // a confirmed win ends the streak
    streak++;
  }
  return streak;
}

export function computeLiveBreakerState(
  cfg: LiveBreakerConfig,
  recentClosed: LiveBreakerTrade[],
  persisted: LiveBreakerPersisted,
  now: number,
): LiveBreakerState {
  const streak = computeLiveLossStreak(recentClosed, persisted.streakResetAt);
  const persistedUntil = persisted.pausedUntil ?? null;
  const persistedTrigger = persisted.triggeredAt ?? null;
  const persistedDisarm = persisted.disarmedAt ?? null;
  const manual = cfg.liveBreakerManualReArm !== false;

  const base = { lossStreak: streak, triggeredAt: persistedTrigger, disarmedAt: null as number | null };

  if (!cfg.liveBreakerEnabled) {
    return { ...base, paused: false, shouldTrip: false, pausedUntil: null, reason: "breaker disabled" };
  }

  // 0) MANUAL DISARM → veto entries until the operator clears it. Checked
  //    before the streak so a disarmed book can never trade on the strength of
  //    a win that closed after the trip: the disarm is the operator's call.
  if (manual && persistedDisarm != null) {
    return {
      ...base,
      disarmedAt: persistedDisarm,
      paused: true,
      shouldTrip: false,
      pausedUntil: null,
      // No streak count here: a win can close after the trip and reset the
      // streak to 0 while the book is still disarmed. "0 consecutive losses —
      // DISARMED" would read like a contradiction on the Live page.
      reason: "loss-streak breaker DISARMED — manual re-arm required",
    };
  }

  // 1) Inside a persisted cooldown → veto entries (no new persistence).
  if (!manual && persistedUntil != null && now < persistedUntil) {
    const mins = Math.ceil((persistedUntil - now) / MINUTE_MS);
    return {
      ...base,
      paused: true,
      shouldTrip: false,
      pausedUntil: persistedUntil,
      reason: `cooldown active — entries resume in ~${mins} min (tripped on ${streak} consecutive losses)`,
    };
  }

  // 2) Streak below the trigger → armed.
  if (streak < cfg.liveBreakerMaxLossStreak) {
    return {
      ...base,
      paused: false,
      shouldTrip: false,
      pausedUntil: null,
      reason: `armed — loss streak ${streak}/${cfg.liveBreakerMaxLossStreak}`,
    };
  }

  // 3) Streak holds after a previous cooldown. Only re-trip on FRESH
  //    evidence: at least one of those losses closed after the last trigger.
  //    Otherwise the same old streak would re-pause forever with no trades.
  if (persistedTrigger != null) {
    const closed = recentClosed
      .filter(
        (t) =>
          t.exitTime !== undefined &&
          (persisted.streakResetAt == null || t.exitTime >= persisted.streakResetAt) &&
          (t.pnlUsd == null || t.pnlUsd <= 0),
      )
      .sort((a, b) => (b.exitTime ?? 0) - (a.exitTime ?? 0));
    const hasFresh = closed.slice(0, streak).some((t) => (t.exitTime ?? 0) > persistedTrigger);
    if (!hasFresh) {
      return {
        ...base,
        paused: false,
        shouldTrip: false,
        pausedUntil: null,
        reason: `armed — streak ${streak} is pre-trigger history; ${manual ? "operator re-armed" : "cooldown already served"}`,
      };
    }
  }

  // 4) New trip → the caller must persist the returned state.
  if (manual) {
    // HARD DISARM: no expiry. Released by the operator's Re-arm, or at a
    // session-bucket open whose own paper record is profitable.
    return {
      lossStreak: streak,
      paused: true,
      shouldTrip: true,
      pausedUntil: null,
      triggeredAt: now,
      disarmedAt: now,
      reason: `${streak} consecutive losses — live book DISARMED; re-arm manual or at a session-bucket open`,
    };
  }
  const pausedUntil = now + cfg.liveBreakerCooldownMin * MINUTE_MS;
  return {
    lossStreak: streak,
    paused: true,
    shouldTrip: true,
    pausedUntil,
    triggeredAt: now,
    disarmedAt: null,
    reason: `${streak} consecutive losses — entries paused ${cfg.liveBreakerCooldownMin} min`,
  };
}

// ── SESSION-BUCKET OPEN RELEASE (2026-11-15) ────────────────────────────────
//
// The release unit is a SESSION BUCKET, not a whole session. The trip
// blocks the live book mid-bucket; judging that bucket is judging the evidence
// that just failed. So the rule looks at the NEXT bucket's OPENING: the first
// 60 minutes after its start, once that start is after the disarm. Evidence is
// that one bucket's own paper record over the session-gate lookback, both
// sides summed. Adjacent buckets are independent: a green asia-1 cannot
// rescue a red asia-4, and the trip bucket can never release itself.
//
// Boundaries are MINUTES since UTC midnight so 01:45, 03:30, 05:15, 14:15,
// 15:45, 18:45 and 20:15 exist — hours would round them. Labels are the profit
// gate's keys verbatim (trade-context.SESSION_BUCKET_LABELS); a mismatch would
// silently miss the evidence and fail closed.
//
// Paper is the sensor. The disarmed book takes no entries, so its own P&L stops
// producing records the moment the pre-trip positions close out: a live-fed
// release would deadlock. Paper keeps trading through the same config, so its
// closes are the shadow record of what live would have been doing.

/**
 * Bucket starts in minutes since UTC midnight — re-exported from the profit
 * gate's own table so the two can never disagree.
 */
export { SESSION_BUCKET_START_MIN };

/** How long after a bucket start the release may be judged. */
export const BUCKET_OPEN_WINDOW_MS = 60 * MINUTE_MS;

/**
 * Minimum net R a bucket must show over the lookback before it may release a
 * live-money book. Positive is not enough: +3.67R over 37 closes is a green
 * sample, not a repaired edge. 10 closes + 5R is the release minimum.
 */
export const BUCKET_RELEASE_MIN_NET_R = 5;

export interface SessionBucketWindow {
  label: string;
  start: number;
  end: number;
  /** Minutes since UTC midnight at which this bucket opened. */
  startMin: number;
}

/** The session bucket containing `ms` (UTC, exclusive end). */
export function bucketWindowAt(ms: number): SessionBucketWindow {
  const d = new Date(ms);
  const dayStart = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  const minute = d.getUTCHours() * 60 + d.getUTCMinutes();
  let i = 0;
  for (let k = 0; k < SESSION_BUCKET_START_MIN.length; k++) {
    if (minute >= SESSION_BUCKET_START_MIN[k]) i = k;
  }
  const startMin = SESSION_BUCKET_START_MIN[i];
  const endMin =
    i + 1 < SESSION_BUCKET_START_MIN.length ? SESSION_BUCKET_START_MIN[i + 1] : 24 * 60;
  return {
    label: SESSION_BUCKET_LABELS[i],
    start: dayStart + startMin * MINUTE_MS,
    end: dayStart + endMin * MINUTE_MS,
    startMin,
  };
}

/** Is `now` inside the bucket's first 60 minutes? Never mid-bucket. */
export function isBucketOpening(win: SessionBucketWindow, now: number): boolean {
  return now >= win.start && now < win.start + BUCKET_OPEN_WINDOW_MS;
}

/** The subset of a closed PAPER trade the bucket record reads. */
export interface LiveBreakerBucketClose {
  exitTime?: number | null;
  signalTime?: number | null;
  entryTime?: number | null;
  /** Paper closes store `realizedR`; accept `r` for older/derived rows. */
  realizedR?: number | null;
  r?: number | null;
  /** A stored fine-grained bucket label is honoured; coarse labels fall back. */
  session?: string | null;
}

export interface LiveBreakerBucketEvidence {
  label: string;
  closes: number;
  netR: number;
  minCloses: number;
  /** Net-R floor the bucket had to clear — +5R as of 2026-11-15. */
  minNetR: number;
  profitable: boolean;
}

function closeBucket(t: LiveBreakerBucketClose): string | null {
  const stored = typeof t.session === "string" ? t.session.trim() : "";
  if ((SESSION_BUCKET_LABELS as readonly string[]).includes(stored)) return stored;
  const anchor =
    (typeof t.signalTime === "number" && Number.isFinite(t.signalTime) ? t.signalTime : null) ??
    (typeof t.entryTime === "number" && Number.isFinite(t.entryTime) ? t.entryTime : null) ??
    (typeof t.exitTime === "number" && Number.isFinite(t.exitTime) ? t.exitTime : null);
  return anchor == null ? null : sessionBucketOf(anchor);
}

/**
 * Measure ONE bucket's paper record. The caller supplies closes already
 * bounded by the session-gate lookback (exitTime), both sides mixed; this
 * sums the closes whose bucket matches `label`. Missing/unreconciled rows are
 * ignored here — the release still fails closed because `closes` stays below
 * the minimum.
 */
export function measureBucketPaperRecord(
  label: string,
  closes: readonly LiveBreakerBucketClose[],
  minCloses: number,
  minNetR: number = BUCKET_RELEASE_MIN_NET_R,
): LiveBreakerBucketEvidence {
  const floor = Math.max(1, Math.round(minCloses) || 1);
  const netFloor = Number.isFinite(minNetR) ? minNetR : BUCKET_RELEASE_MIN_NET_R;
  let n = 0;
  let netR = 0;
  for (const t of closes) {
    if (closeBucket(t) !== label) continue;
    const r = typeof t.realizedR === "number" ? t.realizedR : t.r;
    if (typeof r !== "number" || !Number.isFinite(r)) continue;
    n++;
    netR += r;
  }
  return {
    label,
    closes: n,
    netR,
    minCloses: floor,
    minNetR: netFloor,
    // Two independent minimums: a sample that can carry a verdict (thin is
    // UNPROVEN) and enough net R to show a real edge (+3.67R is not). Both
    // must hold before the book that pays for its mistakes is re-armed.
    profitable: n >= floor && netR >= netFloor,
  };
}

/**
 * Does a session-bucket OPEN release a manual-mode disarm?
 *
 * Never in cooldown mode (the timer owns that release), never when the flag is
 * off, never mid-bucket, and never in a bucket that started at/before the
 * disarm (the trip bucket). `reason` is written into the live scan result and
 * the durable event, so it names the bucket, its record and the verdict.
 */
export function shouldRearmAtBucketOpen(
  cfg: LiveBreakerConfig,
  persisted: LiveBreakerPersisted,
  window: SessionBucketWindow,
  evidence: LiveBreakerBucketEvidence | null,
  now: number,
): { shouldRearm: boolean; reason: string } {
  if (!cfg.liveBreakerEnabled) return { shouldRearm: false, reason: "breaker disabled" };
  if (cfg.liveBreakerManualReArm === false) {
    return { shouldRearm: false, reason: "cooldown mode releases on its timer" };
  }
  if (cfg.liveBreakerRearmOnSession === false) {
    return { shouldRearm: false, reason: "bucket-open release off — manual re-arm only" };
  }
  if (persisted.disarmedAt == null) return { shouldRearm: false, reason: "not disarmed" };
  if (!isBucketOpening(window, now)) {
    return { shouldRearm: false, reason: `${window.label} not at its open — still disarmed` };
  }
  if (window.start <= persisted.disarmedAt) {
    return {
      shouldRearm: false,
      reason: `${window.label} is the trip bucket or started before the disarm — still disarmed`,
    };
  }
  if (!evidence || evidence.label !== window.label) {
    return { shouldRearm: false, reason: `${window.label} paper evidence missing — still disarmed` };
  }
  if (evidence.closes < evidence.minCloses) {
    return {
      shouldRearm: false,
      reason: `${window.label} opened with ${evidence.closes} paper close(s) (<${evidence.minCloses}) — unproven, still disarmed`,
    };
  }
  const minNetR = Number.isFinite(evidence.minNetR)
    ? evidence.minNetR
    : BUCKET_RELEASE_MIN_NET_R;
  if (!evidence.profitable || evidence.netR < minNetR) {
    return {
      shouldRearm: false,
      reason: `${window.label} opened at ${evidence.netR.toFixed(2)}R over ${evidence.closes} paper closes — below +${minNetR.toFixed(2)}R minimum, next bucket judged`,
    };
  }
  return {
    shouldRearm: true,
    reason: `${window.label} opened at +${evidence.netR.toFixed(2)}R over ${evidence.closes} paper closes — re-armed at the open`,
  };
}

/**
 * Prefix a terminal scan status with the breaker release that happened on the
 * same tick.
 *
 * The auto re-arm runs BEFORE the scan, so every path that writes
 * lastScanResult afterwards (session prison, stale metrics, balance failure,
 * cap reached, tick failed, normal summary) has to carry it. When it did not,
 * the 2026-10-24 00:03Z tick released a disarmed book and the Live page showed
 * only "SESSION BLOCKED" — indistinguishable from a book that was never
 * disarmed. Pure so that property is unit-tested instead of retyped per branch.
 */
export function withRearmNote(text: string, rearmNote: string | null | undefined): string {
  return rearmNote ? `${rearmNote} · ${text}` : text;
}
