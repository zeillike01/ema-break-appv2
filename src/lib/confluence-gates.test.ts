import { describe, expect, test } from "vitest";
import {
  CONFLUENCE_GATE_IDS,
  confluenceExecConfig,
  confluenceGateLabel,
  confluenceGateStats,
  confluenceGateSignificance,
  evaluateConfluenceGates,
  simulateConfluenceGateVariant,
  type ConfluenceGateConfig,
  type ConfluenceGateId,
} from "./confluence-gates";
import { resolvePaperConfig } from "./layer2-signal";
import type { ConfluenceSignal } from "./confluence";
import type { FwmsPoint } from "./fwms";
import type { Kline } from "./mexc/types";

const candle = (index: number, close = 100): Kline => ({
  openTime: index * 900_000,
  closeTime: (index + 1) * 900_000 - 1,
  open: close,
  high: close + 2,
  low: close - 2,
  close,
  volume: 100,
});

const fwmsPoint = (index: number, close: number): FwmsPoint => ({
  index,
  openTime: index * 900_000,
  closeTime: (index + 1) * 900_000 - 1,
  open: close,
  high: close + 2,
  low: close - 2,
  close,
  volume: 100,
  D: 0,
  bias: "up",
  RSH: { price: close + 10, index: -1 },
  RSL: { price: close - 10, index: -1 },
  event: "BOS_bull",
  eventIndex: index,
  brokenLevel: close - 5,
  classification: "high_conviction_break",
  weight: 2,
  relVol: 1,
  zDelta: 0,
  isSweep: false,
  sweepSide: null,
  sweepThrough: null,
});

/** A clean uptrend long enough for a 96-bar holding horizon to reach target. */
const ANCHOR_INDEX = 60;
const series = (count = 120): Kline[] => Array.from({ length: count }, (_, i) => candle(i, 100 + i));
const fwmsFor = (bars: readonly Kline[]): FwmsPoint[] => bars.map((b, i) => fwmsPoint(i, b.close));

const testSignal: ConfluenceSignal = {
  anchorOpenTime: ANCHOR_INDEX * 900_000,
  anchorCloseTime: (ANCHOR_INDEX + 1) * 900_000 - 1,
  anchorIndex: ANCHOR_INDEX,
  pattern: "D",
  direction: "long",
  conviction: "high",
  htfAlignment: "with_trend",
  htfBias: "up",
  nvctSignal: "long_impulse",
  nvctIndex: ANCHOR_INDEX,
  fwmsEvent: "BOS_bull",
  fwmsEventIndex: ANCHOR_INDEX,
  fwmsClassification: "high_conviction_break",
  weight: 2,
  tension: 0,
  notes: "test",
  tradeEligible: true,
  brokenLevel: 155,
  RSH: 170,
  RSL: 150,
};

const config = (overrides: Record<string, unknown> = {}): ConfluenceGateConfig =>
  ({ ...resolvePaperConfig(null), ...overrides }) as unknown as ConfluenceGateConfig;

const contextFor = (coin: string, bars: readonly Kline[]) => ({
  coin,
  k15: bars,
  h4: [] as Kline[],
  h1: [] as Kline[],
  btcH4: [] as Kline[],
});

const allEnabled = new Set(CONFLUENCE_GATE_IDS);
const pick = (...ids: ConfluenceGateId[]) => new Set(ids);

describe("confluence gate causality", () => {
  test("a gate decision does not change when bars after the anchor are appended", () => {
    const bars = series(120);
    const future = series(200).slice(120).map((k, i) => candle(120 + i, 900 - i * 5));
    const cfg = config();
    const signal = { ...testSignal };

    const before = evaluateConfluenceGates({ signal, context: contextFor("SOL", bars), cfg, enabled: allEnabled });
    const after = evaluateConfluenceGates({
      signal,
      context: contextFor("SOL", [...bars, ...future]),
      cfg,
      enabled: allEnabled,
    });

    expect(Object.keys(after.decisions)).toEqual(Object.keys(before.decisions));
    for (const id of CONFLUENCE_GATE_IDS) {
      expect({ id, state: after.decisions[id].state, reason: after.decisions[id].reason }).toEqual({
        id,
        state: before.decisions[id].state,
        reason: before.decisions[id].reason,
      });
    }
  });
});

