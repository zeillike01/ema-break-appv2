/**
 * Deploy verification probe — PUBLIC and read-only, deliberately tiny.
 *
 * The deploy workflow pushes this file with the rest of the backend and then
 * calls `getDeployFingerprint` over the HTTP query API. It compares the answer
 * with the fingerprint CI computes from the commit being deployed:
 *
 *   - a deployment still running older code     -> different fingerprint
 *   - a push that silently no-opped             -> different fingerprint
 *   - a push that landed on another deployment  -> "Could not find public
 *                                                  function" (module missing)
 *   - a healthy push                            -> exact match
 *
 * It reads nothing from the database, so it is cheap, cacheable and safe to call
 * at any time. Nothing in the trading path reads it: it exists only so a green
 * deploy run means "this commit's code is live" instead of "a function with this
 * name exists somewhere".
 */
import { query } from "./_generated/server";
import { LAYER1_PAIRS } from "../lib/tracked-pairs";
import { deployFingerprint } from "../lib/deploy-fingerprint";

export const getDeployFingerprint = query({
  args: {},
  handler: async () => ({
    /** Hash of the code constants compiled into this bundle. */
    fingerprint: deployFingerprint(),
    /** Tracked-pair count, so a mismatch reads as "34 pairs vs 18" in the log. */
    pairs: LAYER1_PAIRS.length,
  }),
});
