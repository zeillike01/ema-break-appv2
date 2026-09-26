import { describe, expect, test } from "vitest";
import {
  D1_MIN_BARS,
  D1_RANGE_TOP,
  D1_VOL_EXPANDED_PCTL,
  d1ShadowTags,
  d1StructFromKlines,
  type D1Bar,
} from "./d1-shadow";

const DAY = 24 * 60 * 60 * 1000;
const T0 = 1_700_000_000_000;

/** Build `n` daily bars ending with closeTime T0 + n*DAY. */
function series(
  n: number,
  closeAt: (i: number, prev: number) => number,
  opts: { vol?: (i: number) => number; spread?: number | ((i: number) => number) } = {},
): D1Bar[] {
  const bars: D1Bar[] = [];
  let close = 100;
  for (let i = 0; i < n; i++) {
    close = closeAt(i, close);
    const spread = typeof opts.spread === "function" ? opts.spread(i) : (opts.spread ?? 0.01);
    bars.push({
      openTime: T0 + i * DAY,
      closeTime: T0 + (i + 1) * DAY,
      high: close * (1 + spread),
      low: close * (1 - spread),
      close,
      volume: opts.vol ? opts.vol(i) : 1000,
    });
  }
  return bars;
}

describe("d1StructFromKlines", () => {
  test("returns null below D1_MIN_BARS (fail-open contract)", () => {
    const bars = series(D1_MIN_BARS - 1, (_i, prev) => prev * 1.01);
    expect(d1StructFromKlines(bars, Date.now())).toBeNull();
  });

  test("ignores a forming bar (closeTime > now)", () => {
    const bars = series(D1_MIN_BARS + 5, (_i, prev) => prev * 1.01);
    const now = bars[bars.length - 1]!.closeTime - 1000;
    const p = d1StructFromKlines(bars, now)!;
    expect(p.barOpenTime).toBe(bars[bars.length - 2]!.openTime);
  });

  test("fresh high: daysSinceHigh 0, drawdown ~0 (bar wick only), top of range", () => {
    const bars = series(60, (_i, prev) => prev * 1.01);
    const now = bars[bars.length - 1]!.closeTime;
    const p = d1StructFromKlines(bars, now)!;
    expect(p.daysSinceHigh).toBe(0);
    // The high sits one wick above the close, so dd is -spread% at best.
    expect(p.ddFromHighPct).toBeLessThan(0);
    expect(p.ddFromHighPct).toBeGreaterThan(-1.5);
    expect(p.rangeFrac!).toBeGreaterThan(0.9);
  });

  test("pullback after a high 7 days ago", () => {
    const bars = series(60, (i, prev) => (i <= 52 ? prev * 1.01 : prev * 0.99));
    const now = bars[bars.length - 1]!.closeTime;
    const p = d1StructFromKlines(bars, now)!;
    expect(p.daysSinceHigh).toBe(7);
    expect(p.ddFromHighPct).toBeLessThan(-2);
    // The 30d window's low is 30 bars back in a rising series, so the frac
    // sits mid-range, not at the bottom - assert the directional half only.
    expect(p.rangeFrac!).toBeLessThan(0.7);
  });

  test("vol spike on the last bar: atrPctl high, volLog2 high", () => {
    const bars = series(60, (i, prev) => (i < 59 ? prev * 1.002 : prev * 1.08), {
      vol: (i) => (i === 59 ? 20_000 : 1000),
      spread: 0.004,
    });
    const now = bars[bars.length - 1]!.closeTime;
    const p = d1StructFromKlines(bars, now)!;
    expect(p.volLog2).toBeGreaterThan(4);
    expect(p.atrPctl).toBeGreaterThan(0.9);
  });

  test("quiet compression: atrPctl low, volLog2 ~0", () => {
    // Wide bars early, narrow bars late: the newest true ranges sit at the
    // bottom of the trailing distribution (a rising series alone would put
    // the last bar at the TOP of it, since its TR scales with price).
    const bars = series(60, (_i, prev) => prev * 1.0005, {
      spread: (i) => (i < 45 ? 0.009 : 0.002),
    });
    const now = bars[bars.length - 1]!.closeTime;
    const p = d1StructFromKlines(bars, now)!;
    expect(p.atrPctl).toBeLessThan(0.5);
    expect(Math.abs(p.volLog2)).toBeLessThan(0.01);
  });
});

