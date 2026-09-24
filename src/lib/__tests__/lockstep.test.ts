import { describe, expect, it } from "vitest";

import {
  buildLockstepCarrier,
  computeLockstep,
  lockstep3hShadowTags,
  lockstepShadowTags,
  LSI_3H_LOCKSTEP_MIN,
  LSI_LOCKSTEP_MIN,
  SHADOW_TAG_LSI_LOCKSTEP_LONG,
  SHADOW_TAG_LSI_LOCKSTEP_SHORT,
  universeLsi,
  universeLsi3h,
  type LockstepState,
} from "../lockstep";

const START = 1_700_000_000_000;
const STEP = 15 * 60_000;

/** Per-pair 15m close series, oldest→newest, on a fixed 15m grid. */
const series = (...closes: number[][]) =>
  closes.map((c) => ({
    closeTimes: c.map((_, i) => START + i * STEP),
    closes: c,
  }));

/** `at` just after the LAST bar supplied. */
const afterLast = (n: number) => START + (n - 1) * STEP + 1;

// A rising series whose returns are NOT constant (a constant-return series is
// degenerate for correlation: zero variance, priced as 0 by contract).
const UP = [100, 110, 122, 135.5];
const retsOf = (c: number[]) => c.slice(1).map((v, i) => v / c[i]! - 1);
const applyRets = (r: number[], start = 100) => {
  const out = [start];
  for (const x of r) out.push(out[out.length - 1]! * (1 + x));
  return out;
};
const UP2 = UP.map((v) => v * 0.5); // identical returns, different scale
const DOWN = applyRets(retsOf(UP).map((r) => -r)); // exact mirror of UP
const FLAT = [100, 100, 100, 100]; // zero variance

describe("computeLockstep", () => {
  it("is +1 when every pair's returns move together (scale-free)", () => {
    const lsi = computeLockstep(series(UP, UP2), afterLast(4), 4);
    expect(lsi).not.toBeNull();
    expect(lsi!.value).toBeCloseTo(1, 10);
    expect(lsi!.pairs).toBe(2);
  });

  it("is −1 when pairs mirror each other", () => {
    const lsi = computeLockstep(series(UP, DOWN), afterLast(4), 4);
    expect(lsi!.value).toBeCloseTo(-1, 10);
  });

  it("counts a zero-variance pair as 0 correlation, never NaN", () => {
    const lsi = computeLockstep(series(UP, FLAT), afterLast(4), 4);
    expect(lsi!.value).toBe(0);
    expect(Number.isFinite(lsi!.value)).toBe(true);
  });

  it("needs at least two usable pairs", () => {
    expect(computeLockstep(series(UP), afterLast(4), 4)).toBeNull();
    expect(computeLockstep([], afterLast(4), 4)).toBeNull();
  });

  it("needs a full window of bars per pair", () => {
    expect(computeLockstep(series([100, 110], UP), afterLast(2), 4)).toBeNull();
  });

  it("uses only bars CLOSED at or before `at`", () => {
    // Bad bars sit after `at`: A keeps ripping, B collapses. If they leaked in
    // the correlation would collapse too — it must stay exactly 1.
    const a = [...UP, 146.41, 161.05];
    const b = [...UP2, 40, 30];
    const at = afterLast(4); // last closed bar is index 3 of 6
    const lsi = computeLockstep(series(a, b), at, 4);
    expect(lsi!.value).toBeCloseTo(1, 10);
  });

  it("drops pairs with a non-positive price in the window", () => {
    const broken = [100, 0, 100, 100];
    expect(computeLockstep(series(UP, broken), afterLast(4), 4)).toBeNull();
    // …and the remaining two valid pairs still price normally.
    const lsi = computeLockstep(series(UP, UP2, broken), afterLast(4), 4);
    expect(lsi!.value).toBeCloseTo(1, 10);
    expect(lsi!.pairs).toBe(2);
  });

  it("reports the contributing pair count", () => {
    const lsi = computeLockstep(series(UP, DOWN, UP2), afterLast(4), 4);
    expect(lsi!.pairs).toBe(3);
  });
});

