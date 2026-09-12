/**
 * Book B unit tests — the tests the module header claims ("implemented and
 * unit-tested so the side can be enabled deliberately").
 *
 * Fixtures are SYNTHETIC, and deliberately small periods (EMA 5 / 4H EMA 3) are
 * injected through the config so a fixture only needs ~20 bars. The logic being
 * tested — pivot confirmation, per-side EMA cross, the 4H gate, the HL/LH test,
 * and the risk floor/ceiling — is period-agnostic; periods only change how many
 * bars the fixture needs. Every DEFAULT_BOOK_B NUMBER that matters (retrace,
 * buffer, floor, ceiling, rewardRisk, allowShort) is left at its default and is
 * what the geometry assertions read.
 *
 * NO-LOOK-AHEAD is tested directly, not by inspection: appending a 4H bar that
 * closes AFTER the signal bar opens must not change the verdict.
 */

import { describe, it, expect } from "vitest";
import {
  DEFAULT_BOOK_B,
  computeBookBSignal,
  confirmedPivots,
  findPivots,
  latestCross,
  type BookBConfig,
  type Candle,
} from "./book-b-signal";

// ── helpers ────────────────────────────────────────────────────

const STEP_15M = 900_000;
const STEP_4H = 14_400_000;

/**
 * Build candles from parallel arrays. `open` is the previous close, which keeps
 * the fixtures internally consistent (no candle whose open is outside its own
 * high/low) — the module never reads `open`, but a fixture that cannot exist in
 * a market proves nothing.
 */
function mk(
  closes: number[],
  highs: number[],
  lows: number[],
  stepMs = STEP_15M,
  startOpenTime = 0,
): Candle[] {
  return closes.map((close, i) => {
    const openTime = startOpenTime + i * stepMs;
    return {
      openTime,
      closeTime: openTime + stepMs - 1,
      open: i === 0 ? close : closes[i - 1],
      high: highs[i],
      low: lows[i],
      close,
    };
  });
}

/** A flat-ish 4H series whose last bar closes above (or below) its EMA. */
function mk4h(closes: number[]): Candle[] {
  return mk(
    closes,
    closes.map((c) => c * 1.001),
    closes.map((c) => c * 0.999),
    STEP_4H,
    // Far in the past, so every 4H bar closes before any 15m bar opens.
    -10 * STEP_4H,
  );
}

/** Reflect a series through the horizontal line y = MIRROR: lows <-> highs. */
const MIRROR = 240;
function mirror(series: Candle[]): Candle[] {
  return series.map((c) => ({
    openTime: c.openTime,
    closeTime: c.closeTime,
    open: MIRROR - c.open,
    high: MIRROR - c.low,
    low: MIRROR - c.high,
    close: MIRROR - c.close,
  }));
}

// Test config: identical to the shipped book except for the periods.
const CFG: BookBConfig = { ...DEFAULT_BOOK_B, emaPeriod: 5, htfEmaPeriod: 3 };

// ── fixture A ──────────────────────────────────────────────────
// Decline → up-break of the EMA at bar 14 → price closes back BELOW the EMA at
// bar 17 → a Higher Low is confirmed on bar 19 (the signal bar).
// Bar 17 is the no-retest case: the break is bar 14, and the long must still
// fire even though the most recent cross is bearish at 17.
const A_CLOSES = [
  120, 119, 118, 117, 116, 115, 114, 113, 112, 111, 110, 109, // 0-11
  107, 108.5, 112, 111, 110.5, 110.2, 111.5, 112.5, // 12-19
];
const A_HIGHS = [
  120.5, 119.5, 118.5, 117.5, 116.5, 115.5, 114.5, 113.5, 112.5, 111.5, 110.5,
  109.5, 107.5, 109.5, 112.5, 111.5, 111, 110.6, 112, 113,
];
const A_LOWS = [
  119.5, 118.5, 117.5, 116.5, 115.5, 114.5, 113.5, 112.5, 111.5, 110.5, 109.5,
  108.5, 106, 106.6, 106.4, 109.5, 108.5, 107.2, 110, 111.5,
];
const FIX_A = mk(A_CLOSES, A_HIGHS, A_LOWS);

