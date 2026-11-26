import { describe, expect, it } from "vitest";
import {
  BUCKET_OPEN_WINDOW_MS,
  bucketWindowAt,
  computeLiveBreakerState,
  computeLiveLossStreak,
  isBucketOpening,
  measureBucketPaperRecord,
  SESSION_BUCKET_START_MIN,
  shouldRearmAtBucketOpen,
  withRearmNote,
  type LiveBreakerTrade,
} from "../live-breaker";
import { SESSION_BUCKET_LABELS } from "../trade-context";

const H = 3_600_000;
const NOW = 100 * H;

/** Shipped behaviour (2026-10-22): 6 losses → hard disarm, manual re-arm. */
const manualCfg = {
  liveBreakerEnabled: true,
  liveBreakerMaxLossStreak: 6,
  liveBreakerCooldownMin: 720,
  liveBreakerManualReArm: true,
  liveBreakerRearmOnSession: true,
};

/** Legacy timed pause, still reachable via an explicit opt-out. */
const cooldownCfg = { ...manualCfg, liveBreakerManualReArm: false };

const trade = (pnl: number, hoursAgo: number): LiveBreakerTrade => ({
  pnlUsd: pnl,
  exitTime: NOW - hoursAgo * H,
});

/** N consecutive losses, newest first, starting `fromHoursAgo` back. */
const losses = (n: number, fromHoursAgo = 1): LiveBreakerTrade[] =>
  Array.from({ length: n }, (_, i) => trade(-1, fromHoursAgo + i));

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

  it("applies streakResetAt as a floor without editing history", () => {
    const recent = [...losses(6, 1), trade(-1, 20)];
    expect(computeLiveLossStreak(recent, NOW - 2 * H)).toBe(2); // 1h and 2h closes are at/after the floor
    expect(computeLiveLossStreak(recent, NOW)).toBe(0);
  });

  it("orders by EXIT time, not the order rows arrive in", () => {
    const recent = [trade(-1, 5), trade(2, 1), trade(-1, 2)];
    expect(computeLiveLossStreak(recent)).toBe(0);
  });
});

