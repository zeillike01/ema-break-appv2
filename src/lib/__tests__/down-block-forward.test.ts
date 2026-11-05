import { describe, expect, test } from "vitest";
import {
  FORWARD_BUCKET_MS,
  FORWARD_STOP_PCT,
  FORWARD_WINDOW_BARS,
  forwardBucket,
  forwardKey,
  forwardVerdict,
  resolveSignalBar,
  scoreForwardBracket,
  SHORT_ANTI_CHASE_RANGE_MAX_PCT,
  SHORT_ANTI_CHASE_SPREAD_MIN_PCT,
  shortAntiChaseCohort,
  shortFlowConfirmed,
  shortFlowSilent,
  summarizeCohort,
  DEEP_RUN_REVERSAL_MIN_BARS,
  deepRunSlopeReversal,
  depthBand,
  monitorState,
  regimeFlipAt,
  slopeDirectionBand,
  SLOPE_FLAT_BAND_PCT,
  type BracketScore,
} from "../down-block-forward";
import type { Kline } from "../types";

/** One 15m bar; only high/low/close matter to the scorer. */
function bar(high: number, low: number, close: number, i = 0): Kline {
  const openTime = 1_700_000_000_000 + i * 900_000;
  return {
    openTime,
    open: close,
    high,
    low,
    close,
    volume: 1,
    closeTime: openTime + 900_000,
    quoteVolume: 1,
    trades: 1,
    isClosed: true,
  };
}

const ENTRY = 100;

describe("scoreForwardBracket — SHORT", () => {
  test("target first: +1R and settle at the target price", () => {
    const out = scoreForwardBracket("SHORT", ENTRY, [bar(100.2, 98.0, 98.2, 0)])!;
    expect(out.result).toBe("target");
    expect(out.r).toBe(1);
    expect(out.settlePx).toBeCloseTo(98.5, 6);
    expect(out.barsUsed).toBe(1);
  });

  test("stop first: −1R and settle at the stop price", () => {
    const out = scoreForwardBracket("SHORT", ENTRY, [bar(101.6, 99.5, 101.4, 0)])!;
    expect(out.result).toBe("stop");
    expect(out.r).toBe(-1);
    expect(out.settlePx).toBeCloseTo(101.5, 6);
  });

  test("a bar that tags both levels resolves to the STOP (conservative)", () => {
    const out = scoreForwardBracket("SHORT", ENTRY, [bar(101.6, 98.4, 99.0, 0)])!;
    expect(out.result).toBe("stop");
    expect(out.r).toBe(-1);
  });

  test("stop on a later bar still beats an earlier target? no — first touch wins", () => {
    const out = scoreForwardBracket("SHORT", ENTRY, [bar(100.4, 98.4, 98.6, 0), bar(101.9, 98.6, 101.7, 1)])!;
    expect(out.result).toBe("target");
    expect(out.barsUsed).toBe(1);
  });

  test("neither level: settles at the 4h mark with R = markPct / stopPct", () => {
    const out = scoreForwardBracket("SHORT", ENTRY, [bar(100.5, 99.4, 99.7, 0), bar(100.2, 99.0, 99.1, 1)])!;
    expect(out.result).toBe("time");
    expect(out.markPct).toBeCloseTo(0.9, 6);
    expect(out.r).toBeCloseTo(0.9 / FORWARD_STOP_PCT, 6);
    expect(out.settlePx).toBe(99.1);
  });

  test("window is capped at 16 bars — a stop on bar 17 is not counted", () => {
    const bars = Array.from({ length: 20 }, (_, i) => bar(100.2, 99.6, 99.8, i));
    bars[17] = bar(102.5, 99.6, 102.4, 17);
    const out = scoreForwardBracket("SHORT", ENTRY, bars)!;
    expect(out.result).toBe("time");
    expect(out.barsUsed).toBe(FORWARD_WINDOW_BARS);
  });
});

describe("scoreForwardBracket — LONG", () => {
  test("mirror: target above, stop below", () => {
    const up = scoreForwardBracket("LONG", ENTRY, [bar(101.8, 99.8, 101.6, 0)])!;
    expect(up.result).toBe("target");
    expect(up.r).toBe(1);
    const down = scoreForwardBracket("LONG", ENTRY, [bar(100.2, 98.2, 98.3, 0)])!;
    expect(down.result).toBe("stop");
    expect(down.r).toBe(-1);
  });

  test("time settle is signed for the long side", () => {
    const out = scoreForwardBracket("LONG", ENTRY, [bar(100.4, 99.7, 99.8, 0)])!;
    expect(out.result).toBe("time");
    expect(out.markPct).toBeCloseTo(-0.2, 6);
    expect(out.r).toBeCloseTo(-0.2 / FORWARD_STOP_PCT, 6);
  });
});

