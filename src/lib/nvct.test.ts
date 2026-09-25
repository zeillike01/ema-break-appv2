import { describe, expect, it } from "vitest";
import {
  NVCT_DEFAULTS,
  classifyNvct,
  computeNvctSeries,
  nvctAt,
  nvctBlocksSide,
  nvctLookback,
  nvctNetVolume,
  type NvctCandle,
  type NvctConfig,
} from "./nvct";

const cfg = (overrides: Partial<NvctConfig> = {}): NvctConfig => ({
  ...NVCT_DEFAULTS,
  normPeriod: 1,
  atrPeriod: 1,
  absThresh: 0.5,
  impThresh: 0.5,
  smoothSpan: null,
  ...overrides,
});

const candle = (overrides: Partial<NvctCandle> = {}): NvctCandle => ({
  open: 100,
  high: 110,
  low: 90,
  close: 100,
  volume: 100,
  ...overrides,
});

describe("nvctNetVolume", () => {
  it("prefers a finite delta, including an explicit zero", () => {
    expect(nvctNetVolume(candle({ delta: -17 }))).toBe(-17);
    expect(nvctNetVolume(candle({ delta: 0 }))).toBe(0);
  });

  it("falls back to the CLV proxy when delta is absent or non-finite", () => {
    expect(nvctNetVolume(candle({ high: 10, low: 0, close: 7.5, volume: 100 }))).toBe(50);
    expect(nvctNetVolume(candle({ delta: Number.NaN }))).toBe(0);
  });

  it("returns zero for a zero-range candle", () => {
    expect(nvctNetVolume(candle({ high: 100, low: 100, close: 100, volume: 999 }))).toBe(0);
  });
});

describe("computeNvctSeries", () => {
  it("keeps all normalized scores at zero through the warm-up window", () => {
    const bars = [
      candle({ open: 100, high: 110, low: 90, close: 105, volume: 100 }),
      candle({ open: 105, high: 115, low: 95, close: 110, volume: 100 }),
      candle({ open: 110, high: 120, low: 100, close: 115, volume: 100 }),
    ];
    const out = computeNvctSeries(bars, cfg({ normPeriod: 3, atrPeriod: 2, smoothSpan: null }));
    expect(out.slice(0, 3).every((x) => x.zD === 0 && x.zB === 0 && x.T === 0 && x.Abs === 0 && x.Imp === 0)).toBe(true);
    expect(out.every((x) => x.signal === undefined)).toBe(true);
    expect(out[2]!.zD).toBe(0);
  });

  it("zeros zD when the normalization window has no flow and zB when ATR is zero", () => {
    const flat = computeNvctSeries([candle({ high: 100, low: 100, close: 100, volume: 0 })], cfg());
    expect(flat[0]).toMatchObject({ D: 0, zD: 0, zB: 0, T: 0, Abs: 0, Imp: 0, signal: undefined });
  });

  it("uses raw D and body directions to calculate absorption signs", () => {
    const bullish = computeNvctSeries(
      [candle(), candle({ open: 100, high: 110, low: 90, close: 105, volume: 100 })],
      cfg(),
    )[1]!;
    expect(bullish.D).toBeGreaterThan(0);
    expect(bullish.T).toBeGreaterThan(0);
    expect(bullish.Abs).toBeGreaterThan(0);
    expect(bullish.signal).toBe("long_absorption");

    const bearish = computeNvctSeries(
      [candle(), candle({ open: 100, high: 110, low: 90, close: 95, volume: 100 })],
      cfg(),
    )[1]!;
    expect(bearish.D).toBeLessThan(0);
    expect(bearish.Abs).toBeLessThan(0);
    expect(bearish.signal).toBe("short_absorption");
  });

  it("zeroes impulse when body and D disagree unless agreement is disabled", () => {
    const disagreement = candle({ open: 105, high: 110, low: 90, close: 101, volume: 100 });
    expect(computeNvctSeries([candle(), disagreement], cfg({ requireBodyAgreement: true }))[1]!.Imp).toBe(0);
    expect(computeNvctSeries([candle(), disagreement], cfg({ requireBodyAgreement: false }))[1]!.Imp).toBeGreaterThan(0);
  });

  it("applies EMA smoothing to Abs and Imp", () => {
    const first = candle();
    const second = candle({ open: 100, high: 110, low: 90, close: 105, volume: 100 });
    const third = candle({ open: 105, high: 115, low: 95, close: 105, volume: 0 });
    const raw = computeNvctSeries([first, second, third], cfg({ smoothSpan: null }));
    const smoothed = computeNvctSeries([first, second, third], cfg({ smoothSpan: 3 }));
    expect(raw[1]!.Abs).toBeGreaterThan(0);
    expect(raw[2]!.Abs).toBe(0);
    // The first valid bar is seeded after the warm-up zero, so span 3 uses k=.5.
    expect(smoothed[1]!.Abs).toBeCloseTo(raw[1]!.Abs * 0.5, 10);
    expect(smoothed[2]!.Abs).toBeCloseTo(raw[1]!.Abs * 0.25, 10);
  });

  it("classifies a high-body, zero-flow candle as a vacuum", () => {
    const out = computeNvctSeries(
      [candle(), candle({ open: 100, high: 110, low: 90, close: 105, delta: 0, volume: 100 })],
      cfg({ absThresh: 0.2 }),
    )[1]!;
    expect(out.T).toBeLessThan(0);
    expect(out.signal).toBe("vacuum");
  });
});

