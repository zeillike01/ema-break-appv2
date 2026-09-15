import { describe, it, expect } from "vitest";
import { computeDepthChurn } from "../mexc/metrics";

const L = (price: number, size: number) => ({ price, size });
// contractSize 1 → notional = price * size
// churn semantics: |Δnotional| per matched price + full notional of
// one-sided levels → a rewrite churns BOTH the old and the new book, so
// churnPct can exceed 1 (e.g. prev 402, curr 1418 → churn 1820 → 4.53).

describe("computeDepthChurn", () => {
  it("reads 0 churn when the book is identical", () => {
    const book = { bids: [L(100, 2)], asks: [L(101, 2)] };
    const r = computeDepthChurn(book, book, 1, 50);
    expect(r).toBeDefined();
    expect(r!.churnPct).toBe(0);
    expect(r!.churnRatio).toBe(0);
  });

  it("full rewrite: churn = old + new notional, churnPct > 1", () => {
    const prev = { bids: [L(100, 2)], asks: [L(101, 2)] }; // 402
    const curr = { bids: [L(100, 5)], asks: [L(102, 9)] }; // bid Δ300, ask gone 202, ask new 918 → 1420
    const r = computeDepthChurn(prev, curr, 1, 402);
    expect(r!.churnPct).toBeCloseTo(1420 / 402, 5);
    expect(r!.churnRatio).toBeCloseTo(1420 / 402, 5);
  });

  it("counts new levels as churn", () => {
    const prev = { bids: [L(100, 2)], asks: [L(101, 2)] }; // 402
    const curr = { bids: [L(100, 2), L(99, 1)], asks: [L(101, 2)] }; // +99 new
    const r = computeDepthChurn(prev, curr, 1, 99);
    expect(r!.churnPct).toBeCloseTo(99 / 402, 5);
    expect(r!.churnRatio).toBeCloseTo(1, 5);
  });

  it("applies contractSize to notional", () => {
    const prev = { bids: [L(100, 1)], asks: [L(101, 1)] }; // 201 notional, ×0.5 = 100.5
    const curr = { bids: [L(100, 3)], asks: [L(101, 3)] }; // Δ201×0.5 = 201 churned
    const r = computeDepthChurn(prev, curr, 0.5, 100);
    expect(r!.churnPct).toBeCloseTo(2, 5);
  });

  it("1-USDT traded floor caps churnRatio on an empty tape", () => {
    const prev = { bids: [L(100, 2)], asks: [L(101, 2)] };
    const curr = { bids: [L(100, 5)], asks: [L(102, 9)] };
    const r = computeDepthChurn(prev, curr, 1, 0);
    expect(Number.isFinite(r!.churnRatio)).toBe(true);
    expect(r!.churnRatio).toBeGreaterThan(100);
  });

  it("returns undefined on unusable snapshots (fail-open)", () => {
    const empty = { bids: [], asks: [] };
    const book = { bids: [L(100, 1)], asks: [L(101, 1)] };
    expect(computeDepthChurn(empty, book, 1, 10)).toBeUndefined();
    expect(computeDepthChurn(book, empty, 1, 10)).toBeUndefined();
  });
});
