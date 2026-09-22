/**
 * CHURN WINDOW — the denominator must span the same window as the numerator.
 *
 * The bug this pins was silent: `computeMetricsForPair` summed a FIXED 5 × 1m
 * bars for the traded notional while the depth delta it divided into spanned
 * "whatever gap the previous tick left". A skipped tick (the run-guard lease
 * makes a slow run's successor return "skip") doubled the numerator against an
 * unchanged denominator, inflating churnRatio ~2x with nothing on the doc to
 * say so — and the same mechanism would have tripled it on any cadence change.
 *
 * `churnWindowBars` derives the count from the previous ladder's own
 * `fetchedAt`, so the ratio is a rate and stays comparable across cadences and
 * across skips.
 */
import { describe, it, expect } from "vitest";
import { churnWindowBars, CHURN_DEFAULT_BARS } from "../mexc/metrics";

const MIN = 60_000;

describe("churnWindowBars", () => {
  it("returns one bar per elapsed minute", () => {
    expect(churnWindowBars(5 * MIN, 100)).toBe(5);
    expect(churnWindowBars(15 * MIN, 100)).toBe(15);
    expect(churnWindowBars(30 * MIN, 100)).toBe(30);
  });

  it("REPRODUCES the old hardcoded window at the old cadence", () => {
    // The whole point of the fix being behaviour-preserving where the old
    // assumption held: a 5-minute gap still sums exactly 5 bars.
    expect(churnWindowBars(5 * MIN, 100)).toBe(CHURN_DEFAULT_BARS);
  });

  it("keeps a SKIPPED tick honest (the latent bug)", () => {
    // One skipped fire: the ladder is 10 min old and the numerator spans 10 min.
    // Previously the divisor stayed at 5, doubling churnRatio.
    expect(churnWindowBars(10 * MIN, 100)).toBe(10);
    // Two skips on the new 15-minute grid.
    expect(churnWindowBars(30 * MIN, 100)).toBe(30);
  });

  it("caps at the bars actually fetched", () => {
    // Cannot sum more 1m bars than the series holds.
    expect(churnWindowBars(60 * MIN, 12)).toBe(12);
    expect(churnWindowBars(5 * MIN, 3)).toBe(3);
  });

  it("never returns fewer than one bar", () => {
    expect(churnWindowBars(1_000, 100)).toBe(1); // sub-minute gap rounds to 0 → floor at 1
    expect(churnWindowBars(0, 100)).toBe(CHURN_DEFAULT_BARS);
    expect(churnWindowBars(-MIN, 100)).toBe(CHURN_DEFAULT_BARS);
  });

  it("falls back to the 5-minute default on an unusable stamp", () => {
    // A legacy cache doc with no fetchedAt: NaN delta → the historical
    // assumption, so old rows and new rows are computed the same way.
    expect(churnWindowBars(NaN, 100)).toBe(CHURN_DEFAULT_BARS);
    expect(churnWindowBars(Infinity, 100)).toBe(CHURN_DEFAULT_BARS);
  });

  it("falls back and caps together when both are degenerate", () => {
    expect(churnWindowBars(NaN, 2)).toBe(2); // default 5, capped to 2
    expect(churnWindowBars(NaN, 0)).toBe(1); // cap floors at 1
  });

  it("rounds a partial minute to the nearest bar", () => {
    expect(churnWindowBars(5 * MIN + 20_000, 100)).toBe(5);
    expect(churnWindowBars(5 * MIN + 40_000, 100)).toBe(6);
  });
});
