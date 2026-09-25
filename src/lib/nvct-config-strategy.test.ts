import { describe, expect, it } from "vitest";

import { DEFAULT_CONFIG, resolveConfig, resolvePaperConfig } from "./layer2-signal";

describe("NVCT strategy configuration", () => {
  it("defaults to 4h shadow instrumentation with the spec's 1h+ normalization", () => {
    const cfg = resolveConfig({});
    expect(cfg.nvctShadowEnabled).toBe(true);
    expect(cfg.nvctNormPeriod).toBe(50);
    expect(cfg.nvctAtrPeriod).toBe(14);
    expect(cfg.nvctAbsThresh).toBe(1.5);
    expect(cfg.nvctImpThresh).toBe(1.5);
    expect(cfg.nvctSmoothSpan).toBe(3);
    expect(cfg.nvctRequireBodyAgreement).toBe(true);
  });

  it("preserves an explicit false and an explicit null smoothing choice", () => {
    const cfg = resolveConfig({ nvctShadowEnabled: false, nvctSmoothSpan: null });
    expect(cfg.nvctShadowEnabled).toBe(false);
    expect(cfg.nvctSmoothSpan).toBeNull();
  });

  it("falls back safely for invalid numeric values", () => {
    const cfg = resolveConfig({
      nvctNormPeriod: 0,
      nvctAtrPeriod: 2.5,
      nvctAbsThresh: Number.NaN,
      nvctImpThresh: -1,
      nvctSmoothSpan: 0,
    });
    expect(cfg.nvctNormPeriod).toBe(DEFAULT_CONFIG.nvctNormPeriod);
    expect(cfg.nvctAtrPeriod).toBe(DEFAULT_CONFIG.nvctAtrPeriod);
    expect(cfg.nvctAbsThresh).toBe(DEFAULT_CONFIG.nvctAbsThresh);
    expect(cfg.nvctImpThresh).toBe(DEFAULT_CONFIG.nvctImpThresh);
    expect(cfg.nvctSmoothSpan).toBe(DEFAULT_CONFIG.nvctSmoothSpan);
  });

  it("carries the NVCT settings through paper resolution", () => {
    expect(resolvePaperConfig({ nvctNormPeriod: 20 }).nvctNormPeriod).toBe(20);
  });
});