describe("scoreForwardBracket — guards", () => {
  test("no bars / bad entry → null (the caller retries, never invents)", () => {
    expect(scoreForwardBracket("SHORT", ENTRY, [])).toBeNull();
    expect(scoreForwardBracket("SHORT", 0, [bar(101, 99, 100)])).toBeNull();
    expect(scoreForwardBracket("SHORT", NaN, [bar(101, 99, 100)])).toBeNull();
  });

  test("MFE/MAE are recorded even on an immediate resolution", () => {
    const out = scoreForwardBracket("SHORT", ENTRY, [bar(100.6, 98.4, 98.6, 0)])!;
    expect(out.mfePct).toBeCloseTo(1.6, 6);
    expect(out.maePct).toBeCloseTo(0.6, 6);
  });
});

describe("summarizeCohort", () => {
  const row = (r: number | null, result?: string, flow?: number) =>
    ({ side: "SHORT", r, result, flowBias: flow ?? -1, mfePct: 1, maePct: 0.4 }) as const;

  test("net/mean R, win rate, and timeouts are computed off settled rows only", () => {
    const s = summarizeCohort([row(1, "target"), row(-1, "stop"), row(0.2, "time"), row(null)]);
    expect(s.n).toBe(3);
    expect(s.wins).toBe(2);
    expect(s.losses).toBe(1);
    expect(s.timeouts).toBe(1);
    expect(s.netR).toBeCloseTo(0.2, 6);
    expect(s.meanR).toBeCloseTo(0.2 / 3, 6);
    expect(s.winRate).toBeCloseTo((2 / 3) * 100, 6);
  });

  test("empty cohort is null-safe, not NaN", () => {
    const s = summarizeCohort([]);
    expect(s.n).toBe(0);
    expect(s.meanR).toBeNull();
    expect(s.winRate).toBeNull();
  });
});

describe("forwardVerdict — the pre-committed reading", () => {
  const stats = (n: number, meanR: number) =>
    ({ n, wins: 0, losses: 0, timeouts: 0, winRate: null, netR: n * meanR, meanR, medMfePct: null, medMaePct: null }) as BracketScore extends never ? never : any;

  test("under 30 settled setups says nothing at all", () => {
    expect(forwardVerdict(stats(29, -0.9))).toBe("insufficient");
    expect(forwardVerdict(stats(0, 0))).toBe("insufficient");
  });

  test("negative expectancy = the block is helping", () => {
    expect(forwardVerdict(stats(30, -0.2))).toBe("helping");
  });

  test("positive expectancy = the block is costing money", () => {
    expect(forwardVerdict(stats(30, 0.2))).toBe("costing");
  });

  test("inside ±0.05R is flat", () => {
    expect(forwardVerdict(stats(60, 0.02))).toBe("flat");
    expect(forwardVerdict(stats(60, -0.04))).toBe("flat");
  });
});

describe("resolveSignalBar — the bar the engine actually read", () => {
  const TICK = 15 * 60_000;
  const noon = Date.UTC(2026, 9, 25, 12, 0, 0);

  test("a stored closeTime is used as-is", () => {
    expect(resolveSignalBar(noon, noon + 3 * 60_000)).toBe(noon);
  });

  test("a missing closeTime snaps the tick down to the bar that closed before it", () => {
    // 12:03:05 tick → the newest CLOSED bar is the one that closed at 12:00.
    expect(resolveSignalBar(undefined, noon + 3 * 60_000 + 5_000)).toBe(noon);
    // …and a tick landing exactly on the boundary belongs to that boundary.
    expect(resolveSignalBar(undefined, noon)).toBe(noon);
    // 11:59 tick → the 11:45 bar, not 12:00.
    expect(resolveSignalBar(undefined, noon - 60_000)).toBe(noon - TICK);
  });

  test("unusable values are not bar identities", () => {
    for (const bad of [0, -1, NaN, Infinity, null, "1700000000000", undefined]) {
      expect(resolveSignalBar(bad, undefined)).toBeNull();
    }
    // A stored 0 falls through to the tick instead of being stored as a bar.
    expect(resolveSignalBar(0, noon + 3 * 60_000)).toBe(noon);
  });
});

