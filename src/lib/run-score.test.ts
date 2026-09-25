/**
 * ARM SCORE — unit tests (src/lib/run-score.ts) and the harness contract it
 * depends on.
 *
 * Three things are load-bearing here and each has burned this project before:
 *
 *   1. `simulateExitDetailed` is a DELIBERATE COPY of `simulateExit` in
 *      lab-replay.ts, adding the realised peak. If the two ever drift, every
 *      existing lab and the arm-score lab disagree silently, so the copy is
 *      pinned as byte-equal in r/reason over random walks, both sides, several
 *      lock settings.
 *   2. Every directional feature is expressed IN TRADE FRAME. If a SHORT were
 *      ranked with a long's optics, the fit would average opposite effects into
 *      noise and the score would look worthless for a reason that isn't real.
 *   3. The fit's guards: coarse bins, a minimum bin count, and lifts measured
 *      against the population base rate. Those are the only things standing
 *      between a fitted scoreboard and pure overfitting, so they are asserted
 *      directly rather than trusted.
 */

import { describe, expect, it } from "vitest";

import { simulateExit, simulateExitDetailed, type Exit } from "./lab-replay";
import {
  binOf,
  explainRun,
  extractRunFeatures,
  fitRunScore,
  quantileEdges,
  RUN_FEATURE_KEYS,
  scoreRun,
  type RunFeatureInput,
  type RunFitRow,
  type RunFeatures,
  type RunScoreModel,
} from "./run-score";

// ── synthetic klines ─────────────────────────────────────────────────────────

type Bar = { open: number; high: number; low: number; close: number };

function mkForward(bars: Bar[]) {
  return bars.map((b, i) => ({
    openTime: i * 900_000,
    closeTime: (i + 1) * 900_000,
    open: b.open,
    high: b.high,
    low: b.low,
    close: b.close,
    volume: 1,
  })) as unknown as Parameters<typeof simulateExit>[0]["fwd"];
}

/** Deterministic 32-bit LCG — no Math.random, so a failure is reproducible. */
function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/** Random walk of 15m bars around `entry`, ±`range` per bar. */
function walk(seed: number, entry: number, n: number, range: number): Bar[] {
  const rnd = lcg(seed);
  let p = entry;
  const out: Bar[] = [];
  for (let i = 0; i < n; i++) {
    const o = p;
    const c = p + (rnd() * 2 - 1) * range;
    out.push({
      open: o,
      close: c,
      high: Math.max(o, c) + rnd() * range * 0.5,
      low: Math.min(o, c) - rnd() * range * 0.5,
    });
    p = c;
  }
  return out;
}

// ── 1. the harness copy must equal the original ──────────────────────────────

describe("simulateExitDetailed ≡ simulateExit", () => {
  const lockSets = [
    { lockStartR: 1.5, lockStepR: 0.25, lockMaxR: 6 },
    { lockStartR: 1, lockStepR: 0.5, lockMaxR: 3 },
    { lockStartR: 4, lockStepR: 1, lockMaxR: 8 },
  ];
  const sides: ("LONG" | "SHORT")[] = ["LONG", "SHORT"];

  it("agrees on r and reason across random walks, both sides, several locks", () => {
    let checked = 0;
    for (const side of sides) {
      for (let seed = 1; seed <= 12; seed++) {
        const entry = 100;
        const riskDist = 1.5; // shipped 1.5% of 100
        const fwd = mkForward(walk(seed * 7919, entry, 90, 2.4));
        const sl = side === "LONG" ? entry - riskDist : entry + riskDist;
        for (const lock of lockSets) {
          const args = { side, entry, sl, riskDist, fwd, ...lock };
          const a: Exit = simulateExit(args);
          const b = simulateExitDetailed(args);
          expect(b.r).toBe(a.r);
          expect(b.reason).toBe(a.reason);
          expect(b.barsHeld).toBeGreaterThan(0);
          expect(b.peakR).toBeGreaterThanOrEqual(0);
          checked++;
        }
      }
    }
    expect(checked).toBe(72);
  });

  it("reports the peak only up to the bar the trade survived", () => {
    // +1.6R on bar 1, then straight to the stop: armed, and the stop still wins.
    const entry = 100;
    const riskDist = 2; // 1R = 2 price
    const fwd = mkForward([
      { open: 100, high: 103.2, low: 100, close: 103 }, // +1.6R intrabar
      { open: 103, high: 103, low: 97.9, close: 98 }, // trades through the stop at 98
    ]);
    const long = simulateExitDetailed({
      side: "LONG",
      entry,
      sl: 98,
      riskDist,
      fwd,
      lockStartR: 1.5,
      lockStepR: 0.25,
      lockMaxR: 6,
    });
    expect(long.reason).toBe("Stop Loss");
    expect(long.peakR).toBeGreaterThanOrEqual(1.5);
    expect(long.r).toBe(-1);
  });

  it("never reports a peak for a trade that dies immediately", () => {
    const fwd = mkForward([{ open: 100, high: 100, low: 97, close: 97 }]);
    const long = simulateExitDetailed({
      side: "LONG",
      entry: 100,
      sl: 98,
      riskDist: 2,
      fwd,
      lockStartR: 1.5,
      lockStepR: 0.25,
      lockMaxR: 6,
    });
    expect(long.reason).toBe("Stop Loss");
    expect(long.peakR).toBe(0);
  });
});

