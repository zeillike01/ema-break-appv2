import { describe, expect, it } from "vitest";
import { LAYER1_PAIRS, LIVE_EXCLUDED_PAIRS, isLiveTradable } from "../tracked-pairs";

// BTC is the live book's regime INPUT, not a tradable in it (2026-10-25, user
// decision). The guard is enforced in liveBrokerRuntime (scan list +
// processPairLive); these lock the helper both of them read.
describe("live universe exclusion", () => {
  it("bars BTC from live entries", () => {
    expect(isLiveTradable("BTC")).toBe(false);
  });

  it("is case-insensitive (pair ids are upper-case in the ledger)", () => {
    expect(isLiveTradable("btc")).toBe(false);
    expect(isLiveTradable("Btc")).toBe(false);
  });

  it("re-admits every other tracked pair — exactly one is barred", () => {
    // Also pins that BTC is still SCANNED (it is in LAYER1_PAIRS): paper keeps
    // trading it, so the metrics row the live gates read must keep existing.
    expect(LAYER1_PAIRS).toContain("BTC");
    expect(LAYER1_PAIRS.filter((p) => !isLiveTradable(p))).toEqual(["BTC"]);
  });

  it("names only tracked pairs, so a typo cannot silently bar nothing", () => {
    for (const pair of LIVE_EXCLUDED_PAIRS) expect(LAYER1_PAIRS).toContain(pair);
  });

  it("makes no claim about coins outside the tracked universe", () => {
    expect(isLiveTradable("NOT_A_PAIR")).toBe(true);
  });
});