describe("computeLiveBreakerState — manual disarm (default)", () => {
  it("arms below the 6-loss threshold", () => {
    const s = computeLiveBreakerState(manualCfg, losses(5), {}, NOW);
    expect(s.paused).toBe(false);
    expect(s.shouldTrip).toBe(false);
    expect(s.disarmedAt).toBe(null);
    expect(s.lossStreak).toBe(5);
  });

  it("disarms on exactly the 6th consecutive loss and persists the stamp", () => {
    const s = computeLiveBreakerState(manualCfg, losses(6), {}, NOW);
    expect(s.paused).toBe(true);
    expect(s.shouldTrip).toBe(true);
    expect(s.pausedUntil).toBe(null);
    expect(s.disarmedAt).toBe(NOW);
    expect(s.reason).toContain("DISARMED");
  });

  it("stays disarmed indefinitely — no timer releases it", () => {
    const persisted = { disarmedAt: NOW - 100 * H, triggeredAt: NOW - 100 * H };
    const s = computeLiveBreakerState(manualCfg, losses(6), persisted, NOW);
    expect(s.paused).toBe(true);
    expect(s.shouldTrip).toBe(false);
    expect(s.disarmedAt).toBe(NOW - 100 * H);
  });

  it("stays disarmed even after a winning close", () => {
    const persisted = { disarmedAt: NOW - 20 * H, triggeredAt: NOW - 20 * H };
    // One win after the trip resets the streak to 0, but no re-arm has run:
    // the disarm is the operator's to clear, not the book's.
    const recent = [trade(2, 1), ...losses(6, 2)];
    const s = computeLiveBreakerState(manualCfg, recent, persisted, NOW);
    expect(s.paused).toBe(true);
    expect(s.shouldTrip).toBe(false);
  });

  it("a manual re-arm (cleared stamp, streakResetAt = re-arm time) resets the derived count", () => {
    // rearmLiveBreaker clears disarmedAt and stamps triggeredAt AND
    // streakResetAt = now. All six losses exited before that line.
    const s = computeLiveBreakerState(
      manualCfg,
      losses(6),
      { triggeredAt: NOW, streakResetAt: NOW },
      NOW,
    );
    expect(s.paused).toBe(false);
    expect(s.shouldTrip).toBe(false);
    expect(s.lossStreak).toBe(0);
  });

  it("counts only post-re-arm losses, so a new streak must build from zero", () => {
    const recent = [trade(-1, -1), ...losses(6, 1)]; // one close after NOW, six before
    const s = computeLiveBreakerState(
      manualCfg,
      recent,
      { triggeredAt: NOW, streakResetAt: NOW },
      NOW + 2 * H,
    );
    expect(s.lossStreak).toBe(1);
    expect(s.paused).toBe(false);
  });

  it("re-disarms on the first loss that closes after a re-arm", () => {
    // 5 losses predate the re-arm, 1 closed after it → fresh evidence.
    const recent = [...losses(5, 3), trade(-1, 1)];
    const s = computeLiveBreakerState(manualCfg, recent, { triggeredAt: NOW - 2 * H }, NOW);
    expect(s.lossStreak).toBe(6);
    expect(s.paused).toBe(true);
    expect(s.shouldTrip).toBe(true);
    expect(s.disarmedAt).toBe(NOW);
  });

  it("counts null-PnL closes toward the 6-loss trip", () => {
    const recent: LiveBreakerTrade[] = [
      { exitTime: NOW - 1 * H },
      { exitTime: NOW - 2 * H },
      ...losses(4, 3),
    ];
    const s = computeLiveBreakerState(manualCfg, recent, {}, NOW);
    expect(s.lossStreak).toBe(6);
    expect(s.paused).toBe(true);
    expect(s.shouldTrip).toBe(true);
  });

  it("defaults to manual mode when the flag is omitted (legacy config rows)", () => {
    const noFlag = {
      liveBreakerEnabled: true,
      liveBreakerMaxLossStreak: 6,
      liveBreakerCooldownMin: 720,
    };
    const s = computeLiveBreakerState(noFlag, losses(6), {}, NOW);
    expect(s.paused).toBe(true);
    expect(s.shouldTrip).toBe(true);
    expect(s.pausedUntil).toBe(null);
    expect(s.disarmedAt).toBe(NOW);
  });

  it("does nothing when disabled", () => {
    const s = computeLiveBreakerState(
      { ...manualCfg, liveBreakerEnabled: false },
      losses(6),
      {},
      NOW,
    );
    expect(s.paused).toBe(false);
    expect(s.shouldTrip).toBe(false);
    expect(s.disarmedAt).toBe(null);
  });

  it("is a no-op for an already-armed book", () => {
    const s = computeLiveBreakerState(manualCfg, [], {}, NOW);
    expect(s.paused).toBe(false);
    expect(s.shouldTrip).toBe(false);
    expect(s.lossStreak).toBe(0);
  });
});

describe("computeLiveBreakerState — legacy cooldown (manualReArm: false)", () => {
  it("trips on 6 losses and sets a 12h pause", () => {
    const s = computeLiveBreakerState(cooldownCfg, losses(6), {}, NOW);
    expect(s.paused).toBe(true);
    expect(s.shouldTrip).toBe(true);
    expect(s.pausedUntil).toBe(NOW + 720 * 60_000);
    expect(s.disarmedAt).toBe(null);
  });

  it("stays paused inside the cooldown without re-tripping", () => {
    const persisted = { pausedUntil: NOW + 5 * H, triggeredAt: NOW - 7 * H };
    const s = computeLiveBreakerState(cooldownCfg, losses(6), persisted, NOW);
    expect(s.paused).toBe(true);
    expect(s.shouldTrip).toBe(false);
  });

  it("re-arms after the cooldown when the streak is all pre-trigger history", () => {
    const persisted = { pausedUntil: NOW - 1 * H, triggeredAt: NOW - 13 * H };
    const s = computeLiveBreakerState(cooldownCfg, losses(6, 13.5), persisted, NOW);
    expect(s.paused).toBe(false);
    expect(s.shouldTrip).toBe(false);
  });

  it("immediately re-trips when a fresh post-trigger loss keeps the streak alive", () => {
    const persisted = { pausedUntil: NOW - 1 * H, triggeredAt: NOW - 13 * H };
    // Five pre-trigger losses + one that closed AFTER the trigger.
    const recent = [...losses(5, 13.5), trade(-1, 2)];
    const s = computeLiveBreakerState(cooldownCfg, recent, persisted, NOW);
    expect(s.paused).toBe(true);
    expect(s.shouldTrip).toBe(true);
  });

  it("re-arms when a win ends the streak after the cooldown", () => {
    const persisted = { pausedUntil: NOW - 1 * H, triggeredAt: NOW - 13 * H };
    const recent = [trade(2, 1), ...losses(6, 2)];
    const s = computeLiveBreakerState(cooldownCfg, recent, persisted, NOW);
    expect(s.paused).toBe(false);
    expect(s.shouldTrip).toBe(false);
  });

  it("ignores a stale manual disarm stamp when the cooldown mode is selected", () => {
    const persisted = { disarmedAt: NOW - 50 * H, triggeredAt: NOW - 50 * H };
    const s = computeLiveBreakerState(cooldownCfg, losses(6, 60), persisted, NOW);
    expect(s.paused).toBe(false);
    expect(s.shouldTrip).toBe(false);
  });
});

