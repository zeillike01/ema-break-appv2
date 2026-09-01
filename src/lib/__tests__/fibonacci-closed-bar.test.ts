/**
 * Fibonacci closed-bar filter tests.
 *
 * detectFibSignal must filter klines to only closed bars before checking
 * the signal. Without this, a forming bar could fire a signal that
 * disappears when the bar closes.
 */
import { describe, it, expect } from "vitest";

interface MockKline {
  openTime: number;
  closeTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

function makeKline(
  openTime: number,
  high: number,
  low: number,
  close: number,
  volume: number = 100,
): MockKline {
  return {
    openTime,
    closeTime: openTime + 900_000, // 15m bar
    open: close - 0.01,
    high,
    low,
    close,
    volume,
  };
}

/**
 * Simulates the closed-bar filter that detectFibSignal now uses.
 */
function filterClosedBars(klines: MockKline[], now: number): MockKline[] {
  return klines.filter((k) => k.closeTime <= now);
}

describe("Fibonacci closed-bar filter", () => {
  it("excludes the forming bar (closeTime in future)", () => {
    // Bar 1: opens at T=0, closes at T+15m (909000)
    // Bar 2: opens at T+15m, closes at T+30m (1800000)
    // Bar 3 (forming): opens at T+30m, closes at T+45m (2700000)
    const bar1 = makeKline(0, 100, 98, 99);
    const bar2 = makeKline(900_000, 102, 99, 101);
    const bar3 = makeKline(1_800_000, 110, 95, 108); // forming

    // now = 2_000_000 — bar1 and bar2 are closed, bar3 is forming
    const now = 2_000_000;
    const closed = filterClosedBars([bar1, bar2, bar3], now);

    // bar1 closeTime=900_000 <= 2M ✓, bar2 closeTime=1.8M <= 2M ✓, bar3 closeTime=2.7M > 2M ✗
    expect(closed.length).toBe(2);
  });

  it("last closed bar is used for signal check, not the forming bar", () => {
    const bar1 = makeKline(0, 100, 98, 99);
    const bar2 = makeKline(900_000, 102, 99, 101); // closed
    const bar3 = makeKline(1_800_000, 110, 95, 108); // forming

    const now = 2_000_000;
    const closed = filterClosedBars([bar1, bar2, bar3], now);
    const lastBar = closed[closed.length - 1];

    // Signal check uses the last CLOSED bar, not the forming bar
    expect(lastBar.close).toBe(101); // not 108
    expect(lastBar.high).toBe(102);  // not 110
  });

  it("all bars closed → all included", () => {
    const bar1 = makeKline(0, 100, 98, 99);
    const bar2 = makeKline(900_000, 102, 99, 101);
    const bar3 = makeKline(1_800_000, 105, 100, 103);

    // now is well after bar3 closes
    const now = 3_000_000;
    const closed = filterClosedBars([bar1, bar2, bar3], now);
    expect(closed.length).toBe(3);
  });

  it("forming bar with rejection candle pattern would be excluded", () => {
    const bar1 = makeKline(0, 100, 98, 99);
    const bar2 = makeKline(900_000, 102, 99, 101); // closed
    const bar3 = makeKline(1_800_000, 110, 95, 96, 500); // forming, huge volume

    const now = 2_000_000;
    const closed = filterClosedBars([bar1, bar2, bar3], now);

    // The forming bar's rejection candle is NOT checked
    const lastBar = closed[closed.length - 1];
    expect(lastBar.high).toBe(102); // not 110
    expect(lastBar.volume).toBe(100); // not 500
  });
});
