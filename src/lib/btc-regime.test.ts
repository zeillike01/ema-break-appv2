import { describe, expect, it } from "vitest";
import type { Kline } from "./types";
import {
  BTC_REGIME_MIN_BARS,
  BTC_REGIME_TF_MS,
  btcRegimeBlocks,
  btcRegimeCacheValid,
  btcRegimeDownBlocks,
  btcRegimeFromKlines,
} from "./btc-regime";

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

/**
 * The bar-guard contract behind convex/btcRegimeCache.ts: the cached verdict is
 * reusable exactly while the newest CLOSED 4h bar has not advanced. A wrong
 * rule here means the shared cache could serve a verdict computed BEFORE the
 * newest 4h bar existed — i.e. a changed gate decision — which is the one
 * thing the optimisation must never do.
 */
describe("btcRegimeCacheValid (bar-guard for the shared verdict cache)", () => {
  const TF = BTC_REGIME_TF_MS; // 4h
  // A bucket boundary, and the newest closed bar at that instant.
  const boundary = TF * 1000;
  const newestClosed = boundary - TF;

  it("is valid for the whole bucket the value was computed in", () => {
    expect(btcRegimeCacheValid(newestClosed, boundary)).toBe(true);
    expect(btcRegimeCacheValid(newestClosed, boundary + 1)).toBe(true);
    expect(btcRegimeCacheValid(newestClosed, boundary + TF - 1)).toBe(true);
  });

  it("expires the instant the next bar closes", () => {
    // One more 4h bar closes at the next boundary → the stored verdict (which
    // never saw it) must be a miss so the engine refetches.
    expect(btcRegimeCacheValid(newestClosed, boundary + TF)).toBe(false);
  });

  it("rejects an entry from an older bucket (multi-bar staleness)", () => {
    expect(btcRegimeCacheValid(newestClosed - TF, boundary)).toBe(false);
    expect(btcRegimeCacheValid(0, boundary)).toBe(false);
  });

  it("accepts an entry from a NEWER bucket (clock skew / another engine wrote first)", () => {
    expect(btcRegimeCacheValid(newestClosed + TF, boundary)).toBe(true);
  });

  it("agrees with a naive re-derivation of the newest closed bar", () => {
    const naiveNewestClosed = (now: number) => Math.floor(now / TF) * TF - TF;
    for (const now of [boundary - 1, boundary, boundary + 12345, boundary + TF - 1, boundary + TF]) {
      // Valid ⇔ the cached bar is the newest closed bar (or newer).
      expect(btcRegimeCacheValid(naiveNewestClosed(now), now)).toBe(true);
      expect(btcRegimeCacheValid(naiveNewestClosed(now) - TF, now)).toBe(false);
    }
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
