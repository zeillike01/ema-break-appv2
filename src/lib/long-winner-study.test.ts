import * as fs from "node:fs";
import { describe, expect, it } from "vitest";
import {
  LONG_GATES,
  STAMP_COLUMNS,
  auc,
  aucZ,
  detectBook,
  isWin,
  mean,
  median,
  realizedR,
  selectLongs,
  stampCoverage,
  summarize,
  type Row,
} from "./long-winner-study";

// A reduced-field projection of the 2026-11-21 paper cohort (708 rows → the 255
// closed LONGs), keeping only what the base numbers and gate J are computed
// from. The published study is the reference; these assertions are what stops
// the ported statistics from drifting.
const fixture: Row[] = JSON.parse(
  fs.readFileSync(new URL("./__fixtures__/long-winner-cohort.json", import.meta.url), "utf8"),
);
const longs = selectLongs(fixture);

describe("LONG study base numbers", () => {
  it("selects exactly the closed LONG population the study reported", () => {
    expect(fixture).toHaveLength(255);
    expect(longs).toHaveLength(255);
    expect(longs.every((r) => isWin(r) || realizedR(r) <= 0)).toBe(true);
  });

  it("pins the whole-book base rates", () => {
    const s = summarize(longs);
    expect(s.n).toBe(255);
    expect(s.wins).toBe(62);
    expect(s.winRate).toBeCloseTo(0.2431, 4); // 24.3%
    expect(s.avgR).toBeCloseTo(-0.3998, 4); // -0.400R
    expect(s.sumR).toBeCloseTo(-101.951, 3); // -102.0R
    expect(s.pnl).toBeCloseTo(-196.469, 2); // -$196.47
    expect(s.stops).toBe(193);
    expect(s.stopRate).toBeCloseTo(0.7569, 4); // 75.7%
    expect(s.medianMfe).toBeCloseTo(0.7844, 3); // 0.78R
    expect(s.medianCapture).toBeCloseTo(-1.2999, 3);
    expect(s.medianBars).toBe(17);
  });

  it("pins the BTC-trend split that motivated the LONG veto question", () => {
    const up = longs.filter((r) => r.btcTrendAtEntry === "up");
    const sum = summarize(up);
    expect(sum.n).toBe(93);
    expect(sum.winRate).toBeCloseTo(0.1075, 4); // 10.8%
    expect(sum.avgR).toBeCloseTo(-0.7547, 4); // -0.755R
  });

  it("pins the worst BTC × pair-1H cohort cell", () => {
    const cell = longs.filter((r) => r.btcTrendAtEntry === "up" && r.htfTrend1h === "down");
    const sum = summarize(cell);
    expect(sum.n).toBe(53);
    expect(sum.winRate).toBeCloseTo(0.0377, 4); // 3.8%
    expect(sum.avgR).toBeCloseTo(-0.9135, 4); // -0.914R
  });

  it("pins gate J, the best counterfactual stack (still not a promotion)", () => {
    const gate = LONG_GATES.find((g) => g.name.startsWith("J)"))!;
    const keep = longs.filter(gate.keep);
    const sum = summarize(keep);
    expect(sum.n).toBe(34);
    expect(sum.winRate).toBeCloseTo(0.3824, 4); // 38.2%
    expect(sum.avgR).toBeCloseTo(-0.0283, 4); // -0.028R
    expect(sum.avgR!).toBeLessThan(0);
  });
});

describe("4H stamp coverage", () => {
  it("reports zero for every column on the 2026-11-21 cohort", () => {
    const cover = stampCoverage(longs);
    expect(cover.n).toBe(255);
    expect(cover.columns.map((c) => c.column)).toEqual([...STAMP_COLUMNS]);
    for (const c of cover.columns) {
      expect(c.n).toBe(0);
      expect(c.share).toBe(0);
    }
    expect(cover.complete).toBe(0);
    expect(cover.partial).toBe(0);
  });

  it("reports a share, not block-live, when only one row is stamped", () => {
    const one = longs.map((r, i) =>
      i === 0
        ? { ...r, btcEma8_4h: 1, btcEma75_4h: 1, btcClose4h: 1, htfClose4h: 1, htfEma8_4h: 1, htfEma75_4h: 1 }
        : r,
    );
    const cover = stampCoverage(one);
    expect(cover.complete).toBe(1);
    expect(cover.partial).toBe(1);
    for (const c of cover.columns) {
      expect(c.n).toBe(1);
      expect(c.share).toBeCloseTo(1 / 255, 8);
    }
  });
});

describe("book label", () => {
  it("reads a paper dump as PAPER", () => {
    expect(detectBook(fixture)).toBe("PAPER");
  });

  it("reads a live dump as LIVE, not the old default PAPER", () => {
    const live: Row[] = [
      { type: "LONG", status: "closed", realizedR: 1, positionId: "p1", volContracts: 12, notionalUsd: 50 },
      { type: "SHORT", status: "closed", realizedR: -1, positionId: "p2", volContracts: 9, notionalUsd: 40 },
    ];
    expect(detectBook(live)).toBe("LIVE");
  });

  it("says UNKNOWN rather than guessing when the rows identify neither book", () => {
    expect(detectBook([{ type: "LONG", status: "closed", realizedR: 1 }])).toBe("UNKNOWN");
    expect(detectBook([])).toBe("UNKNOWN");
  });

  it("follows the majority on a mixed dump, and gives up on a tie", () => {
    const paper: Row = { type: "LONG", status: "closed", realizedR: 1, book: "layer2" };
    const live: Row = { type: "LONG", status: "closed", realizedR: 1, positionId: "p" };
    expect(detectBook([paper, paper, live])).toBe("PAPER");
    expect(detectBook([paper, live])).toBe("UNKNOWN");
  });
});

describe("statistics primitives", () => {
  it("counts AUC ties at 0.5 instead of inventing separation", () => {
    expect(auc([1, 1], [1, 1])).toBe(0.5);
    expect(auc([2, 3], [1, 1])).toBe(1);
    expect(auc([1, 1], [2, 3])).toBe(0);
    expect(auc([], [1])).toBeNull();
  });

  it("reports z ≈ 0 for a pinned feature, as longScore was on the cohort", () => {
    const winners = longs.filter(isWin).map((r) => Number(r.longScore));
    const losers = longs.filter((r) => !isWin(r)).map((r) => Number(r.longScore));
    const a = auc(winners, losers)!;
    expect(a).toBeCloseTo(0.5, 1);
    expect(Math.abs(aucZ(a, winners.length, losers.length)!)).toBeLessThan(0.5);
  });

  it("keeps mean and median honest on tiny samples", () => {
    expect(mean([])).toBeNull();
    expect(median([])).toBeNull();
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(mean([1, 2, 3])).toBe(2);
  });
});
