import { describe, expect, it } from "vitest";
import {
  buildVersionReport,
  computeMetrics,
  configHash,
  countMissingBars,
  evaluateChange,
  excursionAfter,
  extractSignalFeatures,
  mapExitReason,
  splitHoldout,
  WOLFE_CONFIG,
  type TradeLike,
} from "../wolfe-analytics";
import { buildSeedRows } from "../wolfe-seed";
import type { Bars } from "../luxphase2/indicators";
import type { Cache } from "../luxphase2/engine";

const HOUR = 3_600_000;

function trade(r: number, entryTs: number, regime = "up", extra: Partial<TradeLike> = {}): TradeLike {
  return {
    entryTs,
    realizedR: r,
    exitReason: r > 0 ? "target" : "stop",
    barsHeld: 5,
    etaBars: 10,
    mfeR: Math.max(r, 0),
    maeR: Math.max(-r, 0),
    pctToEpa: 50,
    dims: { symmetry: "0.8-1.25", overshoot: "0-0.5", trend: "with", confirmation: "none", atrRegime: "mid", session: "us", regime },
    ...extra,
  };
}

describe("configHash", () => {
  it("is deterministic and changes when any parameter changes", () => {
    const a = configHash({ ...WOLFE_CONFIG });
    expect(configHash({ ...WOLFE_CONFIG })).toBe(a);
    expect(configHash({ ...WOLFE_CONFIG, riskPerTrade: 0.02 })).not.toBe(a);
    expect(a).toMatch(/^[0-9a-f]{8}$/);
  });
});

describe("computeMetrics", () => {
  it("computes expectancy, profit factor, drawdown and losing streak", () => {
    // R sequence: +2, -1, -1, -1, +2  (entry order)
    const ts = [1, 2, 3, 4, 5];
    const rs = [2, -1, -1, -1, 2];
    const m = computeMetrics(rs.map((r, k) => trade(r, ts[k])));
    expect(m.n).toBe(5);
    expect(m.expectancyR).toBeCloseTo(0.2);
    expect(m.winRate).toBeCloseTo(0.4);
    expect(m.profitFactor).toBeCloseTo(4 / 3);
    expect(m.maxDrawdownR).toBeCloseTo(3); // peak +2 → trough -1
    expect(m.longestLosingStreak).toBe(3);
    expect(m.sampleStatus).toBe("insufficient");
  });

  it("flags sample size bands: <30 insufficient, 30-49 thin, 50+ ok", () => {
    const mk = (n: number) => computeMetrics(Array.from({ length: n }, (_, k) => trade(1, k)));
    expect(mk(29).sampleStatus).toBe("insufficient");
    expect(mk(30).sampleStatus).toBe("thin");
    expect(mk(50).sampleStatus).toBe("ok");
  });

  it("returns null ratios on an empty set", () => {
    const m = computeMetrics([]);
    expect(m.n).toBe(0);
    expect(m.expectancyR).toBeUndefined();
  });
});

describe("splitHoldout", () => {
  it("holds out the most recent 20% and tunes only on the first 80%", () => {
    const trades = Array.from({ length: 100 }, (_, k) => trade(1, k));
    const { tuning, holdout, olderHalf, newerHalf } = splitHoldout(trades);
    expect(tuning.length).toBe(80);
    expect(holdout.length).toBe(20);
    expect(Math.max(...tuning.map((t) => t.entryTs))).toBeLessThan(Math.min(...holdout.map((t) => t.entryTs)));
    expect(olderHalf.length + newerHalf.length).toBe(80);
  });
});

