import { describe, expect, test } from "vitest";
import { computeFwmsSeries, type FwmsPoint } from "./fwms";
import { computeConfluenceSeries, type ConfluenceSignal } from "./confluence";
import { planConfluenceTrade, simulateConfluenceTrade, type PaperTradePlan } from "./confluence-execution";
import type { NvctOutput, NvctSignal } from "./nvct";
import type { Kline } from "./mexc/types";

const candle = (index: number, close = 100): Kline => ({
  openTime: index * 900_000,
  closeTime: (index + 1) * 900_000 - 1,
  open: close,
  high: close + 2,
  low: close - 2,
  close,
  volume: 100,
});

const nvct = (signal?: NvctSignal): NvctOutput => ({
  D: 0,
  zD: 0,
  zB: 0,
  T: 0,
  Abs: 0,
  Imp: 0,
  signal,
});

const fwmsPoint = (overrides: Partial<FwmsPoint> = {}): FwmsPoint => ({
  index: 0,
  openTime: 0,
  closeTime: 899_999,
  open: 100,
  high: 105,
  low: 95,
  close: 100,
  volume: 100,
  D: 0,
  bias: "up",
  RSH: { price: 110, index: -1 },
  RSL: { price: 90, index: -1 },
  event: null,
  eventIndex: null,
  brokenLevel: null,
  classification: null,
  weight: 0,
  relVol: 0,
  zDelta: 0,
  isSweep: false,
  sweepSide: null,
  sweepThrough: null,
  ...overrides,
});

const signal = (overrides: Partial<ConfluenceSignal> = {}): ConfluenceSignal => ({
  anchorOpenTime: 0,
  anchorCloseTime: 899_999,
  anchorIndex: 0,
  pattern: "B",
  direction: "long",
  conviction: "high",
  htfAlignment: "with_trend",
  htfBias: "up",
  nvctSignal: "long_impulse",
  nvctIndex: 0,
  fwmsEvent: "BOS_bull",
  fwmsEventIndex: 0,
  fwmsClassification: "high_conviction_break",
  weight: 2,
  tension: 0,
  notes: "test",
  tradeEligible: true,
  brokenLevel: 100,
  RSH: 110,
  RSL: 90,
  ...overrides,
});

describe("FWMS", () => {
  test("does not read negative candles at the first pivot confirmation", () => {
    const candles = Array.from({ length: 8 }, (_, i) => candle(i, 100 + i));
    expect(() => computeFwmsSeries(candles)).not.toThrow();
  });
});

describe("confluence causality and configuration", () => {
  test("does not use a future FWMS event to create an earlier signal", () => {
    const rows = [
      fwmsPoint({ index: 0, bias: "up", event: null, classification: null }),
      fwmsPoint({ index: 1, bias: "up", event: "BOS_bull", eventIndex: 1, classification: "high_conviction_break" }),
    ];
    const result = computeConfluenceSeries([candle(0), candle(1)], [nvct("long_impulse"), nvct()], rows);
    expect(result[0]).toBeUndefined();
  });

  test("keeps counter-trend signals eligible unless HTF agreement is required", () => {
    const f = fwmsPoint({
      event: "BOS_bull",
      eventIndex: 0,
      classification: "high_conviction_break",
      RSH: { price: 110, index: -1 },
      RSL: { price: 90, index: -1 },
    });
    const htf = fwmsPoint({ bias: "down", closeTime: 899_999 });
    const base = computeConfluenceSeries([candle(0)], [nvct("long_impulse")], [f], [htf]);
    expect(base[0]?.tradeEligible).toBe(true);
    expect(base[0]?.htfAlignment).toBe("counter_trend");

    const filtered = computeConfluenceSeries([candle(0)], [nvct("long_impulse")], [f], [htf], {
      window: 2,
      requireHtfAgree: true,
      minConviction: "high",
    });
    expect(filtered[0]).toBeUndefined();
  });

  test("drops the Pattern E veto at the default minimum conviction", () => {
    const f = fwmsPoint({
      event: "BOS_bull",
      eventIndex: 0,
      classification: "high_conviction_break",
    });
    const result = computeConfluenceSeries([candle(0)], [nvct("vacuum")], [f]);
    expect(result[0]).toBeUndefined();
  });
});

describe("confluence execution", () => {
  test("executes a Pattern C sweep even without a structural event", () => {
    const anchor = { ...candle(0), high: 105, low: 95, close: 100 };
    const next = { ...candle(1), open: 100, high: 106, low: 99, close: 105 };
    const f = fwmsPoint({ isSweep: true, sweepSide: "low", event: null, eventIndex: null });
    const s = signal({
      pattern: "C",
      direction: "long",
      fwmsEvent: null,
      fwmsEventIndex: null,
      fwmsClassification: null,
      brokenLevel: null,
      RSH: 130,
      RSL: 120,
    });
    const plan = planConfluenceTrade(s, [anchor, next], [f], { stopBufferPct: 0 });
    expect(plan.status).toBe("ready");
    expect(plan.plan?.entryMode).toBe("anchor_break");
    expect(plan.plan?.entryPrice).toBe(105);
    expect(plan.plan?.targetPrice).toBe(120);
  });

  test("uses the opposite structural level for an A fade target", () => {
    const anchor = { ...candle(0), high: 105, low: 95, close: 100 };
    const f = fwmsPoint({ event: "BOS_bear", eventIndex: 0, low: 90, high: 105 });
    const s = signal({
      pattern: "A",
      direction: "long",
      fwmsEvent: "BOS_bear",
      brokenLevel: 100,
      RSH: 110,
      RSL: 90,
    });
    const plan = planConfluenceTrade(s, [anchor], [f], { stopBufferPct: 0 });
    expect(plan.status).toBe("ready");
    expect(plan.plan?.targetPrice).toBe(110);
  });

  test("leaves a trade open until the full holding horizon is available", () => {
    const plan: PaperTradePlan = {
      direction: "long",
      entryIndex: 0,
      entryPrice: 100,
      stopPrice: 95,
      targetPrice: 110,
      riskPrice: 5,
      riskFraction: 0.01,
      entryMode: "next_open",
    };
    const partial = Array.from({ length: 2 }, (_, i) => candle(i, 100));
    const complete = Array.from({ length: 4 }, (_, i) => candle(i, 100));
    expect(simulateConfluenceTrade(plan, partial, { maxHoldBars: 4 })?.status).toBe("open");
    expect(simulateConfluenceTrade(plan, complete, { maxHoldBars: 4 })?.status).toBe("closed");
  });
});
