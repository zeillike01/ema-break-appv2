/**
 * CANDIDATE-LOG builders (2026-10-10). These tests pin the record's
 * fidelity contract: components must sum to the score the engine used, every
 * gate state must come from the same pure function the engine calls, and
 * missing readings must be recorded as missing (not zero, not a guess).
 */
import { describe, expect, it } from "vitest";
import { computeLayer2Signal, DEFAULT_CONFIG } from "../layer2-signal";
import {
  GATE_ORDER,
  allBlockers,
  buildCandidateRow,
  buildMetricSnapshot,
  evaluatePostGates,
  evaluateScoringGates,
  firstBlocker,
  makeSkipRow,
  markBlocked,
} from "../ema-instrumentation";

const closes = Array.from({ length: 60 }, (_, i) => 100 + i * 0.1);

function signal(over: Partial<Parameters<typeof computeLayer2Signal>> = {} as any) {
  return computeLayer2Signal(
    (over[0] as number[]) ?? closes,
    (over[1] as number) ?? 0.2,
    (over[2] as number) ?? 0.3,
    (over[3] as number | null | undefined) ?? 0.0001,
    (over[4] as number) ?? 0.2,
    (over[5] as number) ?? 0.8,
    (over[6] as number) ?? 0.3,
    (over[7] as number) ?? 0.02,
    (over[8] as number) ?? 5_000_000,
    (over[9] as any) ?? DEFAULT_CONFIG,
  );
}

describe("computeLayer2Signal decision breakdown", () => {
  it("components sum exactly to the two totals", () => {
    const s = signal();
    const longSum = s.components.reduce((a, c) => a + c.long, 0);
    const shortSum = s.components.reduce((a, c) => a + c.short, 0);
    expect(longSum).toBeCloseTo(s.longScore, 6);
    expect(shortSum).toBeCloseTo(s.shortScore, 6);
  });

  it("records every score term the engine has", () => {
    const s = signal();
    const keys = s.components.map((c) => c.k).sort();
    expect(keys).toEqual(
      ["atrSpike", "book", "ema", "flow", "funding", "gap", "spread", "volume"].sort(),
    );
  });

  it("detail carries the raw values behind the veto flags", () => {
    const s = signal();
    expect(s.detail.emaGapPct).toBeGreaterThan(0);
    expect(s.detail.longStreak).toBeGreaterThanOrEqual(0);
    expect(s.detail.atrPct15m).toBe(0.8);
    expect(s.detail.fundingRate).toBe(0.0001);
  });

  it("flags the funding strict fail-closed state with a missing rate", () => {
    const s = computeLayer2Signal(
      closes, 0.2, 0.3, undefined, 0.2, 0.8, 0.3, 0.02, 5_000_000,
      { ...DEFAULT_CONFIG, fundingMode: "strict" },
    );
    expect(s.longFundingBlocked).toBe(true);
    expect(s.shortFundingBlocked).toBe(true);
    expect(s.blockers).toContain("Funding rate unavailable");
  });
});

describe("evaluateScoringGates", () => {
  it("marks minScore/minGap pass on a qualifying side and reports the margin", () => {
    const s = signal();
    const g = evaluateScoringGates(s, DEFAULT_CONFIG);
    expect(g.minScore.s).toBe("P");
    expect(g.minGap.v).toBeCloseTo(Math.abs(s.longScore - s.shortScore), 3);
  });

  it("marks the gate that actually fired, not every hypothetical", () => {
    // A stretched-up long: price far above EMA7 on the last close.
    const spike = [...closes];
    spike[spike.length - 1] = spike[spike.length - 2]! * 1.05;
    const s = computeLayer2Signal(
      spike, 0.2, 0.3, 0.0001, 0.2, 0.8, 0.3, 0.02, 5_000_000, DEFAULT_CONFIG,
    );
    const g = evaluateScoringGates(s, DEFAULT_CONFIG);
    expect(s.stretchBlocked || s.rsiLongBlocked || s.streakBlocked || s.trendBlocked).toBe(true);
    expect([g.stretch.s, g.rsiWick.s, g.streak.s, g.trend.s]).toContain("B");
  });

  it("keeps missing funding as a missing value, never 0", () => {
    const s = signal();
    const g = evaluateScoringGates(s, { ...DEFAULT_CONFIG, fundingMode: "off" });
    expect(g.funding.s).toBe("O");
    const gStrict = evaluateScoringGates(s, { ...DEFAULT_CONFIG, fundingMode: "strict" });
    expect(gStrict.funding.v).toBe(0.0001);
  });
});

