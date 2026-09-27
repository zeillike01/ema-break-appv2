import { describe, expect, test } from "vitest";
import {
  D1_DEAD_ZONE_HI_PCT,
  D1_DEAD_ZONE_LO_PCT,
  D1_MIN_BARS,
  D1_REJECTION_WICK_PCT,
  d1ReadingFromKlines,
  d1ShadowTags,
  type D1Bar,
} from "./d1-shadow";

const DAY = 24 * 60 * 60 * 1000;
const T0 = 1_700_000_000_000;

function bars(
  n: number,
  shape: (i: number, prevClose: number) => { close: number; high: number; low: number; volume: number },
): D1Bar[] {
  const out: D1Bar[] = [];
  let prevClose = 100;
  for (let i = 0; i < n; i++) {
    const s = shape(i, prevClose);
    out.push({
      openTime: T0 + i * DAY,
      closeTime: T0 + (i + 1) * DAY,
      high: s.high,
      low: s.low,
      close: s.close,
      volume: s.volume,
    });
    prevClose = s.close;
  }
  return out;
}

const flat = (n: number) =>
  bars(n, () => ({ close: 100, high: 100.5, low: 99.5, volume: 1000 }));

describe("d1ReadingFromKlines", () => {
  test("returns null below D1_MIN_BARS (fail-open)", () => {
    expect(d1ReadingFromKlines(flat(D1_MIN_BARS - 1), Date.now())).toBeNull();
  });

  test("ignores a forming bar (closeTime > now)", () => {
    const b = flat(D1_MIN_BARS + 2);
    const now = b[b.length - 1]!.closeTime - 1000;
    const r = d1ReadingFromKlines(b, now)!;
    expect(r.barOpenTime).toBe(b[b.length - 2]!.openTime);
  });

  test("rejection candle: upper wick dominates the range", () => {
    // Prior close 100; last bar low 99, high 104, close 100.5 → wick = 3.5 of 5 = 70%.
    const b = flat(D1_MIN_BARS);
    b[b.length - 1] = { ...b[b.length - 1]!, high: 104, low: 99, close: 100.5 };
    const r = d1ReadingFromKlines(b, Date.now())!;
    expect(r.upWickPct).toBeGreaterThan(60);
    expect(r.r5Pct).toBeCloseTo(0.5, 5); // close 100.5 vs prior 100
  });

  test("dead-zone drift: five quiet lower closes of ~1% → r5 ≈ −5%", () => {
    const b = bars(D1_MIN_BARS + 5, (i, prev) => {
      const drift = i >= D1_MIN_BARS ? 0.99 : 1.0;
      const close = prev * drift;
      return { close, high: close * 1.005, low: close * 0.995, volume: 1000 };
    });
    const r = d1ReadingFromKlines(b, Date.now())!;
    expect(r.r5Pct).toBeLessThan(D1_DEAD_ZONE_HI_PCT);
    expect(r.r5Pct).toBeGreaterThan(D1_DEAD_ZONE_LO_PCT);
    expect(r.upWickPct).toBeLessThan(20);
  });
});

describe("d1ShadowTags", () => {
  test("null reading: no tags, null numbers (fail-open)", () => {
    const t = d1ShadowTags(null, "LONG");
    expect(t.tags).toEqual([]);
    expect(t.d1UpWickPct).toBeNull();
    expect(t.d1R5Pct).toBeNull();
  });

  test("rejection-wick fires at/above 45% on LONG only", () => {
    const at = d1ShadowTags({ barOpenTime: T0, upWickPct: D1_REJECTION_WICK_PCT, r5Pct: 0 }, "LONG");
    expect(at.tags).toContain("d1-rejection-wick");
    const below = d1ShadowTags({ barOpenTime: T0, upWickPct: 44.9, r5Pct: 0 }, "LONG");
    expect(below.tags).not.toContain("d1-rejection-wick");
    const short = d1ShadowTags({ barOpenTime: T0, upWickPct: 80, r5Pct: -5 }, "SHORT");
    expect(short.tags).toEqual([]);
  });

  test("dead-zone fires inside [-8, -3] on LONG only", () => {
    const in1 = d1ShadowTags({ barOpenTime: T0, upWickPct: 0, r5Pct: -3 }, "LONG");
    const in2 = d1ShadowTags({ barOpenTime: T0, upWickPct: 0, r5Pct: D1_DEAD_ZONE_LO_PCT }, "LONG");
    expect(in1.tags).toContain("d1-dead-zone");
    expect(in2.tags).toContain("d1-dead-zone");
    const crash = d1ShadowTags({ barOpenTime: T0, upWickPct: 0, r5Pct: -12 }, "LONG");
    const flatCase = d1ShadowTags({ barOpenTime: T0, upWickPct: 0, r5Pct: -1 }, "LONG");
    expect(crash.tags).not.toContain("d1-dead-zone");
    expect(flatCase.tags).not.toContain("d1-dead-zone");
  });

  test("both tags can fire together; numbers always returned", () => {
    const t = d1ShadowTags({ barOpenTime: T0, upWickPct: 60, r5Pct: -5 }, "LONG");
    expect(t.tags).toEqual(["d1-rejection-wick", "d1-dead-zone"]);
    expect(t.d1UpWickPct).toBe(60);
    expect(t.d1R5Pct).toBe(-5);
  });
});
