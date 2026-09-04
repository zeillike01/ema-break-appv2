/**
 * Pure decision helpers for the Layer 2 engine (strategyEngine) and the
 * shared trade lifecycle (paperTrading). Extracted from the Convex handlers
 * so the concurrency / dedupe rules are unit-testable without a Convex
 * runtime. No I/O, no side effects — keep it that way.
 */

/**
 * Deterministic identity of one strategy signal: the close-time of the newest
 * CLOSED 15m bar. There is deliberately NO wall-clock fallback — two ticks
 * that see the same closed bars must derive the identical signalTime, or the
 * idempotency-key dedupe in paperTrading.insertTrade is silently bypassed
 * and duplicate entries come back. Returns null when no valid closed bar
 * exists; callers must SKIP the signal (never substitute Date.now()).
 */
export function resolveSignalBarTime(
  klines: Array<{ closeTime?: number }>,
): number | null {
  const closeTime = klines[klines.length - 1]?.closeTime;
  if (typeof closeTime !== "number" || !(closeTime > 0)) return null;
  return closeTime;
}

/**
 * Run-guard lease for strategyTick (see strategyEngine.acquireStrategyTickLock).
 * Returns the new lease expiry (ms epoch) when the lease can be acquired, or
 * null while another tick is in flight. A lease held past `now` blocks;
 * expired leases are stealable, so a crashed tick can never deadlock the book
 * (the lease auto-expires after leaseMs).
 */
export function tryAcquireLease(
  scanLockUntil: number | undefined,
  now: number,
  leaseMs: number,
): number | null {
  if ((scanLockUntil ?? 0) > now) return null;
  return now + leaseMs;
}

/**
 * Entry dedupe decision for paperTrading.insertTrade, in precedence order:
 *   1. "duplicate-signal" — the same (book, coin, signalTime) already exists
 *      in ANY status (open or already closed): a re-fired identical signal
 *      can never open a second trade.
 *   2. "open-position" — an open trade already exists on (book, coin), even
 *      for a different signal.
 * Returns null when both checks pass and the insert should proceed.
 */
export function duplicateRejection(
  signalTime: number | undefined,
  sameSignalExists: boolean,
  openPositionExists: boolean,
): "duplicate-signal" | "open-position" | null {
  if (signalTime != null && sameSignalExists) return "duplicate-signal";
  if (openPositionExists) return "open-position";
  return null;
}