describe("bucket identity — the dedupe key", () => {
  const t = (h: number, m: number) => Date.UTC(2026, 9, 25, h, m, 0);

  test("the 4h bucket is the regime's own bar", () => {
    expect(forwardBucket(t(3, 45))).toBe(Date.UTC(2026, 9, 25, 0, 0, 0));
    expect(forwardBucket(t(4, 0))).toBe(Date.UTC(2026, 9, 25, 4, 0, 0));
    expect(forwardBucket(t(4, 0)) - forwardBucket(t(3, 45))).toBe(FORWARD_BUCKET_MS);
  });

  test("the same coin/side in one bucket is one key; a new bucket is a new key", () => {
    expect(forwardKey("INJ", "SHORT", t(3, 45))).toBe(forwardKey("INJ", "SHORT", t(3, 50)));
    expect(forwardKey("INJ", "SHORT", t(3, 45))).not.toBe(forwardKey("INJ", "SHORT", t(4, 0)));
    expect(forwardKey("INJ", "SHORT", t(3, 45))).not.toBe(forwardKey("INJ", "LONG", t(3, 45)));
  });
});

describe("shortFlow cohorts — the SHORT-only flow gate", () => {
  test("a SHORT is confirmed by sell flow, silent otherwise", () => {
    expect(shortFlowConfirmed({ side: "SHORT", flowBias: -0.4 })).toBe(true);
    expect(shortFlowSilent({ side: "SHORT", flowBias: -0.4 })).toBe(false);
    expect(shortFlowConfirmed({ side: "SHORT", flowBias: 0.3 })).toBe(false);
    expect(shortFlowSilent({ side: "SHORT", flowBias: 0.3 })).toBe(true);
  });

  test("no LONG row is in either cohort — the gate can never decide a LONG", () => {
    for (const flowBias of [-0.9, 0, 0.9]) {
      expect(shortFlowConfirmed({ side: "LONG", flowBias })).toBe(false);
      expect(shortFlowSilent({ side: "LONG", flowBias })).toBe(false);
    }
  });

  test("a missing / zero reading is silent, not confirmed", () => {
    expect(shortFlowConfirmed({ side: "SHORT" })).toBe(false);
    expect(shortFlowSilent({ side: "SHORT", flowBias: undefined })).toBe(true);
    expect(shortFlowSilent({ side: "SHORT", flowBias: null })).toBe(true);
  });
});

describe("summarizeCohort — cluster-aware sample", () => {
  const bucket = Date.UTC(2026, 9, 25, 0, 0, 0);
  const row = (r: number, bar: number | null) => ({ side: "SHORT", result: "time", r, signalBarClose: bar }) as const;

  test("one market event counts once, not forty times", () => {
    // Three refusals in the same 4h bucket all lost 1R; the next bucket won 1R.
    const s = summarizeCohort([
      row(-1, bucket + 60_000),
      row(-1, bucket + 120_000),
      row(-1, bucket + 180_000),
      row(1, bucket + FORWARD_BUCKET_MS + 60_000),
    ]);
    expect(s.n).toBe(4);
    expect(s.buckets).toBe(2);
    expect(s.meanR).toBeCloseTo(-0.5, 6); // row-weighted: the echoed bucket dominates
    expect(s.meanRCluster).toBeCloseTo(0, 6); // event-weighted: mean(−1, +1)
  });

  test("clustering separates an echo from a second event", () => {
    const s = summarizeCohort([
      row(1, bucket + 60_000),
      row(1, bucket + 120_000),
      row(1, bucket + 180_000),
      row(-1, bucket + FORWARD_BUCKET_MS + 60_000),
    ]);
    expect(s.meanR).toBeCloseTo(0.5, 6); // four rows: +1,+1,+1,-1
    expect(s.meanRCluster).toBeCloseTo(0, 6); // two events: +1 and −1
  });

  test("rows without a bar identity still count, but cannot be clustered", () => {
    const s = summarizeCohort([row(-1, null), row(-1, bucket)]);
    expect(s.n).toBe(2);
    expect(s.meanR).toBeCloseTo(-1, 6);
    expect(s.buckets).toBe(1);
    expect(s.meanRCluster).toBeCloseTo(-1, 6);
    expect(summarizeCohort([row(1, null)]).meanRCluster).toBeNull();
  });
});

