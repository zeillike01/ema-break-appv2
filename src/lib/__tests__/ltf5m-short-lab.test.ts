import { describe, expect, it } from "vitest";

import { pairedT, shortAgainst } from "../run-ltf5m-short-lab";
import { ARMS } from "../run-ltf5m-short-sweep";

/**
 * LTF 5M SHORT-mirror helpers (2026-10-06).
 * Pins the mirror semantics: for a SHORT, 5m-close-ABOVE-EMA20 is the
 * "against" cohort (the exact flip of the shipped LONG arm).
 */
describe("ltf5m short-mirror helpers", () => {
  it("shortAgainst fires only when 5m closed above its EMA20", () => {
    const mk = (above: boolean) => ({ above, slopeFrac: 0, rsi: 50, volLog2: 0, drift: 0, sinceHigh: 0 });
    expect(shortAgainst(mk(true))).toBe(true);
    expect(shortAgainst(mk(false))).toBe(false);
  });

  it("sweep grid is pre-registered, unique, and reuses the mirror arm", () => {
    const names = ARMS.map((a) => a.name);
    expect(ARMS.length).toBeGreaterThan(20);
    expect(new Set(names).size).toBe(names.length);
    const mk = (above: boolean) => ({ above, slopeFrac: 0.002, rsi: 72, volLog2: 0, drift: 0, sinceHigh: 2 });
    const head = ARMS.find((a) => a.name.startsWith("F1 against"))!;
    expect(head.pred(mk(true))).toBe(shortAgainst(mk(true)));
    // Conjunctions must be weakly narrower than their single-leg parents.
    const conj = ARMS.find((a) => a.name === "against+rising")!;
    expect(conj.pred(mk(true))).toBe(true);
    expect(conj.pred({ ...mk(true), slopeFrac: -0.002 })).toBe(false);
  });

  it("pairedT is positive when kept beats deleted per day", () => {
    const r = (day: number, v: number, above: boolean) => ({ r: v, day, f: { above, slopeFrac: 0, rsi: 50, volLog2: 0, drift: 0, sinceHigh: 0 } });
    const kept = [r(1, 2, false), r(1, 1, false), r(2, 3, false)];
    const deleted = [r(1, -1, true), r(1, 0, true), r(2, -1, true)];
    expect(pairedT(kept, deleted)).toBeGreaterThan(0);
    expect(pairedT(deleted, kept)).toBeLessThan(0);
  });
});
