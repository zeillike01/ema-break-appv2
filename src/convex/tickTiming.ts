/**
 * TICK TIMING — one place that measures how long a cron tick actually ran.
 *
 * Action compute is billed on wall-clock, so a tick's own duration is the only
 * honest before/after for a cost change. `heartbeat.recordDuration` already
 * exists (Layer 1 uses it from inside its own handler); this module is for the
 * handlers that have several early returns and would need a `finally` wrapped
 * around the whole body to stamp one. Wrapping the handler instead keeps the
 * trading code untouched: the delegate runs exactly as before, and a stamp that
 * fails can never break a tick (the mutation is best-effort).
 *
 * WHY A SEPARATE MODULE (not heartbeat.ts): that file deliberately imports
 * nothing from `_generated/api` to break the heartbeat → liveBroker → internal
 * → heartbeat type cycle. A helper that calls `internal.heartbeat.recordDuration`
 * needs `internal`, so it lives here — the same trade cronWrappers.ts makes.
 *
 * MEASUREMENT ONLY. Nothing reads the number to make a decision; it exists for
 * the Cron heartbeat panel and for cost work that wants proof rather than a
 * guess.
 */
import type { ActionCtx } from "./_generated/server";
import { internal } from "./_generated/api";

/**
 * Run `tick`, then stamp its wall-clock on the job's heartbeat row.
 *
 * The stamp happens on the way out of BOTH paths — success and throw — so a
 * failing tick is measured too. It is a mutation on the caller's action, which
 * is why this takes an ActionCtx (mutations cannot call actions).
 */
export async function timedTick<T>(
  ctx: Pick<ActionCtx, "runMutation">,
  job: string,
  tick: () => Promise<T>,
): Promise<T> {
  const startedAt = Date.now();
  try {
    return await tick();
  } finally {
    await ctx
      .runMutation(internal.heartbeat.recordDuration, {
        job,
        durationMs: Date.now() - startedAt,
      })
      .catch(() => {});
  }
}
