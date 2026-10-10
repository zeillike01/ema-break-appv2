/**
 * UTC day helpers for the analytics layer (2026-10-10 audit).
 *
 * WHY A SEPARATE MODULE. `convex/emaReports.ts` needs `windowDayKeys` and
 * `convex/emaRollups.ts` needs `emaReports.decisionRowsFromDoc` — so keeping
 * the day helpers in either Convex module created a circular import between
 * them. Cycles across Convex function modules are fragile (a binding can be
 * `undefined` at module-evaluation time depending on bundling order), and a
 * pure calendar helper has no business creating one. These live here, in the
 * dependency-free layer both modules can import.
 */

/** UTC calendar day key, `YYYY-MM-DD`. */
export function dayKeyOf(ms: number): string {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}

/** UTC start-of-day for a timestamp. */
export function utcDayStart(ms: number): number {
  const d = new Date(ms);
  d.setUTCHours(0, 0, 0, 0);
  return d.getTime();
}

/**
 * UTC day keys for `[now − days, now − 1]`, oldest first.
 *
 * Never includes the current, still-open day: a partial day would make a
 * rollup claim coverage over data that is still being written.
 */
export function windowDayKeys(now: number, days: number): string[] {
  const DAY = 24 * 60 * 60_000;
  const today = utcDayStart(now);
  const out: string[] = [];
  for (let i = days; i >= 1; i--) out.push(dayKeyOf(today - i * DAY));
  return out;
}