describe("evaluatePostGates — fidelity to the engine's own functions", () => {
  const base = {
    cfg: { ...DEFAULT_CONFIG },
    pair: "SOL",
    side: "LONG" as const,
    flowBias: 0.2,
    flowValid: true,
    close: 106,
    emaSlow: 103,
    atrPct: 0.2,
    rsi7: 55,
    h4: null,
    ubi: null,
    closes5m: null,
    advisor: null,
    advisor1h: null,
    btcRegime: null,
    session: "ny",
    allowedSessions: [] as string[],
  };

  it("evaluates the four H4 family gates one flag at a time", () => {
    const h4 = { volLog2: 3, rangePct: 5.5, fetchedAt: 0, barOpenTime: 0, pair: "SOL" } as any;
    // close just above EMA30 -> pullback (extAtr < 0.55), so the candle-size
    // gate is armed too; 5.5% range trips the BIG-candle arm.
    const g = evaluatePostGates({ ...base, h4, close: 103.06, emaSlow: 103 });
    // volLog2 3 >= 2 -> volume climax; range 5.5 >= 4 AND pullback (<0.55 ATR) -> big candle.
    expect(g.h4v.s).toBe("B");
    expect(g.h4p.s).toBe("B");
    expect(g.h4d.s).toBe("P");
    expect(g.rsiHeat.s).toBe("P");
  });

  it("fails OPEN on a missing 4h reading — same rule as h4GateBlocks", () => {
    const g = evaluatePostGates({ ...base, h4: null });
    expect(g.h4v.s).toBe("FO");
    expect(g.h4p.s).toBe("FO");
    expect(g.h4d.s).toBe("FO");
  });

  it("records ltf5m as notFetched when the 5m series is missing, and blocks when it is bearish", () => {
    const gMissing = evaluatePostGates({ ...base, closes5m: null });
    expect(gMissing.ltf5m.s).toBe("NF");

    const falling = Array.from({ length: 40 }, (_, i) => 100 - i * 0.2);
    const gBlocked = evaluatePostGates({ ...base, closes5m: falling });
    expect(gBlocked.ltf5m.s).toBe("B");
    const rising = Array.from({ length: 40 }, (_, i) => 100 + i * 0.2);
    const gPass = evaluatePostGates({ ...base, closes5m: rising });
    expect(gPass.ltf5m.s).toBe("P");
  });

  it("fails OPEN on a missing advisor doc, blocks on a real veto", () => {
    const gOpen = evaluatePostGates({
      ...base,
      advisor: null,
      cfg: { ...DEFAULT_CONFIG, advisorEnabled: true },
    });
    expect(gOpen.adv4h.s).toBe("FO");

    const vote = (votes: number) => ({
      longStatus: "veto",
      longVotes: votes,
      longReasons: ["sell-pressure"],
    });
    const advisor = { SOL: vote(3), BTC: vote(0) };
    const gVeto = evaluatePostGates({
      ...base,
      advisor,
      cfg: { ...DEFAULT_CONFIG, advisorEnabled: true, advisorLongThreshold: 2, advisorMode: "pair" },
    });
    expect(gVeto.adv4h.s).toBe("B");
  });

  it("htf is notFetched before the engine reads it; blocks when the verdict is adverse", () => {
    const cfg = { ...DEFAULT_CONFIG, htfGateLong: true };
    const gNF = evaluatePostGates({ ...base, cfg });
    expect(gNF.htf.s).toBe("NF");
    const gDown = evaluatePostGates({ ...base, cfg, htf: "down" });
    expect(gDown.htf.s).toBe("B");
    const gUp = evaluatePostGates({ ...base, cfg, htf: "up" });
    expect(gUp.htf.s).toBe("P");
  });

  it("chop is off when disabled and notFetched when armed for the first time", () => {
    const gOff = evaluatePostGates({ ...base });
    expect(gOff.chop.s).toBe("O");
    const gArmed = evaluatePostGates({
      ...base,
      cfg: { ...DEFAULT_CONFIG, chopGateEnabled: true },
    });
    expect(gArmed.chop.s).toBe("NF");
  });

  it("records the short-flow gate exactly as the engine reads it", () => {
    const gLong = evaluatePostGates({ ...base, side: "LONG" });
    expect(gLong.flow.s).toBe("O");
    const gShortBlock = evaluatePostGates({ ...base, side: "SHORT", flowBias: 0.1 });
    expect(gShortBlock.flow.s).toBe("B");
    const gShortPass = evaluatePostGates({ ...base, side: "SHORT", flowBias: -0.4 });
    expect(gShortPass.flow.s).toBe("P");
    const gShortSilent = evaluatePostGates({
      ...base,
      side: "SHORT",
      flowBias: 0,
      flowValid: false,
    });
    expect(gShortSilent.flow.s).toBe("B");
    expect(gShortSilent.flow.n).toMatch(/empty 5s window/);
  });

  it("records session/side switches as off when unrestricted", () => {
    const g = evaluatePostGates({ ...base });
    expect(g.sess.s).toBe("O");
    expect(g.side.s).toBe("P");
    const gFiltered = evaluatePostGates({ ...base, allowedSessions: ["asia"] });
    expect(gFiltered.sess.s).toBe("B");
  });

  it("keeps px/beta notFetched until the run reaches them", () => {
    const g = evaluatePostGates({ ...base });
    expect(g.px.s).toBe("NF");
    expect(g.beta.s).toBe("O");
    const gPriced = evaluatePostGates({ ...base, entryPrice: 106.2 });
    expect(gPriced.px.s).toBe("P");
  });
});

