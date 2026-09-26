import { describe, expect, it } from "vitest";

import { A_PLUS_SHORT_SCORE_MAX, isAPlusSetup } from "./a-plus-filter";

describe("A_PLUS_SHORT_SCORE_MAX (the frozen threshold)", () => {
  it("is pinned to the value the lab fitted — drift here re-fits the rule", () => {
    expect(A_PLUS_SHORT_SCORE_MAX).toBe(-28.38);
  });
});

describe("isAPlusSetup", () => {
  it("takes a LONG whose short case is emphatically rejected", () => {
    expect(isAPlusSetup("LONG", -30)).toBe(true);
    expect(isAPlusSetup("LONG", -38.87)).toBe(true);
  });

  it("declines a LONG whose short score is merely neutral", () => {
    expect(isAPlusSetup("LONG", -28.37)).toBe(false);
    expect(isAPlusSetup("LONG", 0)).toBe(false);
    expect(isAPlusSetup("LONG", 63.04)).toBe(false);
  });

  it("is inclusive at the threshold", () => {
    expect(isAPlusSetup("LONG", A_PLUS_SHORT_SCORE_MAX)).toBe(true);
    expect(isAPlusSetup("LONG", A_PLUS_SHORT_SCORE_MAX + 0.0001)).toBe(false);
    expect(isAPlusSetup("LONG", A_PLUS_SHORT_SCORE_MAX - 0.0001)).toBe(true);
  });

  it("never takes a SHORT, however low its own short score", () => {
    // A low shortScore on a SHORT means the bot's short case is weak — the
    // opposite of a reason to short. The rule is long-only by construction.
    expect(isAPlusSetup("SHORT", -100)).toBe(false);
    expect(isAPlusSetup("SHORT", -38.87)).toBe(false);
    expect(isAPlusSetup("SHORT", 50)).toBe(false);
  });

  it("declines rather than guesses when shortScore was never recorded", () => {
    expect(isAPlusSetup("LONG", undefined)).toBe(false);
    expect(isAPlusSetup("LONG", null)).toBe(false);
  });

  it("declines non-finite readings instead of letting them compare true", () => {
    expect(isAPlusSetup("LONG", NaN)).toBe(false);
    expect(isAPlusSetup("LONG", Infinity)).toBe(false);
    expect(isAPlusSetup("LONG", -Infinity)).toBe(false);
  });
});
