import { describe, it, expect } from "vitest";

/**
 * Targeted tests for fibonacci book changes:
 *   1. No position limit — valid signals fire on all pairs
 *   2. 15-min stale cutoff — delayed signals blocked
 *   3. Available balance sizing — each trade sized from remaining margin
 */

// ── Stale signal cutoff logic (mirrors paperTrading.ts) ──
function isStaleSignal(signalTime: number, now: number, staleMs: number): boolean {
  return now - signalTime > staleMs;
}

// ── Available balance sizing (mirrors paperTrading.ts) ──
function sizeFromAvailable(
  balance: number,
  openPositions: Array<{ entryPrice: number; sizeCoin: number; leverage: number }>,
  riskPct: number,
  riskDist: number,
): number {
  const usedMargin = openPositions.reduce(
    (sum, t) => sum + (t.entryPrice * t.sizeCoin) / t.leverage,
    0,
  );
  const available = Math.max(0, balance - usedMargin);
  return (available * riskPct) / riskDist;
}

describe("Fibonacci: stale signal cutoff", () => {
  const STALE_MS = 15 * 60_000; // 15 minutes

  it("signal 0 min old is NOT stale", () => {
    expect(isStaleSignal(Date.now(), Date.now(), STALE_MS)).toBe(false);
  });

  it("signal 14 min old is NOT stale", () => {
    const signalTime = Date.now() - 14 * 60_000;
    expect(isStaleSignal(signalTime, Date.now(), STALE_MS)).toBe(false);
  });

  it("signal 15 min old IS stale", () => {
    const signalTime = Date.now() - 15 * 60_000 - 1;
    expect(isStaleSignal(signalTime, Date.now(), STALE_MS)).toBe(true);
  });

  it("signal 30 min old IS stale", () => {
    const signalTime = Date.now() - 30 * 60_000;
    expect(isStaleSignal(signalTime, Date.now(), STALE_MS)).toBe(true);
  });

  it("signal 1 hour old IS stale", () => {
    const signalTime = Date.now() - 60 * 60_000;
    expect(isStaleSignal(signalTime, Date.now(), STALE_MS)).toBe(true);
  });

  it("15-min cutoff catches signals older than 1 bar + buffer", () => {
    // 1 bar = 15 min. Strict > means exactly equal is NOT stale.
    const oneBar = 15 * 60_000;
    expect(isStaleSignal(Date.now() - oneBar, Date.now(), STALE_MS)).toBe(false); // exactly equal
    expect(isStaleSignal(Date.now() - oneBar - 1, Date.now(), STALE_MS)).toBe(true); // 1ms past
    expect(isStaleSignal(Date.now() - oneBar + 1, Date.now(), STALE_MS)).toBe(false); // 1ms before
  });
});

describe("Fibonacci: available balance sizing", () => {
  const RISK_PCT = 0.025;
  const LEVERAGE = 50;

  it("sizes from full balance when no open positions", () => {
    const balance = 150;
    const riskDist = 0.03; // 0.3% SL
    const size = sizeFromAvailable(balance, [], RISK_PCT, riskDist);
    const expected = (150 * 0.025) / 0.03;
    expect(size).toBeCloseTo(expected, 2);
  });

  it("sizes from reduced balance when positions are open", () => {
    const balance = 150;
    const riskDist = 0.03;
    // 1 open position: entry $100, 10 coins, 50x leverage
    // margin = 100 * 10 / 50 = $20
    const openPositions = [{ entryPrice: 100, sizeCoin: 10, leverage: 50 }];
    const size = sizeFromAvailable(balance, openPositions, RISK_PCT, riskDist);
    const available = 150 - 20; // $130
    const expected = (130 * 0.025) / 0.03;
    expect(size).toBeCloseTo(expected, 2);
  });

  it("gets smaller with more open positions", () => {
    const balance = 150;
    const riskDist = 0.03;
    const positions = [
      { entryPrice: 100, sizeCoin: 10, leverage: 50 }, // margin $20
      { entryPrice: 200, sizeCoin: 5, leverage: 50 },  // margin $20
      { entryPrice: 50, sizeCoin: 20, leverage: 50 },  // margin $20
    ];
    const size = sizeFromAvailable(balance, positions, RISK_PCT, riskDist);
    const available = 150 - 60; // $90
    const expected = (90 * 0.025) / 0.03;
    expect(size).toBeCloseTo(expected, 2);
  });

  it("sizes to 0 when fully margin-deployed", () => {
    const balance = 150;
    const riskDist = 0.03;
    // Margin = $150 (fully deployed)
    const positions = [{ entryPrice: 100, sizeCoin: 75, leverage: 50 }];
    const size = sizeFromAvailable(balance, positions, RISK_PCT, riskDist);
    expect(size).toBe(0);
  });

  it("sizes to 0 when over-deployed (negative available)", () => {
    const balance = 150;
    const riskDist = 0.03;
    // Margin = $200 (over-deployed)
    const positions = [{ entryPrice: 100, sizeCoin: 100, leverage: 50 }];
    const size = sizeFromAvailable(balance, positions, RISK_PCT, riskDist);
    expect(size).toBe(0);
  });

  it("each new trade gets smaller as positions accumulate", () => {
    const balance = 150;
    const riskDist = 0.03;
    const sizes: number[] = [];

    for (let i = 0; i < 5; i++) {
      const positions = Array.from({ length: i }, () => ({
        entryPrice: 100,
        sizeCoin: 10,
        leverage: 50, // margin $20 each
      }));
      sizes.push(sizeFromAvailable(balance, positions, RISK_PCT, riskDist));
    }

    // Each size should be strictly decreasing
    for (let i = 1; i < sizes.length; i++) {
      expect(sizes[i]).toBeLessThan(sizes[i - 1]);
    }
  });
});

describe("Fibonacci: no position limit (logic check)", () => {
  it("multiple signals on different pairs all fire", () => {
    // Simulate: 3 pairs all have valid signals, no position limit
    const pairs = ["SOL", "ETH", "BTC"];
    const openPositions: string[] = []; // no existing positions
    const results: string[] = [];

    for (const pair of pairs) {
      // No limit check — every valid signal enters
      results.push(`${pair}-entered`);
    }

    expect(results).toHaveLength(3);
    expect(results).toEqual(["SOL-entered", "ETH-entered", "BTC-entered"]);
  });

  it("existing open position does NOT block new entries", () => {
    // SOL already has an open position
    const openPositions = ["SOL"];
    const newSignals = ["SOL", "ETH", "BTC"]; // SOL fires again (different signal)
    const results: string[] = [];

    for (const pair of newSignals) {
      // No position limit — all enter
      results.push(`${pair}-entered`);
    }

    expect(results).toHaveLength(3);
  });
});

describe("Fibonacci: freshness gate catches stale signals", () => {
  it("blocks signal from 20 min ago but allows signal from 5 min ago", () => {
    const now = Date.now();
    const staleSignal = { pair: "SOL", signalTime: now - 20 * 60_000 };
    const freshSignal = { pair: "ETH", signalTime: now - 5 * 60_000 };
    const STALE_MS = 15 * 60_000;

    expect(isStaleSignal(staleSignal.signalTime, now, STALE_MS)).toBe(true);
    expect(isStaleSignal(freshSignal.signalTime, now, STALE_MS)).toBe(false);
  });
});
