import { describe, expect, it } from "vitest";
import {
  evaluateShortExit,
  type OpenShortBracket,
} from "../short-entry/exit-15m";
import type { OhlcvBar } from "../short-entry/config";

const T0 = 1_700_000_000_000;
const M15 = 15 * 60 * 1000;

/** A 15m bar whose open time is `i` bars after T0. */
function bar(i: number, o: number, h: number, l: number, c = o): OhlcvBar {
  return {
    openTime: T0 + i * M15,
    open: o,
    high: h,
    low: l,
    close: c,
    volume: 1000,
  };
}

const TRADE: OpenShortBracket = {
  entry: 100,
  stop: 102,
  tp1: 97.5,
  fillTime: T0,
};

describe("evaluateShortExit", () => {
  it("holds while both brackets stay untouched", () => {
    const bars = [
      bar(0, 100, 100.5, 99.5),
      bar(1, 100, 101, 98),
      bar(2, 99, 99.9, 98.2),
    ];
    expect(evaluateShortExit(bars, TRADE)).toBeNull();
  });

  it("never resolves on the fill bar, even if that bar spans the stop", () => {
    // The fill bar's high is above the stop and its low below TP1. Ordering
    // inside the bar is unknowable, so the manager must wait for bar 1.
    const bars = [bar(0, 100, 103, 96), bar(1, 100, 100.4, 99.6)];
    expect(evaluateShortExit(bars, TRADE)).toBeNull();
  });

  it("stops out when a bar's high reaches the stop", () => {
    const bars = [
      bar(0, 100, 100.2, 99.8),
      bar(1, 100, 102.1, 99.4),
      bar(2, 101, 103, 100),
    ];
    const out = evaluateShortExit(bars, TRADE);
    expect(out?.reason).toBe("stop");
    expect(out?.price).toBe(102);
    expect(out?.atTime).toBe(T0 + M15);
    expect(out?.barsHeld).toBe(1);
  });

  it("takes TP1 when a bar's low reaches the target first", () => {
    const bars = [bar(0, 100, 100.2, 99.8), bar(1, 99.6, 99.9, 97.4)];
    const out = evaluateShortExit(bars, TRADE);
    expect(out?.reason).toBe("tp1");
    expect(out?.price).toBe(97.5);
    expect(out?.barsHeld).toBe(1);
  });

  it("resolves a bar that spans both levels as the stop (pessimistic)", () => {
    const bars = [bar(0, 100, 100.2, 99.8), bar(1, 100, 102.5, 97.0)];
    expect(evaluateShortExit(bars, TRADE)?.reason).toBe("stop");
  });

  it("fills a gap through the stop at the open, which is worse than the level", () => {
    const bars = [bar(0, 100, 100.2, 99.8), bar(1, 104, 104.5, 103.8)];
    const out = evaluateShortExit(bars, TRADE);
    expect(out?.reason).toBe("stop");
    expect(out?.price).toBe(104);
    expect(out?.detail).toContain("gapped");
  });

  it("fills a gap through TP1 at the open, which is better than the level", () => {
    const bars = [bar(0, 100, 100.2, 99.8), bar(1, 96, 96.4, 95.8)];
    const out = evaluateShortExit(bars, TRADE);
    expect(out?.reason).toBe("tp1");
    expect(out?.price).toBe(96);
  });

  it("refuses a bracket the engine could not have produced (TP1 above the stop)", () => {
    expect(
      evaluateShortExit([bar(1, 100, 103, 96)], { ...TRADE, tp1: 103 }),
    ).toBeNull();
    expect(
      evaluateShortExit([bar(1, 100, 103, 96)], { ...TRADE, stop: 0 }),
    ).toBeNull();
  });

  it("returns null when there is no bar after the fill", () => {
    expect(evaluateShortExit([bar(0, 100, 103, 96)], TRADE)).toBeNull();
    expect(evaluateShortExit([], TRADE)).toBeNull();
  });
});