// ── 2. features are in trade frame ───────────────────────────────────────────

function featInput(over: Partial<RunFeatureInput> = {}): RunFeatureInput {
  const closeWindow = Array.from({ length: 21 }, (_, i) => 100 + i); // 100..120
  const volWindow = Array.from({ length: 21 }, (_, i) => (i === 20 ? 25 : 10));
  return {
    side: "LONG",
    closeWindow,
    volWindow,
    emaFast: 110,
    emaSlow: 105,
    lastClose: 120,
    atrPct: 2,
    run: 3,
    rsi7: 65,
    imb: 0.4,
    flow: 0.2,
    spreadPct: 0.03,
    riskDist: 1.8,
    ...over,
  };
}

describe("extractRunFeatures", () => {
  it("computes the LONG sheet exactly as specified", () => {
    const f = extractRunFeatures(featInput())!;
    expect(f).not.toBeNull();
    expect(f.extFastPct).toBeCloseTo(((120 - 110) / 110) * 100, 10);
    expect(f.extAtr).toBeCloseTo((((120 - 105) / 105) * 100) / 2, 10);
    expect(f.run).toBe(3);
    expect(f.rsi7).toBe(65);
    expect(f.atrPct).toBe(2);
    expect(f.volMult).toBeCloseTo(25 / 10, 10); // baseline excludes the signal bar
    expect(f.rangePos).toBeCloseTo(1, 10); // close at the top of the window
    expect(f.headroomR).toBeCloseTo(0, 10); // no room left above
    expect(f.imb).toBeCloseTo(0.4, 10);
    expect(f.flow).toBeCloseTo(0.2, 10);
    expect(f.spreadPct).toBeCloseTo(0.03, 10);
    expect(f.compression).toBeGreaterThan(0);
  });

  it("mirrors every directional feature for a SHORT", () => {
    // The same setup seen from the short side: price 10 below the fast EMA,
    // 15 below the slow one, at the *low* end of the window, RSI cool.
    const shortSide = featInput({
      side: "SHORT",
      closeWindow: Array.from({ length: 21 }, (_, i) => 100 - i), // 100..80
      emaFast: 100,
      emaSlow: 105,
      lastClose: 90,
      run: -3,
      rsi7: 35,
    });
    const f = extractRunFeatures(shortSide)!;
    expect(f.extFastPct).toBeCloseTo(10, 10);
    expect(f.extAtr).toBeCloseTo((((105 - 90) / 105) * 100) / 2, 10);
    expect(f.run).toBe(3); // adverse streak became favourable
    expect(f.rsi7).toBe(65); // 100 − 35
    expect(f.rangePos).toBeCloseTo((100 - 90) / 20, 10); // 0.5 = mid-window
    expect(f.headroomR).toBeCloseTo((90 - 80) / 1.8, 10); // room down to the low
    expect(f.imb).toBeCloseTo(-0.4, 10);
    expect(f.flow).toBeCloseTo(-0.2, 10);
    expect(f.spreadPct).toBeCloseTo(0.03, 10); // side-neutral features untouched
    expect(f.volMult).toBeCloseTo(2.5, 10);
  });

  it("returns null instead of a fabricated reading", () => {
    expect(extractRunFeatures(featInput({ closeWindow: [1, 2, 3] }))).toBeNull();
    expect(extractRunFeatures(featInput({ riskDist: 0 }))).toBeNull();
    expect(extractRunFeatures(featInput({ atrPct: 0 }))).toBeNull();
    expect(extractRunFeatures(featInput({ lastClose: 0 }))).toBeNull();
    expect(extractRunFeatures(featInput({ rsi7: NaN }))).toBeNull();
    expect(extractRunFeatures(featInput({ flow: 0 / 0 }))).toBeNull();
  });

  it("scales the baseline out of the signal bar", () => {
    const base = extractRunFeatures(featInput())!;
    const doubled = extractRunFeatures(
      featInput({ volWindow: Array.from({ length: 21 }, (_, i) => (i === 20 ? 50 : 10)) }),
    )!;
    expect(doubled.volMult).toBeCloseTo(base.volMult * 2, 10);
  });
});

