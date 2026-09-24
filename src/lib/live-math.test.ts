/**
 * LIVE STOP-LOSS AUDIT (2026-09-24) — focused tests for the pure math the
 * real-money paths run. Three defect classes are pinned here so they cannot
 * regress silently:
 *
 *   1. CONFIG VALIDATION — a non-positive stop or target used to limp through
 *      sizing (Infinity contracts / an instant "Take Profit" at or through
 *      entry) instead of being refused with the reason named.
 *   2. POSITION MATCHING — consumers acting on one trade must resolve THAT
 *      trade's exchange row (exact `${sym}_${side}` key, ambiguous-side `_0`
 *      fallback only), never the opposite side's hedge-mode row or a row whose
 *      symbol merely shares a string prefix.
 *   3. STOP FILL PRICING — the ledger books a stop OUT past the level
 *      (adverse slippage, both sides) and a TP exactly at the target.
 */

import { describe, expect, it } from "vitest";
import {
  computeOrderSize,
  expectedExitPrice,
  LIVE_EXIT_SLIP_BPS,
  matchPositionEntry,
  maxSafeLeverage,
  roundVol,
} from "./live-math";

const BASE_SIZE = {
  side: "LONG" as const,
  entryPrice: 100,
  riskUsd: 10,
  stopLossPct: 1.5,
  takeProfitPct: 3,
  leverage: 10,
  balanceUsd: 1000,
  contractSize: 1,
  volScale: 0,
  minVol: 1,
  maxVol: 100_000,
};

describe("computeOrderSize — stop/TP config validation (2026-09-24)", () => {
  it("sizes a valid entry: risk ÷ SL distance, SL/TP on the correct sides", () => {
    const r = computeOrderSize(BASE_SIZE);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    // notional = 10 / 0.015 = 666.67 → vol = 666.67 / 100 / 1 = 6.66 → floored
    expect(r.vol).toBe(6);
    expect(r.slPrice).toBeCloseTo(100 * 0.985, 10);
    expect(r.tpPrice).toBeCloseTo(100 * 1.03, 10);
  });

  it("refuses a zero stop distance with the reason named", () => {
    const r = computeOrderSize({ ...BASE_SIZE, stopLossPct: 0 });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toContain("stopLossPct");
  });

  it("refuses a negative stop distance", () => {
    const r = computeOrderSize({ ...BASE_SIZE, stopLossPct: -1.5 });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toContain("stopLossPct");
  });

  it("refuses a non-positive target (it would sit at/through entry and trigger instantly)", () => {
    for (const takeProfitPct of [0, -2]) {
      const r = computeOrderSize({ ...BASE_SIZE, takeProfitPct });
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.reason).toContain("take-profit");
    }
  });

  it("refuses a non-positive per-side SHORT target override", () => {
    const r = computeOrderSize({
      ...BASE_SIZE,
      side: "SHORT",
      takeProfitPct: 3,
      shortTakeProfitPct: 0,
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toContain("take-profit");
  });

  it("still honors the SHORT override when it is valid", () => {
    const r = computeOrderSize({
      ...BASE_SIZE,
      side: "SHORT",
      shortTakeProfitPct: 2.25,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    // SHORT: stop ABOVE entry (101.5), target BELOW (97.75)
    expect(r.slPrice).toBeCloseTo(100 * 1.015, 10);
    expect(r.tpPrice).toBeCloseTo(100 * 0.9775, 10);
  });

  it("refuses an invalid entry price", () => {
    for (const entryPrice of [0, -1, NaN]) {
      const r = computeOrderSize({ ...BASE_SIZE, entryPrice });
      expect(r.ok).toBe(false);
    }
  });

  it("keeps the liquidation-distance leverage guard (stop must clear liquidation)", () => {
    const safe = maxSafeLeverage(1.5);
    const r = computeOrderSize({ ...BASE_SIZE, leverage: safe + 1 });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toContain("liquidation");
  });
});

describe("matchPositionEntry — side-aware exact-key matching (2026-09-24)", () => {
  const row = (tag: string) => ({ vol: 1, avgPrice: 2, positionId: tag });

  it("prefers the exact side key", () => {
    const map = new Map([
      ["BTC_USDT_1", row("long")],
      ["BTC_USDT_2", row("short")],
      ["BTC_USDT_0", row("shadow")],
    ]);
    expect(matchPositionEntry(map, "BTC_USDT", 1)?.positionId).toBe("long");
    expect(matchPositionEntry(map, "BTC_USDT", 2)?.positionId).toBe("short");
  });

  it("falls back to the ambiguous-side key only when the side key is absent", () => {
    const map = new Map([["BTC_USDT_0", row("shadow")]]);
    expect(matchPositionEntry(map, "BTC_USDT", 1)?.positionId).toBe("shadow");
  });

  it("never returns the opposite side's row when the wanted side is absent", () => {
    // Hedge-mode account holding ONLY the short: a long consumer must see
    // nothing, not the short row (the pre-fix `${sym}_0` fallback did).
    const map = new Map([
      ["BTC_USDT_2", row("short")],
      ["BTC_USDT_0", row("shadow")],
    ]);
    expect(matchPositionEntry(map, "BTC_USDT", 1)).toBeNull();
  });

  it("never matches a different symbol by string prefix", () => {
    const map = new Map([
      ["BTC_USDT_1", row("btc")],
      ["BTCDOM_USDT_1", row("btcdom")],
    ]);
    expect(matchPositionEntry(map, "BTCDOM_USDT", 1)?.positionId).toBe("btcdom");
    expect(matchPositionEntry(map, "ETH_USDT", 1)).toBeNull();
  });
});

describe("expectedExitPrice — stop-fill pricing (2026-09-24)", () => {
  const slip = LIVE_EXIT_SLIP_BPS / 10_000;

  it("books a LONG stop out PAST the level (adverse slippage)", () => {
    const px = expectedExitPrice({
      trigger: "Stop Loss",
      side: "LONG",
      slPrice: 98.5,
      tpPrice: 103,
    });
    expect(px).toBeCloseTo(98.5 * (1 - slip), 10);
  });

  it("books a SHORT stop out PAST the level (adverse slippage)", () => {
    const px = expectedExitPrice({
      trigger: "Stop Loss",
      side: "SHORT",
      slPrice: 101.5,
      tpPrice: 97,
    });
    expect(px).toBeCloseTo(101.5 * (1 + slip), 10);
  });

  it("books a TP exactly at the target on both sides", () => {
    expect(
      expectedExitPrice({ trigger: "Take Profit", side: "LONG", slPrice: 98.5, tpPrice: 103 }),
    ).toBe(103);
    expect(
      expectedExitPrice({ trigger: "Take Profit", side: "SHORT", slPrice: 101.5, tpPrice: 97 }),
    ).toBe(97);
  });
});

describe("roundVol — never oversizes", () => {
  it("floors to the contract's volume precision", () => {
    expect(roundVol(6.9999, 0)).toBe(6);
    expect(roundVol(6.9999, 2)).toBeCloseTo(6.99, 10);
  });
});
