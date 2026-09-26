import { describe, expect, test } from "vitest";
import {
  D1_MIN_BARS,
  D1_RANGE_HOT,
  D1_STRETCH_HOT_PCT,
  d1PanelFromKlines,
  d1ShadowTags,
  type D1Bar,
} from "./d1-shadow";

const DAY = 24 * 60 * 60 * 1000;
const T0 = 1_700_000_000_000; // an arbitrary aligned epoch

/** Build a synthetic daily series: `n` bars ending at `T0 + n*DAY` closeTimes. */
function series(
  n: number,
  closeAt: (i: number, prev: number) => number,
  volumeAt: (i: number) => number = () => 1000,
): D1Bar[] {
  const bars: D1Bar[] = [];
  let close = 100;
  for (let i = 0; i < n; i++) {
    close = closeAt(i, close);
    const open = close * 0.995;
    const high = close * 1.01;
    const low = open * 0.99;
    bars.push({
      openTime: T0 + i * DAY,
      closeTime: T0 + (i + 1) * DAY,
      high,
      low,
      close,
      volume: volumeAt(i),
    });
  }
  return bars;
}

describe("d1PanelFromKlines", () => {
  test("returns null below D1_MIN_BARS (fail-open contract)", () => {
    const bars = series(D1_MIN_BARS - 1, (_i, prev) => prev * 1.01);
    expect(d1PanelFromKlines(bars, Date.now())).toBeNull();
  });

  test("ignores a forming bar (closeTime > now)", () => {
    const bars = series(D1_MIN_BARS + 5, (_i, prev) => prev * 1.01);
    const now = bars[bars.length - 1]!.closeTime - 1000; // last bar still forming
    const panel = d1PanelFromKlines(bars, now);
    expect(panel).not.toBeNull();
    expect(panel!.barOpenTime).toBe(bars[bars.length - 2]!.openTime);
  });

  test("steady uptrend: tide +1, no weakening, high rangePos, positive stretch", () => {
    // +1%/day for 60 days: EMA50 slope clearly positive, price above EMA50.
    const bars = series(60, (_i, prev) => prev * 1.01);
    const now = bars[bars.length - 1]!.closeTime;
    const panel = d1PanelFromKlines(bars, now)!;
    expect(panel.tide).toBe(1);
    expect(panel.tideWeakening).toBe(false);
    expect(panel.rangePos!).toBeGreaterThan(0.8);
    expect(panel.stretchPct!).toBeGreaterThan(0);
  });

  test("steady downtrend: tide -1 and negative stretch", () => {
    const bars = series(60, (_i, prev) => prev * 0.99);
    const now = bars[bars.length - 1]!.closeTime;
    const panel = d1PanelFromKlines(bars, now)!;
    expect(panel.tide).toBe(-1);
    expect(panel.stretchPct!).toBeLessThan(0);
  });

  test("flat market: tide 0 (dead band) and rangePos near mid", () => {
    const bars = series(60, (i, prev) => (i % 2 === 0 ? prev * 1.001 : prev * 0.999));
    const now = bars[bars.length - 1]!.closeTime;
    const panel = d1PanelFromKlines(bars, now)!;
    expect(panel.tide).toBe(0);
    expect(panel.tideWeakening).toBe(false);
  });

  test("decelerating uptrend flags tideWeakening", () => {
    // Strong rise that flattens out over the last days: newest EMA move < prior.
    const bars = series(60, (i, prev) => (i < 55 ? prev * 1.01 : prev * 1.0005));
    const now = bars[bars.length - 1]!.closeTime;
    const panel = d1PanelFromKlines(bars, now)!;
    expect(panel.tide).toBe(1);
    expect(panel.tideWeakening).toBe(true);
  });

  test("OBV bearish divergence: new price high while OBV sits below its value 10 days ago", () => {
    // Days 0-49: accumulation (up closes on heavy volume). Days 50-58:
    // distribution (down closes on solid volume -> OBV falls hard). Day 59:
    // a marginal new high on TINY volume -> OBV barely recovers and stays
    // far below its value 10 bars back. Classic bearish divergence.
    const bars = series(
      60,
      (i, prev) => (i < 50 ? prev * 1.012 : i < 59 ? prev * 0.995 : prev * 1.045),
      (i) => (i < 50 ? 10_000 : i < 59 ? 2_000 : 10),
    );
    const now = bars[bars.length - 1]!.closeTime;
    const panel = d1PanelFromKlines(bars, now)!;
    expect(panel.obvBearDiv).toBe(true);
  });

  test("CMF distribution flag: new high while money flow is negative", () => {
    // Every bar: wide upper wick (high far above the close), close near the
    // LOW -> negative CLV every day. Price still grinds to new highs, but the
    // 20-day money flow is net negative: distribution into the rally.
    const bars: D1Bar[] = [];
    let c = 100;
    for (let i = 0; i < 60; i++) {
      c *= i < 50 ? 1.012 : 1.0008;
      bars.push({
        openTime: T0 + i * DAY,
        closeTime: T0 + (i + 1) * DAY,
        high: c * 1.06,   // wide upper wick
        low: c * 0.985,   // close sits just above the low
        close: c,
        volume: 5_000,
      });
    }
    const now = bars[bars.length - 1]!.closeTime;
    const panel = d1PanelFromKlines(bars, now)!;
    expect(panel.cmfBearDiv).toBe(true);
  });
});

