/**
 * LIVE OWNERSHIP — unit tests for the stable-owner-key normalization and the
 * take-over guard (src/lib/live-owner.ts).
 *
 * These rules decide who may arm a REAL-MONEY book, so each branch is pinned:
 * a regression here either locks the operator out of their own account or,
 * worse, lets a different signed-in visitor take it over.
 */
import { describe, it, expect } from "vitest";
import {
  liveOwnerKey,
  isLiveOwner,
  liveClaimBlockedReason,
  LIVE_OWNER_MISMATCH_MESSAGE,
} from "../live-owner";

// The real shape observed on this deployment: a per-session anonymous id
// joined by "|" to the stable platform id.
const LOCAL_ID = "jx7e38pnaw4k8sn0f0mgpbndw58f304y";
const PLATFORM_ID = "jh74fcv5xanfkct34ast1563n98f2ys3";
const OTHER_PLATFORM_ID = "jh7zzzzzzzzzzzzzzzzzzzzzzzzzzz2ys3";
const subject = (local: string) => `${local}|${PLATFORM_ID}`;

describe("liveOwnerKey", () => {
  it("reduces a pipe-joined subject to its stable platform half", () => {
    expect(liveOwnerKey(subject(LOCAL_ID))).toBe(PLATFORM_ID);
  });

  it("gives the same key to a different session of the same person", () => {
    // This is the exact bug that made the book un-armable: the local
    // anonymous id churns, the platform id must not.
    expect(liveOwnerKey(subject("jx7aaaaaaaaaa"))).toBe(liveOwnerKey(subject(LOCAL_ID)));
  });

  it("leaves a plain (non-federated) subject as its own key", () => {
    expect(liveOwnerKey("user_abc123")).toBe("user_abc123");
  });

  it("keeps distinct platform identities distinct", () => {
    expect(liveOwnerKey(`${LOCAL_ID}|${PLATFORM_ID}`)).not.toBe(
      liveOwnerKey(`${LOCAL_ID}|${OTHER_PLATFORM_ID}`),
    );
  });

  it("falls back to the raw subject when the tail is empty", () => {
    expect(liveOwnerKey(`${LOCAL_ID}|`)).toBe(`${LOCAL_ID}|`);
  });

  it("treats null/empty as empty (never matches a real subject)", () => {
    expect(liveOwnerKey(null)).toBe("");
    expect(liveOwnerKey(undefined)).toBe("");
    expect(liveOwnerKey("   ")).toBe("");
  });
});

describe("isLiveOwner", () => {
  it("allows a new session of the same person", () => {
    expect(
      isLiveOwner({
        callerSubject: subject("jx7bbbbbbbbb"),
        storedSubject: subject(LOCAL_ID),
        storedOwnerKey: PLATFORM_ID,
      }),
    ).toBe(true);
  });

  it("refuses a different person", () => {
    expect(
      isLiveOwner({
        callerSubject: `${LOCAL_ID}|${OTHER_PLATFORM_ID}`,
        storedSubject: subject(LOCAL_ID),
        storedOwnerKey: PLATFORM_ID,
      }),
    ).toBe(false);
  });

  it("allows a new session against a legacy row that has no ownerKey yet", () => {
    // The unblock path for rows written before ownerKey existed: the stored
    // raw subject is stale, but normalizing BOTH sides still matches the
    // stable platform id — so the operator is not locked out.
    expect(
      isLiveOwner({ callerSubject: subject("jx7cccccccc"), storedSubject: subject(LOCAL_ID) }),
    ).toBe(true);
  });

  it("refuses a different person even on a legacy row with no ownerKey", () => {
    expect(
      isLiveOwner({
        callerSubject: `${LOCAL_ID}|${OTHER_PLATFORM_ID}`,
        storedSubject: subject(LOCAL_ID),
      }),
    ).toBe(false);
  });

  it("refuses a different session when the stored subject is NOT pipe-joined", () => {
    // No "|" means no stable half to fall back on — a plain local identity
    // must still match exactly, so a stale one stays locked out.
    expect(isLiveOwner({ callerSubject: "user_zzz", storedSubject: "user_abc" })).toBe(false);
  });

  it("accepts the exact stored raw subject even without a key", () => {
    expect(
      isLiveOwner({ callerSubject: subject(LOCAL_ID), storedSubject: subject(LOCAL_ID) }),
    ).toBe(true);
  });

  it("treats an unowned account as claimable", () => {
    expect(isLiveOwner({ callerSubject: subject(LOCAL_ID) })).toBe(true);
  });

  it("refuses an empty caller identity", () => {
    expect(isLiveOwner({ callerSubject: "", storedSubject: subject(LOCAL_ID) })).toBe(false);
    expect(isLiveOwner({ callerSubject: null, storedSubject: null })).toBe(false);
  });
});

describe("liveClaimBlockedReason", () => {
  it("allows a stopped, flat book", () => {
    expect(
      liveClaimBlockedReason({ enabled: false, openPositions: 0, pendingIntents: 0 }),
    ).toBeNull();
  });

  it("refuses while armed", () => {
    expect(liveClaimBlockedReason({ enabled: true, openPositions: 0, pendingIntents: 0 })).toMatch(
      /ARMED/,
    );
  });

  it("refuses with open positions", () => {
    expect(liveClaimBlockedReason({ enabled: false, openPositions: 2, pendingIntents: 0 })).toMatch(
      /2 live position/,
    );
  });

  it("refuses with orders in flight", () => {
    expect(liveClaimBlockedReason({ enabled: false, openPositions: 0, pendingIntents: 1 })).toMatch(
      /in flight/,
    );
  });

  it("exposes a stable message the UI matches on", () => {
    expect(LIVE_OWNER_MISMATCH_MESSAGE).toMatch(/different authenticated user/);
  });
});
