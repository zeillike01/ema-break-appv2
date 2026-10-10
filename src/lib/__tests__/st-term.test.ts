/**
 * SUPERTREND SCORE TERM (lab-only 2026-10-11). Pins the experiment contract:
 * default-off (bit-identical scoring without ohl), zeros-component shape,
 * and the bonus/penalty/symmetric arithmetic + the noEmaTerm kill switch.
 */
import { describe, expect, it } from "vitest";
import { computeLayer2Signal, DEFAULT_CONFIG } from "../layer2-signal";

const N = 120;
const closes = Array.from({ length: N }, (_, i) => 100 + i * 0.2); // steady uptrend
const high = closes.map((c) => c * 1.001);
const low = closes.map((c) => c * 0.999);

function sig(cfg: any, ohl?: { high: number[]; low: number[] }) {
  return computeLayer2Signal(closes, 0.2, 0.3, 0.0001, 0.2, 0.8, 0.3, 0.02, 5_000_000, cfg, ohl);
}

describe("SuperTrend score term", () => {
  it("is bit-identical to default scoring when off (no ohl)", () => {
    const a = sig(DEFAULT_CONFIG);
    const b = sig({ ...DEFAULT_CONFIG, stMode: "bonus", stWeight: 8 });
    expect(b.longScore).toBe(a.longScore);
    expect(b.shortScore).toBe(a.shortScore);
    const st = b.components.find((c) => c.k === "st")!;
    expect(st.long).toBe(0);
    expect(st.short).toBe(0);
    expect(st.v).toBeNull();
  });

  it("credits the agreeing side in bonus mode on a steady uptrend", () => {
    const s = sig({ ...DEFAULT_CONFIG, stMode: "bonus", stWeight: 8 }, { high, low });
    const st = s.components.find((c) => c.k === "st")!;
    expect(st.v).toBe(1); // recovery trend up on a steady climb
    expect(st.long).toBe(8);
    expect(st.short).toBe(0);
    const base = sig(DEFAULT_CONFIG);
    expect(s.longScore - base.longScore).toBe(8);
    expect(s.shortScore).toBe(base.shortScore);
  });

  it("charges the disagreeing side in penalty mode", () => {
    const s = sig({ ...DEFAULT_CONFIG, stMode: "penalty", stWeight: 8 }, { high, low });
    const st = s.components.find((c) => c.k === "st")!;
    expect(st.long).toBe(0);
    expect(st.short).toBe(-8);
  });

  it("splits half-weight both ways in symmetric mode", () => {
    const s = sig({ ...DEFAULT_CONFIG, stMode: "symmetric", stWeight: 8 }, { high, low });
    const st = s.components.find((c) => c.k === "st")!;
    expect(st.long).toBe(4);
    expect(st.short).toBe(-4);
  });

  it("noEmaTerm removes exactly the cross-term and keeps attribution additive", () => {
    const base = sig(DEFAULT_CONFIG);
    const s = sig({ ...DEFAULT_CONFIG, noEmaTerm: true });
    const ema = s.components.find((c) => c.k === "ema")!;
    expect(ema.long).toBe(0);
    expect(ema.short).toBe(0);
    // uptrend fixture: ema term was +16 long / -10 short
    expect(base.longScore - s.longScore).toBe(16);
    expect(base.shortScore - s.shortScore).toBe(-10);
    const longSum = s.components.reduce((a, c) => a + c.long, 0);
    expect(longSum).toBeCloseTo(s.longScore, 6);
  });
});
