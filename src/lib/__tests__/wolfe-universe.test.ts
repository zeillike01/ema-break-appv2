import { describe, expect, it } from "vitest";
import { wolfeUniverse, WOLFE_EXTRA_COINS } from "../wolfe-universe";

describe("wolfeUniverse", () => {
  const layer1 = ["BTC", "ETH", "SOL", "XRP", "SUI"];

  it("excludes BTC from the Layer-1 list", () => {
    expect(wolfeUniverse(layer1)).not.toContain("BTC");
  });

  it("appends the extra cohort after Layer 1", () => {
    const u = wolfeUniverse(layer1);
    expect(u.slice(0, 4)).toEqual(["ETH", "SOL", "XRP", "SUI"]);
    expect(u.slice(4)).toEqual([...WOLFE_EXTRA_COINS]);
  });

  it("has no duplicates even when an extra is already in Layer 1", () => {
    const u = wolfeUniverse(["ETH", "BNB"], ["BNB", "LTC"]);
    expect(u).toEqual(["ETH", "BNB", "LTC"]);
    expect(new Set(u).size).toBe(u.length);
  });

  it("ships exactly 10 extra coins, none of them BTC", () => {
    expect(WOLFE_EXTRA_COINS).toHaveLength(10);
    expect(WOLFE_EXTRA_COINS).not.toContain("BTC");
    expect(new Set(WOLFE_EXTRA_COINS).size).toBe(10);
  });
});
