/**
 * STRETCH FLOOR — the lower bound on price-vs-fast-EMA distance that the score
 * has never had. See src/lib/stretch-floor.ts for the measurement and why this
 * is a gate rather than a score weight.
 *
 * NOTE ON ARMING: the module is UNARMED — nothing in the engine calls it yet
 * (same status `src/lib/displacement.ts` shipped with). Wiring it is a two-line
 * change inside `computeLayer2Signal`, beside the existing ceiling veto.
 */
import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { stretchFloorVerdict, type StretchFloorConfig } from "../stretch-floor";

const cfg = (over: Partial<StretchFloorConfig> = {}): StretchFloorConfig => ({
  stretchFloorEnabled: false,
  stretchFloorPct: 0,
  stretchFloorPctShort: null,
  ...over,
});

describe("stretchFloorVerdict — off state", () => {
  it("never blocks while disabled, and reports no floor", () => {
    for (const s of [-9, -0.5, 0, 0.5, 9]) {
      const v = stretchFloorVerdict(s, "LONG", cfg());
      expect(v.blocked).toBe(false);
      expect(v.floor).toBeNull();
      expect(v.reason).toBeNull();
    }
  });
});

describe("stretchFloorVerdict — LONG", () => {
  const on = cfg({ stretchFloorEnabled: true, stretchFloorPct: 0 });

  it("blocks only what sits BELOW the floor", () => {
    expect(stretchFloorVerdict(-0.01, "LONG", on).blocked).toBe(true);
    expect(stretchFloorVerdict(-2.4, "LONG", on).blocked).toBe(true);
    expect(stretchFloorVerdict(0, "LONG", on).blocked).toBe(false); // at the floor = allowed
    expect(stretchFloorVerdict(0.4, "LONG", on).blocked).toBe(false);
  });

  it("treats 0 as a real setting, not as 'off'", () => {
    // This is the exact cohort the measurement flagged: entered with price
    // below the fast EMA. A sentinel-style 0 would silently disable it, which
    // is why the switch is a separate boolean.
    expect(stretchFloorVerdict(-0.001, "LONG", on).blocked).toBe(true);
  });

  it("honours a negative floor (allow small pullbacks under the EMA)", () => {
    const loose = cfg({ stretchFloorEnabled: true, stretchFloorPct: -0.75 });
    expect(stretchFloorVerdict(-0.74, "LONG", loose).blocked).toBe(false);
    expect(stretchFloorVerdict(-0.76, "LONG", loose).blocked).toBe(true);
  });

  it("names the distance and the floor in the reason", () => {
    const v = stretchFloorVerdict(-1.234, "LONG", on);
    expect(v.reason).toContain("1.23%");
    expect(v.reason).toContain("below");
    expect(v.reason).toContain("min 0%");
  });
});

describe("stretchFloorVerdict — SHORT mirror", () => {
  it("uses the side-signed convention (positive = price below the fast EMA)", () => {
    const on = cfg({ stretchFloorEnabled: true, stretchFloorPct: 0 });
    // A short taken while price sits ABOVE the fast EMA is the bad cohort.
    expect(stretchFloorVerdict(-0.3, "SHORT", on).blocked).toBe(true);
    expect(stretchFloorVerdict(0.0, "SHORT", on).blocked).toBe(false);
    expect(stretchFloorVerdict(0.8, "SHORT", on).blocked).toBe(false);
  });

  it("takes a per-side override, and falls back to the shared floor when null", () => {
    const shared = cfg({ stretchFloorEnabled: true, stretchFloorPct: -0.5 });
    expect(stretchFloorVerdict(-0.4, "LONG", shared).blocked).toBe(false);
    expect(stretchFloorVerdict(-0.4, "SHORT", shared).blocked).toBe(false); // falls back to -0.5

    const override = cfg({
      stretchFloorEnabled: true,
      stretchFloorPct: -0.5,
      stretchFloorPctShort: 0.25,
    });
    expect(stretchFloorVerdict(-0.4, "LONG", override).blocked).toBe(false); // long floor still -0.5
    expect(stretchFloorVerdict(-0.4, "SHORT", override).blocked).toBe(true); // short needs >= 0.25
  });
});

describe("stretchFloorVerdict — fail-open conventions", () => {
  it("does not block on a missing reading", () => {
    const on = cfg({ stretchFloorEnabled: true, stretchFloorPct: 0.5 });
    expect(stretchFloorVerdict(NaN, "LONG", on).blocked).toBe(false);
    expect(stretchFloorVerdict(Infinity, "LONG", on).blocked).toBe(false);
  });

  it("does not block on a malformed floor", () => {
    expect(
      stretchFloorVerdict(-3, "LONG", cfg({ stretchFloorEnabled: true, stretchFloorPct: NaN })).blocked,
    ).toBe(false);
  });
});

describe("module shape", () => {
  it("is pure — no imports, so both engines can use it", () => {
    const src = fs.readFileSync(path.join(__dirname, "..", "stretch-floor.ts"), "utf8");
    expect(src).not.toMatch(/^\s*import\s/m);
    expect(src).not.toMatch(/require\(/);
  });

  it("mirrors a ceiling that really exists in the scoring engine", () => {
    // If the ceiling is ever removed, this floor stops being its mirror and the
    // rationale in the doc comment needs revisiting.
    const engine = fs.readFileSync(path.join(__dirname, "..", "layer2-signal.ts"), "utf8");
    expect(engine).toContain("maxEmaStretchPct");
  });
});
