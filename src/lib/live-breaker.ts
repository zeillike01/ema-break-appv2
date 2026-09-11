/**
 * LIVE CIRCUIT BREAKER (2026-09-10).
 *
 * Mirrors the paper book's breaker idea but with the trigger the user asked
 * for: N consecutive LOSSES disarm the live bot — every entry signal is
 * vetoed for a fixed cooldown (default 12h) — then the scan resumes.
 *
 * Unlike the paper breaker (stateless WR20 + daily loss), this one NEEDS
 * persisted state: after a 12h pause with zero new trades the loss streak is
 * still >=N, so a purely stateless check would re-trip forever and the bot
 * would never trade again. The engine therefore persists
 * { liveBreakerPausedUntil, liveBreakerTriggeredAt } on the liveAccount doc
 * when a pause begins, and the re-arm rule is:
 *
 *   - inside the cooldown  → paused (entries vetoed)
 *   - cooldown expired     → armed again UNLESS the streak still holds AND
 *     includes a loss that closed AFTER the last trigger (fresh evidence of a
 *     still-broken tape re-trips immediately; a streak made only of
 *     pre-pause losses does not chain pauses).
 *
 * Pure logic — unit-tested in src/lib/__tests__/live-breaker.test.ts.
 */

export interface LiveBreakerConfig {
  liveBreakerEnabled: boolean;
  liveBreakerMaxLossStreak: number; // consecutive losses that trip the breaker (3)
  liveBreakerCooldownMin: number;   // pause length in minutes (720 = 12h)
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
}

export interface LiveBreakerState {
  paused: boolean;
  shouldTrip: boolean;        // true ONLY when a NEW pause must be persisted now
  pausedUntil: number | null; // active/pending pause expiry (ms)
  triggeredAt: number | null;
  lossStreak: number;         // current consecutive-loss count (0 if none)
  reason: string;
}

const MINUTE_MS = 60_000;

/**
 * Consecutive losses scanning newest-first. UNRECONCILED closes (pnlUsd
 * null/undefined) count as losses — see LiveBreakerTrade. Only a confirmed
 * WIN ends the streak.
 */
export function computeLiveLossStreak(recentClosed: LiveBreakerTrade[]): number {
  const closed = recentClosed
    .filter((t) => t.exitTime !== undefined)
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
  const streak = computeLiveLossStreak(recentClosed);
  const persistedUntil = persisted.pausedUntil ?? null;
  const persistedTrigger = persisted.triggeredAt ?? null;

  const base = { lossStreak: streak, triggeredAt: persistedTrigger };

  if (!cfg.liveBreakerEnabled) {
    return { ...base, paused: false, shouldTrip: false, pausedUntil: null, reason: "breaker disabled" };
  }

  // 1) Inside a persisted cooldown → veto entries (no new persistence).
  if (persistedUntil != null && now < persistedUntil) {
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
      .filter((t) => t.exitTime !== undefined && (t.pnlUsd == null || t.pnlUsd <= 0))
      .sort((a, b) => (b.exitTime ?? 0) - (a.exitTime ?? 0));
    const hasFresh = closed.slice(0, streak).some((t) => (t.exitTime ?? 0) > persistedTrigger);
    if (!hasFresh) {
      return {
        ...base,
        paused: false,
        shouldTrip: false,
        pausedUntil: null,
        reason: `armed — streak ${streak} is pre-cooldown history; cooldown already served`,
      };
    }
  }

  // 4) New trip → the caller must persist pausedUntil/triggeredAt.
  const pausedUntil = now + cfg.liveBreakerCooldownMin * MINUTE_MS;
  return {
    lossStreak: streak,
    paused: true,
    shouldTrip: true,
    pausedUntil,
    triggeredAt: now,
    reason: `${streak} consecutive losses — entries paused ${cfg.liveBreakerCooldownMin} min`,
  };
}
