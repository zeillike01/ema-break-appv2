/**
 * LOCKSTEP INDEX (LSI) — 2026-09-24, record-only forward test. The second
 * invented drawdown indicator, sharing the UBI charter but attacking a
 * DIFFERENT axis.
 *
 * ── WHY A SECOND INDICATOR ───────────────────────────────────────────────────
 * UBI (src/lib/h4-shadow.ts) prices the universe's DIRECTION: which way the
 * cross-section leans. It cannot see the universe's STRUCTURE: how much the
 * pairs move together. Structure is the other half of the drawdown problem —
 * when the alt market trades in lockstep, this book's 7 max concurrent
 * positions are one bet in seven costumes: a market-wide adverse move hits
 * every stop in the same hours and the book books a drawdown CLUSTER, not a
 * drawdown. Idiosyncratic markets spread the same stops across time and the
 * book survives on diversification it never paid for. (Mechanistically this
 * complements, and partly explains, the BTC-beta cap's 2026-09-23 finding:
 * beta measures linkage to ONE asset; LSI measures linkage ACROSS the book's
 * own universe — you can have low beta and still be five altcoins in a trench.)
 *
 * ── DEFINITION ──────────────────────────────────────────────────────────────
 * LSI = mean pairwise Pearson correlation of last-16-bar 15m returns across
 * every tracked pair that has a closed bar at `at` and ≥16 closes of history,
 * each pair normalized by its OWN recent volatility (returns, not prices —
 * a 100x-magnitude pair cannot dominate the average).
 *
 * Deliberately the SHORTEST causal window the engine can act on: 16 bars =
 * 4h of 15m. Correlation structure in crypto flips on the same 4h scale the
 * regime gates already price (UBI's lookback, the H4 gates' bar), so a
 * 50-bar "stable" correlation would average across regimes and be blind
 * exactly when the book is bleeding. Range is [-1, +1]; the null when fewer
 * than two usable pairs is fail-open, mirroring computeUbi.
 *
 * LSI is read-only by construction: it rides the SHARED ubiCache recompute
 * (same 15m fetch, same 30-min bucket, same prune) so its marginal cost is
 * one extra mutation field, and nothing gates on it — lockstepShadowTags
 * only LABELS rows so lab:shadowcheck can price the record at journal time
 * under the standing promotion bar (day-paired t ≥ 2.5 or >95th-percentile
 * random-deletion beat, n ≥ 30).
 *
 * Tag semantics (the labels the lab prices):
 *   lsi-lockstep-long  — a LONG taken while the book's universe moved as one
 *                        block (LSI ≥ threshold): the stop-outs this regime
 *                        historically clusters.
 *   lsi-lockstep-short — same for SHORT.
 * A SHORT in lockstep is NOT automatically safe (crash regimes correlate AND
 * trend down — which is why the tag, not a gate, decides after the data).
 */

/** LONG recorded while the universe's 15m returns correlate above the line. */
export const SHADOW_TAG_LSI_LOCKSTEP_LONG = "lsi-lockstep-long";
/** SHORT recorded under the same condition. */
export const SHADOW_TAG_LSI_LOCKSTEP_SHORT = "lsi-lockstep-short";
/** 3-hour candidate from the 3-month lookback sweep; still shadow-only. */
export const SHADOW_TAG_LSI_3H_LOCKSTEP_LONG = "lsi-3h-lockstep-long";
export const SHADOW_TAG_LSI_3H_LOCKSTEP_SHORT = "lsi-3h-lockstep-short";

/**
 * Fire line. Chosen to mean "moving as one block", not "mildly linked":
 * random 15-bar windows of independent series center near 0 with a spread
 * that shrinks as pairs are added (n≈20 pairs ⇒ ~190 pair-pairs ⇒ SE ≈ 0.07),
 * so 0.65 is ~9 SE above chance — a genuine regime, not sampling noise.
 * Tuning is a lab question AFTER rows accumulate; it is NOT a gate knob.
 */
export const LSI_LOCKSTEP_MIN = 0.65;
/** The 3h candidate uses the same fire line; only its lookback differs. */
export const LSI_3H_WIN_BARS = 12;
export const LSI_3H_LOCKSTEP_MIN = 0.65;

export type LockstepState = { value: number; pairs: number; computedAt: number };

/** Tick carrier shared by the engines. UBI is optional; LSI readings are independent. */
export type LockstepCarrier = {
  value?: number;
  pairs?: number;
  computedAt: number;
  lsi: LockstepState | null;
  lsi3h: LockstepState | null;
};

/** Build a carrier without coupling LSI availability to UBI availability. */
export function buildLockstepCarrier(
  ubi: { value: number; pairs: number; computedAt: number } | null,
  lsi: LockstepState | null,
  lsi3h: LockstepState | null,
): LockstepCarrier | null {
  if (!ubi && !lsi && !lsi3h) return null;
  return {
    ...(ubi ? { value: ubi.value, pairs: ubi.pairs } : {}),
    computedAt: ubi?.computedAt ?? lsi?.computedAt ?? lsi3h!.computedAt,
    lsi,
    lsi3h,
  };
}

