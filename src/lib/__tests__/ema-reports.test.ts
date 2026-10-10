/**
 * EMA REPORTS (Stage 4). The seed-data test at the bottom is the spec's
 * "pipeline runs end to end and the report renders"; the rest pin the rules
 * that decide whether a gate may be touched at all.
 */
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import {
  DRAWDOWN_REVIEW_R,
  configDelta,
  multiChangeVersions,
  nextConfigVersion,
  pairedT,
  MIN_DISTINCT_DAYS,
  MIN_TRADES,
  buildEmaReport,
  clusteredT,
  componentQuintiles,
  exitVariantComparison,
  firstQualifiedPerHour,
  gateTable,
  holdoutSplit,
  holmAdjust,
  leaveOutCheck,
  pValueTwoSidedT,
  paperVsLive,
  parityReport,
  plateauCheck,
  promotionCheck,
  sampleStats,
  tuningWarnings,
  type EmaDecision,
  type EmaOutcome,
} from "../ema-reports";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const T0 = Date.UTC(2026, 8, 1); // 2026-09-01

/** Deterministic PRNG so every "random" cohort is reproducible. */
function mulberry(seed: number) {
  let a = seed;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function decision(over: Partial<EmaDecision> = {}): EmaDecision {
  return {
    tickTs: T0,
    book: "layer2",
    pair: "BTC",
    side: "LONG",
    score: 12,
    components: { emaMomentum: 5, book: 3 },
    blockers: [],
    firstBlocker: null,
    taken: true,
    regime: "trend-up",
    ...over,
  };
}

function outcome(over: Partial<EmaOutcome> = {}): EmaOutcome {
  return {
    tickTs: T0,
    book: "layer2",
    pair: "BTC",
    variant: "rlock@1.5/0.25/8",
    r: 1,
    taken: true,
    exitReason: "Trail Lock",
    mfeR: 1.4,
    maeR: 0.3,
    entryTime: T0,
    barsHeld: 60,
    ...over,
  };
}

describe("stats primitives", () => {
  it("holmAdjust is monotone and never below the raw p", () => {
    const raw = [0.001, 0.02, 0.04, 0.5];
    const adj = holmAdjust(raw);
    expect(adj[0]).toBeCloseTo(0.004, 6);
    expect(adj[1]).toBeCloseTo(0.06, 6);
    expect(adj[3]).toBeCloseTo(0.5, 6);
    adj.forEach((a, i) => expect(a).toBeGreaterThanOrEqual(raw[i]!));
  });

  it("pValueTwoSidedT matches the textbook values", () => {
    expect(pValueTwoSidedT(2.228, 10)).toBeCloseTo(0.05, 2); // t crit, df=10
    expect(pValueTwoSidedT(1.96, 10_000)).toBeCloseTo(0.05, 2);
    expect(pValueTwoSidedT(0, 20)).toBeCloseTo(1, 6);
    expect(pValueTwoSidedT(Number.NaN, 20)).toBe(1);
  });

  it("pairedT treats a zero-variance improvement as decisive, not as zero", () => {
    expect(pairedT([1, 1, 1, 1])).toBe(Infinity);
    expect(pairedT([0, 0, 0])).toBe(0);
    expect(pairedT([1])).toBe(0);
    expect(pairedT([1, -1, 2, -2])).toBe(0);
  });

  it("clusteredT pairs cohorts by UTC day, not by trade", () => {
    const a = [0, 1, 2].map((d) => ({ entryTime: T0 + d * DAY, r: 1 }));
    const b = [0, 1, 2].map((d) => ({ entryTime: T0 + d * DAY, r: 0 }));
    const same = clusteredT(a, a);
    expect(same.t).toBe(0);
    const diff = clusteredT(a, b);
    expect(Number.isFinite(diff.t)).toBe(true);
    expect(diff.blocks).toBe(3);
  });

  it("maeOfWinners reports MAE, not the winners' MFE", () => {
    // A winner that first ran 0.8R against the entry then closed at +2R.
    const rows = [
      { r: 2, entryTime: T0, mfeR: 2.4, maeR: 0.8 },
      { r: 3, entryTime: T0 + HOUR, mfeR: 3.9, maeR: 0.2 },
      { r: -1, entryTime: T0 + 2 * HOUR, mfeR: 0.3, maeR: 1.0 },
    ];
    const s = sampleStats(rows);
    expect(s.maeOfWinners).toBeCloseTo(0.5, 6); // mean of the two WINNERS' maeR
    expect(s.maeOfWinners).not.toBeCloseTo(3.15, 2); // the old mfeR behaviour
  });

  it("maeOfWinners is null when the rows carry no excursion", () => {
    expect(sampleStats([{ r: 2, entryTime: T0 }]).maeOfWinners).toBeNull();
  });

  it("sampleStats flags thin samples and measures drawdown/streak", () => {
    const rows = [-1, -1, -1, 2, -1, 3].map((r, i) => ({ r, entryTime: T0 + i * HOUR }));
    const s = sampleStats(rows);
    expect(s.n).toBe(6);
    expect(s.maxDrawdownR).toBeCloseTo(3, 6);
    expect(s.longestLosingStreak).toBe(3);
    expect(s.sampleStatus).toBe("insufficient");
    expect(s.profitFactor).toBeCloseTo(5 / 4, 6);
  });
});

describe("analysis units — first qualified candidate per pair per hour", () => {
  it("collapses overlapping 15m bars in the same hour", () => {
    const units = firstQualifiedPerHour(
      [
        decision({ tickTs: T0 }),
        decision({ tickTs: T0 + 15 * 60_000 }),
        decision({ tickTs: T0 + 45 * 60_000 }),
        decision({ tickTs: T0 + HOUR }),
      ],
      { layer2: 8 },
    );
    expect(units).toHaveLength(2); // one per hour window
    expect(units[0]!.tickTs).toBe(T0); // the FIRST in the hour, not the last
  });

  it("drops unqualified candidates: below minScore, blocked, or no direction", () => {
    const units = firstQualifiedPerHour(
      [
        decision({ score: 7 }), // below minScore
        decision({ blockers: ["spread"], firstBlocker: "spread" }),
        decision({ score: 20, pair: "ETH" }),
      ],
      { layer2: 8 },
    );
    expect(units.map((u) => u.pair)).toEqual(["ETH"]);
  });

  it("uses each book's OWN minScore", () => {
    const units = firstQualifiedPerHour([decision({ book: "live", score: 7 })], { layer2: 8, live: 5 });
    expect(units).toHaveLength(1);
  });
});

describe("gateTable — a gate is judged on the R it removed", () => {
  const rows = (n: number, r: () => number, blocker: string | null) =>
    Array.from({ length: n }, (_, i) => ({
      ...firstQualifiedPerHour([decision({ tickTs: T0 + i * DAY })], { layer2: 0 })[0]!,
      r: r(),
      entryTime: T0 + i * DAY,
      blockers: blocker ? [blocker] : [],
    }));

  it("says KEEP when the blocked cohort is worse than the kept cohort", () => {
    const rnd = mulberry(1);
    const rowsAll = [...rows(80, () => -0.5 - rnd(), "spread"), ...rows(80, () => 0.6 + rnd(), null)];
    const [gate] = gateTable(rowsAll);
    expect(gate!.gate).toBe("spread");
    expect(gate!.blockedCount).toBe(80);
    expect(gate!.distinctDays).toBe(80);
    expect(gate!.losersAvoidedR).toBeGreaterThan(0);
    expect(gate!.winnersBlockedR).toBe(0);
    expect(gate!.verdict).toBe("keep");
  });

  it("says CONSIDER-REMOVING when the blocked cohort would have WON meaningfully", () => {
    const rnd = mulberry(2);
    const rowsAll = [...rows(80, () => 0.8 + rnd() * 0.2, "btcRegime"), ...rows(80, () => -0.5 - rnd() * 0.2, null)];
    const [gate] = gateTable(rowsAll);
    expect(gate!.verdict).toBe("consider-removing");
    expect(gate!.netR).toBeGreaterThan(0);
    expect(gate!.pHolm).toBeLessThan(0.05);
    expect(gate!.reasons[0]).toContain("removed profit");
  });

  it("refuses any recommendation below the sample floors (rule 1)", () => {
    const rnd = mulberry(3);
    const rowsAll = [...rows(10, () => 3 + rnd(), "thin"), ...rows(80, () => -0.5, null)];
    const [gate] = gateTable(rowsAll);
    expect(gate!.verdict).toBe("insufficient-data");
    expect(gate!.reasons[0]).toContain(`${MIN_TRADES}`);
  });

  it("calls NO-EFFECT when Holm-adjusted p misses alpha even if the means look good", () => {
    const rnd = mulberry(4);
    const rowsAll = [...rows(60, () => 0.3 + rnd() * 3, "noisy"), ...rows(60, () => rnd() * 3, null)];
    const [gate] = gateTable(rowsAll);
    expect(["no-effect", "consider-removing"]).toContain(gate!.verdict);
    if (gate!.pHolm >= 0.05) expect(gate!.verdict).toBe("no-effect");
  });
});

describe("componentQuintiles", () => {
  it("calls a monotone component 'rises' and noise 'zigzag'", () => {
    const mk = (f: (v: number) => number, seed: number) => {
      const rnd = mulberry(seed);
      return Array.from({ length: 100 }, (_, i) => ({
        ...firstQualifiedPerHour([decision({ tickTs: T0 + i * HOUR })], { layer2: 0 })[0]!,
        r: f(i),
        components: { edge: i + rnd() * 0.001 },
        entryTime: T0 + i * HOUR,
      }));
    };
    const real = componentQuintiles(mk((i) => -2 + (i / 100) * 4, 5), ["edge"]);
    expect(real[0]!.shape).toBe("rises");
    expect(real[0]!.spreadR).toBeGreaterThan(3);
    const noise = componentQuintiles(mk((i) => (i % 2 ? 1 : -1), 6), ["edge"]);
    expect(noise[0]!.shape).toBe("zigzag");
  });

  it("refuses to read a component on a thin sample", () => {
    const rows = Array.from({ length: 10 }, (_, i) => ({
      ...firstQualifiedPerHour([decision({ tickTs: T0 + i * HOUR })], { layer2: 0 })[0]!,
      r: 1,
      components: { edge: i },
      entryTime: T0 + i * HOUR,
    }));
    expect(componentQuintiles(rows, ["edge"])[0]!.shape).toBe("insufficient");
  });
});

describe("exitVariantComparison — paired on identical entries", () => {
  it("prefers the variant that wins on the same decisions", () => {
    const outcomes: EmaOutcome[] = [];
    for (let i = 0; i < 60; i++) {
      const ts = T0 + i * DAY;
      outcomes.push(outcome({ tickTs: ts, entryTime: ts, variant: "rlock@1.5/0.25/8", r: 1.2 }));
      outcomes.push(outcome({ tickTs: ts, entryTime: ts, variant: "fixed2R", r: 0.4 }));
    }
    const [cmp] = exitVariantComparison(outcomes);
    expect(cmp!.a).toBe("fixed2R"); // variants are compared in sorted order
    expect(cmp!.b).toBe("rlock@1.5/0.25/8");
    expect(cmp!.n).toBe(60);
    expect(cmp!.verdict).toBe("prefer-b"); // the lock wins by 0.8R on the same entries
    expect(cmp!.meanDiffR).toBeCloseTo(-0.8, 6);
  });

  it("will not judge on a thin paired set", () => {
    const outcomes: EmaOutcome[] = [];
    for (let i = 0; i < 5; i++) {
      const ts = T0 + i * DAY;
      outcomes.push(outcome({ tickTs: ts, entryTime: ts, variant: "a", r: 2 }));
      outcomes.push(outcome({ tickTs: ts, entryTime: ts, variant: "b", r: -1 }));
    }
    expect(exitVariantComparison(outcomes)[0]!.verdict).toBe("insufficient-data");
  });
});

describe("leave-out, holdout, plateau, parity, paper-vs-live", () => {
  it("leave-out flips a concentrated result (rule 7)", () => {
    const rows = Array.from({ length: 40 }, (_, i) => ({
      ...firstQualifiedPerHour([decision({ tickTs: T0 + i * DAY })], { layer2: 0 })[0]!,
      r: i < 3 ? 30 : -0.6,
      entryTime: T0 + i * DAY,
      pair: i === 0 ? "HOT" : "BTC",
    }));
    const res = leaveOutCheck(rows);
    expect(res.survives).toBe(false);
    expect(res.reasons[0]).toContain("concentrated");
  });

  it("holdout refuses to judge with no forward data", () => {
    const rows = Array.from({ length: 30 }, (_, i) => ({
      ...firstQualifiedPerHour([decision({ tickTs: T0 + i * HOUR })], { layer2: 0 })[0]!,
      r: 1,
      entryTime: T0 + i * HOUR,
    }));
    const res = holdoutSplit(rows, T0 + 30 * HOUR);
    expect(res.passed).toBeNull();
    expect(res.reasons[0]).toContain("freeze date");
  });

  it("plateauCheck calls an off-middle best a spike (rule 6)", () => {
    expect(plateauCheck([
      { value: 1, expectancyR: 0.1 },
      { value: 2, expectancyR: 0.12 },
      { value: 3, expectancyR: 0.55 },
    ]).isSpike).toBe(true);
    expect(plateauCheck([
      { value: 1, expectancyR: 0.1 },
      { value: 2, expectancyR: 0.4 },
      { value: 3, expectancyR: 0.12 },
    ]).isSpike).toBe(false);
  });

  it("parityReport surfaces mismatches (rule 11)", () => {
    expect(parityReport([]).reason).toContain("no parity rows");
    expect(parityReport([{ mismatch: false, samplingErrorR: 0.1 }]).mismatches).toBe(0);
    expect(parityReport([{ mismatch: true, samplingErrorR: 0.4 }]).reason).toContain("FAILED");
  });

  it("paperVsLive separates matched disagreements from unmatched candidates", () => {
    const outcomes: EmaOutcome[] = [];
    for (let i = 0; i < 60; i++) {
      const ts = T0 + i * DAY;
      outcomes.push(outcome({ tickTs: ts, entryTime: ts, book: "layer2", r: 1, variant: "rlock@1.5/0.25/8" }));
      outcomes.push(outcome({ tickTs: ts, entryTime: ts, book: "live", r: -1.5, variant: "rlock@1.5/0.25/8" }));
    }
    outcomes.push(outcome({ tickTs: T0 + 100 * DAY, entryTime: T0 + 100 * DAY, book: "layer2", pair: "SOL" }));
    const res = paperVsLive(outcomes);
    expect(res.matched).toBe(60);
    expect(res.meanDiffR).toBeCloseTo(2.5, 6);
    expect(res.verdict).toBe("divergent");
    expect(res.paperOnly).toBe(1);
  });
});

describe("rules 4/5 — promotion needs both halves, the holdout and the SEP11 sign", () => {
  const PER_DAY = 4;
  /** 60 UTC days × 4 rows/day = 240 rows; the last 21 days are the holdout. */
  function mk(rOf: (dayIdx: number, pair: string) => number, pairOf: (i: number) => string = () => "AAA") {
    const out: Array<{ pair: string; r: number; entryTime: number }> = [];
    for (let d = 0; d < 60; d++) {
      for (let k = 0; k < PER_DAY; k++) {
        const pair = pairOf(d * PER_DAY + k);
        out.push({ pair, r: rOf(d, pair), entryTime: T0 + d * DAY + k * HOUR });
      }
    }
    return out as never;
  }

  it("promotes only when both halves, the holdout AND the universe agree", () => {
    const rows = mk(() => 1);
    const res = promotionCheck({ rows, universe: ["AAA"] });
    expect(res.bothHalvesPositive).toBe(true);
    expect(res.holdoutPass).toBe(true);
    expect(res.sameSign).toBe(true);
    expect(res.promotion).toBe(true);
  });

  it("blocks when only one half of the tuning window is positive", () => {
    // Days 0–19 lose, days 20–38 win; the pooled mean is positive.
    const res = promotionCheck({ rows: mk((d) => (d < 20 ? -1 : 1)), universe: ["AAA"] });
    expect(res.bothHalvesPositive).toBe(false);
    expect(res.promotion).toBe(false);
    expect(res.reasons.join(" ")).toContain("not > 0 on both halves");
  });

  it("blocks when the forward window disagrees", () => {
    const res = promotionCheck({ rows: mk((d) => (d >= 39 ? -1 : 1)), universe: ["AAA"] });
    expect(res.bothHalvesPositive).toBe(true);
    expect(res.holdoutPass).toBe(false);
    expect(res.promotion).toBe(false);
  });

  it("blocks when the SEP11 universe flips sign", () => {
    // Overall positive (+0.25), but the SEP11 subset is negative: the change
    // only looks good because of the pairs outside the reference universe.
    const res = promotionCheck({
      rows: mk((_d, pair) => (pair === "AAA" ? -1 : 4), (i) => (i % 4 === 0 ? "BBB" : "AAA")),
      universe: ["AAA"],
    });
    expect(res.halves[0].expectancyR).toBeGreaterThan(0); // the pooled result looks fine
    expect(res.sameSign).toBe(false);
    expect(res.promotion).toBe(false);
    expect(res.reasons.join(" ")).toContain("SEP11");
  });

  it("reports 'unchecked' rather than passing when no universe is supplied", () => {
    const res = promotionCheck({ rows: mk(() => 1) });
    expect(res.sameSign).toBeNull();
    expect(res.promotion).toBe(false);
  });
});

describe("seed data → the whole pipeline renders (spec: end-to-end)", () => {
  /** A fake 30-day window: 3 pairs, 2 books, one gate that blocks losers. */
  function seed() {
    const rnd = mulberry(42);
    const decisions: EmaDecision[] = [];
    const outcomes: EmaOutcome[] = [];
    const pairs = ["BTC", "ETH", "SOL"];
    for (let day = 0; day < 30; day++) {
      for (const pair of pairs) {
        for (let slot = 0; slot < 4; slot++) {
          const tickTs = T0 + day * DAY + slot * HOUR;
          const blocked = rnd() < 0.35;
          const score = 10 + rnd() * 6;
          decisions.push(
            decision({
              tickTs,
              pair,
              score,
              blockers: blocked ? ["spreadGuard"] : [],
              firstBlocker: blocked ? "spreadGuard" : null,
              components: { emaMomentum: score * 0.4, book: score * 0.2, flow: rnd() * 4 },
              regime: day % 2 === 0 ? "trend-up" : "chop",
              taken: !blocked,
            }),
          );
          // blocked candidates are losers, kept ones are mild winners
          const r = blocked ? -0.6 - rnd() : 0.25 + rnd() * 0.2;
          for (const book of ["layer2", "live"]) {
            for (const variant of ["rlock@1.5/0.25/8", "fixed2R"]) {
              outcomes.push(
                outcome({ tickTs, entryTime: tickTs + 60_000, pair, book, variant, r, taken: !blocked }),
              );
            }
          }
        }
      }
    }
    return { decisions, outcomes };
  }

  const { decisions, outcomes } = seed();
  const report = buildEmaReport({
    decisions,
    outcomes,
    parityRows: [{ mismatch: false, samplingErrorR: 0.08 }, { mismatch: false, samplingErrorR: 0.12 }],
    minScoreByBook: { layer2: 8, live: 8 },
    targetRByBook: { layer2: 2, live: 2 },
    components: ["emaMomentum", "book", "flow"],
    generatedAt: T0 + 30 * DAY,
    windowFrom: T0,
    windowTo: T0 + 30 * DAY,
  });

  it("renders every section", () => {
    expect(report.scope).toBe("ema");
    expect(report.dayKey).toBe("2026-10-01");
    expect(report.units.length).toBeGreaterThan(0);
    expect(report.gates.length).toBeGreaterThan(0);
    expect(report.components.every((c) => c.quintiles.length === 5)).toBe(true);
    expect(report.exitVariants.length).toBe(1);
    expect(report.books.length).toBe(4); // 2 books × 2 variants
    expect(report.paperVsLive.matched).toBeGreaterThan(0);
    expect(report.skips.length).toBeGreaterThan(0);
    expect(report.parity.mismatches).toBe(0);
    expect(report.leaveOut.base.n).toBeGreaterThan(0);
    expect(report.holdout.reasons.length).toBeGreaterThan(0);
    expect(report.warnings.length).toBeGreaterThan(0);
    expect(JSON.parse(JSON.stringify(report)).scope).toBe("ema");
  });

  it("the gate that blocked losers earns a KEEP verdict", () => {
    const gate = report.gates.find((g) => g.gate === "spreadGuard")!;
    expect(gate.losersAvoidedR).toBeGreaterThan(0);
    expect(gate.winnersBlockedR).toBe(0);
    expect(["keep", "insufficient-data"]).toContain(gate.verdict);
  });

  it("tuningWarnings enforces the floors and always states rule 13", () => {
    const w = tuningWarnings({
      books: report.books,
      gates: report.gates,
      variants: report.exitVariants,
      parity: report.parity,
      leaveOut: report.leaveOut,
      holdout: report.holdout,
      skip: report.skips,
      regimes: ["trend-up", "chop"],
    });
    expect(w.some((x) => x.includes("rule 13"))).toBe(true);
    expect(w.some((x) => x.includes(`rule 1`) || x.includes("INSUFFICIENT"))).toBe(true);
  });

  it("flags a drawdown at the review threshold (rule 12)", () => {
    const rows = Array.from({ length: 40 }, (_, i) => ({
      ...firstQualifiedPerHour([decision({ tickTs: T0 + i * HOUR })], { layer2: 0 })[0]!,
      r: i === 0 ? 1 : -0.5,
      entryTime: T0 + i * HOUR,
    }));
    const stats = sampleStats(rows);
    expect(stats.maxDrawdownR).toBeGreaterThan(DRAWDOWN_REVIEW_R / 2);
    const w = tuningWarnings({
      books: [{ book: "layer2", variant: "rlock", stats: { ...stats, maxDrawdownR: DRAWDOWN_REVIEW_R + 1 }, mfeVsTargetR: 0 }],
      gates: [],
      variants: [],
      parity: parityReport([]),
      leaveOut: leaveOutCheck(rows),
      holdout: holdoutSplit(rows),
      skip: [],
      regimes: ["trend-up", "chop"],
    });
    expect(w.some((x) => x.includes("rule 12"))).toBe(true);
  });

  it("reports the same floors the spec names", () => {
    expect(MIN_TRADES).toBe(50);
    expect(MIN_DISTINCT_DAYS).toBe(20);
  });
});

describe("config history — one change per version (rules 3 & 4's record)", () => {
  it("names only the keys that actually moved", () => {
    const prev = { minScore: 8, stopLossPct: 1.5, takeProfitPct: 3, updatedAt: 1, notes: "old" };
    const next = { minScore: 9, stopLossPct: 1.5, takeProfitPct: 3, updatedAt: 2, notes: "new" };
    expect(configDelta(prev, next)).toEqual(["minScore"]);
  });

  it("treats a first version as <initial> rather than a diff against nothing", () => {
    expect(configDelta(null, { minScore: 8 })).toEqual(["<initial>"]);
  });

  it("numbers versions densely and never reuses one", () => {
    expect(nextConfigVersion(null)).toBe(1);
    expect(nextConfigVersion(0)).toBe(1);
    expect(nextConfigVersion(1)).toBe(2);
    expect(nextConfigVersion(4)).toBe(5);
  });

  it("flags a version that changed more than one parameter", () => {
    const flagged = multiChangeVersions([
      { configVersion: 2, changedKeys: ["minScore"] },
      { configVersion: 3, changedKeys: ["minScore", "stopLossPct"] },
      { configVersion: 4, changedKeys: ["<initial>", "minScore"] },
    ]);
    expect(flagged).toEqual([{ version: 3, changed: ["minScore", "stopLossPct"] }]);
  });

  it("is wired into updateConfig and the schema", () => {
    const engine = fs.readFileSync(path.join(__dirname, "..", "..", "convex", "strategyEngine.ts"), "utf8");
    const schema = fs.readFileSync(path.join(__dirname, "..", "..", "convex", "schema.ts"), "utf8");
    const moduleSrc = fs.readFileSync(path.join(__dirname, "..", "..", "convex", "emaReports.ts"), "utf8");
    expect(engine).toContain("recordConfigChangeFor");
    expect(moduleSrc).toContain("nextConfigVersion(");
    expect(schema).toContain("emaConfigHistory: defineTable({");
    expect(schema).toContain("experiments: defineTable({");
    expect(schema).toContain("systemEvents: defineTable({");
  });
});

describe("third-pass audit fixes", () => {
  it("gateTable tests its day-clustered t with DAY degrees of freedom", () => {
    // 25 days x 8 trades per cohort = 200 blocked / 200 kept. The old code used
    // min(blocked.length, kept.length) - 1 = 199 df for a statistic built from
    // 25 daily differences; at t~2 that alone moves p from 0.057 to 0.047 and
    // flips a verdict across Holm's alpha.
    const base = (day: number, blocked: boolean, r: number) => ({
      dayKey: "2026-01-01",
      hourKey: 0,
      book: "layer2",
      pair: "BTC",
      tickTs: Date.UTC(2026, 0, 1) + day * 86_400_000,
      side: "LONG" as const,
      score: 10,
      components: {},
      blockers: blocked ? ["g"] : [],
      firstBlocker: blocked ? "g" : null,
      regime: null,
      taken: false,
      entryTime: Date.UTC(2026, 0, 1) + day * 86_400_000 + 1_000,
      r,
      exitReason: "Stop Loss",
    });
    const rows = [];
    for (let d = 0; d < 25; d++) {
      const blockedR = ((d * 7) % 11) - 2; // varies by day, so the dispersion is between days
      for (let i = 0; i < 8; i++) {
        rows.push(base(d, true, blockedR));
        rows.push(base(d, false, 0));
      }
    }
    const blocked = rows.filter((r) => r.blockers.length > 0);
    const kept = rows.filter((r) => r.blockers.length === 0);
    const { t, blocks } = clusteredT(blocked, kept);
    expect(blocks).toBe(25);

    const [g] = gateTable(rows);
    // The p-value must match the block df...
    expect(g.pHolm).toBeCloseTo(+pValueTwoSidedT(t, blocks - 1).toFixed(6), 6);
    // ...and must NOT match the trade-count df the bug used.
    expect(g.pHolm).not.toBeCloseTo(+pValueTwoSidedT(t, 199).toFixed(6), 6);
  });

  it("buildEmaReport wires rule 3 from configChangeRows", () => {
    const r = buildEmaReport({
      decisions: [],
      outcomes: [],
      parityRows: [],
      minScoreByBook: {},
      targetRByBook: {},
      components: [],
      generatedAt: Date.UTC(2026, 9, 10),
      windowFrom: Date.UTC(2026, 8, 1),
      windowTo: Date.UTC(2026, 9, 10),
      configChangeRows: [{ configVersion: 3, changedKeys: ["minScore", "minGap"] }],
    });
    expect(r.warnings.join("\n")).toContain("rule 3: configVersion 3 changed 2 parameters");
  });

  it("buildEmaReport wires rule 9 from the frozen thresholds", () => {
    // No forward data past the freeze date: the warning must fire rather than
    // the rule sitting dead (which is what happened — FROZEN_THRESHOLDS was
    // referenced only by tests).
    const r = buildEmaReport({
      decisions: [],
      outcomes: [],
      parityRows: [],
      minScoreByBook: {},
      targetRByBook: {},
      components: [],
      generatedAt: Date.UTC(2026, 9, 10),
      windowFrom: Date.UTC(2026, 8, 1),
      windowTo: Date.UTC(2026, 9, 10),
    });
    const w = r.warnings.join("\n");
    expect(w).toContain("rule 9: frozen threshold aplusScore");
    expect(w).toContain("rule 9: frozen threshold chaseStreak");
  });
});