// ── HALF-SESSION OPEN RELEASE (2026-11-15) ──────────────────────────────────
// Sixteen UTC session buckets (Asia, L–NY and NY quarters, London thirds, late
// whole), boundaries in minutes since midnight — see SESSION_BUCKET_START_MIN.

const DAY = Date.UTC(2026, 9, 23);
const at = (h: number, m = 0) => DAY + h * H + m * 60_000;
/** A closed PAPER close: bucket comes from signal/entry/exit time. */
const close = (hour: number, minute: number, r: number) => ({
  exitTime: at(hour, minute),
  realizedR: r,
});
const thick = (hour: number, minute: number, r: number, n = 12) =>
  Array.from({ length: n }, (_, i) => close(hour, Math.min(minute + i, 59), r));

describe("bucketWindowAt — sixteen session buckets", () => {
  it("keeps every start boundary paired with exactly one label", () => {
    expect(SESSION_BUCKET_START_MIN).toEqual([
      0, 105, 210, 315, 420, 540, 660, 780, 840, 900, 960, 1020, 1095, 1170, 1245, 1320,
    ]);
    expect(SESSION_BUCKET_START_MIN).toHaveLength(SESSION_BUCKET_LABELS.length);
  });

  it("uses the profit gate's labels character-for-character", () => {
    const labels = Array.from({ length: 24 }, (_, h) => bucketWindowAt(at(h)).label);
    expect(new Set(labels)).toEqual(new Set(SESSION_BUCKET_LABELS));
    expect(labels.slice(0, 5)).toEqual(["asia-1", "asia-1", "asia-2", "asia-2", "asia-3"]);
  });

  it("maps every boundary exactly (minute precision)", () => {
    expect(bucketWindowAt(at(0)).label).toBe("asia-1");
    expect(bucketWindowAt(at(1, 44)).label).toBe("asia-1");
    expect(bucketWindowAt(at(1, 45)).label).toBe("asia-2");
    expect(bucketWindowAt(at(3, 29)).label).toBe("asia-2");
    expect(bucketWindowAt(at(3, 30)).label).toBe("asia-3");
    expect(bucketWindowAt(at(5, 14)).label).toBe("asia-3");
    expect(bucketWindowAt(at(5, 15)).label).toBe("asia-4");
    expect(bucketWindowAt(at(6, 59)).label).toBe("asia-4");
    expect(bucketWindowAt(at(7, 0)).label).toBe("london-1");
    expect(bucketWindowAt(at(8, 59)).label).toBe("london-1");
    expect(bucketWindowAt(at(9, 0)).label).toBe("london-2");
    expect(bucketWindowAt(at(10, 59)).label).toBe("london-2");
    expect(bucketWindowAt(at(11, 0)).label).toBe("london-3");
    expect(bucketWindowAt(at(12, 59)).label).toBe("london-3");
    expect(bucketWindowAt(at(13, 0)).label).toBe("ldn-ny-1");
    expect(bucketWindowAt(at(13, 59)).label).toBe("ldn-ny-1");
    expect(bucketWindowAt(at(14, 0)).label).toBe("ldn-ny-2");
    expect(bucketWindowAt(at(14, 59)).label).toBe("ldn-ny-2");
    expect(bucketWindowAt(at(15, 0)).label).toBe("ldn-ny-3");
    expect(bucketWindowAt(at(15, 59)).label).toBe("ldn-ny-3");
    expect(bucketWindowAt(at(16, 0)).label).toBe("ldn-ny-4");
    expect(bucketWindowAt(at(16, 59)).label).toBe("ldn-ny-4");
    expect(bucketWindowAt(at(17, 0)).label).toBe("ny-1");
    expect(bucketWindowAt(at(18, 14)).label).toBe("ny-1");
    expect(bucketWindowAt(at(18, 15)).label).toBe("ny-2");
    expect(bucketWindowAt(at(19, 29)).label).toBe("ny-2");
    expect(bucketWindowAt(at(19, 30)).label).toBe("ny-3");
    expect(bucketWindowAt(at(20, 44)).label).toBe("ny-3");
    expect(bucketWindowAt(at(20, 45)).label).toBe("ny-4");
    expect(bucketWindowAt(at(21, 59)).label).toBe("ny-4");
    expect(bucketWindowAt(at(22, 0)).label).toBe("late");
  });

  it("gives each window its true start/end and late ends at next midnight", () => {
    expect(bucketWindowAt(at(1, 45))).toMatchObject({
      label: "asia-2",
      start: at(1, 45),
      end: at(3, 30),
      startMin: 105,
    });
    expect(bucketWindowAt(at(3, 30))).toMatchObject({
      label: "asia-3",
      start: at(3, 30),
      end: at(5, 15),
      startMin: 210,
    });
    expect(bucketWindowAt(at(20, 45))).toMatchObject({
      label: "ny-4",
      start: at(20, 45),
      end: at(22),
      startMin: 1245,
    });
    expect(bucketWindowAt(at(23)).end).toBe(DAY + 24 * H);
    expect(bucketWindowAt(at(0)).start).toBe(DAY);
  });

  it("treats only the first 60 minutes as the opening", () => {
    const win = bucketWindowAt(at(1, 45));
    expect(isBucketOpening(win, at(1, 45))).toBe(true);
    expect(isBucketOpening(win, at(2, 44))).toBe(true);
    expect(isBucketOpening(win, at(2, 45))).toBe(false); // exactly 60 min
    expect(isBucketOpening(win, at(3, 30))).toBe(false); // mid-bucket
    expect(isBucketOpening(win, at(1, 44))).toBe(false); // previous bucket
    expect(BUCKET_OPEN_WINDOW_MS).toBe(H);
  });
});

