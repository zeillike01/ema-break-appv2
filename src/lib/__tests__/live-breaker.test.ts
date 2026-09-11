import { describe, expect, it } from "vitest";
import {
  computeLiveLossStreak,
  computeLiveBreakerState,
  type LiveBreakerTrade,
} from "../live-breaker";

const H = 3_600_000;
const NOW = 100 * H;

const cfg = {
  liveBreakerEnabled: true,
  liveBreakerMaxLossStreak: 3,
  liveBreakerCooldownMin: 720, // 12h
};

const trade = (pnl: number, hoursAgo: number): LiveBreakerTrade => ({
  pnlUsd: pnl,
  exitTime: NOW - hoursAgo * H,
});

describe("computeLiveLossStreak", () => {
  it("counts consecutive losses newest-first", () => {
    expect(computeLiveLossStreak([trade(-1, 1), trade(-1, 2), trade(-1, 3)])).toBe(3);
  });

  it("stops at a win", () => {
    expect(computeLiveLossStreak([trade(-1, 1), trade(2, 2), trade(-1, 3)])).toBe(1);
  });

  it("counts unreconciled (null pnl) rows as losses (conservative)", () => {
    // Audit fix 2026-09-11: an unknown-PnL close must never hide a real loss.
    expect(computeLiveLossStreak([trade(-1, 1), { exitTime: NOW - 2 * H }, trade(-1, 3)])).toBe(3);
  });

  it("a confirmed win still ends the streak even after a null row", () => {
    expect(computeLiveLossStreak([trade(2, 1), { exitTime: NOW - 2 * H }, trade(-1, 3)])).toBe(0);
  });

  it("returns 0 for an empty book", () => {
    expect(computeLiveLossStreak([])).toBe(0);
  });
});

describe("computeLiveBreakerState", () => {
  it("does not pause below the streak threshold", () => {
    const s = computeLiveBreakerState(cfg, [trade(-1, 1), trade(-1, 2)], {}, NOW);
    expect(s.paused).toBe(false);
    expect(s.shouldTrip).toBe(false);
  });

  it("trips on 3 consecutive losses and sets a 12h pause", () => {
    const s = computeLiveBreakerState(
      cfg,
      [trade(-1, 1), trade(-1, 2), trade(-1, 3)],
      {},
      NOW,
    );
    expect(s.paused).toBe(true);
    expect(s.shouldTrip).toBe(true);
    expect(s.pausedUntil).toBe(NOW + 720 * 60_000);
  });

  it("stays paused inside the cooldown without re-tripping", () => {
    const persisted = { pausedUntil: NOW + 5 * H, triggeredAt: NOW - 7 * H };
    const s = computeLiveBreakerState(
      cfg,
      [trade(-1, 1), trade(-1, 2), trade(-1, 3)],
      persisted,
      NOW,
    );
    expect(s.paused).toBe(true);
    expect(s.shouldTrip).toBe(false);
  });

  it("re-arms after the cooldown when the streak is all pre-trigger history", () => {
    const persisted = { pausedUntil: NOW - 1 * H, triggeredAt: NOW - 13 * H };
    // All three losses closed BEFORE the trigger → cooldown already served.
    const s = computeLiveBreakerState(
      cfg,
      [trade(-1, 13.5), trade(-1, 14), trade(-1, 14.5)],
      persisted,
      NOW,
    );
    expect(s.paused).toBe(false);
    expect(s.shouldTrip).toBe(false);
  });

  it("immediately re-trips when a fresh post-trigger loss keeps the streak alive", () => {
    const persisted = { pausedUntil: NOW - 1 * H, triggeredAt: NOW - 13 * H };
    // Two pre-trigger losses + one that closed AFTER the trigger → fresh evidence.
    const s = computeLiveBreakerState(
      cfg,
      [trade(-1, 2), trade(-1, 13.5), trade(-1, 14)],
      persisted,
      NOW,
    );
    expect(s.paused).toBe(true);
    expect(s.shouldTrip).toBe(true);
  });

  it("re-arms when a win ends the streak after the cooldown", () => {
    const persisted = { pausedUntil: NOW - 1 * H, triggeredAt: NOW - 13 * H };
    const s = computeLiveBreakerState(
      cfg,
      [trade(2, 1), trade(-1, 2), trade(-1, 3)],
      persisted,
      NOW,
    );
    expect(s.paused).toBe(false);
    expect(s.shouldTrip).toBe(false);
  });

  it("trips on null-PnL closes when they follow real losses", () => {
    const s = computeLiveBreakerState(
      cfg,
      [trade(-1, 1), { exitTime: NOW - 2 * H }, { exitTime: NOW - 3 * H }],
      {},
      NOW,
    );
    expect(s.lossStreak).toBe(3);
    expect(s.paused).toBe(true);
    expect(s.shouldTrip).toBe(true);
  });

  it("does nothing when disabled", () => {
    const s = computeLiveBreakerState(
      { ...cfg, liveBreakerEnabled: false },
      [trade(-1, 1), trade(-1, 2), trade(-1, 3)],
      {},
      NOW,
    );
    expect(s.paused).toBe(false);
    expect(s.shouldTrip).toBe(false);
  });
});