/** Pearson correlation of two equal-length return vectors. 0 variance ⇒ 0 (never fatal). */
function pearson(a: readonly number[], b: readonly number[]): number {
  const n = Math.min(a.length, b.length);
  if (n < 2) return 0;
  let ma = 0, mb = 0;
  for (let i = 0; i < n; i++) { ma += a[i]!; mb += b[i]!; }
  ma /= n; mb /= n;
  let sab = 0, sa = 0, sb = 0;
  for (let i = 0; i < n; i++) {
    const da = a[i]! - ma, db = b[i]! - mb;
    sab += da * db; sa += da * da; sb += db * db;
  }
  if (sa === 0 || sb === 0) return 0;
  const d = Math.sqrt(sa) * Math.sqrt(sb);
  return d === 0 ? 0 : sab / d;
}

/**
 * LSI from per-pair 15m {closeTime, close} series (the caller supplies the
 * cache; pure math lives here so it is unit-testable). `at` is the decision
 * time; a pair contributes only when its last bar at/before `at` leaves a
 * full `winBars`-close window. Needs ≥2 usable pairs — a lone pair has no
 * cross-sectional meaning. Returns the mean pairwise correlation, or null.
 */
export function computeLockstep(
  series: ReadonlyArray<{ closeTimes: readonly number[]; closes: readonly number[] }>,
  at: number,
  winBars = 16,
): LockstepState | null {
  const rets: number[][] = [];
  for (const s of series) {
    let j = s.closeTimes.length - 1;
    while (j >= 0 && s.closeTimes[j]! > at) j--;
    // Need winBars closes ending at j (j - winBars + 1 ≥ 0).
    if (j < winBars - 1) continue;
    const slice = s.closes.slice(j - winBars + 1, j + 1);
    if (slice.length < winBars) continue;
    const r: number[] = [];
    let ok = true;
    for (let i = 1; i < slice.length; i++) {
      const prev = slice[i - 1]!;
      if (!(prev > 0)) { ok = false; break; } // zero/negative price = corrupt data, drop the pair
      r.push(slice[i]! / prev - 1);
    }
    if (ok && r.length === winBars - 1) rets.push(r);
  }
  const n = rets.length;
  if (n < 2) return null;
  let sum = 0, count = 0;
  for (let a = 0; a < n; a++) {
    for (let b = a + 1; b < n; b++) {
      sum += pearson(rets[a]!, rets[b]!); // degenerate pairs count as 0, not NaN
      count++;
    }
  }
  if (count === 0) return null;
  const value = sum / count;
  if (!Number.isFinite(value)) return null;
  return { value, pairs: n, computedAt: at };
}

/**
 * Pick the LSI reading a decision should use (2026-09-24). Two channels exist
 * because the engines thread it differently: an explicitly-passed `lsiState`
 * argument, or the LSI half ATTACHED to the tick's UBI reading — the tick's
 * single call (ubiCache.getUbiCached) returns `UbiState & { lsi }` so one cache
 * pass serves both indicators. An explicit argument wins; the carrier is the
 * fallback; neither present = null (fail-open: no reading, no tag). Pure.
 */
export function universeLsi(
  explicit: LockstepState | null | undefined,
  carrier: { lsi?: LockstepState | null } | null | undefined,
): LockstepState | null {
  return explicit ?? carrier?.lsi ?? null;
}

/** Resolve the explicit 3H reading before the shared cache-carrier fallback. */
export function universeLsi3h(
  explicit: LockstepState | null | undefined,
  carrier: { lsi3h?: LockstepState | null } | null | undefined,
): LockstepState | null {
  return explicit ?? carrier?.lsi3h ?? null;
}

/**
 * The lockstep tags. Pure: given LSI and the candidate's side, returns the
 * tag — recorded only, never read by a gate (see the header charter).
 */
export function lockstepShadowTags(lsi: LockstepState | null, side: "LONG" | "SHORT"): string[] {
  if (!lsi || lsi.value < LSI_LOCKSTEP_MIN) return [];
  return [side === "LONG" ? SHADOW_TAG_LSI_LOCKSTEP_LONG : SHADOW_TAG_LSI_LOCKSTEP_SHORT];
}

/** 3-hour LSI candidate tag. Record-only; never a gate. */
export function lockstep3hShadowTags(lsi: LockstepState | null, side: "LONG" | "SHORT"): string[] {
  if (!lsi || lsi.value < LSI_3H_LOCKSTEP_MIN) return [];
  return [side === "LONG" ? SHADOW_TAG_LSI_3H_LOCKSTEP_LONG : SHADOW_TAG_LSI_3H_LOCKSTEP_SHORT];
}