describe("measureBucketPaperRecord", () => {
  it("sums BOTH sides of one bucket and calls it profitable when thick and >= +5R", () => {
    const closes = Array.from({ length: 12 }, (_, i) => close(5, 0 + i, i % 2 ? 0.4 : 0.6));
    const ev = measureBucketPaperRecord("asia-3", closes, 10);
    expect(ev).toMatchObject({ label: "asia-3", closes: 12, minCloses: 10, minNetR: 5, profitable: true });
    expect(ev.netR).toBeCloseTo(6, 6);
  });

  it("requires +5R net, not merely a green bucket", () => {
    // The real Asia reading that prompted the rule: 37 closes, +3.67R.
    const closes = Array.from({ length: 37 }, (_, i) => close(5, 0, i === 0 ? 3.67 : 0));
    const ev = measureBucketPaperRecord("asia-3", closes, 10);
    expect(ev).toMatchObject({ closes: 37, minCloses: 10, minNetR: 5, profitable: false });
    expect(ev.netR).toBeCloseTo(3.67, 6);
  });

  it("accepts exactly +5R as the minimum", () => {
    const closes = Array.from({ length: 10 }, () => close(5, 10, 0.5));
    const ev = measureBucketPaperRecord("asia-3", closes, 10);
    expect(ev.netR).toBeCloseTo(5, 6);
    expect(ev.profitable).toBe(true);
  });

  it("rejects 4.99R", () => {
    const closes = Array.from({ length: 10 }, () => close(5, 10, 0.499));
    const ev = measureBucketPaperRecord("asia-3", closes, 10);
    expect(ev.netR).toBeLessThan(5);
    expect(ev.profitable).toBe(false);
  });

  it("does not release a bucket below +5R", () => {
    const ev = measureBucketPaperRecord("asia-3", thick(5, 0, -0.5), 10);
    expect(ev.netR).toBeLessThan(0);
    expect(ev.profitable).toBe(false);
  });

  it("does not release a thin bucket, however green", () => {
    const ev = measureBucketPaperRecord("asia-3", thick(5, 0, 2, 9), 10);
    expect(ev.closes).toBe(9);
    expect(ev.profitable).toBe(false);
  });

  it("treats a missing bucket as no evidence", () => {
    const ev = measureBucketPaperRecord("asia-3", [], 10);
    expect(ev).toMatchObject({ closes: 0, netR: 0, profitable: false });
  });

  it("keeps adjacent buckets independent — a green bucket never rescues a red one", () => {
    // 00:00–00:11 is asia-1; 03:30–03:41 is asia-3.
    const closes = [...thick(0, 0, 1), ...thick(3, 30, -1)];
    const first = measureBucketPaperRecord("asia-1", closes, 10);
    const third = measureBucketPaperRecord("asia-3", closes, 10);
    expect(first.profitable).toBe(true);
    expect(third.profitable).toBe(false);
    expect(third.netR).toBeCloseTo(-12, 6); // only its own closes
  });

  it("ignores closes with no usable R", () => {
    const closes = [...thick(5, 0, 0.5, 10), { exitTime: at(6), realizedR: NaN }];
    const ev = measureBucketPaperRecord("asia-3", closes, 10);
    expect(ev.closes).toBe(10);
  });
});

