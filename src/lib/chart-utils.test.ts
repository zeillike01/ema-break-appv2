import { describe, expect, it } from "vitest";
import { chartBarTime, fmtPrice, toChartRows, CHART_STEP_MS } from "./chart-utils";

const H = 3_600_000;

const k = (openTime: number, over: Partial<Record<"open" | "high" | "low" | "close", number>> = {}) => ({
  openTime,
  open: over.open ?? 100,
  high: over.high ?? 110,
  low: over.low ?? 90,
  close: over.close ?? 105,
});

describe("chartBarTime", () => {
  // 15m bars: every open at :00, :15, :30, :45
  const step = CHART_STEP_MS["15m"];
  const first = 1_700_000_000_000 - (1_700_000_000_000 % step); // aligned open
  const last = first + 199 * step;

  it("buckets an event to its containing bar open", () => {
    const midBar = first + step + 7 * 60_000; // 7 min into the 2nd bar
    expect(chartBarTime(midBar, step, first, last)).toBe(first + step);
  });

  it("keeps events exactly on a bar open unchanged", () => {
    expect(chartBarTime(first, step, first, last)).toBe(first);
    expect(chartBarTime(first + 5 * step, step, first, last)).toBe(first + 5 * step);
  });

  it("clamps events older than the window to the first bar", () => {
    expect(chartBarTime(first - 40 * 60_000, step, first, last)).toBe(first);
  });

  it("clamps events past the last closed bar (forming-bar exits) to the last bar", () => {
    expect(chartBarTime(last + 8 * 60_000, step, first, last)).toBe(last);
  });

  it("always returns a bar-open-aligned timestamp inside the window", () => {
    for (const t of [first - 1, first, last, last + step - 1, Date.now()]) {
      const out = chartBarTime(t, step, first, last);
      expect(out).toBeGreaterThanOrEqual(first);
      expect(out).toBeLessThanOrEqual(last);
      expect(out % step).toBe(0);
    }
  });

  it("supports 1h steps", () => {
    const s = CHART_STEP_MS["1h"];
    expect(chartBarTime(first + 90 * 60_000, s, first, first + 23 * s)).toBe(first + s);
  });
});

describe("fmtPrice", () => {
  it("uses few decimals for large prices", () => {
    expect(fmtPrice(104_815.1234)).toBe("104,815.1"); // 1dp above $1k
    expect(fmtPrice(104.8151)).toBe("104.82"); // 2dp
    expect(fmtPrice(5.12345)).toBe("5.123"); // 3dp
  });

  it("uses more decimals for sub-dollar coins", () => {
    expect(fmtPrice(0.0234567)).toBe("0.02346");
    expect(fmtPrice(0.512345)).toBe("0.5123");
    expect(fmtPrice(0.001234)).toBe("0.00123");
  });
});

describe("toChartRows", () => {
  it("keeps valid candles and converts openTime ms → epoch seconds", () => {
    const t = 1_700_000_000_000;
    const rows = toChartRows([k(t), k(t + 900_000)]);
    expect(rows).toEqual([
      { time: 1_700_000_000, open: 100, high: 110, low: 90, close: 105 },
      { time: 1_700_000_900, open: 100, high: 110, low: 90, close: 105 },
    ]);
  });

  it("sorts descending / shuffled input into ascending bar order", () => {
    const t = 1_700_000_000_000;
    const rows = toChartRows([k(t + 900_000), k(t), k(t + 1_800_000)]);
    expect(rows.map((r) => r.time as number)).toEqual([
      1_700_000_000,
      1_700_000_900,
      1_700_001_800,
    ]);
  });

  it("drops duplicate bar opens (keeps the first seen)", () => {
    const t = 1_700_000_000_000;
    const rows = toChartRows([k(t, { close: 101 }), k(t, { close: 999 })]);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.close).toBe(101);
  });

  it("drops rows with non-finite / zero / inverted OHLC values", () => {
    const t = 1_700_000_000_000;
    const rows = toChartRows([
      k(t, { open: Number.NaN }),
      k(t + 900_000, { high: Number.POSITIVE_INFINITY }),
      k(t + 1_800_000, { close: 0 }),
      k(t + 2_700_000, { high: 80, low: 90 }), // high < low
      k(t + 3_600_000),
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.time as number).toBe(1_700_003_600);
  });

  it("ignores non-object entries, null, and empty input", () => {
    expect(toChartRows(null)).toEqual([]);
    expect(toChartRows([])).toEqual([]);
    expect(toChartRows(undefined)).toEqual([]);
    expect(toChartRows([null, "junk", 42, {}])).toEqual([]);
  });
});

