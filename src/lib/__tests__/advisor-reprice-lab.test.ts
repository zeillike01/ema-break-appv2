import { describe, expect, it } from "vitest";

import { maxDrawdown, pairedT, vetoedByArm, type Row } from "../run-advisor-reprice-lab";

const row = (day: number, r: number, flags?: Partial<Row>): Row => ({
  pair: "T",
  side: "LONG",
  entryTime: day * 86_400_000,
  r,
  day,
  vetoBoth: false,
  vetoPair: false,
  vetoS2both: false,
  vetoS2pair: false,
  veto1hBoth: false,
  veto1hPair: false,
  veto1hBtc: false,
  veto1hS2both: false,
  veto1hS2pair: false,
  reasons: [],
  reasons1h: [],
  ...flags,
});

describe("advisor-reprice helpers", () => {
  it("vetoedByArm routes each arm to its flag", () => {
    const both = row(1, 1, { vetoBoth: true });
    const pair = row(1, 1, { vetoPair: true });
    const s2b = row(1, 1, { vetoS2both: true });
    const s2p = row(1, 1, { vetoS2pair: true });
    const none = row(1, 1);
    expect(vetoedByArm(both, "A1")).toBe(true);
    expect(vetoedByArm(both, "A2")).toBe(false);
    expect(vetoedByArm(pair, "A2")).toBe(true);
    expect(vetoedByArm(s2b, "A3")).toBe(true);
    expect(vetoedByArm(s2b, "A4")).toBe(false);
    expect(vetoedByArm(s2p, "A4")).toBe(true);
    expect(vetoedByArm(none, "A1")).toBe(false);
    const hboth = row(1, 1, { veto1hBoth: true });
    const hpair = row(1, 1, { veto1hPair: true });
    const hbtc = row(1, 1, { veto1hBtc: true });
    const hs2b = row(1, 1, { veto1hS2both: true });
    const hs2p = row(1, 1, { veto1hS2pair: true });
    expect(vetoedByArm(hboth, "B1")).toBe(true);
    expect(vetoedByArm(hboth, "B2")).toBe(false);
    expect(vetoedByArm(hpair, "B2")).toBe(true);
    expect(vetoedByArm(hs2b, "B3")).toBe(true);
    expect(vetoedByArm(hs2b, "B4")).toBe(false);
    expect(vetoedByArm(hs2p, "B4")).toBe(true);
    // C1 = 4H pair-only UNION 1H BTC-only (the old grid's best cell).
    expect(vetoedByArm(pair, "C1")).toBe(true);
    expect(vetoedByArm(hbtc, "C1")).toBe(true);
    expect(vetoedByArm(hpair, "C1")).toBe(false);
    expect(vetoedByArm(none, "C1")).toBe(false);
  });

  it("pairedT is positive when kept beats deleted per day", () => {
    const kept = [row(1, 2), row(1, 1), row(2, 3), row(2, 2), row(3, 2), row(3, 2)];
    const deleted = [row(1, -1), row(1, 0), row(2, -1), row(2, 1), row(3, -1), row(3, -1)];
    expect(pairedT(kept, deleted)).toBeGreaterThan(2);
    expect(pairedT(deleted, kept)).toBeLessThan(-2);
  });

  it("maxDrawdown measures peak-to-trough in order", () => {
    expect(maxDrawdown([1, 1, -3, 1])).toEqual({ net: 0, maxDD: 3 });
    expect(maxDrawdown([2, 2])).toEqual({ net: 4, maxDD: 0 });
  });
});
