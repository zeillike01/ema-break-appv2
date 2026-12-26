import { describe, expect, it } from "vitest";
import {
  ENTRY_QUALITY_MAX_SCORE,
  ENTRY_QUALITY_MIN_SCORE,
  entryQualityBlocks,
  scoreEntryQuality,
} from "./entry-quality";
import { DEFAULT_CONFIG, resolveConfig, resolvePaperConfig } from "./layer2-signal";

// A perfect SHORT: every check reads +1.
const goodShort = {
  side: "SHORT" as const,
  priceChange2h: -1.2,
  btcChange1h: -0.3,
  coinWinRate20: 40,
  bidAskImbalance: 0.42,
};

describe("scoreEntryQuality", () => {
  it("gives a perfect SHORT +5 and a perfect LONG +3", () => {
    expect(scoreEntryQuality(goodShort).q).toBe(5);
    const long = scoreEntryQuality({ ...goodShort, side: "LONG" });
    expect(long.q).toBe(3);
    expect(long.checks[0]).toBe(-1);
  });

  it("scores the LONG side check as -1 while the other checks stay +1", () => {
    const r = scoreEntryQuality({ ...goodShort, side: "LONG" });
    expect(r.checks).toEqual([-1, 1, 1, 1, 1]);
  });

  it("is -1 at each boundary, inclusive on the losing side", () => {
    // BTC 0.05 -> -1, imbalance 0.55 -> -1, win rate 65 -> -1, flat price -> -1.
    expect(scoreEntryQuality({ ...goodShort, btcChange1h: 0.05 }).checks[2]).toBe(-1);
    expect(scoreEntryQuality({ ...goodShort, bidAskImbalance: 0.55 }).checks[4]).toBe(-1);
    expect(scoreEntryQuality({ ...goodShort, coinWinRate20: 65 }).checks[3]).toBe(-1);
    expect(scoreEntryQuality({ ...goodShort, priceChange2h: 0 }).checks[1]).toBe(-1);
    // One step inside each boundary keeps the point.
    expect(scoreEntryQuality({ ...goodShort, btcChange1h: 0.0499 }).checks[2]).toBe(1);
    expect(scoreEntryQuality({ ...goodShort, bidAskImbalance: 0.5499 }).checks[4]).toBe(1);
    expect(scoreEntryQuality({ ...goodShort, coinWinRate20: 64.99 }).checks[3]).toBe(1);
    expect(scoreEntryQuality({ ...goodShort, priceChange2h: -0.01 }).checks[1]).toBe(1);
  });

  it("stays inside the -5..+5 score range and reaches its SHORT end", () => {
    // A SHORT always wins check 1 (+1), so its floor is -3; the -5 floor is a
    // LONG with every context check negative.
    const worstShort = scoreEntryQuality({
      side: "SHORT",
      priceChange2h: 2,
      btcChange1h: 1,
      coinWinRate20: 80,
      bidAskImbalance: 0.7,
    });
    expect(worstShort.q).toBe(-3);
    const worstLong = scoreEntryQuality({
      side: "LONG",
      priceChange2h: 2,
      btcChange1h: 1,
      coinWinRate20: 80,
      bidAskImbalance: 0.7,
    });
    expect(worstLong.q).toBe(ENTRY_QUALITY_MIN_SCORE);
    expect(worstLong.q).toBe(-5);
    expect(ENTRY_QUALITY_MIN_SCORE).toBe(-5);
    expect(ENTRY_QUALITY_MAX_SCORE).toBe(5);
    // A SHORT only reaches +5 with all four context checks positive.
    const bestShort = scoreEntryQuality(goodShort);
    expect(bestShort.q).toBe(ENTRY_QUALITY_MAX_SCORE);
    expect(bestShort.q).toBe(5);
  });

  it("is incomplete (q null) when any input is missing or non-finite", () => {
    expect(scoreEntryQuality(goodShort).complete).toBe(true);
    for (const key of [
      "priceChange2h",
      "btcChange1h",
      "coinWinRate20",
      "bidAskImbalance",
    ] as const) {
      expect(scoreEntryQuality({ ...goodShort, [key]: undefined }).q).toBeNull();
      expect(scoreEntryQuality({ ...goodShort, [key]: null }).q).toBeNull();
      expect(scoreEntryQuality({ ...goodShort, [key]: NaN }).q).toBeNull();
      expect(scoreEntryQuality({ ...goodShort, [key]: Infinity }).complete).toBe(false);
    }
    expect(scoreEntryQuality({ ...goodShort, side: undefined }).q).toBeNull();
    expect(scoreEntryQuality({ ...goodShort, side: "FLAT" }).q).toBeNull();
  });
});

describe("entryQualityBlocks", () => {
  it("blocks a SHORT at q 2 and passes it at q 3", () => {
    expect(entryQualityBlocks({ side: "SHORT", q: 2 })).toContain("entry quality");
    expect(entryQualityBlocks({ side: "SHORT", q: 3 })).toBeNull();
    expect(entryQualityBlocks({ side: "SHORT", q: 5 })).toBeNull();
  });

  it("never blocks a LONG, however low q is", () => {
    expect(entryQualityBlocks({ side: "LONG", q: -5 })).toBeNull();
    expect(entryQualityBlocks({ side: "LONG", q: 0 })).toBeNull();
  });

  it("passes an incomplete score (q missing / non-finite)", () => {
    expect(entryQualityBlocks({ side: "SHORT", q: null })).toBeNull();
    expect(entryQualityBlocks({ side: "SHORT", q: undefined })).toBeNull();
    expect(entryQualityBlocks({ side: "SHORT", q: NaN })).toBeNull();
  });

  it("is armed when the flag is unset and disarmed only by explicit false", () => {
    expect(entryQualityBlocks({ side: "SHORT", q: 1 })).toContain("entry quality");
    expect(entryQualityBlocks({ enabled: true, side: "SHORT", q: 1 })).toContain("entry quality");
    expect(entryQualityBlocks({ enabled: false, side: "SHORT", q: 1 })).toBeNull();
  });
});

describe("entry quality gate config", () => {
  it("defaults ON for both resolvers", () => {
    expect(DEFAULT_CONFIG.entryQualityShortGate).toBe(true);
    expect(resolveConfig(null).entryQualityShortGate).toBe(true);
    expect(resolveConfig({}).entryQualityShortGate).toBe(true);
    expect(resolvePaperConfig(null).entryQualityShortGate).toBe(true);
  });

  it("keeps an unset stored row ON and an explicit false OFF", () => {
    expect(resolveConfig({ minScore: 8 }).entryQualityShortGate).toBe(true);
    expect(resolveConfig({ entryQualityShortGate: false }).entryQualityShortGate).toBe(false);
    expect(resolveConfig({ entryQualityShortGate: true }).entryQualityShortGate).toBe(true);
  });
});
