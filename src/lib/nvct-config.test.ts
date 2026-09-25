import { describe, expect, it } from "vitest";

import {
  nvctConfigFromSettings,
  nvctConfigKey,
  type NvctRuntimeSettings,
} from "./nvct";

const settings: NvctRuntimeSettings = {
  enabled: true,
  normPeriod: 50,
  atrPeriod: 14,
  absThresh: 1.5,
  impThresh: 1.5,
  smoothSpan: 3,
  requireBodyAgreement: true,
};

describe("NVCT runtime settings", () => {
  it("normalizes the 4h shadow defaults", () => {
    expect(nvctConfigFromSettings(settings)).toEqual({
      normPeriod: 50,
      atrPeriod: 14,
      absThresh: 1.5,
      impThresh: 1.5,
      smoothSpan: 3,
      requireBodyAgreement: true,
    });
  });

  it("allows null to explicitly disable smoothing", () => {
    expect(nvctConfigFromSettings({ ...settings, smoothSpan: null })?.smoothSpan).toBeNull();
  });

  it("fails closed for disabled or invalid settings", () => {
    expect(nvctConfigFromSettings({ ...settings, enabled: false })).toBeNull();
    expect(nvctConfigFromSettings({ ...settings, normPeriod: 0 })).toBeNull();
    expect(nvctConfigFromSettings({ ...settings, atrPeriod: 1.5 })).toBeNull();
    expect(nvctConfigFromSettings({ ...settings, absThresh: Number.NaN })).toBeNull();
    expect(nvctConfigFromSettings({ ...settings, smoothSpan: 0 })).toBeNull();
  });

  it("changes the cache key when any classification setting changes", () => {
    const base = nvctConfigFromSettings(settings)!;
    expect(nvctConfigKey(base)).not.toBe(nvctConfigKey({ ...base, normPeriod: 20 }));
    expect(nvctConfigKey(base)).not.toBe(nvctConfigKey({ ...base, smoothSpan: null }));
    expect(nvctConfigKey(base)).toBe(nvctConfigKey({ ...base }));
  });
});
