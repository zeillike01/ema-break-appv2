import { describe, expect, it } from "vitest";

import { pairedT, shortAgainst } from "../run-ltf5m-short-lab";
import { ARMS } from "../run-ltf5m-short-sweep";
import { to3m } from "../run-ltf3m-short-sweep";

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

  it("to3m aggregates 1m bars on aligned boundaries with OHLCV rollup", () => {
    const m = (t: number, o: number, h: number, l: number, c: number, v: number) => ({ t, o, h, l, c, v });
    const b0 = 1_700_000_000_000 - (1_700_000_000_000 % 180_000);
    const bars = to3m([m(b0, 1, 2, 0.5, 1.5, 10), m(b0 + 60_000, 1.5, 3, 1, 2, 20), m(b0 + 120_000, 2, 2.5, 1.5, 1.8, 30)]);
    expect(bars).toHaveLength(1);
    expect(bars[0]).toEqual({ t: b0, c: 1.8, h: 3, l: 0.5, v: 60 });
    // A bar from the next boundary opens a new 3m bar (no look-ahead merge).
    expect(to3m([m(b0, 1, 1, 1, 1, 1), m(b0 + 180_000, 2, 2, 2, 2, 2)])).toHaveLength(2);
  });

  it("pairedT is positive when kept beats deleted per day", () => {
    const r = (day: number, v: number, above: boolean) => ({ r: v, day, f: { above, slopeFrac: 0, rsi: 50, volLog2: 0, drift: 0, sinceHigh: 0 } });
    const kept = [r(1, 2, false), r(1, 1, false), r(2, 3, false)];
    const deleted = [r(1, -1, true), r(1, 0, true), r(2, -1, true)];
    expect(pairedT(kept, deleted)).toBeGreaterThan(0);
    expect(pairedT(deleted, kept)).toBeLessThan(0);
  });
});