describe("confluence gate states", () => {
  const bars = series(120);
  // fundingMode "bonus" so the funding gate is actually evaluated; the default
  // config resolves fundingMode to "off", which reports `disabled`.
  const cfg = config({ blocklist: ["ENA"], fundingMode: "bonus" });

  test("missing L1 inputs are unavailable, never a block", () => {
    const evaluation = evaluateConfluenceGates({
      signal: testSignal,
      context: contextFor("SOL", bars),
      cfg,
      enabled: allEnabled,
    });
    for (const id of ["spread", "atr_spike", "volume_24h", "funding"] as ConfluenceGateId[]) {
      expect(evaluation.decisions[id].state).toBe("unavailable");
    }
    expect(evaluation.blocked).not.toContain("spread");
  });

  test("a gate switched off in the config is disabled, not a silent pass", () => {
    const evaluation = evaluateConfluenceGates({
      signal: testSignal,
      context: contextFor("SOL", bars),
      cfg: config({ blocklist: ["ENA"] }),
      enabled: allEnabled,
    });
    expect(evaluation.decisions.funding.state).toBe("disabled");
  });

  test("a gate left out of `enabled` reports disabled rather than silently passing", () => {
    const evaluation = evaluateConfluenceGates({
      signal: testSignal,
      context: contextFor("SOL", bars),
      cfg,
      enabled: pick("ema_trend"),
    });
    expect(evaluation.decisions.ema_trend.state).not.toBe("disabled");
    expect(evaluation.decisions.htf_ema_4h.state).toBe("disabled");
    expect(evaluation.blocked).not.toContain("htf_ema_4h");
  });

  test("the blocklist gate blocks only for a listed pair", () => {
    const blocked = evaluateConfluenceGates({ signal: testSignal, context: contextFor("ENA", bars), cfg, enabled: pick("blocklist") });
    const allowed = evaluateConfluenceGates({ signal: testSignal, context: contextFor("SOL", bars), cfg, enabled: pick("blocklist") });
    expect(blocked.decisions.blocklist.state).toBe("block");
    expect(blocked.blocked).toContain("blocklist");
    expect(allowed.decisions.blocklist.state).toBe("pass");
  });
});

describe("confluence gate variant simulation", () => {
  const bars = series(120);
  const fwms = fwmsFor(bars);
  const cfg = config({ blocklist: ["SOL"] });

  const run = (enabled: ReadonlySet<ConfluenceGateId>, requireAvailable = false, coin = "SOL") =>
    simulateConfluenceGateVariant({
      signals: [testSignal],
      k15: bars,
      fwms,
      context: contextFor(coin, bars),
      cfg,
      enabled,
      requireAvailable,
    }).trades;

  test("the ungated variant books the trade and a blocking gate removes it", () => {
    expect(run(new Set())).toHaveLength(1);
    expect(run(pick("blocklist"))).toHaveLength(0);
    expect(run(pick("session"))).toHaveLength(1);
  });

  test("unavailable gates only drop a trade when availability is required", () => {
    // With no L1 snapshot, spread/ATR/volume/funding are unavailable.
    expect(run(pick("spread"), false)).toHaveLength(1);
    expect(run(pick("spread"), true)).toHaveLength(0);
  });

  test("a reused evaluation produces the same book as a fresh one", () => {
    const evaluationsByAnchor = new Map([
      [
        testSignal.anchorOpenTime,
        evaluateConfluenceGates({ signal: testSignal, context: contextFor("SOL", bars), cfg, enabled: allEnabled }),
      ],
    ]);
    const cached = simulateConfluenceGateVariant({
      signals: [testSignal],
      k15: bars,
      fwms,
      context: contextFor("SOL", bars),
      cfg,
      enabled: pick("session"),
      requireAvailable: false,
      evaluationsByAnchor,
    }).trades;
    const fresh = run(pick("session"));
    expect(cached.map((t) => t.netR)).toEqual(fresh.map((t) => t.netR));
  });
});

