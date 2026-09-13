/**
 * Tests for the proxy book's tight-ATR entry gate (the audited INVERSE
 * "Tight Rope" rule — allow flips only while ATR(14) is below its SMA20).
 *
 * The parity risk here is the same one the proxy signal itself guards
 * against: this gate's numbers came from run-volume-veto-lab.ts /
 * audit-proxy-atr-flip.ts, and any drift in the TR/ATR construction silently
 * de-tunes the live gate from everything the audit measured. So besides
 * hand-computed cases, the tests check the gate against an INDEPENDENT
 * reference implementation written differently (reduce-based, no shared
 * helpers) across a pseudo-random walk.
 */

import { describe, expect, it } from "vitest";
import {
  ATR_GATE_MIN_INDEX,
  ATR_GATE_REF_WINDOW,
  tightAtrGateAt,
  trueRangeSeries,
  wilderAtr14,
  type ProxyExitBar,
} from "./proxy-signal";

/** Synthetic 15m bars from closes, with a constant body so TR is predictable. */
function barsFromCloses(closes: number[], range = 1): ProxyExitBar[] {
  return closes.map((c, i) => ({
    openTime: i * 900_000,
    closeTime: (i + 1) * 900_000,
    open: c,
    high: c + range / 2,
    low: c - range / 2,
    close: c,
    volume: 1,
  }));
}

/** Deterministic PRNG so the random-walk test never flakes. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * INDEPENDENT reference gate: same spec, different code shape (reduce-based,
 * rolling recursion written from the Wilder definition, no shared helpers).
 */
function referenceTightAtr(bars: ProxyExitBar[], i: number): boolean {
  const trs: number[] = bars.map((b, k) =>
    k === 0
      ? NaN
      : Math.max(
          b.high - b.low,
          Math.abs(b.high - bars[k - 1].close),
          Math.abs(b.low - bars[k - 1].close),
        ),
  );
  const atrAt = (idx: number): number => {
    if (idx < 14) return NaN;
    let a = trs.slice(1, 15).reduce((s, v) => s + v, 0) / 14;
    for (let k = 15; k <= idx; k++) a = (a * 13 + trs[k]) / 14;
    return a;
  };
  if (i < 33) return false;
  const atrs = Array.from({ length: i + 1 }, (_, k) => atrAt(k));
  const win = atrs.slice(i - 19, i + 1);
  if (win.some((v) => !Number.isFinite(v))) return false;
  return atrs[i] < win.reduce((s, v) => s + v, 0) / 20;
}

describe("trueRangeSeries", () => {
  it("leaves index 0 undefined and computes max(H-L, |H-PC|, |L-PC|)", () => {
    const tr = trueRangeSeries(barsFromCloses([10, 12], 1));
    expect(Number.isNaN(tr[0])).toBe(true);
    // range 1, |12.5-10| = 2.5, |11.5-10| = 1.5 → TR = 2.5
    expect(tr[1]).toBeCloseTo(2.5, 10);
  });

  it("matches a flat TR when the gap dominates the body", () => {
    // closes step by 2 with a ±0.5 body → the H/PC gap is 2.5 and dominates
    const bars = barsFromCloses(Array.from({ length: 30 }, (_, k) => 100 + 2 * k), 1);
    const tr = trueRangeSeries(bars);
    for (let i = 1; i < bars.length; i++) expect(tr[i]).toBeCloseTo(2.5, 10);
  });
});

describe("wilderAtr14", () => {
  it("seeds with the SMA of TR[1..14] at index 14 and is flat on constant TR", () => {
    const bars = barsFromCloses(Array.from({ length: 40 }, (_, k) => 100 + 3 * k), 1);
    const tr = trueRangeSeries(bars);
    const atr = wilderAtr14(tr);
    for (let i = 0; i < ATR_GATE_MIN_INDEX; i++) expect(Number.isNaN(atr[i])).toBe(true);
    // closes step by 3 with a ±0.5 body → flat TR of 3.5
    expect(atr[ATR_GATE_MIN_INDEX]).toBeCloseTo(3.5, 10);
    expect(atr[39]).toBeCloseTo(3.5, 10);
  });

  it("returns all-NaN on a too-short series", () => {
    const atr = wilderAtr14(trueRangeSeries(barsFromCloses([1, 2, 3])));
    expect(atr.every((v) => Number.isNaN(v))).toBe(true);
  });
});

describe("tightAtrGateAt", () => {
  const closes = (n: number, amp: number, phase = 0): number[] =>
    Array.from({ length: n }, (_, k) => 100 + (k % 2 === phase ? amp : -amp));

  it("fails CLOSED during warm-up (before index 33) and on NaN references", () => {
    const bars = barsFromCloses(closes(80, 5));
    const tr = trueRangeSeries(bars);
    const atr = wilderAtr14(tr);
    for (let i = 0; i < ATR_GATE_MIN_INDEX + ATR_GATE_REF_WINDOW - 1; i++) {
      expect(tightAtrGateAt(tr, atr, i)).toBe(false);
    }
    expect(tightAtrGateAt(tr, atr, Number.NaN)).toBe(false);
  });

  it("ALLOWS when volatility is contracting (calm after violent bars)", () => {
    const closesArr = [...closes(50, 5), ...closes(20, 0.1, 1)];
    const bars = barsFromCloses(closesArr);
    const tr = trueRangeSeries(bars);
    const atr = wilderAtr14(tr);
    expect(tightAtrGateAt(tr, atr, closesArr.length - 1)).toBe(true);
  });

  it("VETOES when volatility is expanding (violent after calm bars)", () => {
    const closesArr = [...closes(50, 0.1), ...closes(20, 5, 1)];
    const bars = barsFromCloses(closesArr);
    const tr = trueRangeSeries(bars);
    const atr = wilderAtr14(tr);
    expect(tightAtrGateAt(tr, atr, closesArr.length - 1)).toBe(false);
  });

  it("agrees with the independent reference at every index of a random walk", () => {
    const rng = mulberry32(20260913);
    const closesArr = [100];
    for (let k = 1; k < 300; k++) {
      closesArr.push(closesArr[k - 1] * (1 + (rng() - 0.5) * 0.02));
    }
    const bars = barsFromCloses(closesArr);
    const tr = trueRangeSeries(bars);
    const atr = wilderAtr14(tr);
    for (let i = 0; i < closesArr.length; i++) {
      expect(tightAtrGateAt(tr, atr, i)).toBe(referenceTightAtr(bars, i));
    }
  });
});
