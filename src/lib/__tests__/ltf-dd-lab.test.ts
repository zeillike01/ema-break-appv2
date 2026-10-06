import { describe, expect, it } from "vitest";

import { featsAt5m, maxDrawdown, stackState } from "../run-ltf-dd-lab";

function bars(n: number, close: (i: number) => number) {
  return Array.from({ length: n }, (_, i) => ({
    t: i * 300_000,
    c: close(i),
    h: close(i) + 1,
    l: close(i) - 1,
    v: 100,
  }));
}

describe("ltf-dd helpers", () => {
  it("maxDrawdown measures peak-to-trough in order", () => {
    expect(maxDrawdown([1, 1, -3, 1])).toEqual({ net: 0, maxDD: 3 });
    expect(maxDrawdown([2, 2])).toEqual({ net: 4, maxDD: 0 });
    expect(maxDrawdown([])).toEqual({ net: 0, maxDD: 0 });
  });

  it("featsAt5m detects stack alignment (EMA5>EMA20) on a steady climb", () => {
    const b5 = bars(80, (i) => 100 + i);
    const f = featsAt5m(b5, 79 * 300_000 + 1, 179, 178);
    expect(f).not.toBeNull();
    expect(f!.above).toBe(true);
    expect(f!.stackUp).toBe(true);
    expect(f!.slopeFrac).toBeGreaterThan(0);
  });

  it("featsAt5m detects stack-against on a steady fall", () => {
    const b5 = bars(80, (i) => 200 - i);
    const f = featsAt5m(b5, 79 * 300_000 + 1, 121, 122);
    expect(f).not.toBeNull();
    expect(f!.above).toBe(false);
    expect(f!.stackUp).toBe(false);
    expect(f!.slopeFrac).toBeLessThan(0);
  });

  it("stackState maps position x stack to the four states", () => {
    expect(stackState({ above: true, stackUp: true } as any)).toBe("with-up");
    expect(stackState({ above: true, stackUp: false } as any)).toBe("with-against");
    expect(stackState({ above: false, stackUp: true } as any)).toBe("against-up");
    expect(stackState({ above: false, stackUp: false } as any)).toBe("against-down");
  });

  it("featsAt5m returns null when the series is too short", () => {
    expect(featsAt5m(bars(30, (i) => 100 + i), 29 * 300_000 + 1, 130, 129)).toBeNull();
  });
});
