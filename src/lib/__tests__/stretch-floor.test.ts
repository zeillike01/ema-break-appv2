/**
 * STRETCH FLOOR — the lower bound on price-vs-fast-EMA distance that the score
 * has never had. See src/lib/stretch-floor.ts for the measurement, and the
 * "STRETCH FLOOR" note on StrategyConfig for why this is a gate and not a
 * score weight.
 *
 * TWO LAYERS OF COVERAGE:
 *   1. `stretchFloorVerdict` — the pure verdict (off state, both sides, the
 *      per-side override, the fail-open contract, module purity).
 *   2. `computeLayer2Signal` — the WIRING: the veto now runs inside the shared
 *      scoring function, so both engines (paper strategyTick, live entry) get
 *      it from their own config row. SHIPS DISABLED, and now PARKED: the
 *      6-month A/B (`bun run backtest:stretchfloor`, 2026-09-23) FAILED the
 *      promotion bar for the floor-0% rule (Δnet/t −0.025, paired-day t 0.48,
 *      negative in both halves; no arm clears). The wiring tests below assert
 *      the MECHANISM, not an edge, and the last test pins the shipped-off
 *      default — see STRETCH_FLOOR_JOURNAL.md §7.
 */
import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { stretchFloorVerdict, type StretchFloorConfig } from "../stretch-floor";
import { DEFAULT_CONFIG, computeLayer2Signal, resolveConfig } from "../layer2-signal";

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

// ── ENGINE WIRING ───────────────────────────────────────────────────────────
//
// Real shapes, hand-checked against the engine's own EMA/RSI math:
//   uptrend 100.0→119.5 then a 1.5 dip  → close 118.00, EMA5 118.33, EMA20 115.15.
//     Emas stay bullish (LONG candidate), RSI(7) 66.7 (no wick veto), and the
//     close now sits 0.28% UNDER the fast EMA — the cohort the floor catches.
//   the mirror (120.0→100.5 then a +1.5 bounce) → close 102.00, EMA5 101.67,
//     EMA20 104.85: bearish alignment, price 0.33% ABOVE the fast EMA.

const rise = (n = 40) => Array.from({ length: n }, (_, i) => 100 + i * 0.5);
const fall = (n = 40) => Array.from({ length: n }, (_, i) => 120 - i * 0.5);
const UPTREND_PULLBACK = [...rise(), 118.0];
const DOWNTREND_BOUNCE = [...fall(), 102.0];

/** Layer-1 side inputs that clear minScore/minGap on the side under test. */
const longInputs = [1, 1] as const; // imbalance, flowBias
const shortInputs = [-1, -1] as const;

function signal(closes: number[], over: Partial<typeof DEFAULT_CONFIG> = {}) {
  const cfgIn = { ...DEFAULT_CONFIG, ...over };
  const [imbalance, flowBias] = closes[0] > closes[closes.length - 1] ? shortInputs : longInputs;
  return computeLayer2Signal(closes, imbalance, flowBias, 0, 0.5, 0.5, 0.01, 1_000_000, cfgIn);
}

describe("computeLayer2Signal — stretch floor wiring", () => {
  it("ships OFF, so the under-EMA long is still taken by default", () => {
    const r = signal(UPTREND_PULLBACK);
    expect(r.side).toBe("LONG");
    expect(r.stretchFloorBlocked).toBe(false);
  });

  it("a 0% floor vetoes exactly that entry, and says why", () => {
    const r = signal(UPTREND_PULLBACK, { stretchFloorEnabled: true, stretchFloorPct: 0 });
    expect(r.side).toBeNull();
    expect(r.stretchFloorBlocked).toBe(true);
    expect(r.stretchBlocked).toBe(false); // the CEILING did not fire
    expect(r.reasons.join(" | ")).toContain("under the stretch floor");
    expect(r.reasons.some((x) => x.includes("LONG entry blocked"))).toBe(true);
  });

  it("a -0.75% floor keeps it — the measured 'same money, fewer trades' variant", () => {
    const r = signal(UPTREND_PULLBACK, { stretchFloorEnabled: true, stretchFloorPct: -0.75 });
    expect(r.side).toBe("LONG");
    expect(r.stretchFloorBlocked).toBe(false);
  });

  it("mirrors on the SHORT side (price above the fast EMA is the bad shape)", () => {
    const base = signal(DOWNTREND_BOUNCE);
    expect(base.side).toBe("SHORT");

    const floor = signal(DOWNTREND_BOUNCE, { stretchFloorEnabled: true, stretchFloorPct: 0 });
    expect(floor.side).toBeNull();
    expect(floor.stretchFloorBlocked).toBe(true);
    expect(floor.reasons.some((x) => x.includes("SHORT entry blocked"))).toBe(true);

    // The per-side override is what the SHORT leg actually reads.
    const overridden = signal(DOWNTREND_BOUNCE, {
      stretchFloorEnabled: true,
      stretchFloorPct: 0,
      stretchFloorPctShort: -0.5,
    });
    expect(overridden.side).toBe("SHORT");
  });

  it("is inert while disabled, whatever the floor says", () => {
    const r = signal(UPTREND_PULLBACK, { stretchFloorEnabled: false, stretchFloorPct: 9 });
    expect(r.side).toBe("LONG");
    expect(r.stretchFloorBlocked).toBe(false);
  });
});

describe("stretch floor config plumbing", () => {
  it("stages a 0% floor but keeps the gate OFF in the shared defaults", () => {
    expect(DEFAULT_CONFIG.stretchFloorEnabled).toBe(false);
    expect(DEFAULT_CONFIG.stretchFloorPct).toBe(0);
    expect(DEFAULT_CONFIG.stretchFloorPctShort).toBeNull();
  });

  it("preserves a stored 0 floor and a stored null override through resolveConfig", () => {
    // `??` must not treat the real 0 floor as "unset" — the same trap the
    // trailLockStartR note describes.
    const stored = resolveConfig({ stretchFloorEnabled: true, stretchFloorPct: 0 });
    expect(stored.stretchFloorEnabled).toBe(true);
    expect(stored.stretchFloorPct).toBe(0);
    expect(stored.stretchFloorPctShort).toBeNull();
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

  it("is actually wired into the scoring path, not just re-exported", () => {
    // The unarmed-module trap: a spec that passes while nothing calls it. The
    // floor must run inside computeLayer2Signal (the one function both engines
    // share), and it must be reachable from the config row.
    const engine = fs.readFileSync(path.join(__dirname, "..", "layer2-signal.ts"), "utf8");
    expect(engine).toContain('const floor = stretchFloorVerdict(longStretchPct, "LONG", cfg);');
    expect(engine).toContain('const floor = stretchFloorVerdict(shortStretchPct, "SHORT", cfg);');
    expect(engine).toContain("stretchFloorBlocked,");
  });
});
