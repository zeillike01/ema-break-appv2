import { describe, expect, it } from "vitest";
import {
  emptyAccumulator,
  H4_MS,
  ingestDeals,
  M15_MS,
  pruneAccumulator,
  validatedSplit,
  type Deal,
} from "../short-entry/deals-accumulator";

const T0 = 1_700_000_000_000; // inside some 15m/4H bars
const H4_OPEN = Math.floor(T0 / H4_MS) * H4_MS;
const M15_OPEN = Math.floor(T0 / M15_MS) * M15_MS;

let seq = 0;
const deal = (size: number, takerBuy: boolean, time = T0, id?: string): Deal => ({
  id: id ?? `d${seq++}`,
  time,
  size,
  takerBuy,
});

describe("ingestDeals", () => {
  it("splits deals into buy and sell by taker side", () => {
    const s = emptyAccumulator();
    const added = ingestDeals(s, [deal(10, true), deal(4, false)]);
    expect(added).toBe(2);
    expect(validatedSplit(s, H4_OPEN, H4_MS, 14)).toEqual({ buy: 10, sell: 4 });
    expect(validatedSplit(s, M15_OPEN, M15_MS, 14)).toEqual({ buy: 10, sell: 4 });
  });

  it("is idempotent when polls overlap (same deal ids)", () => {
    const s = emptyAccumulator();
    const batch = [deal(10, true), deal(4, false)];
    ingestDeals(s, batch);
    const addedAgain = ingestDeals(s, [...batch, deal(2, true)]);
    expect(addedAgain).toBe(1);
    expect(validatedSplit(s, H4_OPEN, H4_MS, 16)).toEqual({ buy: 12, sell: 4 });
  });

  it("buckets deals into their own 15m and 4H bars", () => {
    const s = emptyAccumulator();
    const t2 = H4_OPEN + H4_MS; // next 4H bar
    ingestDeals(s, [deal(5, true, T0), deal(7, false, t2)]);
    expect(validatedSplit(s, H4_OPEN, H4_MS, 5)).toEqual({ buy: 5, sell: 0 });
    expect(validatedSplit(s, t2, H4_MS, 7)).toEqual({ buy: 0, sell: 7 });
  });
});

describe("validatedSplit", () => {
  it("rejects a bucket whose totals disagree with kline volume (a missed poll)", () => {
    const s = emptyAccumulator();
    ingestDeals(s, [deal(10, true)]);
    // kline says 20 but we only saw 10: a gap happened, split is untrustworthy
    expect(validatedSplit(s, H4_OPEN, H4_MS, 20)).toBeNull();
  });

  it("returns null for a bar we never accumulated", () => {
    const s = emptyAccumulator();
    expect(validatedSplit(s, H4_OPEN + H4_MS, H4_MS, 100)).toBeNull();
  });

  it("honours a tolerance for exchange rounding", () => {
    const s = emptyAccumulator();
    ingestDeals(s, [deal(10, true)]);
    expect(validatedSplit(s, H4_OPEN, H4_MS, 10.0001, 0.001)).toEqual({ buy: 10, sell: 0 });
  });
});

describe("pruneAccumulator", () => {
  it("drops buckets older than the keep window", () => {
    const s = emptyAccumulator();
    const old = H4_OPEN - 48 * 60 * 60 * 1000;
    ingestDeals(s, [deal(5, true, old)]);
    pruneAccumulator(s, H4_OPEN + 60_000, 24 * 60 * 60 * 1000);
    expect(Object.keys(s.h4)).toHaveLength(0);
    expect(Object.keys(s.m15)).toHaveLength(0);
  });

  it("keeps recent buckets", () => {
    const s = emptyAccumulator();
    ingestDeals(s, [deal(5, true, T0)]);
    pruneAccumulator(s, T0 + 60_000, 24 * 60 * 60 * 1000);
    expect(validatedSplit(s, H4_OPEN, H4_MS, 5)).toEqual({ buy: 5, sell: 0 });
  });
});