// ── fixture B ──────────────────────────────────────────────────
// Same break-and-structure shape, but the pullback is SHALLOW: the Higher Low
// sits ~1% under the entry, so the 1.5% risk floor must bind.
const B_CLOSES = [
  120, 119, 118, 117, 116, 115, 114, 113, 112, 111, 110, 109.5, 108, 109.5,
  112.5, 113, 112.6, 112.8, 113, 113.2,
];
const B_HIGHS = [
  120.5, 119.5, 118.5, 117.5, 116.5, 115.5, 114.5, 113.5, 112.5, 111.5, 110.5,
  110, 108.5, 110, 113, 113.4, 113, 113, 113.3, 113.6,
];
const B_LOWS = [
  119.5, 118.5, 117.5, 116.5, 115.5, 114.5, 113.5, 112.5, 111.5, 110.5, 109.5,
  109, 107, 108, 110, 112.2, 112.1, 111.8, 112.6, 112.8,
];
const FIX_B = mk(B_CLOSES, B_HIGHS, B_LOWS);

const BULL_4H = mk4h([100, 100, 100, 100, 100, 101]);
const BEAR_4H = mk4h([100, 100, 100, 100, 100, 99]);

// ── pivots ─────────────────────────────────────────────────────

describe("findPivots", () => {
  it("finds the swing points of a zigzag and nothing else", () => {
    //            0    1    2    3    4    5    6
    const highs = [1, 2, 3, 2, 1, 2, 1];
    const lows = [1, 0.5, 1, 0.5, 0.2, 0.5, 0.4];
    const k = mk(highs, highs, lows);
    const { highs: h, lows: l } = findPivots(k, 1, 1);
    expect(h.map((p) => p.idx)).toEqual([2, 5]);
    expect(h[0].price).toBe(3);
    expect(l.map((p) => p.idx)).toEqual([1, 4]);
    expect(l.map((p) => p.price)).toEqual([0.5, 0.2]);
  });

  it("uses strict both-sides comparisons, so a flat top is not a pivot", () => {
    const highs = [1, 2, 2, 1];
    const k = mk(highs, highs, highs.map((v) => v - 0.5));
    expect(findPivots(k, 1, 1).highs).toHaveLength(0);
  });
});

describe("confirmedPivots", () => {
  it("keeps a pivot hidden until its right-hand bars have closed", () => {
    const k = mk([1, 2, 3, 2, 1, 2, 3], [1, 2, 3, 2, 1, 2, 3], [1, 2, 3, 2, 1, 2, 3]);
    const { highs } = findPivots(k, 1, 2);
    expect(highs.map((p) => p.idx)).toEqual([2]);
    expect(confirmedPivots(highs, 2, 4)).toHaveLength(1);
    // idx + right === lastIdx - 1 → not visible yet.
    expect(confirmedPivots(highs, 2, 3)).toHaveLength(0);
  });
});

describe("latestCross", () => {
  it("finds a cross, not merely a position above the line", () => {
    const closes = [5, 4, 6, 7];
    const emaLine = [5, 5, 5, 5];
    expect(latestCross(closes, emaLine, 1, 3, "up")).toBe(2);
    expect(latestCross(closes, emaLine, 3, 3, "up")).toBeNull();
    expect(latestCross(closes, emaLine, 1, 3, "down")).toBe(1);
  });
});

// ── the full signal ────────────────────────────────────────────

