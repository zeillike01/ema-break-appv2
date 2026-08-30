import { describe, it, expect } from "vitest";
import { computeNearestFibLevel } from "../convex/fibonacciStrategy";
import type { Kline } from "./types";

// SWING_LOOKBACK = 12 in fibonacciStrategy.ts
// For detectSwings: at index i, K[i] must be the strict highest high
// (and lowest low) across the window [i-12, i+12].

function makeKline(i: number, high: number, low: number, close?: number): Kline {
  return {
    openTime: i * 900_000,
    open: close ?? low,
    high,
    low,
    close: close ?? high - 1,
    volume: 1000,
    closeTime: (i + 1) * 900_000,
    quoteVolume: 0,
    trades: 0,
    isClosed: true,
  };
}

/**
 * Build klines with a clear, isolated swing high at `highIdx` and
 * swing low at `lowIdx`, both well-separated from edges (>=12 from 0/end).
 *
 * Swing low = 100, swing high = 200, range = 100.
 * Fib levels: 0.618=138.2, 0.5=150, 0.382=161.8
 */
function buildKlines(
  count: number,
  lowIdx: number,
  lowPrice: number,
  highIdx: number,
  highPrice: number,
): Kline[] {
  // Fill with a flat "noise" price that won't create unwanted pivots
  const baseHigh = 150;
  const baseLow = 140;
  const klines: Kline[] = [];
  for (let i = 0; i < count; i++) {
    klines.push(makeKline(i, baseHigh, baseLow, 145));
  }
  // Inject the swing low: a V-shape at lowIdx
  // The low bar itself dips to lowPrice, surrounded by bars at baseLow+30
  for (let j = Math.max(0, lowIdx - 11); j <= Math.min(count - 1, lowIdx + 11); j++) {
    if (j === lowIdx) {
      klines[j] = makeKline(j, baseHigh, lowPrice, lowPrice + 2);
    } else {
      klines[j] = makeKline(j, baseHigh, baseLow + 30, baseLow + 31);
    }
  }
  // Inject the swing high: an inverted-V at highIdx
  for (let j = Math.max(0, highIdx - 11); j <= Math.min(count - 1, highIdx + 11); j++) {
    if (j === highIdx) {
      klines[j] = makeKline(j, highPrice, baseLow, highPrice - 2);
    } else {
      klines[j] = makeKline(j, baseHigh - 10, baseLow, baseLow + 1);
    }
  }
  return klines;
}

describe("computeNearestFibLevel", () => {
  it("returns null when klines array is too short (<26)", () => {
    const short: Kline[] = Array.from({ length: 5 }, (_, i) => makeKline(i, 150, 140));
    expect(computeNearestFibLevel(150, short)).toBeNull();
  });

  it("returns null when entry price is outside swing range (with 1% tolerance)", () => {
    // Build a clear swing: low at idx 20 = 100, high at idx 60 = 200
    const klines = buildKlines(100, 20, 100, 60, 200);
    // Way above
    expect(computeNearestFibLevel(500, klines)).toBeNull();
    // Way below
    expect(computeNearestFibLevel(10, klines)).toBeNull();
  });

  it("detects 50% fib level when entry is at exact 50% retracement", () => {
    const klines = buildKlines(100, 20, 100, 60, 200);
    // 50% fib = 200 - (200-100)*0.5 = 150
    const result = computeNearestFibLevel(150, klines);
    expect(result).toBe(0.5);
  });

  it("detects 38.2% fib level when entry is near that retracement", () => {
    const klines = buildKlines(100, 20, 100, 60, 200);
    // 38.2% fib = 200 - 100*0.382 = 161.8
    const result = computeNearestFibLevel(161.8, klines);
    expect(result).toBe(0.382);
  });

  it("detects 61.8% fib level when entry is near that retracement", () => {
    const klines = buildKlines(100, 20, 100, 60, 200);
    // 61.8% fib = 200 - 100*0.618 = 138.2
    const result = computeNearestFibLevel(138.2, klines);
    expect(result).toBe(0.618);
  });

  it("returns null when entry is between fib levels and outside 0.5% tolerance", () => {
    const klines = buildKlines(100, 20, 100, 60, 200);
    // 120 is far from all fib levels
    const result = computeNearestFibLevel(120, klines);
    expect(result).toBeNull();
  });

  it("returns null for flat klines (no distinct pivots)", () => {
    const klines: Kline[] = Array.from({ length: 50 }, (_, i) =>
      makeKline(i, 150, 140, 145)
    );
    const result = computeNearestFibLevel(145, klines);
    expect(result).toBeNull();
  });

  it("returns a valid fib level value", () => {
    const klines = buildKlines(100, 20, 100, 60, 200);
    const result = computeNearestFibLevel(150, klines);
    expect([0.382, 0.5, 0.618]).toContain(result);
  });
});