// ── 3. binning ───────────────────────────────────────────────────────────────

describe("quantileEdges / binOf", () => {
  it("returns ascending unique edges and collapses ties", () => {
    const edges = quantileEdges([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 5);
    expect(edges.length).toBe(4);
    for (let i = 1; i < edges.length; i++) expect(edges[i]!).toBeGreaterThan(edges[i - 1]!);
    // A constant column keeps ONE edge (the constant itself), so every row lands
    // in bin 1 and bin 0 stays empty — the empty bin is zeroed by minBinN, so a
    // feature nobody varies contributes nothing at all.
    expect(quantileEdges([2, 2, 2, 2], 5)).toEqual([2]);
    expect(quantileEdges([], 5)).toEqual([]);
    expect(quantileEdges([1, 2, 3], 1)).toEqual([]);
  });

  it("places values in the half-open bins the fit assumes", () => {
    const edges = [-1, 0, 1];
    expect(binOf(-5, edges)).toBe(0);
    expect(binOf(-1, edges)).toBe(1); // edges are inclusive lower bounds
    expect(binOf(0, edges)).toBe(2);
    expect(binOf(1, edges)).toBe(3);
    expect(binOf(99, edges)).toBe(edges.length);
    expect(binOf(0, [])).toBe(0);
  });
});

// ── 4. the fit ───────────────────────────────────────────────────────────────

function row(over: Partial<RunFeatures>, armed: number): RunFitRow {
  return {
    features: {
      extFastPct: 0,
      extAtr: 0,
      run: 0,
      rsi7: 50,
      atrPct: 1,
      volMult: 1,
      rangePos: 0.5,
      headroomR: 2,
      compression: 1,
      imb: 0,
      flow: 0,
      spreadPct: 0.05,
      ...over,
    },
    armed,
  };
}

describe("fitRunScore", () => {
  const rows: RunFitRow[] = [
    ...Array.from({ length: 150 }, () => row({ run: -2 }, 0)),
    ...Array.from({ length: 50 }, () => row({ run: 2 }, 1)),
  ];

  it("has one term per feature key, in the declared order", () => {
    const m = fitRunScore(rows, { run: [0] }, 40);
    expect(m.terms.map((t) => t.key)).toEqual(RUN_FEATURE_KEYS);
    expect(m.fittedOn).toBe(200);
  });

  it("measures lifts against the population base rate", () => {
    const m = fitRunScore(rows, { run: [0] }, 40);
    expect(m.baseArmedPct).toBeCloseTo(25, 10);
    const run = m.terms.find((t) => t.key === "run")!;
    expect(run.edges).toEqual([0]);
    expect(run.counts).toEqual([150, 50]);
    expect(run.lifts[0]).toBeCloseTo(-25, 10); // never armed below the edge
    expect(run.lifts[1]).toBeCloseTo(75, 10); // always armed above it
  });

  it("zeroes a bin thinner than minBinN (the overfit guard)", () => {
    const thin: RunFitRow[] = [
      ...Array.from({ length: 200 }, () => row({ run: -2 }, 0)),
      ...Array.from({ length: 10 }, () => row({ run: 2 }, 1)), // 10 < minBinN
    ];
    const m = fitRunScore(thin, { run: [0] }, 40);
    const run = m.terms.find((t) => t.key === "run")!;
    expect(run.lifts[1]).toBe(0);
    // …and that bin really would have looked like the full edge.
    expect(100 - m.baseArmedPct).toBeCloseTo(95.238, 2);
  });

  it("keeps each term's counts summing to n and lifts inside [−base, 100−base]", () => {
    const m = fitRunScore(rows, {}, 40);
    for (const t of m.terms) {
      expect(t.counts.reduce((a, b) => a + b, 0)).toBe(rows.length);
      expect(t.lifts.length).toBe(t.edges.length + 1);
      for (const l of t.lifts) {
        expect(l).toBeGreaterThanOrEqual(-m.baseArmedPct);
        expect(l).toBeLessThanOrEqual(100 - m.baseArmedPct);
      }
    }
  });

  it("is deterministic and quantile-binned when no bins are given", () => {
    const a = fitRunScore(rows, {}, 40);
    const b = fitRunScore(rows, {}, 40);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    const ext = a.terms.find((t) => t.key === "extFastPct")!;
    expect(ext.edges).toEqual([0]); // constant 0 → one edge, empty lower bin
    expect(ext.counts).toEqual([0, rows.length]);
    for (const l of ext.lifts) expect(l).toBe(0);
  });

  it("never reads a row's outcome when it is absent", () => {
    const m = fitRunScore([], {}, 40);
    expect(m.baseArmedPct).toBe(0);
    expect(m.fittedOn).toBe(0);
    for (const t of m.terms) for (const l of t.lifts) expect(l).toBe(0);
  });
});

describe("scoreRun / explainRun", () => {
  const model: RunScoreModel = (() => {
    const rows: RunFitRow[] = [
      ...Array.from({ length: 100 }, () => row({ run: -2 }, 0)),
      ...Array.from({ length: 100 }, () => row({ run: 2 }, 1)),
    ];
    return fitRunScore(rows, { run: [0] }, 40);
  })();

  it("is base + Σ lift(bin), exactly", () => {
    const f: RunFeatures = row({ run: 2, rsi7: 50 }, 1).features;
    let manual = model.baseArmedPct;
    for (const t of model.terms) manual += t.lifts[binOf(f[t.key], t.edges)]!;
    expect(scoreRun(model, f)).toBeCloseTo(manual, 10);
    expect(scoreRun(model, f)).toBeCloseTo(model.baseArmedPct + 50, 10);
    const losing = row({ run: -2 }, 0).features;
    expect(scoreRun(model, losing)).toBeCloseTo(model.baseArmedPct - 50, 10);
  });

  it("ranks the terms that actually moved the score, biggest first", () => {
    const f = row({ run: 2 }, 1).features;
    const terms = explainRun(model, f, 3);
    expect(terms.length).toBeGreaterThan(0);
    for (const t of terms) expect(Math.abs(t.lift)).toBeGreaterThanOrEqual(0.5);
    for (let i = 1; i < terms.length; i++) {
      expect(Math.abs(terms[i - 1]!.lift)).toBeGreaterThanOrEqual(Math.abs(terms[i]!.lift));
    }
    expect(terms.length).toBeLessThanOrEqual(3);
  });

  it("is monotone in every term's lift", () => {
    const up: RunScoreModel = { ...model, baseArmedPct: 10, terms: [{ key: "run", edges: [0], lifts: [0, 5], counts: [1, 1] }] };
    const f = row({ run: 2 }, 1).features;
    expect(scoreRun(up, f)).toBeCloseTo(15, 10);
    expect(scoreRun(up, row({ run: -2 }, 0).features)).toBeCloseTo(10, 10);
  });
});