describe("confluence base timeframe", () => {
  test("entry and hold horizons are rescaled to keep the same wall-clock window", () => {
    // 15m defaults are 32 bars to enter (8h) and 96 bars to hold (24h). A 1h
    // run that kept 96 bars would silently hold for 4 days, which would make
    // any 15m-vs-1h comparison meaningless.
    expect(confluenceExecConfig("15m")).toEqual({ maxEntryBars: 32, maxHoldBars: 96 });
    expect(confluenceExecConfig("1h")).toEqual({ maxEntryBars: 8, maxHoldBars: 24 });
  });

  test("base-TF gates are relabelled, while HTF gates keep their own name", () => {
    expect(confluenceGateLabel("ema_trend", "15m")).toBe("15m EMA trend");
    expect(confluenceGateLabel("ema_trend", "1h")).toBe("1h EMA trend");
    expect(confluenceGateLabel("htf_ema_4h", "1h")).toBe("HTF EMA");
  });

  test("a 1h evaluation still reports the base-TF label on the decision", () => {
    const bars = series(120);
    const evaluation = evaluateConfluenceGates({
      signal: testSignal,
      context: { ...contextFor("SOL", bars), baseTf: "1h" },
      cfg: config(),
      enabled: pick("ema_trend"),
    });
    expect(evaluation.decisions.ema_trend.label).toBe("1h EMA trend");
  });
});

describe("confluence gate stats", () => {
  test("keeps gross, fees and net consistent and measures drawdown in R", () => {
    const stats = confluenceGateStats([
      { netR: 2, grossR: 2.3, feesR: 0.3 },
      { netR: -1, grossR: -0.7, feesR: 0.3 },
      { netR: -1, grossR: -0.7, feesR: 0.3 },
    ]);
    expect(stats.trades).toBe(3);
    expect(stats.wins).toBe(1);
    expect(Math.round(stats.winRate * 100)).toBe(33);
    expect(stats.grossR).toBeCloseTo(0.9, 6);
    expect(stats.feesR).toBeCloseTo(0.9, 6);
    expect(stats.netR).toBeCloseTo(0, 6);
    expect(stats.maxDrawdownR).toBeCloseTo(2, 6);
    expect(stats.profitFactor).toBeCloseTo(2 / 2, 6);
  });

  test("an empty book reports zeros rather than NaN", () => {
    const stats = confluenceGateStats([]);
    expect(stats.trades).toBe(0);
    expect(stats.netR).toBe(0);
    expect(stats.maxDrawdownR).toBe(0);
    expect(stats.profitFactor).toBe(0);
  });
});

describe("confluence gate significance", () => {
  test("a book whose interval spans zero is reported as not significant", () => {
    // 21 trades averaging +0.09R with the same spread as a real book: the
    // point estimate is positive and the conclusion is still "noise".
    const trades = Array.from({ length: 21 }, (_, i) => ({ netR: i % 2 === 0 ? 1.1 : -0.93 }));
    const sig = confluenceGateSignificance(trades);
    expect(sig.n).toBe(21);
    expect(sig.meanR).toBeGreaterThan(0);
    expect(sig.ci95LowR).toBeLessThan(0);
    expect(sig.ci95HighR).toBeGreaterThan(0);
    expect(sig.pValue).toBeGreaterThan(0.05);
  });

  test("a tight, consistently positive book is flagged rather than celebrated", () => {
    // Zero observed variance is a degenerate estimate, not certainty: the
    // interval collapses to a point and must not be read as significance.
    const trades = Array.from({ length: 120 }, () => ({ netR: 0.5 }));
    const sig = confluenceGateSignificance(trades);
    expect(sig.meanR).toBeCloseTo(0.5, 6);
    expect(sig.ci95LowR).toBeCloseTo(60, 6);
    expect(sig.ci95HighR).toBeCloseTo(60, 6);
    expect(sig.degenerateSd).toBe(true);
    expect(sig.pValue).toBe(1);
  });

  test("a single-trade book cannot claim significance", () => {
    const sig = confluenceGateSignificance([{ netR: 2 }]);
    expect(sig.n).toBe(1);
    expect(sig.pValue).toBe(1);
    expect(sig.degenerateSd).toBe(true);
    expect(sig.ci95LowR).toBe(2);
    expect(sig.ci95HighR).toBe(2);
  });

  test("an empty book is not significant rather than NaN", () => {
    const sig = confluenceGateSignificance([]);
    expect(sig.n).toBe(0);
    expect(sig.pValue).toBe(1);
    expect(Number.isNaN(sig.tStat)).toBe(false);
  });

  test("a real book with genuine dispersion can clear the interval", () => {
    const trades = Array.from({ length: 200 }, (_, i) => ({ netR: (i % 10) * 0.08 - 0.3 }));
    const sig = confluenceGateSignificance(trades);
    expect(sig.degenerateSd).toBe(false);
    expect(sig.sdR).toBeGreaterThan(0);
    expect(sig.ci95LowR).toBeGreaterThan(0);
    expect(sig.pValue).toBeLessThan(0.05);
  });
});
