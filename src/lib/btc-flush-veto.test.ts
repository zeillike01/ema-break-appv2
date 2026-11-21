import { describe, expect, it } from "vitest";
import {
  BTC_FLUSH_VETO_PCT,
  SHADOW_TAG_BTC_FLUSH_SHORT,
  btcFlushVetoBlocks,
} from "./btc-flush-veto";

const on = { enabled: true as const, side: "SHORT" as const };

describe("btcFlushVetoBlocks", () => {
  it("blocks a SHORT at or below the measured threshold", () => {
    expect(btcFlushVetoBlocks({ ...on, btcChange1h: BTC_FLUSH_VETO_PCT })).toContain("BTC 1H flush");
    expect(btcFlushVetoBlocks({ ...on, btcChange1h: -0.61 })).toContain("BTC 1H flush");
    expect(btcFlushVetoBlocks({ ...on, btcChange1h: -2.4 })).toContain("-2.40%");
  });

  it("allows a SHORT one hundredth above the threshold", () => {
    expect(btcFlushVetoBlocks({ ...on, btcChange1h: -0.59 })).toBeNull();
    expect(btcFlushVetoBlocks({ ...on, btcChange1h: 0 })).toBeNull();
    expect(btcFlushVetoBlocks({ ...on, btcChange1h: 1.8 })).toBeNull();
  });

  it("never touches the LONG side, however hard BTC flushes", () => {
    expect(btcFlushVetoBlocks({ ...on, side: "LONG", btcChange1h: -3 })).toBeNull();
  });

  it("is inert unless the stored flag is exactly true", () => {
    expect(btcFlushVetoBlocks({ btcChange1h: -3, side: "SHORT" })).toBeNull();
    expect(btcFlushVetoBlocks({ enabled: false, side: "SHORT", btcChange1h: -3 })).toBeNull();
    expect(btcFlushVetoBlocks({ enabled: null, side: "SHORT", btcChange1h: -3 })).toBeNull();
  });

  it("fails OPEN on a missing or non-finite reading", () => {
    expect(btcFlushVetoBlocks({ ...on, btcChange1h: null })).toBeNull();
    expect(btcFlushVetoBlocks({ ...on, btcChange1h: undefined })).toBeNull();
    expect(btcFlushVetoBlocks({ ...on, btcChange1h: NaN })).toBeNull();
    expect(btcFlushVetoBlocks({ ...on, btcChange1h: Infinity })).toBeNull();
  });

  it("keeps the reason free of the 'blocked —' separator the veto journal matches", () => {
    const reason = btcFlushVetoBlocks({ ...on, btcChange1h: -1 })!;
    expect(reason).not.toContain("blocked");
  });

  it("exposes the forward-record tag", () => {
    expect(SHADOW_TAG_BTC_FLUSH_SHORT).toBe("btc-flush-short");
  });
});
