/**
 * CRON WRAPPERS — entries that beat, then delegate (2026-09-21).
 *
 * Most jobs beat from inside their own handler (see src/lib/heartbeat.ts). A
 * wrapped job is different: the liveness stamp is a property of the CRON rather
 * than of any path through the tick it runs.
 *
 * `live-exit` is the only one, for a concrete reason. Its handler is a long
 * action with several early returns (bot stopped, creds absent, no open
 * positions) and the beat would sit inside it — one refactor away from being
 * skipped, at which point the panel would report a healthy clock for a cron
 * that is no longer doing its work. Wrapping keeps the stamp honest no matter
 * what the tick decides, and leaves the trading code untouched: the delegate is
 * the same `liveBroker.liveExitTick` the cron used to call.
 *
 * WHY A SEPARATE MODULE: heartbeat.ts must not import `api` (it would close a
 * type cycle through liveBroker → internal → heartbeat that degrades inference
 * elsewhere in the project). This file is the payment for that: it imports both
 * `api` and `internal`, and the handler's return type is annotated explicitly so
 * the wrapper's own signature never depends on inference through that cycle.
 *
 * "use node" matches the delegate's runtime (liveBroker.ts) — a node action
 * calling a node action, no runtime hop.
 */
"use node";

import { action } from "./_generated/server";
import { api, internal } from "./_generated/api";

/** live-exit: stamp liveness, then run the tick exactly as before. */
export const liveExitCron = action({
  args: {},
  handler: async (ctx): Promise<{ status: string; checked: number; closed: number; results: string[] }> => {
    // Never allowed to break the tick: a heartbeat is observability.
    await ctx.runMutation(internal.heartbeat.record, { job: "live-exit" }).catch(() => {});
    return await ctx.runAction(api.liveBroker.liveExitTick, {});
  },
});
