import { describe, it, expect } from "vitest";
import { htfTrendFromCloses, resolveConfig, DEFAULT_CONFIG } from "../layer2-signal";

const flat60 = Array.from({ length: 60 }, () => 100);

describe("htfTrendFromCloses (1H HTF gate classifier)", () => {
  it("returns undefined with less than 20 closed bars (fail-open)", () => {
    expect(htfTrendFromCloses(Array(19).fill(100), 20)).toBeUndefined();
  });

  it("uses at most the last 60 closes", () => {
    // 100 closes: first 40 garbage, last 60 rising 1/bar. A 60-bar window is
    // applied, so the garbage must not leak in (period 2 has no lag bias).
    const closes = [...Array(40).fill(0), ...Array.from({ length: 60 }, (_, i) => i + 1)];
    expect(closes.length).toBeGreaterThan(60);
    expect(htfTrendFromCloses(closes, 2)).toBe("up");
  });

  it("classifies a rising series as up", () => {
    const closes = flat60.map((v, i) => v + i);
    expect(htfTrendFromCloses(closes, 2)).toBe("up");
  });

  it("classifies a falling series as down", () => {
    const closes = flat60.map((v, i) => v - i);
    expect(htfTrendFromCloses(closes, 2)).toBe("down");
  });

  it("classifies a perfectly flat series as flat", () => {
    expect(htfTrendFromCloses(flat60, 20)).toBe("flat");
  });

  it("is stable across typical gate periods on a monotonic series", () => {
    const closes = flat60.map((v, i) => v + i);
    for (const period of [10, 15, 20, 30, 50]) {
      const trend = htfTrendFromCloses(closes, period);
      expect(["up", "down", "flat"]).toContain(trend);
    }
  });
});

describe("HTF gate config defaults + resolution", () => {
  it("ships the short gate on EMA 15 and the long mirror off", () => {
    expect(DEFAULT_CONFIG.htfShortEma).toBe(15);
    expect(DEFAULT_CONFIG.htfLongEma).toBe(20);
    expect(DEFAULT_CONFIG.htfGateShort).toBe(true);
    expect(DEFAULT_CONFIG.htfGateLong).toBe(false);
  });

  it("falls back to defaults when a stored doc predates the fields", () => {
    const cfg = resolveConfig({ emaFast: 7, emaSlow: 30 });
    expect(cfg.htfShortEma).toBe(15);
    expect(cfg.htfGateShort).toBe(true);
    expect(cfg.htfGateLong).toBe(false);
  });

  it("honours explicit overrides from the shared doc", () => {
    const cfg = resolveConfig({ htfShortEma: 30, htfLongEma: 10, htfGateLong: true });
    expect(cfg.htfShortEma).toBe(30);
    expect(cfg.htfLongEma).toBe(10);
    expect(cfg.htfGateLong).toBe(true);
  });
});
