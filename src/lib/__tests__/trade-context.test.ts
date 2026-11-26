import { describe, expect, it } from "vitest";

import {
  atrPctOf,
  compactContextPatch,
  regimeFrom4hBars,
  sessionOf,
  sessionBucketOf,
} from "../trade-context";

const UTC = (h: number, m = 0) => Date.UTC(2026, 0, 15, h, m);

describe("sessionOf — UTC-hour buckets (engine parity)", () => {
  it("buckets every boundary exactly like the engine sessionOf", () => {
    expect(sessionOf(UTC(0))).toBe("asia");
    expect(sessionOf(UTC(6, 59))).toBe("asia");
    expect(sessionOf(UTC(7))).toBe("london");
    expect(sessionOf(UTC(12, 59))).toBe("london");
    expect(sessionOf(UTC(13))).toBe("ldn-ny");
    expect(sessionOf(UTC(16, 59))).toBe("ldn-ny");
    expect(sessionOf(UTC(17))).toBe("ny");
    expect(sessionOf(UTC(21, 59))).toBe("ny");
    expect(sessionOf(UTC(22))).toBe("late");
    expect(sessionOf(UTC(23, 59))).toBe("late");
  });
});

describe("sessionBucketOf — Asia/L–NY/NY quarters, London thirds", () => {
  it("splits Asia into quarters at 01:45, 03:30 and 05:15 on the 15m grid", () => {
    expect(sessionBucketOf(UTC(0))).toBe("asia-1");
    expect(sessionBucketOf(UTC(1, 44))).toBe("asia-1");
    expect(sessionBucketOf(UTC(1, 45))).toBe("asia-2");
    expect(sessionBucketOf(UTC(3, 29))).toBe("asia-2");
    expect(sessionBucketOf(UTC(3, 30))).toBe("asia-3");
    expect(sessionBucketOf(UTC(5, 14))).toBe("asia-3");
    expect(sessionBucketOf(UTC(5, 15))).toBe("asia-4");
    expect(sessionBucketOf(UTC(6, 59))).toBe("asia-4");
  });

  it("splits London into thirds at 09:00 and 11:00", () => {
    expect(sessionBucketOf(UTC(7))).toBe("london-1");
    expect(sessionBucketOf(UTC(8, 59))).toBe("london-1");
    expect(sessionBucketOf(UTC(9))).toBe("london-2");
    expect(sessionBucketOf(UTC(10, 59))).toBe("london-2");
    expect(sessionBucketOf(UTC(11))).toBe("london-3");
    expect(sessionBucketOf(UTC(12, 59))).toBe("london-3");
  });

  it("splits LDN–NY into equal 60-minute quarters on the 15m grid", () => {
    expect(sessionBucketOf(UTC(13))).toBe("ldn-ny-1");
    expect(sessionBucketOf(UTC(13, 59))).toBe("ldn-ny-1");
    expect(sessionBucketOf(UTC(14))).toBe("ldn-ny-2");
    expect(sessionBucketOf(UTC(14, 59))).toBe("ldn-ny-2");
    expect(sessionBucketOf(UTC(15))).toBe("ldn-ny-3");
    expect(sessionBucketOf(UTC(15, 59))).toBe("ldn-ny-3");
    expect(sessionBucketOf(UTC(16))).toBe("ldn-ny-4");
    expect(sessionBucketOf(UTC(16, 59))).toBe("ldn-ny-4");
  });

  it("splits NY into equal 75-minute quarters at 18:15, 19:30 and 20:45", () => {
    expect(sessionBucketOf(UTC(17))).toBe("ny-1");
    expect(sessionBucketOf(UTC(18, 14))).toBe("ny-1");
    expect(sessionBucketOf(UTC(18, 15))).toBe("ny-2");
    expect(sessionBucketOf(UTC(19, 29))).toBe("ny-2");
    expect(sessionBucketOf(UTC(19, 30))).toBe("ny-3");
    expect(sessionBucketOf(UTC(20, 44))).toBe("ny-3");
    expect(sessionBucketOf(UTC(20, 45))).toBe("ny-4");
    expect(sessionBucketOf(UTC(21, 59))).toBe("ny-4");
  });

  it("leaves late unsplit", () => {
    expect(sessionBucketOf(UTC(22))).toBe("late");
    expect(sessionBucketOf(UTC(23, 59))).toBe("late");
  });
});

describe("atrPctOf — 15m ATR(14) as % of close (engine parity)", () => {
  const flatBar = (close: number) => ({
    high: close + 0.5,
    low: close - 0.5,
    close,
  });

  it("returns undefined with fewer than 15 bars", () => {
    expect(atrPctOf([flatBar(100), flatBar(101)])).toBeUndefined();
    expect(atrPctOf(Array.from({ length: 14 }, (_, i) => flatBar(100 + i)))).toBeUndefined();
  });

  it("computes ATR(14) over the LAST 14 bars, normalized by final close", () => {
    // 15 bars each with range exactly 1.0 and no gap vs previous close
    // (prev close == 100 always), so every TR = 1 → ATR = 1, close = 100.
    const bars = Array.from({ length: 15 }, () => flatBar(100));
    expect(atrPctOf(bars)).toBeCloseTo((1 / 100) * 100, 10); // 1%
  });

  it("uses bars[i-1].close for TR gaps (gap-up makes TR larger)", () => {
    const bars = Array.from({ length: 15 }, (_, i) => {
      const close = 100 + i * 2; // rising series; |high - prevClose| dominates
      return { high: close, low: close - 1, close };
    });
    // TR for each bar = |high_i - close_{i-1}| = (close_i) - (close_{i-1}) = 2
    const pct = atrPctOf(bars);
    expect(pct).not.toBeUndefined();
    expect(pct!).toBeCloseTo((2 / (100 + 28)) * 100, 6); // ATR=2, last close=128
  });
});

describe("regimeFrom4hBars — EMA50 slope (engine classifyRegime4h parity)", () => {
  const series = (start: number, stepPct: number, n = 80) =>
    Array.from({ length: n }, (_, i) => ({
      high: 0,
      low: 0,
      close: start * Math.pow(1 + stepPct, i),
    }));

  it("returns null with fewer than 60 bars (backfill leaves field missing)", () => {
    expect(regimeFrom4hBars(series(100, 0.001, 59))).toBeNull();
  });

  it("classifies a strong uptrend as trend-up", () => {
    expect(regimeFrom4hBars(series(100, 0.01))).toBe("trend-up");
  });

  it("classifies a strong downtrend as trend-down", () => {
    expect(regimeFrom4hBars(series(100, -0.01))).toBe("trend-down");
  });

  it("classifies a flat series as chop", () => {
    expect(regimeFrom4hBars(series(100, 0))).toBe("chop");
  });
});

describe("compactContextPatch — undefined must never reach ctx.db.patch", () => {
  it("strips undefined keys but preserves present ones", () => {
    expect(compactContextPatch({ session: "london" })).toEqual({ session: "london" });
    expect(compactContextPatch({ regime: "trend-up", volPct: undefined })).toEqual({
      regime: "trend-up",
    });
    expect(compactContextPatch({})).toEqual({});
    expect(compactContextPatch({ volPct: 0.447 })).toEqual({ volPct: 0.447 });
  });

  it("keeps 0 as a real value (volPct is never falsy-stripped)", () => {
    expect(compactContextPatch({ volPct: 0 })).toEqual({ volPct: 0 });
  });
});
