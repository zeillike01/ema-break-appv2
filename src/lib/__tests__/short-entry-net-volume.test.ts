import { describe, expect, it } from "vitest";
import type { OhlcvBar, ShortEntryConfig } from "../short-entry/config";
import { SHORT_ENTRY_DEFAULTS } from "../short-entry/config";
import { emptyAccumulator, ingestDeals } from "../short-entry/deals-accumulator";
import { buildNetVolumeSeries, scoreExhaustion } from "../short-entry/net-volume";
import { checkChoch } from "../short-entry/structure-4h";

const H4 = 4 * 60 * 60 * 1000;
const cfg = SHORT_ENTRY_DEFAULTS as ShortEntryConfig;

function bar(i: number, o: number, h: number, l: number, c: number, v: number, takerBuy?: number): OhlcvBar {
  return { openTime: i * H4, open: o, high: h, low: l, close: c, volume: v, takerBuyVolume: takerBuy };
}

/**
 * Bars 0..9 with taker buy volume set per bar. Net volume per bar is 2*buy - vol.
 * H1 = bar 5 and H2 = bar 9 (breakdown high). Highs and lows are flat so only
 * volume and wicks drive the result.
 */
function series(takerBuys: number[], vols: number[] = takerBuys.map(() => 100)): OhlcvBar[] {
  return takerBuys.map((tb, i) => bar(i, 100, 101, 99, 100, vols[i], tb));
}

const H1 = 5;
const H2 = 9;

describe("net volume: exhaustion S1 (divergence)", () => {
  it("is true when H2 cvd is below H1 cvd (higher high, less net buying)", () => {
    // bars 0..5 net 0; bars 6..9 net -20 each => cvd[H1]=0, cvd[H2]=-80
    const tb = [50, 50, 50, 50, 50, 50, 40, 40, 40, 40];
    const bars = series(tb);
    const rows = buildNetVolumeSeries(bars, [], 5);
    const r = scoreExhaustion(bars, rows, H1, H2, cfg);
    if (!r.ok) throw new Error(r.reason);
    expect(r.s1).toBe(true);
    expect(r.detail.cvdH2).toBeLessThan(r.detail.cvdH1);
  });

  it("is false when H2 cvd is at or above H1 cvd", () => {
    // bars 6..9 net +20 each => cvd[H2] > cvd[H1]
    const tb = [50, 50, 50, 50, 50, 50, 60, 60, 60, 60];
    const bars = series(tb);
    const rows = buildNetVolumeSeries(bars, [], 5);
    const r = scoreExhaustion(bars, rows, H1, H2, cfg);
    if (!r.ok) throw new Error(r.reason);
    expect(r.s1).toBe(false);
  });
});

describe("net volume: exhaustion S3 (absorption)", () => {
  it("is true on a heavy-volume bar with a long upper wick at the high", () => {
    // bar 9 volume 300 vs prior 100s => rv = 300 / SMA5 = 300/140 ~ 2.14
    // upper wick = 110 - max(100, 102) = 8 of range 20 => 40%
    const tb = [50, 50, 50, 50, 50, 50, 60, 60, 60, 150];
    const vols = [100, 100, 100, 100, 100, 100, 100, 100, 100, 300];
    const bars = series(tb, vols);
    bars[9] = bar(9, 100, 110, 90, 102, 300, 150);
    const rows = buildNetVolumeSeries(bars, [], 5);
    const r = scoreExhaustion(bars, rows, H1, H2, cfg);
    if (!r.ok) throw new Error(r.reason);
    expect(r.s3).toBe(true);
    expect(r.detail.absorptionBars).toContain(9);
  });
});

describe("net volume: quiet high with steady buying", () => {
  it("makes S1, S2 and S3 all false", () => {
    // Constant 100 volume, 60 taker buy each bar => nv +20 per bar, dp 0.2, rv 1.
    const tb = Array.from({ length: 10 }, () => 60);
    const bars = series(tb);
    const rows = buildNetVolumeSeries(bars, [], 5);
    const r = scoreExhaustion(bars, rows, H1, H2, cfg);
    if (!r.ok) throw new Error(r.reason);
    expect(r.s1).toBe(false);
    expect(r.s2).toBe(false);
    expect(r.s3).toBe(false);
    expect(r.score).toBe(0);
  });
});