describe("evaluateChange (tuning gates)", () => {
  it("refuses a recommendation below 30 candidate trades", () => {
    const base = Array.from({ length: 40 }, (_, k) => trade(k % 2 ? 1 : -1, k));
    const cand = Array.from({ length: 10 }, (_, k) => trade(1, 100 + k));
    const res = evaluateChange({ baseline: base, candidate: cand, regimeOf: (t) => t.dims.regime ?? "x" });
    expect(res.recommend).toBe(false);
    expect(res.reasons.join(" ")).toMatch(/need 30\+/);
  });

  it("refuses when only one regime is present, even if expectancy improves", () => {
    const base = Array.from({ length: 60 }, (_, k) => trade(k % 2 ? 0.5 : -1, k, "up"));
    const cand = Array.from({ length: 60 }, (_, k) => trade(k % 2 ? 1 : -0.5, k, "up"));
    const res = evaluateChange({ baseline: base, candidate: cand, regimeOf: (t) => t.dims.regime ?? "x" });
    expect(res.recommend).toBe(false);
    expect(res.reasons.join(" ")).toMatch(/regime/);
  });

  it("recommends only when expectancy improves in both halves across 2+ regimes", () => {
    // Baseline expectancy -0.15R, candidate +0.25R: both positive-expectancy
    // series keep drawdown small, so only the gate under test can fail.
    const base = Array.from({ length: 80 }, (_, k) => trade(k % 2 ? 0.2 : -0.5, k, k < 40 ? "up" : "down"));
    const cand = Array.from({ length: 80 }, (_, k) => trade(k % 2 ? 1 : -0.5, k, k < 40 ? "up" : "down"));
    const res = evaluateChange({ baseline: base, candidate: cand, regimeOf: (t) => t.dims.regime ?? "x" });
    expect(res.recommend).toBe(true);
    expect(res.reasons).toEqual([]);
  });
});

describe("pure helpers", () => {
  it("excursionAfter measures favourable and adverse excursion in ATR (R) units", () => {
    const bars = [
      { high: 104, low: 99 },
      { high: 101, low: 96 },
    ];
    const long = excursionAfter(bars, 100, 2, "long");
    expect(long?.mfeR).toBeCloseTo(2); // (104-100)/2
    expect(long?.maeR).toBeCloseTo(2); // (100-96)/2
    const short = excursionAfter(bars, 100, 2, "short");
    expect(short?.mfeR).toBeCloseTo(2); // (100-96)/2
    expect(short?.maeR).toBeCloseTo(2); // (104-100)/2
    expect(excursionAfter([], 100, 2, "long")).toBeUndefined();
  });

  it("maps paper close reasons onto the tuning taxonomy", () => {
    expect(mapExitReason("Take Profit")).toBe("target");
    expect(mapExitReason("Stop Loss")).toBe("stop");
    expect(mapExitReason("signal")).toBe("invalidation");
    expect(mapExitReason("Horizon")).toBe("time stop");
    expect(mapExitReason("Trail Lock")).toBe("manual");
    expect(mapExitReason(undefined)).toBe("manual");
  });

  it("counts missing hourly bars", () => {
    expect(countMissingBars([0, HOUR, 2 * HOUR, 5 * HOUR], HOUR)).toBe(2);
    expect(countMissingBars([0, HOUR, 2 * HOUR], HOUR)).toBe(0);
  });
});

describe("extractSignalFeatures (hand-checked long example)", () => {
  // Flat 300-bar series at 100 (so 4H trend is flat and ATR is 2 everywhere).
  const n = 300;
  const t = Array.from({ length: n }, (_, k) => k * HOUR);
  const o = Array(n).fill(100), c = Array(n).fill(100), h = Array(n).fill(100), l = Array(n).fill(100);
  const v = Array(n).fill(1);
  // Entry bar 260 (needs 50+ complete 4H buckets): bullish with a long lower wick → pin.
  o[260] = 100; c[260] = 101; h[260] = 101; l[260] = 94;
  const bars: Bars = { t, o, h, l, c, v };
  const cache = {
    atr14: Array(n).fill(2),
    swHi: Array(n).fill(0),
    swLo: Array(n).fill(0),
  } as unknown as Cache;
  const pivots = [
    { i: 100, px: 90, dir: -1 },
    { i: 110, px: 105, dir: 1 },
    { i: 120, px: 92, dir: -1 },
    { i: 130, px: 103, dir: 1 },
    { i: 140, px: 95, dir: -1 },
  ];
  const f = extractSignalFeatures({ bars, cache, i: 260, direction: "long", pivots: pivots.map((p) => ({ ...p, i: p.i + 110 })) });

  it("symmetry = |p3-p1| / |p4-p2| = 2/2", () => {
    expect(f.symmetryRatio).toBeCloseTo(1);
  });
  it("overshoot: 1-3 line at p5 is 94; p5 at 95 → -0.5 ATR (inside), not sweet", () => {
    expect(f.overshootAtr).toBeCloseTo(-0.5);
    expect(f.sweetZone).toBe(false);
  });
  it("EPA = 1-4 line at the bar = 90 + 13·50/30 ≈ 111.67; entry close 101 → 10.67 = 5.33 ATR", () => {
    expect(f.epaPrice).toBeCloseTo(111.6667, 3);
    expect(f.entryPrice).toBe(101);
    expect(f.entryToEpaAtr).toBeCloseTo(5.3333, 3);
  });
  it("projected ETA = ceil(10.67 / pace), pace = |95-103| / 10 = 0.8 → 14 bars", () => {
    expect(f.projectedEtaBars).toBe(14);
  });
  it("classifies the entry bar as a pin, bars p5→entry = 10", () => {
    expect(f.confirmation).toBe("pin");
    expect(f.barsP5ToEntry).toBe(10);
  });
  it("context: flat 4H trend → neutral, ATR percentile 1, volume ratio 1, UTC hour 20 = us", () => {
    expect(f.trend4h).toBe("flat");
    expect(f.withTrend).toBe("neutral");
    expect(f.atrPercentile).toBe(1);
    expect(f.volVsAvg20).toBeCloseTo(1);
    expect(f.session).toBe("us");
    expect(f.dayOfWeek).toBe(0); // 1970-01-01 was Thursday; +10 days 20 h → Sunday
  });
  it("leaves uncomputable fields undefined (never null) so Convex validators accept them", () => {
    expect(f.distanceToKeyLevelAtr).toBeUndefined();
    for (const val of Object.values(f)) expect(val).not.toBeNull();
  });
});