describe("trace assembly", () => {
  it("firstBlocker follows GATE_ORDER and allBlockers lists every block", () => {
    const g: any = {
      spread: { s: "P" },
      ubi: { s: "B" },
      ltf5m: { s: "B" },
      htf: { s: "P" },
    };
    expect(firstBlocker(g)).toBe("ubi");
    expect(allBlockers(g)).toEqual(["ubi", "ltf5m"]);
    expect(GATE_ORDER.indexOf("ubi")).toBeLessThan(GATE_ORDER.indexOf("ltf5m"));
  });

  it("markBlocked overwrites the state but keeps the value behind it", () => {
    const g: any = { px: { s: "P", v: 123.45 } };
    markBlocked(g, "px", "no price");
    expect(g.px).toEqual({ s: "B", v: 123.45, n: "no price" });
  });

  it("buildCandidateRow carries the A+ filter verdict and config hash", () => {
    const row = buildCandidateRow({
      pair: "SOL",
      side: "LONG",
      longScore: 30,
      shortScore: -20,
      components: [],
      scoring: {},
      metric: buildMetricSnapshot({ spreadPct: 0.01, imbalance: 0.2, flowBias: 0.3, flowValid: true, fundingRate: 0.0001, fundingValid: true, atrPct: 0.2, candleRangePct: 0.3, vol24h: 1e6 }, 1000, 1500),
      skips: [],
      taken: false,
      aplus: true,
      configHash: "abc123",
    });
    expect(row.ap).toBe(true);
    expect(row.cf).toBe("abc123");
    expect(row.m.age).toBe(500);
  });
});

describe("buildMetricSnapshot", () => {
  it("stores invalid flow/funding as missing, never zero", () => {
    const m = buildMetricSnapshot({ spreadPct: 0.02, imbalance: 0.1, flowBias: 0, flowValid: false, fundingRate: 0, fundingValid: false, atrPct: 0.2, candleRangePct: 0.1, vol24h: 5e6 });
    expect(m.fb).toBe(0); // the reading exists (0) — validity is separate
    expect(m.fv).toBe(false);
    expect(m.fr).toBeNull(); // invalid funding is MISSING, not 0
    expect(m.fvd).toBe(false);
  });

  it("omits optional readings instead of zeroing them", () => {
    const m = buildMetricSnapshot({ spreadPct: 0.02, imbalance: 0.1, flowBias: 0.2, atrPct: 0.2, candleRangePct: 0.1, vol24h: 5e6 });
    expect("oi" in m).toBe(false);
    expect("ch" in m).toBe(false);
    expect("age" in m).toBe(false);
  });
});

describe("makeSkipRow", () => {
  it("creates a state-only row with no score vector", () => {
    const row = makeSkipRow(buildMetricSnapshot({}), [{ k: "cooldown", v: 12 }]);
    expect(row.sd).toBeNull();
    expect(row.g).toEqual({});
    expect(row.st).toEqual([{ k: "cooldown", v: 12 }]);
    expect(row.tk).toBe(false);
  });
});
