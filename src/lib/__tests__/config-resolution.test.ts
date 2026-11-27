import { describe, expect, it } from "vitest";
import { resolveConfig, resolvePaperConfig } from "../layer2-signal";

// resolveConfig is an explicit ALLOWLIST. The failure mode these lock is not a
// wrong value but a MISSING one: an engine reads `(cfg as any).knob`, gets
// undefined, and the gate silently never fires. That is exactly what happened
// to btcRegimeDownBlock/btcRegimeLongSlopeMin until 2026-10-25.
describe("resolveConfig — BTC regime knobs", () => {
  it("passes stored regime values through instead of dropping them", () => {
    const cfg = resolveConfig({
      btcRegimeEnabled: true,
      btcRegimeDownBlock: true,
      btcRegimeLongSlopeMin: 1,
    });
    expect(cfg.btcRegimeEnabled).toBe(true);
    expect(cfg.btcRegimeDownBlock).toBe(true);
    expect(cfg.btcRegimeLongSlopeMin).toBe(1);
  });

  it("honours a stored false (the operator can turn the down-block off)", () => {
    expect(resolveConfig({ btcRegimeDownBlock: false }).btcRegimeDownBlock).toBe(false);
    expect(resolveConfig({ btcRegimeEnabled: false }).btcRegimeEnabled).toBe(false);
  });

  it("defaults: side gate on, down-block OFF (opt-in), long-slope floor off", () => {
    const cfg = resolveConfig(null);
    expect(cfg.btcRegimeEnabled).toBe(true);
    expect(cfg.btcRegimeDownBlock).toBe(false);
    expect(cfg.btcRegimeLongSlopeMin).toBe(0);
  });

  it("carries htfTf, validated — a stored '1h' is no longer silently '4h'", () => {
    expect(resolveConfig({ htfTf: "1h" }).htfTf).toBe("1h");
    expect(resolveConfig({ htfTf: "4h" }).htfTf).toBe("4h");
    expect(resolveConfig({ htfTf: "2h" as any }).htfTf).toBe("4h");
    expect(resolveConfig(null).htfTf).toBe("4h");
  });

  it("the paper resolver keeps them (it is the allowlist plus the funding override)", () => {
    const cfg = resolvePaperConfig({ btcRegimeDownBlock: true, btcRegimeLongSlopeMin: 1 });
    expect(cfg.btcRegimeDownBlock).toBe(true);
    expect(cfg.btcRegimeLongSlopeMin).toBe(1);
    expect(cfg.fundingMode).toBe("off");
  });

  it("the LIVE-ONLY down-block defaults ON and only an explicit false disarms it", () => {
    expect(resolveConfig(null).btcRegimeDownBlockLive).toBe(true);
    expect(resolveConfig({}).btcRegimeDownBlockLive).toBe(true);
    expect(resolveConfig({ btcRegimeDownBlockLive: true }).btcRegimeDownBlockLive).toBe(true);
    expect(resolveConfig({ btcRegimeDownBlockLive: false }).btcRegimeDownBlockLive).toBe(false);
    // Paper resolves the same value but never enforces it (strategyEngine has
    // no down-block check); the switch exists for liveBrokerRuntime alone.
    expect(resolvePaperConfig({ btcRegimeDownBlockLive: false }).btcRegimeDownBlockLive).toBe(false);
  });

  it("never returns undefined for a knob the engines read", () => {
    const cfg = resolveConfig({}) as any;
    for (const key of ["btcRegimeEnabled", "btcRegimeDownBlock", "btcRegimeDownBlockLive", "btcRegimeLongSlopeMin", "htfTf", "btcFlushShortVetoEnabled"]) {
      expect(cfg[key], key).not.toBeUndefined();
    }
  });
});

// BTC 1H flush veto (2026-11-21). Both engines read this knob, so an allowlist
// that dropped it would leave the gate permanently inert — the exact silent
// failure btcRegimeDownBlock had until 2026-10-25.
describe("resolveConfig — BTC 1H flush veto", () => {
  it("ships OFF and stays off for an unset or reset row", () => {
    expect(resolveConfig(null).btcFlushShortVetoEnabled).toBe(false);
    expect(resolveConfig({}).btcFlushShortVetoEnabled).toBe(false);
  });

  it("arms only on an explicit stored true", () => {
    expect(resolveConfig({ btcFlushShortVetoEnabled: true }).btcFlushShortVetoEnabled).toBe(true);
    expect(resolveConfig({ btcFlushShortVetoEnabled: false }).btcFlushShortVetoEnabled).toBe(false);
  });

  it("survives the paper resolver used by the paper engine", () => {
    expect(resolvePaperConfig({ btcFlushShortVetoEnabled: true }).btcFlushShortVetoEnabled).toBe(true);
    expect(resolvePaperConfig(null).btcFlushShortVetoEnabled).toBe(false);
  });
});