/**
 * ANTI-CHASE SPLIT (2026-10-26). The thresholds are the plateau centre from the
 * 10-25 block sweep (see the predicate's note), so the test pins the boundary
 * conventions: both conditions must hold, and both comparisons are strict.
 */
describe("shortAntiChaseCohort", () => {
  test("clean tape = not extended below the EMAs AND a tight 4h bar", () => {
    expect(shortAntiChaseCohort({ side: "SHORT", emaSpreadPct: -0.2, h4RangePct: 1.2 })).toBe("clean");
  });

  test("already extended below the EMAs is a chase", () => {
    expect(shortAntiChaseCohort({ side: "SHORT", emaSpreadPct: -0.8, h4RangePct: 1.2 })).toBe("extended");
  });

  test("a wide 4h bar alone is a chase", () => {
    expect(shortAntiChaseCohort({ side: "SHORT", emaSpreadPct: -0.2, h4RangePct: 2.4 })).toBe("extended");
  });

  test("boundaries belong to the chase cohort (strict comparisons)", () => {
    expect(shortAntiChaseCohort({ side: "SHORT", emaSpreadPct: SHORT_ANTI_CHASE_SPREAD_MIN_PCT, h4RangePct: 1 })).toBe("extended");
    expect(shortAntiChaseCohort({ side: "SHORT", emaSpreadPct: 0, h4RangePct: SHORT_ANTI_CHASE_RANGE_MAX_PCT })).toBe("extended");
  });

  test("LONG rows are never classified — the split is SHORT-only", () => {
    expect(shortAntiChaseCohort({ side: "LONG", emaSpreadPct: -0.2, h4RangePct: 1.2 })).toBeNull();
  });

  test("a missing or non-finite reading fails to null, never to a false cohort", () => {
    expect(shortAntiChaseCohort({ side: "SHORT", h4RangePct: 1.2 })).toBeNull();
    expect(shortAntiChaseCohort({ side: "SHORT", emaSpreadPct: -0.2 })).toBeNull();
    expect(shortAntiChaseCohort({ side: "SHORT", emaSpreadPct: Number.NaN, h4RangePct: 1.2 })).toBeNull();
  });
});

/**
 * FINE-TUNE CUTS (2026-10-28). Both classifiers are label-only record fields —
 * the 52.9-day replay found depth informative and DIRECTION unstable, so these
 * tests pin the boundaries, not a trading rule.
 */
describe("depthBand — bars into the down run", () => {
  test("bands are [1,2] [3,6] [7,12] [13,∞)", () => {
    expect(depthBand(1)).toBe("1–2");
    expect(depthBand(2)).toBe("1–2");
    expect(depthBand(3)).toBe("3–6");
    expect(depthBand(6)).toBe("3–6");
    expect(depthBand(7)).toBe("7–12");
    expect(depthBand(12)).toBe("7–12");
    expect(depthBand(13)).toBe("13+");
    expect(depthBand(400)).toBe("13+");
  });

  test("a missing or nonsense reading is null, never a band", () => {
    for (const bad of [undefined, null, 0, -3, Number.NaN, Number.POSITIVE_INFINITY, "8"]) {
      expect(depthBand(bad)).toBeNull();
    }
  });
});

describe("slopeDirectionBand — which way the EMA75 slope is moving", () => {
  test("±0.01pp is the flat band, inclusive", () => {
    expect(slopeDirectionBand(-0.02)).toBe("falling");
    expect(slopeDirectionBand(-SLOPE_FLAT_BAND_PCT)).toBe("flat");
    expect(slopeDirectionBand(0)).toBe("flat");
    expect(slopeDirectionBand(SLOPE_FLAT_BAND_PCT)).toBe("flat");
    expect(slopeDirectionBand(0.02)).toBe("rising");
  });

  test("a missing reading is null", () => {
    expect(slopeDirectionBand(undefined)).toBeNull();
    expect(slopeDirectionBand(null)).toBeNull();
    expect(slopeDirectionBand(Number.NaN)).toBeNull();
  });
});

/**
 * DEEP-RUN REVERSAL WATCH (2026-11-05). The 2026-10-29 reference was two
 * adjacent 13+/flat buckets; this label only frames that event for the card.
 */