describe("computeBookBSignal — long path", () => {
  const sig = computeBookBSignal(FIX_A, BULL_4H, CFG);

  it("fires a LONG on the bar that confirms the Higher Low", () => {
    expect(sig.side).toBe("LONG");
    expect(sig.signalIdx).toBe(FIX_A.length - 1);
    expect(sig.blockers).toEqual([]);
  });

  it("reports the EMA break at the bullish cross, not the most recent cross", () => {
    expect(sig.breakIdx).toBe(14);
    expect(sig.ema).not.toBeNull();
    expect(sig.reasons[0]).toContain("bullish EMA5 break at bar 14");
  });

  it("needs no retest: price had already closed back under the EMA at bar 17", () => {
    // bar 17 closes below its EMA in this fixture — the long still fired.
    expect(sig.breakIdx).toBeLessThan(17);
    expect(sig.signalIdx).toBe(19);
  });

  it("reads the swing that defines the idea", () => {
    expect(sig.pivotIdx).toBe(17);
    expect(sig.pivotPrice).toBe(A_LOWS[17]);
    expect(sig.priorPivotPrice).toBe(A_LOWS[12]);
    expect(sig.reasons[1]).toContain("Higher Low confirmed");
  });

  it("passes only because the 4H close is above the 4H EMA", () => {
    expect(sig.htfTime).toBe(BULL_4H[BULL_4H.length - 1].closeTime);
    expect(sig.htfEma).toBeCloseTo(100.5, 10);
    expect(sig.htfClose).toBe(101);
    expect(sig.reasons[2]).toContain("4H filter allows LONG");
  });

  it("prices the entry as a 50% retrace limit of the signal bar's range", () => {
    const bar = FIX_A[FIX_A.length - 1];
    expect(sig.riskFloored).toBe(false);
    expect(sig.limitPrice).toBeCloseTo(bar.close - 0.5 * (bar.high - bar.low), 10);
  });

  it("keeps geometry self-consistent and inside the risk ceiling", () => {
    const { limitPrice, stopPrice, tpPrice, riskDist, riskPct } = sig;
    expect(limitPrice).not.toBeNull();
    expect(riskDist).toBeCloseTo(limitPrice! - stopPrice!, 10);
    expect(tpPrice).toBeCloseTo(limitPrice! + DEFAULT_BOOK_B.rewardRisk * riskDist!, 10);
    expect(riskPct).toBeCloseTo((riskDist! / limitPrice!) * 100, 10);
    // Pivot is 4+ points away here, so the CEILING clamps, not the floor.
    expect(riskPct!).toBeLessThanOrEqual(DEFAULT_BOOK_B.maxRiskPct + 1e-9);
    expect(sig.riskFloored).toBe(false);
  });
});

describe("computeBookBSignal — the risk FLOOR", () => {
  const sig = computeBookBSignal(FIX_B, BULL_4H, CFG);

  it("fires long off a shallow Higher Low", () => {
    expect(sig.side).toBe("LONG");
    expect(sig.breakIdx).toBe(14);
    expect(sig.pivotIdx).toBe(17);
  });

  it("pins the stop to the floor instead of inside the noise", () => {
    expect(sig.riskFloored).toBe(true);
    expect(sig.riskPct).toBeCloseTo(DEFAULT_BOOK_B.minRiskPct, 10);
    expect(sig.riskDist).toBeCloseTo((DEFAULT_BOOK_B.minRiskPct / 100) * sig.limitPrice!, 10);
    // The pivot alone would have been tighter than the floor.
    const pivotStop = sig.pivotPrice! - (DEFAULT_BOOK_B.stopBufferPct / 100) * sig.pivotPrice!;
    expect(sig.limitPrice! - pivotStop).toBeLessThan(
      (DEFAULT_BOOK_B.minRiskPct / 100) * sig.limitPrice!,
    );
  });

  it("still places the target at rewardRisk x the floored risk", () => {
    expect(sig.tpPrice).toBeCloseTo(sig.limitPrice! + DEFAULT_BOOK_B.rewardRisk * sig.riskDist!, 10);
  });
});

describe("computeBookBSignal — the 4H gate", () => {
  it("blocks the long when the 4H close is below its EMA", () => {
    const sig = computeBookBSignal(FIX_A, BEAR_4H, CFG);
    expect(sig.side).toBeNull();
    expect(sig.breakIdx).toBe(14); // the break is still reported for logging
    expect(sig.blockers.join(" ")).toContain("4H filter blocks LONG");
  });

  it("BLOCKS rather than passes when the filter is unreadable", () => {
    const sig = computeBookBSignal(FIX_A, [], CFG);
    expect(sig.side).toBeNull();
    expect(sig.blockers.join(" ")).toContain("4H filter unreadable");
  });

  it("cannot see a 4H bar that closes after the signal bar opens", () => {
    const ok = computeBookBSignal(FIX_A, BULL_4H, CFG);
    // A single catastrophic 4H bar that would flip the filter, but it opens
    // AFTER the signal bar and therefore cannot be read. All six copies close
    // after the signal bar opens, so the filter must land on the last REAL bar.
    const future = mk4h([100, 100, 100, 100, 100, 60]);
    const shifted = future.map((c) => ({
      ...c,
      openTime: c.openTime + 12 * STEP_4H,
      closeTime: c.closeTime + 12 * STEP_4H,
    }));
    expect(shifted.every((c) => c.closeTime > FIX_A[19].openTime)).toBe(true);
    const sig = computeBookBSignal(FIX_A, [...BULL_4H, ...shifted], CFG);
    expect(sig.side).toBe(ok.side);
    expect(sig.htfTime).toBe(ok.htfTime);
    expect(sig.blockers).toEqual(ok.blockers);
  });
});

