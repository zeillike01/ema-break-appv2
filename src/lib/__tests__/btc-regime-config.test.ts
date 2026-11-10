import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, resolveConfig, resolvePaperConfig } from "../layer2-signal";

/**
 * REGRESSION (2026-10-31). resolveConfig rebuilds the config from an explicit
 * literal, and it never mapped btcRegimeDownBlock / btcRegimeEnabled. Both
 * entry engines therefore tested `undefined` and the layer-2 DOWN-BLOCK was
 * skipped on every tick since it shipped — while the stored config row (and
 * the strategy panel reading it) still said `true`.
 *
 * These tests fail if either flag is dropped from the resolver again, which is
 * the only thing that kept the veto invisible: a short-circuited `&&` emits no
 * rejection, no error and no log row.
 *
 * The side gate stays fail-safe ON; the DOWN-BLOCK is operator opt-in, so an
 * unset row must resolve OFF (2026-11-10).
 */
describe("BTC regime gates survive config resolution", () => {
  it("carries the stored down-block and regime switches", () => {
    const cfg = resolveConfig({
      btcRegimeEnabled: true,
      btcRegimeDownBlock: true,
    });
    expect(cfg.btcRegimeEnabled).toBe(true);
    expect(cfg.btcRegimeDownBlock).toBe(true);
  });

  it("keeps an explicit stored false disarmed", () => {
    const cfg = resolveConfig({
      btcRegimeEnabled: false,
      btcRegimeDownBlock: false,
    });
    expect(cfg.btcRegimeEnabled).toBe(false);
    expect(cfg.btcRegimeDownBlock).toBe(false);
  });

  it("leaves the down-block OFF for a row that predates or unset the field", () => {
    const cfg = resolveConfig({});
    expect(cfg.btcRegimeEnabled).toBe(true);
    expect(cfg.btcRegimeDownBlock).toBe(false);
  });

  it("resolvePaperConfig (paper book) carries the same flags", () => {
    const cfg = resolvePaperConfig({
      btcRegimeEnabled: true,
      btcRegimeDownBlock: true,
    });
    expect(cfg.btcRegimeEnabled).toBe(true);
    expect(cfg.btcRegimeDownBlock).toBe(true);
  });

  it("keeps every shipped DEFAULT_CONFIG key for a legacy/empty row", () => {
    const resolved = resolveConfig({});
    const missing = Object.keys(DEFAULT_CONFIG).filter(
      (key) =>
        !Object.prototype.hasOwnProperty.call(resolved, key) ||
        Reflect.get(resolved, key) === undefined,
    );
    expect(missing).toEqual([]);
  });
});