describe("deepRunSlopeReversal — 13+ bars with slope flat or rising", () => {
  test("flags the 2026-10-29 shape at the depth boundary", () => {
    expect(
      deepRunSlopeReversal({
        btcRegimeRunBars: DEEP_RUN_REVERSAL_MIN_BARS,
        btcSlopeDeltaPct: 0.0097,
      }),
    ).toBe(true);
    expect(deepRunSlopeReversal({ btcRegimeRunBars: 29, btcSlopeDeltaPct: 0.0071 })).toBe(true);
    expect(deepRunSlopeReversal({ btcRegimeRunBars: 29, btcSlopeDeltaPct: 0.02 })).toBe(true);
  });

  test("a still-falling slope is not a reversal", () => {
    expect(deepRunSlopeReversal({ btcRegimeRunBars: 29, btcSlopeDeltaPct: -0.0101 })).toBe(false);
    expect(deepRunSlopeReversal({ btcRegimeRunBars: 29, btcSlopeDeltaPct: -0.5 })).toBe(false);
  });

  test("shallow runs and missing readings never enter the watch", () => {
    expect(deepRunSlopeReversal({ btcRegimeRunBars: 12, btcSlopeDeltaPct: 0 })).toBe(false);
    expect(deepRunSlopeReversal({ btcRegimeRunBars: 13, btcSlopeDeltaPct: null })).toBe(false);
    expect(deepRunSlopeReversal({ btcRegimeRunBars: 13, btcSlopeDeltaPct: Number.NaN })).toBe(false);
    expect(deepRunSlopeReversal({ btcRegimeRunBars: Number.POSITIVE_INFINITY, btcSlopeDeltaPct: 0 })).toBe(false);
    expect(deepRunSlopeReversal({ btcSlopeDeltaPct: 0 })).toBe(false);
  });
});

/**
 * MONITOR STATE (2026-10-28). The pause in a non-down regime is DERIVED, so
 * these tests pin the rules that matter: only `down` collects, open rows keep
 * the resolver alive through the flip, and a stale verdict is never reported as
 * a pause (capture keeps scanning in that window).
 */
describe("monitorState — collecting, draining, parked, stale", () => {
  test("the down label always collects, whatever is open", () => {
    expect(monitorState("down", 0, true)).toBe("active");
    expect(monitorState("down", 40, true)).toBe("active");
  });

  test("a non-down label parks, unless there are rows still settling", () => {
    expect(monitorState("chop", 0, true)).toBe("parked");
    expect(monitorState("up", 0, true)).toBe("parked");
    expect(monitorState("chop", 3, true)).toBe("draining");
  });

  test("an unreadable label counts as not down — it can never collect", () => {
    expect(monitorState(undefined, 0, true)).toBe("parked");
    expect(monitorState(null, 0, true)).toBe("parked");
    expect(monitorState("nonsense", 0, true)).toBe("parked");
  });

  test("a stale verdict is not a pause — capture falls through and still scans", () => {
    // The capture guard only skips on a FRESH non-down verdict, so every stale
    // case below is scanning: reporting parked there would be a false claim.
    expect(monitorState("chop", 0, false)).toBe("stale");
    expect(monitorState("up", 0, false)).toBe("stale");
    expect(monitorState(null, 0, false)).toBe("stale");
    expect(monitorState(null, 12, false)).toBe("stale");
    // A down label is scanning either way, so freshness cannot change it.
    expect(monitorState("down", 0, false)).toBe("active");
  });
});

describe("regimeFlipAt — when the current label began", () => {
  const bar = Date.UTC(2026, 9, 28, 4, 0, 0);

  test("a 21-bar run started 20 bars (80h) before the newest closed bar", () => {
    expect(regimeFlipAt(bar, 21)).toBe(bar - 20 * FORWARD_BUCKET_MS);
  });

  test("run of 1 means it flipped on that very bar", () => {
    expect(regimeFlipAt(bar, 1)).toBe(bar);
  });

  test("a missing reading is null, never 1970", () => {
    expect(regimeFlipAt(undefined, 21)).toBeNull();
    expect(regimeFlipAt(0, 21)).toBeNull();
    expect(regimeFlipAt(bar, undefined)).toBe(bar); // run unknown → treat as the flip bar
    expect(regimeFlipAt(bar, 0)).toBe(bar);
  });
});