describe("computeBookBSignal — short path", () => {
  const longSig = computeBookBSignal(FIX_A, BULL_4H, CFG);
  const shortCfg: BookBConfig = { ...CFG, allowShort: true };
  const shortSig = computeBookBSignal(mirror(FIX_A), BEAR_4H, shortCfg);

  it("is OFF by default: the same bearish structure is refused", () => {
    expect(DEFAULT_BOOK_B.allowShort).toBe(false);
    const gated = computeBookBSignal(mirror(FIX_A), BEAR_4H, CFG);
    expect(gated.side).toBeNull();
    expect(gated.blockers.join(" ")).toContain("short side is disabled");
  });

  it("fires when enabled, off a confirmed Lower High", () => {
    expect(shortSig.side).toBe("SHORT");
    expect(shortSig.breakIdx).toBe(14);
    expect(shortSig.blockers).toEqual([]);
    expect(shortSig.reasons[1]).toContain("Lower High confirmed");
    expect(shortSig.pivotPrice!).toBeLessThan(shortSig.priorPivotPrice!);
    expect(shortSig.htfClose!).toBeLessThan(shortSig.htfEma!);
  });

  it("mirrors the long geometry: limit above the close, stop above the limit", () => {
    const bar = mirror(FIX_A)[19];
    expect(shortSig.limitPrice).toBeCloseTo(bar.close + 0.5 * (bar.high - bar.low), 10);
    expect(shortSig.limitPrice!).toBeGreaterThan(bar.close);
    expect(shortSig.stopPrice!).toBeGreaterThan(shortSig.limitPrice!);
    expect(shortSig.tpPrice!).toBeLessThan(shortSig.limitPrice!);
    expect(shortSig.riskDist).toBeCloseTo(shortSig.stopPrice! - shortSig.limitPrice!, 10);
    expect(shortSig.tpPrice!).toBeCloseTo(
      shortSig.limitPrice! - DEFAULT_BOOK_B.rewardRisk * shortSig.riskDist!,
      10,
    );
    // Mirroring the up-break produces a swing identical in size, so the two
    // sides must agree on the risk that swing implies (both hit the ceiling).
    expect(shortSig.riskPct!).toBeCloseTo(longSig.riskPct!, 10);
  });
});

describe("computeBookBSignal — refusals", () => {
  it("refuses to read a series that is too short", () => {
    const sig = computeBookBSignal(mk([5], [5], [4]), BULL_4H, CFG);
    expect(sig.side).toBeNull();
    expect(sig.blockers).toContain("not enough candles");
  });

  it("refuses when price never crossed the EMA inside the setup window", () => {
    const flat = mk([5, 5, 5], [5, 5, 5], [4, 4, 4]);
    const sig = computeBookBSignal(flat, BULL_4H, CFG);
    expect(sig.side).toBeNull();
    expect(sig.blockers.join(" ")).toContain("no EMA5 break in the last 12 bars");
  });
});

// ── shipped config guard ───────────────────────────────────────
// The floor is load-bearing (see the DEFAULT_BOOK_B note), so a change to it
// should be a deliberate edit that updates this test, not a silent drift.
describe("DEFAULT_BOOK_B", () => {
  it("keeps the shipped thresholds", () => {
    expect(DEFAULT_BOOK_B.emaPeriod).toBe(50);
    expect(DEFAULT_BOOK_B.htfEmaPeriod).toBe(75);
    expect(DEFAULT_BOOK_B.pivotLeft).toBe(2);
    expect(DEFAULT_BOOK_B.pivotRight).toBe(2);
    expect(DEFAULT_BOOK_B.minRiskPct).toBe(1.5);
    expect(DEFAULT_BOOK_B.rewardRisk).toBe(2);
    expect(DEFAULT_BOOK_B.allowShort).toBe(false);
  });
});
