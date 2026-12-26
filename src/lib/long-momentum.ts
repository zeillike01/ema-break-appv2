/**
 * LONG MOMENTUM GATE (2026-12-27, LIVE book only, LONG side).
 *
 * The owner's rule: open a live LONG only when BOTH
 *   1. BTC's change over the last 1 hour is ABOVE 0, and
 *   2. the coin's own change over the last 2 hours is ABOVE 0.
 * A value of exactly 0 fails the test — "0 or negative" is a skip.
 *
 * Definitions the caller must supply (both from closed 15m candles):
 *   btcChange1h = (BTC 15m close at the decision / BTC 15m close 1h earlier - 1) x 100
 *   coinChange2h = (coin 15m close at the decision / coin 15m close 2h earlier - 1) x 100
 *
 * Contract: PURE. No I/O, no clock, no config read. A missing or non-finite
 * reading FAILS OPEN (the long is allowed and the caller journals the gap) —
 * the same way the SHORT entry-quality gate treats a missing input. A data
 * blackout must never freeze the long side.
 *
 * SHORT entries never reach this gate: the side test returns early, so the
 * short side is byte-for-byte unchanged. The paper engine does not import this
 * module at all.
 */

export interface LongMomentumInput {
  /** Resolved config flag. An explicit false disarms; unset means ON. */
  enabled?: boolean | null;
  /** Candidate side. Anything other than "LONG" is never blocked. */
  side?: string | null;
  /** BTC's % change over the last hour (15m closes). */
  btcChange1h?: number | null;
  /** The coin's % change over the last 2 hours (15m closes). */
  coinChange2h?: number | null;
}

const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);

/** True when the gate applies but a reading is missing (journal the gap). */
export function longMomentumMissing(input: LongMomentumInput): boolean {
  if (input.enabled === false) return false;
  if (input.side !== "LONG") return false;
  return !finite(input.btcChange1h) || !finite(input.coinChange2h);
}

/**
 * Gate reason when a new live LONG must be refused, else null.
 * Both readings must be strictly above 0.
 */
export function longMomentumBlocks(input: LongMomentumInput): string | null {
  if (input.enabled === false) return null;
  if (input.side !== "LONG") return null;
  const btc = input.btcChange1h;
  const coin = input.coinChange2h;
  // Incomplete reading → fail open (longMomentumMissing says so to the caller).
  if (!finite(btc) || !finite(coin)) return null;
  if (btc > 0 && coin > 0) return null;
  return (
    `long momentum: BTC 1h ${btc.toFixed(4)}% and coin 2h ${coin.toFixed(4)}% ` +
    `must both be > 0`
  );
}
