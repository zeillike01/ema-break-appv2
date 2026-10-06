import { describe, expect, it } from "vitest";

import { simulateVariant, type Entry, type Variant } from "../run-exit-sweep-lab";

const SHIPPED: Variant = { name: "shipped 1.5/0.25/6", startR: 1.5, stepR: 0.25, maxR: 6 };
const SCALE50: Variant = {
  name: "scale 50% @1.0R + runner",
  startR: 1.5,
  stepR: 0.25,
  maxR: 6,
  scaleOut: { takeR: 1.0, frac: 0.5 },
};

/** LONG @100, 1.5% stop → sl 98.5, riskDist 1.5. Bars as [high, low, close]. */
function entry(bars: Array<[number, number, number]>, side: "LONG" | "SHORT" = "LONG"): Entry {
  const flat = new Float64Array(bars.length * 3);
  bars.forEach(([h, l, c], k) => {
    flat[k * 3] = h;
    flat[k * 3 + 1] = l;
    flat[k * 3 + 2] = c;
  });
  return {
    t: 1,
    day: "2026-01-01",
    pair: "TEST",
    side,
    entry: 100,
    sl: 98.5,
    riskDist: 1.5,
    fwd: flat,
    fwdN: bars.length,
    shippedR: 0,
    shippedReason: "",
  };
}

describe("exit-sweep scale-out @1.0R", () => {
  it("leaves trades that never reach 1.0R untouched (full stop)", () => {
    const e = entry([
      [100.4, 99.0, 99.5],
      [99.5, 98.0, 98.2],
    ]);
    expect(simulateVariant(e, SHIPPED).r).toBeCloseTo(-1, 9);
    const out = simulateVariant(e, SCALE50);
    expect(out.r).toBeCloseTo(-1, 9);
    expect(out.reason).toBe("Stop Loss");
  });

  it("banks half at +1.0R when the runner later stops: 0.5*1 + 0.5*(-1) = 0", () => {
    const e = entry([
      [102.0, 99.0, 101.0], // peak 1.33 → partial fires
      [100.5, 98.0, 98.2], // stop at 98.5
    ]);
    expect(simulateVariant(e, SHIPPED).r).toBeCloseTo(-1, 9);
    const out = simulateVariant(e, SCALE50);
    expect(out.r).toBeCloseTo(0, 9);
    expect(out.reason).toContain("ScaleOut");
  });

  it("blends with the trail when the runner wins: 0.5*1 + 0.5*2 = 1.5", () => {
    const e = entry([
      [103.0, 99.5, 102.5], // peak 2.0 → partial fires, lock ratchets to 2.0R = 103
      [102.8, 102.0, 102.2], // low 102 <= lock 103 → trail at 103 → runner +2R
    ]);
    expect(simulateVariant(e, SHIPPED).r).toBeCloseTo(2, 9);
    expect(simulateVariant(e, SCALE50).r).toBeCloseTo(1.5, 9);
  });

  it("is adverse-first: a bar hitting stop AND take books the stop with no partial", () => {
    const e = entry([[102.5, 98.0, 99.0]]);
    const out = simulateVariant(e, SCALE50);
    expect(out.r).toBeCloseTo(-1, 9);
    expect(out.reason).toBe("Stop Loss");
  });

  it("fires the partial on the max-target bar (price passes through 1.0R)", () => {
    const e = entry([[110.0, 99.5, 109.0]]); // high clears 6R target at 109
    expect(simulateVariant(e, SHIPPED).r).toBeCloseTo(6, 9);
    expect(simulateVariant(e, SCALE50).r).toBeCloseTo(0.5 * 1 + 0.5 * 6, 9);
  });
});
