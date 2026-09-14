import { describe, expect, it } from "vitest";
import type { Kline } from "./types";
import { BTC_REGIME_MIN_BARS, btcRegimeBlocks, btcRegimeDownBlocks, btcRegimeFromKlines } from "./btc-regime";

const bar = (close: number): Kline =>
  ({
    openTime: 0,
    closeTime: 0,
    open: close,
    high: close,
    low: close,
    close,
    volume: 1,
    quoteVolume: 1,
    trades: 1,
    isClosed: true,
  }) as unknown as Kline;

const series = (n: number, f: (i: number) => number): Kline[] =>
  Array.from({ length: n }, (_, i) => bar(f(i)));

describe("btcRegimeFromKlines", () => {
  it("rising series → up (slope > +0.5%)", () => {
    const r = btcRegimeFromKlines(series(200, (i) => 100 * Math.pow(1.005, i)));
    expect(r).toBeDefined();
    expect(r!.regime).toBe("up");
    expect(r!.slopePct).toBeGreaterThan(0.5);
  });

  it("falling series → down (slope < −0.5%)", () => {
    const r = btcRegimeFromKlines(series(200, (i) => 100 * Math.pow(0.995, i)));
    expect(r).toBeDefined();
    expect(r!.regime).toBe("down");
  });

  it("flat series → chop (|slope| ≤ 0.5%)", () => {
    const r = btcRegimeFromKlines(series(200, (i) => 100 + Math.sin(i / 7) * 0.5));
    expect(r).toBeDefined();
    expect(r!.regime).toBe("chop");
    expect(Math.abs(r!.slopePct)).toBeLessThanOrEqual(0.5);
  });

  it("insufficient bars → undefined (fail-open contract)", () => {
    expect(btcRegimeFromKlines([])).toBeUndefined();
    expect(btcRegimeFromKlines(series(50, (i) => 100 + i))).toBeUndefined();
    expect(btcRegimeFromKlines(series(BTC_REGIME_MIN_BARS - 1, (i) => 100 + i))).toBeUndefined();
  });

  it("reads the last CLOSED bar, not the forming one", () => {
    const kl = series(200, (i) => 100 * Math.pow(1.005, i));
    kl.push(bar(10)); // forming bar: crash — must not influence the regime
    const r = btcRegimeFromKlines(kl);
    expect(r).toBeDefined();
    expect(r!.regime).toBe("up");
  });
});

describe("btcRegimeBlocks (the pre-registered rule)", () => {
  it("LONG dies in chop, only there", () => {
    expect(btcRegimeBlocks("chop", "LONG")).toBe(true);
    expect(btcRegimeBlocks("up", "LONG")).toBe(false);
    expect(btcRegimeBlocks("down", "LONG")).toBe(false);
  });

  it("SHORT dies in up, only there", () => {
    expect(btcRegimeBlocks("up", "SHORT")).toBe(true);
    expect(btcRegimeBlocks("chop", "SHORT")).toBe(false);
    expect(btcRegimeBlocks("down", "SHORT")).toBe(false);
  });
});

describe("btcRegimeDownBlocks (layer2-only DOWN-BLOCK)", () => {
  it("blocks both sides in down, nothing else", () => {
    expect(btcRegimeDownBlocks("down")).toBe(true);
    expect(btcRegimeDownBlocks("up")).toBe(false);
    expect(btcRegimeDownBlocks("chop")).toBe(false);
  });
});