describe("d1ShadowTags", () => {
  const base = {
    barOpenTime: T0,
    ddFromHighPct: -3,
    daysSinceHigh: 4,
    rangeFrac: 0.4,
    atrPct: 3,
    atrPctl: 0.5,
    volLog2: 0,
  };

  test("null panel: no tags, null numbers (fail-open)", () => {
    const t = d1ShadowTags(null, "LONG");
    expect(t.tags).toEqual([]);
    expect(t.d1DaysSinceHigh).toBeNull();
    expect(t.d1RangeFrac).toBeNull();
    expect(t.d1AtrPctl).toBeNull();
  });

  test("chase-high: long at/just after the high in the top of the range", () => {
    const chase = d1ShadowTags(
      { ...base, daysSinceHigh: 1, rangeFrac: D1_RANGE_TOP, ddFromHighPct: -0.5 },
      "LONG",
    );
    expect(chase.tags).toContain("d1-chase-high");
    const old = d1ShadowTags({ ...base, daysSinceHigh: 9, rangeFrac: D1_RANGE_TOP }, "LONG");
    expect(old.tags).not.toContain("d1-chase-high");
    const notTop = d1ShadowTags({ ...base, daysSinceHigh: 1, rangeFrac: 0.6 }, "LONG");
    expect(notTop.tags).not.toContain("d1-chase-high");
  });

  test("vol-expanded: ATR percentile at/above p85 of its own 60d", () => {
    const expanded = d1ShadowTags({ ...base, atrPctl: D1_VOL_EXPANDED_PCTL }, "LONG");
    expect(expanded.tags).toContain("d1-vol-expanded");
    const normal = d1ShadowTags({ ...base, atrPctl: 0.7 }, "LONG");
    expect(normal.tags).not.toContain("d1-vol-expanded");
  });

  test("vol-elevated and vol-spike nest by volume ratio", () => {
    const spike = d1ShadowTags({ ...base, volLog2: 2.5 }, "LONG");
    expect(spike.tags).toContain("d1-vol-elevated");
    expect(spike.tags).toContain("d1-vol-spike");
    const elevated = d1ShadowTags({ ...base, volLog2: 1.0 }, "LONG");
    expect(elevated.tags).toContain("d1-vol-elevated");
    expect(elevated.tags).not.toContain("d1-vol-spike");
    const quiet = d1ShadowTags({ ...base, volLog2: 0 }, "LONG");
    expect(quiet.tags).not.toContain("d1-vol-elevated");
  });

  test("digestion: old high + lower half of range + no fresh expansion", () => {
    const digest = d1ShadowTags({ ...base, daysSinceHigh: 8, rangeFrac: 0.35, atrPctl: 0.6 }, "LONG");
    expect(digest.tags).toContain("d1-digestion");
    const tooHot = d1ShadowTags({ ...base, daysSinceHigh: 8, rangeFrac: 0.35, atrPctl: 0.9 }, "LONG");
    expect(tooHot.tags).not.toContain("d1-digestion");
    const tooSoon = d1ShadowTags({ ...base, daysSinceHigh: 2, rangeFrac: 0.35, atrPctl: 0.6 }, "LONG");
    expect(tooSoon.tags).not.toContain("d1-digestion");
    const tooHigh = d1ShadowTags({ ...base, daysSinceHigh: 8, rangeFrac: 0.7, atrPctl: 0.6 }, "LONG");
    expect(tooHigh.tags).not.toContain("d1-digestion");
  });

  test("shorts record the numbers but receive no tags (short book too thin)", () => {
    const t = d1ShadowTags({ ...base, daysSinceHigh: 1, rangeFrac: 1, atrPctl: 1, volLog2: 3 }, "SHORT");
    expect(t.tags).toEqual([]);
    expect(t.d1DaysSinceHigh).toBe(1);
  });
});
