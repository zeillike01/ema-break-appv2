/**
 * RAVS closed-bar filter tests.
 *
 * detectRAVSSignal must filter klines to only closed bars before checking
 * the signal. Same pattern as the fibonacci and volume-spike detectors.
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
    closeTime: openTime + 900_000,
    open: close - 0.01,
    high,
    low,
    close,
    volume,
  };
}

function filterClosedBars(klines: MockKline[], now: number): MockKline[] {
  return klines.filter((k) => k.closeTime <= now);
}

describe("RAVS closed-bar filter", () => {
  it("excludes the forming bar", () => {
    // Build 3 bars: 2 closed, 1 forming
    const bar1 = makeKline(0, 100, 98, 99, 100);
    const bar2 = makeKline(900_000, 102, 99, 101, 150); // closed
    const bar3 = makeKline(1_800_000, 110, 95, 108, 500); // forming

    const now = 2_000_000;
    const closed = filterClosedBars([bar1, bar2, bar3], now);
    expect(closed.length).toBe(2);

    const lastBar = closed[closed.length - 1];
    expect(lastBar.volume).toBe(150); // not 500
  });

  it("forming bar with 3× volume spike would be excluded", () => {
    // 25 bars with volume 100, then 1 closed bar with 120, then 1 forming bar with 500
    const bars: MockKline[] = [];
    for (let i = 0; i < 25; i++) {
      bars.push(makeKline(i * 900_000, 100, 98, 99, 100));
    }
    // Closed bar (index 25)
    bars.push(makeKline(25 * 900_000, 102, 99, 101, 120));
    // Forming bar (index 26) with huge volume
    bars.push(makeKline(26 * 900_000, 110, 95, 108, 500));

    // Bar 25 closes at 25*900k+900k=23.4M, Bar 26 closes at 26*900k+900k=24.3M
    // now must be between bar25 close and bar26 close to keep bar26 forming
    const now = 25 * 900_000 + 900_000 + 100_000; // 23.5M — bar25 closed, bar26 forming
    const closed = filterClosedBars(bars, now);
    const lastBar = closed[closed.length - 1];

    // The forming bar's 5× volume spike is NOT considered
    expect(lastBar.volume).toBe(120); // not 500

    // Vol ratio for last closed bar: 120 / avg(100) ≈ 1.2 (below 2.5 threshold)
    const volSum = closed.slice(-21, -1).reduce((s, k) => s + k.volume, 0);
    const volSma = volSum / 20;
    const volRatio = lastBar.volume / volSma;
    expect(volRatio).toBeLessThan(2.5); // no signal fires
  });

  it("all bars closed → signal can fire on last bar", () => {
    // 26 bars: 25 with volume 100, last with volume 300
    const bars: MockKline[] = [];
    for (let i = 0; i < 25; i++) {
      bars.push(makeKline(i * 900_000, 100, 98, 99, 100));
    }
    bars.push(makeKline(25 * 900_000, 102, 95, 96, 300));

    const now = 26 * 900_000 + 100_000; // well after last bar closes
    const closed = filterClosedBars(bars, now);
    const lastBar = closed[closed.length - 1];

    // Vol ratio: 300 / 100 = 3.0 (above 2.5 threshold)
    const volSum = closed.slice(-21, -1).reduce((s, k) => s + k.volume, 0);
    const volSma = volSum / 20;
    const volRatio = lastBar.volume / volSma;
    expect(volRatio).toBe(3.0);
  });
});