describe("net volume: determinism and frozen score", () => {
  it("returns the same output for the same candles", () => {
    const tb = [50, 50, 50, 50, 50, 50, 40, 40, 40, 40];
    const a = scoreExhaustion(series(tb), buildNetVolumeSeries(series(tb), [], 5), H1, H2, cfg);
    const b = scoreExhaustion(series(tb), buildNetVolumeSeries(series(tb), [], 5), H1, H2, cfg);
    expect(a).toEqual(b);
  });

  it("does not change when later candles are appended", () => {
    const tb = [50, 50, 50, 50, 50, 50, 40, 40, 40, 40];
    const bars = series(tb);
    const before = scoreExhaustion(bars, buildNetVolumeSeries(bars, [], 5), H1, H2, cfg);
    const extended = [
      ...bars,
      bar(10, 100, 130, 60, 60, 900, 10),
      bar(11, 60, 200, 10, 190, 1, 1),
      bar(12, 190, 300, 100, 120, 5000, 4990),
    ];
    const after = scoreExhaustion(extended, buildNetVolumeSeries(extended, [], 5), H1, H2, cfg);
    expect(after).toEqual(before);
  });
});

describe("net volume: data sources", () => {
  it("uses the 15m split and marks quality medium when 16 sub-bars exist", () => {
    const h4 = bar(0, 100, 110, 90, 100, 160);
    const sub = Array.from({ length: 16 }, (_, j) => ({
      openTime: j * 15 * 60 * 1000,
      open: 100,
      high: 110,
      low: 90,
      close: 110, // close at high => share 1 => all buy
      volume: 10,
    }));
    const rows = buildNetVolumeSeries([h4], sub, 5);
    expect(rows[0].source).toBe("15m_split");
    expect(rows[0].nvQuality).toBe("medium");
    expect(rows[0].buy).toBeCloseTo(160);
    expect(rows[0].nv).toBeCloseTo(160);
  });

  it("falls back to the 4H split with quality low when no 15m data exists", () => {
    const h4 = bar(0, 100, 110, 90, 100, 100); // close at mid => share 0.5
    const rows = buildNetVolumeSeries([h4], [], 5);
    expect(rows[0].source).toBe("4h_split");
    expect(rows[0].nvQuality).toBe("low");
    expect(rows[0].nv).toBeCloseTo(0);
    expect(rows[0].fallbackReason).toMatch(/no 15m candles/);
  });

  it("prefers a validated deals accumulator (source a, quality high)", () => {
    // Bar 0 of the series spans [0, H4). Accumulated deals: 60 buy + 40 sell.
    const h4 = bar(0, 100, 110, 90, 100, 100); // vol 100 matches the accumulator total
    const acc = emptyAccumulator();
    ingestDeals(acc, [
      { id: "a", time: 60_000, size: 60, takerBuy: true },
      { id: "b", time: 120_000, size: 40, takerBuy: false },
    ]);
    const rows = buildNetVolumeSeries([h4], [], 5, acc);
    expect(rows[0].source).toBe("taker");
    expect(rows[0].nvQuality).toBe("high");
    expect(rows[0].buy).toBe(60);
    expect(rows[0].sell).toBe(40);
    expect(rows[0].nv).toBe(20);
  });

  it("ignores an accumulator whose totals disagree with the bar volume (missed poll)", () => {
    // Accumulator saw only 30 of the bar's 100 volume: a poll gap.
    const h4 = bar(0, 100, 110, 90, 100, 100);
    const acc = emptyAccumulator();
    ingestDeals(acc, [{ id: "a", time: 60_000, size: 30, takerBuy: true }]);
    const rows = buildNetVolumeSeries([h4], [], 5, acc);
    // Falls through to the 4H close-location split (no 15m sub-bars here).
    expect(rows[0].source).toBe("4h_split");
    expect(rows[0].nvQuality).toBe("low");
  });
});
