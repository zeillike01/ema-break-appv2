import { describe, expect, it } from "vitest";
import { longMomentumBlocks, longMomentumMissing } from "./long-momentum";
import { DEFAULT_CONFIG, resolveConfig, resolvePaperConfig } from "./layer2-signal";

describe("longMomentumBlocks", () => {
  it("passes a LONG when both readings are above 0", () => {
    expect(longMomentumBlocks({ side: "LONG", btcChange1h: 0.2, coinChange2h: 1.1 })).toBeNull();
    expect(longMomentumBlocks({ side: "LONG", btcChange1h: 0.0001, coinChange2h: 0.0001 })).toBeNull();
  });

  it("blocks a LONG when either reading is 0 or negative", () => {
    expect(longMomentumBlocks({ side: "LONG", btcChange1h: 0, coinChange2h: 1 })).toContain("long momentum");
    expect(longMomentumBlocks({ side: "LONG", btcChange1h: 0.3, coinChange2h: 0 })).toContain("long momentum");
    expect(longMomentumBlocks({ side: "LONG", btcChange1h: -0.1, coinChange2h: 1 })).toContain("long momentum");
    expect(longMomentumBlocks({ side: "LONG", btcChange1h: 1, coinChange2h: -0.1 })).toContain("long momentum");
    expect(longMomentumBlocks({ side: "LONG", btcChange1h: -1, coinChange2h: -2 })).toContain("long momentum");
  });

  it("never blocks a SHORT", () => {
    expect(longMomentumBlocks({ side: "SHORT", btcChange1h: -1, coinChange2h: -2 })).toBeNull();
  });

  it("fails open when a reading is missing or non-finite, and says it was missing", () => {
    const gap = { side: "LONG" as const, btcChange1h: 0.2, coinChange2h: 0.5 };
    for (const key of ["btcChange1h", "coinChange2h"] as const) {
      expect(longMomentumBlocks({ ...gap, [key]: undefined })).toBeNull();
      expect(longMomentumBlocks({ ...gap, [key]: null })).toBeNull();
      expect(longMomentumBlocks({ ...gap, [key]: NaN })).toBeNull();
      expect(longMomentumMissing({ ...gap, [key]: undefined })).toBe(true);
      expect(longMomentumMissing({ ...gap, [key]: Infinity })).toBe(true);
    }
    expect(longMomentumMissing(gap)).toBe(false);
  });

  it("is armed when the flag is unset and disarmed only by explicit false", () => {
    expect(longMomentumBlocks({ side: "LONG", btcChange1h: -1, coinChange2h: -1 })).toContain("long momentum");
    expect(longMomentumBlocks({ enabled: true, side: "LONG", btcChange1h: -1, coinChange2h: 1 })).toContain("long momentum");
    expect(longMomentumBlocks({ enabled: false, side: "LONG", btcChange1h: -1, coinChange2h: -1 })).toBeNull();
    expect(longMomentumMissing({ enabled: false, side: "LONG" })).toBe(false);
  });
});

describe("longMomentumGate config", () => {
  it("defaults ON for both resolvers", () => {
    expect(DEFAULT_CONFIG.longMomentumGate).toBe(true);
    expect(resolveConfig(null).longMomentumGate).toBe(true);
    expect(resolveConfig({}).longMomentumGate).toBe(true);
    expect(resolvePaperConfig(null).longMomentumGate).toBe(true);
  });

  it("keeps an unset stored row ON and an explicit false OFF", () => {
    expect(resolveConfig({ minScore: 8 }).longMomentumGate).toBe(true);
    expect(resolveConfig({ longMomentumGate: false }).longMomentumGate).toBe(false);
    expect(resolveConfig({ longMomentumGate: true }).longMomentumGate).toBe(true);
  });
});