describe("classifyNvct", () => {
  it("uses the specified single-tag priority order", () => {
    const c = cfg({ absThresh: 1, impThresh: 1 });
    expect(classifyNvct(2, 2, -2, 1, c)).toBe("long_absorption");
    expect(classifyNvct(-2, -2, 2, -1, c)).toBe("short_absorption");
    expect(classifyNvct(0, 2, -2, 1, c)).toBe("long_impulse");
    expect(classifyNvct(0, -2, 2, -1, c)).toBe("short_impulse");
    expect(classifyNvct(0, 0, -2, 0, c)).toBe("vacuum");
    expect(classifyNvct(0, 0, 0, 0, c)).toBeUndefined();
  });
});

describe("NVCT consumers", () => {
  it("sizes the minimum incremental lookback from the largest window", () => {
    expect(nvctLookback(NVCT_DEFAULTS)).toBe(60);
    expect(nvctLookback(cfg({ normPeriod: 50, atrPeriod: 14, smoothSpan: 3 }))).toBe(150);
  });

  it("finds the newest closed point at or before a decision time", () => {
    const points = [
      { index: 0, closeTime: 10, D: 0, zD: 0, zB: 0, T: 0, Abs: 0, Imp: 0, signal: undefined },
      { index: 1, closeTime: 20, D: 0, zD: 0, zB: 0, T: 0, Abs: 0, Imp: 0, signal: "vacuum" as const },
    ];
    expect(nvctAt(points, 9)).toBeNull();
    expect(nvctAt(points, 15)?.index).toBe(0);
    expect(nvctAt(points, 20)?.index).toBe(1);
  });

  it("vetoes vacuum and opposite-side absorption only", () => {
    const point = (signal: "long_absorption" | "short_absorption" | "vacuum") => ({
      index: 0, closeTime: 1, D: 0, zD: 0, zB: 0, T: 0, Abs: 0, Imp: 0, signal,
    });
    expect(nvctBlocksSide(point("vacuum"), "LONG")).toBe(true);
    expect(nvctBlocksSide(point("short_absorption"), "LONG")).toBe(true);
    expect(nvctBlocksSide(point("long_absorption"), "LONG")).toBe(false);
    expect(nvctBlocksSide(point("long_absorption"), "SHORT")).toBe(true);
    expect(nvctBlocksSide(null, "LONG")).toBe(false);
  });
});