describe("lockstepShadowTags", () => {
  const state = (value: number): LockstepState => ({ value, pairs: 20, computedAt: START });

  it("fires nothing below the lockstep line", () => {
    expect(lockstepShadowTags(state(LSI_LOCKSTEP_MIN - 0.01), "LONG")).toEqual([]);
    expect(lockstepShadowTags(state(LSI_LOCKSTEP_MIN - 0.01), "SHORT")).toEqual([]);
  });

  it("fires the side's tag AT the line (>= threshold)", () => {
    expect(lockstepShadowTags(state(LSI_LOCKSTEP_MIN), "LONG")).toEqual([
      SHADOW_TAG_LSI_LOCKSTEP_LONG,
    ]);
    expect(lockstepShadowTags(state(LSI_LOCKSTEP_MIN), "SHORT")).toEqual([
      SHADOW_TAG_LSI_LOCKSTEP_SHORT,
    ]);
  });

  it("fires the side's tag for a fully lockstep universe", () => {
    expect(lockstepShadowTags(state(0.98), "LONG")).toEqual([SHADOW_TAG_LSI_LOCKSTEP_LONG]);
    expect(lockstepShadowTags(state(0.98), "SHORT")).toEqual([SHADOW_TAG_LSI_LOCKSTEP_SHORT]);
  });

  it("is fail-open with no reading", () => {
    expect(lockstepShadowTags(null, "LONG")).toEqual([]);
    expect(lockstepShadowTags(null, "SHORT")).toEqual([]);
  });

  it("prices the 3h candidate separately without becoming a gate", () => {
    const state3h = { value: LSI_3H_LOCKSTEP_MIN, pairs: 20, computedAt: START };
    expect(lockstep3hShadowTags(state3h, "LONG")).toEqual(["lsi-3h-lockstep-long"]);
    expect(lockstep3hShadowTags(state3h, "SHORT")).toEqual(["lsi-3h-lockstep-short"]);
    expect(lockstep3hShadowTags(null, "LONG")).toEqual([]);
  });

  it("keeps LSI available when UBI is missing", () => {
    const lsi3h = { value: 0.7, pairs: 12, computedAt: START + 1 };
    const carrier = buildLockstepCarrier(null, null, lsi3h)!;
    expect(carrier.value).toBeUndefined();
    expect(carrier.lsi3h).toEqual(lsi3h);
    expect(carrier.computedAt).toBe(START + 1);
  });

  it("round-trips a 3H-only carrier through the cached JSON payload", () => {
    const lsi3h = { value: 0.7, pairs: 12, computedAt: START + 1 };
    const carrier = buildLockstepCarrier(null, null, lsi3h)!;
    const restored = JSON.parse(JSON.stringify(carrier));
    expect(restored.value).toBeUndefined();
    expect(restored.lsi3h).toEqual(lsi3h);
    expect(universeLsi3h(null, restored)).toEqual(lsi3h);
  });
});

describe("universeLsi", () => {
  const state = (value: number): LockstepState => ({ value, pairs: 20, computedAt: START });

  it("prefers an explicitly passed reading", () => {
    expect(universeLsi(state(0.7), { lsi: state(0.1) })!.value).toBe(0.7);
  });

  it("falls back to the reading carried on the tick's UBI object", () => {
    expect(universeLsi(null, { lsi: state(0.9) })!.value).toBe(0.9);
    expect(universeLsi(undefined, { lsi: state(0.9) })!.value).toBe(0.9);
  });

  it("is null when neither channel has a reading (fail-open)", () => {
    expect(universeLsi(null, null)).toBeNull();
    expect(universeLsi(undefined, undefined)).toBeNull();
    expect(universeLsi(null, {})).toBeNull();
  });

  it("treats an explicit null carrier as no reading", () => {
    expect(universeLsi(null, { lsi: null })).toBeNull();
  });

  it("prefers an explicit 3H reading over the cache carrier", () => {
    const explicit = { value: 0.8, pairs: 12, computedAt: START + 2 };
    expect(universeLsi3h(explicit, { lsi3h: { value: 0.2, pairs: 12, computedAt: START + 1 } })).toBe(explicit);
    expect(universeLsi3h(null, { lsi3h: explicit })).toBe(explicit);
    expect(universeLsi3h(null, null)).toBeNull();
  });
});