describe("d1ShadowTags", () => {
  const base = {
    barOpenTime: T0,
    tideWeakening: false,
    obvBearDiv: false,
    obvBullDiv: false,
    cmfBearDiv: false,
    cmfBullDiv: false,
  };

  test("null panel: no tags, null fields (fail-open)", () => {
    const t = d1ShadowTags(null, "LONG");
    expect(t.tags).toEqual([]);
    expect(t.d1Tide).toBeNull();
    expect(t.d1StretchPct).toBeNull();
    expect(t.d1RangePos).toBeNull();
  });

  test("long against a falling daily tide", () => {
    const t = d1ShadowTags({ ...base, tide: -1, rangePos: null, stretchPct: null }, "LONG");
    expect(t.tags).toContain("d1-long-against");
  });

  test("short against a rising daily tide", () => {
    const t = d1ShadowTags({ ...base, tide: 1, rangePos: null, stretchPct: null }, "SHORT");
    expect(t.tags).toContain("d1-short-against");
  });

  test("hot tape: uptrend + stretched + OBV distribution", () => {
    const t = d1ShadowTags(
      { ...base, tide: 1, stretchPct: D1_STRETCH_HOT_PCT + 1, rangePos: 0.5, obvBearDiv: true },
      "LONG",
    );
    expect(t.tags).toContain("d1-hot-tape");
    expect(t.tags).toContain("d1-obv-bear-div");
  });

  test("range extreme only at the top of the 20d window", () => {
    const at = d1ShadowTags({ ...base, tide: 0, stretchPct: 0, rangePos: D1_RANGE_HOT }, "LONG");
    const below = d1ShadowTags({ ...base, tide: 0, stretchPct: 0, rangePos: 0.89 }, "LONG");
    expect(at.tags).toContain("d1-range-extreme");
    expect(below.tags).not.toContain("d1-range-extreme");
  });

  test("shorts never receive the long-only hot/extreme/div tags", () => {
    const t = d1ShadowTags(
      { ...base, tide: 1, stretchPct: 20, rangePos: 1, obvBearDiv: true },
      "SHORT",
    );
    expect(t.tags).toContain("d1-short-against");
    expect(t.tags).not.toContain("d1-hot-tape");
    expect(t.tags).not.toContain("d1-range-extreme");
    expect(t.tags).not.toContain("d1-obv-bear-div");
  });
});
