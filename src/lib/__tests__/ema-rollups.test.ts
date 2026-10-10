/**
 * EMA DAILY ROLLUPS (2026-10-10 audit). The pure pieces of the incremental
 * layer the report reads instead of rescanning 45 days of fat documents.
 */
import { describe, expect, it } from "vitest";
import { ROLLUP_LAG_DAYS, splitParts } from "../../convex/emaRollups";
import { windowDayKeys } from "../ema-days";

const DAY = 24 * 60 * 60_000;

describe("windowDayKeys", () => {
  it("returns the days before `now`, oldest first, ending yesterday", () => {
    expect(windowDayKeys(Date.UTC(2026, 9, 10), 3)).toEqual([
      "2026-10-07",
      "2026-10-08",
      "2026-10-09",
    ]);
  });

  it("never includes the current, still-open day", () => {
    const now = Date.UTC(2026, 9, 10, 23, 59);
    const days = windowDayKeys(now, 2);
    expect(days).toEqual(["2026-10-08", "2026-10-09"]);
    expect(days).not.toContain("2026-10-10");
  });

  it("is a whole-day window", () => {
    const days = windowDayKeys(Date.UTC(2026, 9, 10), 45);
    expect(days).toHaveLength(45);
    expect(days[44]).toBe("2026-10-09");
  });
});

describe("splitParts", () => {
  const row = (i: number) => ({ i, pad: "x".repeat(200) });

  it("keeps every row, in order, across the parts", () => {
    const rows = Array.from({ length: 50 }, (_, i) => row(i));
    const parts = splitParts(rows, 1000);
    const back = parts.flatMap((p) => JSON.parse(p) as Array<{ i: number }>);
    expect(back).toHaveLength(50);
    expect(back.map((r) => r.i)).toEqual(rows.map((r) => r.i));
  });

  it("keeps every part under the byte cap", () => {
    const rows = Array.from({ length: 200 }, (_, i) => row(i));
    for (const part of splitParts(rows, 2000)) {
      expect(part.length).toBeLessThanOrEqual(2000);
    }
  });

  it("returns a single part for an empty or small input", () => {
    expect(splitParts([])).toEqual([]);
    const one = splitParts([{ a: 1 }], 1000);
    expect(one).toHaveLength(1);
    expect(JSON.parse(one[0]!)).toEqual([{ a: 1 }]);
  });

  it("emits a part for a single row larger than the cap (never drops it)", () => {
    const huge = splitParts([{ pad: "y".repeat(5000) }], 1000);
    expect(huge).toHaveLength(1);
    expect(JSON.parse(huge[0]!)).toHaveLength(1);
  });
});

describe("rollup lag", () => {
  it("waits long enough for a day's outcomes to settle", () => {
    // A decision's outcome needs its 48h horizon plus a daily backfill run, so
    // day D settles around D+3. Rolling up sooner would mark the day covered
    // with its outcomes missing.
    expect(ROLLUP_LAG_DAYS).toBeGreaterThanOrEqual(3);
    const now = Date.UTC(2026, 9, 10);
    const days = windowDayKeys(now - ROLLUP_LAG_DAYS * DAY, 45);
    const newest = days[days.length - 1];
    expect(newest).toBe("2026-10-06");
  });
});
