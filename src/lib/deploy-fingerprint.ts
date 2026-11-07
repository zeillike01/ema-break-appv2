/**
 * Deploy verification fingerprint — ONE short value that changes when the
 * tracked universe or the shipped gate/cost defaults in this commit change.
 *
 * Consumed by the production deploy workflow: CI computes it from the commit it
 * is pushing and compares it with what the live deployment returns from
 * `deployProbe:getDeployFingerprint`. The deployment's `/version` endpoint
 * cannot do this job — it is cached and still reported the PREVIOUS version
 * immediately after a successful push (measured 2026-11-07), which is exactly
 * the kind of green output that hides a no-op deploy.
 *
 * Why a hash instead of returning the constants: the probe stays one line in
 * the log and never republishes the whole config. FNV-1a is deliberate — this
 * is a change detector, not a security primitive, and it must run identically
 * in the Convex runtime and in Bun without relying on `crypto.subtle`.
 *
 * INVARIANT: both sides build the input from the literal BELOW, in this order
 * and with these keys. Reordering or renaming a key changes the fingerprint
 * without changing behaviour, which would fail a healthy deploy — add a new key
 * at the end instead.
 */
import { LAYER1_PAIRS, LIVE_EXCLUDED_PAIRS } from "./tracked-pairs";
import { CHOP_GATE_DEFAULTS } from "./chop-gate";
import { COSTS, MAX_RISK_PCT_PER_TRADE, MIN_RISK_PCT_PER_TRADE } from "./costs";
import { BTC_REGIME_FAST_EMA } from "./btc-regime";

/** FNV-1a (32-bit) as 8 hex chars. Same result in V8, Bun and Node. */
function fnv1a32(input: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

/** The canonical fingerprint of the constants this bundle was built with. */
export function deployFingerprint(): string {
  const input = JSON.stringify({
    pairs: LAYER1_PAIRS,
    excluded: LIVE_EXCLUDED_PAIRS,
    chop: CHOP_GATE_DEFAULTS,
    costs: COSTS,
    risk: [MIN_RISK_PCT_PER_TRADE, MAX_RISK_PCT_PER_TRADE],
    fastEma: BTC_REGIME_FAST_EMA,
  });
  // Two salted rounds: one 32-bit value is short enough that a botched diff
  // (same hash, different code) would be indistinguishable in a log line.
  return `${fnv1a32(input)}-${fnv1a32(`${input}#2`)}`;
}