describe("pipeline: seed rows → report", () => {
  const rows = buildSeedRows(120);
  const tradesLite: TradeLike[] = rows
    .filter((r) => r.trade)
    .map((r) => ({
      entryTs: r.trade!.entryTs,
      realizedR: r.trade!.rMultiple,
      exitReason: r.trade!.exitReason as TradeLike["exitReason"],
      barsHeld: r.trade!.barsHeld ?? undefined,
      etaBars: r.journal.projectedEtaBars ?? undefined,
      mfeR: r.trade!.mfeR ?? undefined,
      maeR: r.trade!.maeR ?? undefined,
      pctToEpa: r.trade!.pctToEpa ?? undefined,
      dims: {
        symmetry: r.journal.symmetryRatio == undefined ? "unknown" : "0.8-1.25",
        overshoot: "0-0.5",
        trend: r.journal.withTrend ?? "unknown",
        confirmation: r.journal.confirmation ?? "none",
        atrRegime: "mid",
        session: r.journal.session ?? "unknown",
        regime: r.journal.trend4h ?? "unknown",
      },
    })) as TradeLike[];

  it("seed is deterministic", () => {
    const again = buildSeedRows(120);
    expect(again[7].journal.signalTime).toBe(rows[7].journal.signalTime);
    expect(again[7].trade?.rMultiple).toBe(rows[7].trade?.rMultiple);
  });

  it("every seeded trade has a matching entered journal row; blocked rows carry a reason", () => {
    for (const r of rows) {
      expect(r.journal.entered).toBe(!!r.trade);
      if (!r.journal.entered) expect(r.journal.blockReason).toBe("open-position");
      expect(r.journal.codeVersion).toBe("fake-seed");
    }
  });

  it("report builds, holdout is separate from tuning, and small segments are flagged", () => {
    const report = buildVersionReport({
      trades: tradesLite,
      signals: rows.map((r) => ({
        taken: r.journal.entered,
        direction: r.journal.type === "SHORT" ? "short" : "long",
        outcome48: r.journal.outcome48,
        dims: {
          symmetry: "0.8-1.25",
          overshoot: "0-0.5",
          trend: r.journal.withTrend ?? "unknown",
          confirmation: r.journal.confirmation ?? "none",
          atrRegime: "mid",
          session: r.journal.session ?? "unknown",
        },
        regime: r.journal.trend4h ?? "unknown",
      })),
    });
    expect(report.overall.n).toBe(tradesLite.length);
    expect(report.holdout.n + report.tuningSet.n).toBe(tradesLite.length);
    expect(report.warnings.some((w) => w.startsWith("Tuning rules"))).toBe(true);
    expect(report.warnings.some((w) => w.includes("INSUFFICIENT DATA"))).toBe(true);
    expect(report.versionComparison).toBeUndefined(); // no previous version
    expect(report.takenVsSkipped.taken.n + report.takenVsSkipped.skipped.n).toBeGreaterThan(0);
  });
});