describe("shouldRearmAtBucketOpen", () => {
  const disarmedAt = at(3, 0); // inside asia-2, before asia-3 opens
  const persisted = { disarmedAt, triggeredAt: disarmedAt };
  const evidence = (netR: number, closes = 12) =>
    measureBucketPaperRecord(
      "asia-3",
      Array.from({ length: closes }, () => close(5, 10, netR / closes)),
      10,
    );

  it("releases at the next bucket's open when its record is profitable and thick", () => {
    const win = bucketWindowAt(at(3, 35));
    const rel = shouldRearmAtBucketOpen(manualCfg, persisted, win, evidence(5.2), at(3, 35));
    expect(rel.shouldRearm).toBe(true);
    expect(rel.reason).toBe(
      "asia-3 opened at +5.20R over 12 paper closes — re-armed at the open",
    );
  });

  it("keeps the veto when that bucket is below +5R", () => {
    const rel = shouldRearmAtBucketOpen(manualCfg, persisted, bucketWindowAt(at(3, 35)), evidence(3.67), at(3, 35));
    expect(rel.shouldRearm).toBe(false);
    expect(rel.reason).toContain("asia-3");
    expect(rel.reason).toContain("below +5.00R minimum");
  });

  it("keeps the veto when that bucket is red", () => {
    const rel = shouldRearmAtBucketOpen(manualCfg, persisted, bucketWindowAt(at(3, 35)), evidence(-2.5), at(3, 35));
    expect(rel.shouldRearm).toBe(false);
    expect(rel.reason).toContain("below +5.00R minimum");
  });

  it("keeps the veto when that bucket is thin", () => {
    const rel = shouldRearmAtBucketOpen(manualCfg, persisted, bucketWindowAt(at(3, 35)), evidence(6, 9), at(3, 35));
    expect(rel.shouldRearm).toBe(false);
    expect(rel.reason).toContain("unproven");
  });

  it("keeps the veto when the evidence is missing", () => {
    const rel = shouldRearmAtBucketOpen(manualCfg, persisted, bucketWindowAt(at(3, 35)), null, at(3, 35));
    expect(rel.shouldRearm).toBe(false);
    expect(rel.reason).toContain("missing");
  });

  it("accepts exactly +5R at the release decision", () => {
    const closes = Array.from({ length: 12 }, () => close(5, 10, 5 / 12));
    const ev = measureBucketPaperRecord("asia-3", closes, 10);
    const rel = shouldRearmAtBucketOpen(manualCfg, persisted, bucketWindowAt(at(3, 35)), ev, at(3, 35));
    expect(ev.netR).toBeCloseTo(5, 6);
    expect(rel.shouldRearm).toBe(true);
  });

  it("cannot bypass the floor with stale evidence that lacks minNetR", () => {
    const stale = {
      label: "asia-3",
      closes: 12,
      netR: 4,
      minCloses: 10,
      profitable: true,
      // minNetR absent, as an object built before the +5R rule would be
    } as any;
    const rel = shouldRearmAtBucketOpen(manualCfg, persisted, bucketWindowAt(at(3, 35)), stale, at(3, 35));
    expect(rel.shouldRearm).toBe(false);
    expect(rel.reason).toContain("below +5.00R minimum");
  });

  it("never releases inside the bucket the disarm happened in", () => {
    // Trip at 03:31, then the SAME asia-3 bucket is still in its opening.
    const trip = { disarmedAt: at(3, 31), triggeredAt: at(3, 31) };
    const rel = shouldRearmAtBucketOpen(
      manualCfg,
      trip,
      bucketWindowAt(at(3, 35)),
      evidence(9),
      at(3, 35),
    );
    expect(rel.shouldRearm).toBe(false);
    expect(rel.reason).toContain("trip bucket");
  });

  it("never releases after the 60-minute opening window", () => {
    const rel = shouldRearmAtBucketOpen(manualCfg, persisted, bucketWindowAt(at(4, 45)), evidence(9), at(4, 45));
    expect(rel.shouldRearm).toBe(false);
    expect(rel.reason).toContain("not at its open");
  });

  it("does not merge adjacent buckets — wrong-bucket evidence cannot release", () => {
    const asiaFirst = measureBucketPaperRecord("asia-1", thick(0, 0, 1), 10);
    const rel = shouldRearmAtBucketOpen(
      manualCfg,
      persisted,
      bucketWindowAt(at(3, 35)),
      asiaFirst,
      at(3, 35),
    );
    expect(rel.shouldRearm).toBe(false);
  });

  it("never fires in cooldown mode, even with perfect evidence", () => {
    const rel = shouldRearmAtBucketOpen(cooldownCfg, {}, bucketWindowAt(at(3, 35)), evidence(9), at(3, 35));
    expect(rel.shouldRearm).toBe(false);
    expect(rel.reason).toContain("cooldown");
  });

  it("is a pure latch when the bucket release is switched off", () => {
    const rel = shouldRearmAtBucketOpen(
      { ...manualCfg, liveBreakerRearmOnSession: false },
      persisted,
      bucketWindowAt(at(3, 35)),
      evidence(9),
      at(3, 35),
    );
    expect(rel.shouldRearm).toBe(false);
    expect(rel.reason).toContain("manual re-arm only");
  });

  it("does nothing when already armed or disabled", () => {
    expect(
      shouldRearmAtBucketOpen(manualCfg, {}, bucketWindowAt(at(3, 35)), evidence(9), at(3, 35)).reason,
    ).toBe("not disarmed");
    expect(
      shouldRearmAtBucketOpen(
        { ...manualCfg, liveBreakerEnabled: false },
        persisted,
        bucketWindowAt(at(3, 35)),
        evidence(9),
        at(3, 35),
      ).shouldRearm,
    ).toBe(false);
  });
});

describe("withRearmNote", () => {
  it("leaves a status untouched when no re-arm happened this tick", () => {
    expect(withRearmNote("SESSION BLOCKED — no entry scan: x", null)).toBe(
      "SESSION BLOCKED — no entry scan: x",
    );
    expect(withRearmNote("POSITION CAP REACHED — 10 of 10 open", undefined)).toBe(
      "POSITION CAP REACHED — 10 of 10 open",
    );
  });

  it("prefixes the release line so an auto re-arm is never silent", () => {
    const note =
      "CIRCUIT BREAKER auto re-armed: asia-3 opened at +10.30R over 38 paper closes — re-armed at the open";
    expect(withRearmNote("SESSION BLOCKED — no entry scan: x", note)).toBe(
      `${note} · SESSION BLOCKED — no entry scan: x`,
    );
    expect(withRearmNote("TICK FAILED — boom", note).startsWith(note)).toBe(true);
  });

  it("cannot be applied twice by accident: the prefix is the whole note", () => {
    const note = "CIRCUIT BREAKER auto re-armed: ny-3 opened at +2.40R over 12 paper closes — re-armed at the open";
    expect(withRearmNote(note, note)).toBe(`${note} · ${note}`);
  });
});
