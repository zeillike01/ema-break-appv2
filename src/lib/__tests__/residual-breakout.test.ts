import { describe, expect, it } from "vitest";
import { RESIDUAL_SPEC, strictBetaAt, buildBreakoutPaths, breakoutSide } from "../residual-breakout";
import { PORTFOLIO_SPEC, priceCandidate, replay, counts, matchedControls, pairedDays, promotion, type Candidate } from "../residual-lab-replay";
import type { CachedKline } from "../kline-cache";
import { readDiskTicks } from "../run-residual-breakout-lab";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const step = RESIDUAL_SPEC.barMs;
function series(n = 160, beta = 2) {
  let p = 100, b = 100;
  const pair: CachedKline[] = [], btc: CachedKline[] = [];
  for (let i = 0; i < n; i++) {
    const ret = i % 2 ? 0.001 : -0.002;
    if (i) { p *= 1 + beta * ret; b *= 1 + ret; }
    pair.push(bar(i, p)); btc.push(bar(i, b));
  }
  return { pair, btc, map: new Map(btc.map((b) => [b.openTime, b])) };
}
function bar(i: number, close = 100): CachedKline { return { openTime: i * step, closeTime: (i + 1) * step, open: close, close, high: close + 0.1, low: close - 0.1, volume: 1 }; }
function candidate(pair = "SOL", i = 0, side: "LONG" | "SHORT" = "LONG"): Candidate {
  const bars = Array.from({ length: 210 }, (_, j) => bar(j));
  return priceCandidate(pair, side, bars, i, 1, { ...PORTFOLIO_SPEC, horizonBars: 4 })!;
}

describe("strict beta and residual causality", () => {
  it("fits 96 prior returns without clipping and excludes the trigger return", () => {
    const { pair, map } = series(160, 4);
    const fit = strictBetaAt(pair, map, 100);
    expect(fit.available).toBe(true);
    if (fit.available) { expect(fit.beta).toBeCloseTo(4, 10); expect(fit.observations).toBe(96); }
    const changed = pair.map((b) => ({ ...b })); changed[100].close *= 100;
    expect(strictBetaAt(changed, map, 100)).toEqual(fit);
    expect(strictBetaAt(series(160, -2).pair, map, 100)).toMatchObject({ available: true, beta: expect.closeTo(-2, 10) });
  });
  it("has no fallback for short, flat, near-flat, missing, invalid or gappy data", () => {
    const { pair, btc, map } = series();
    expect(strictBetaAt(pair, map, 96)).toEqual({ available: false, reason: "insufficient" });
    const flat = btc.map((b) => ({ ...b, close: 100 }));
    expect(strictBetaAt(pair, new Map(flat.map((b) => [b.openTime, b])), 100)).toMatchObject({ available: false, reason: "degenerate" });
    const tiny = btc.map((b, i) => ({ ...b, close: 100 + (i % 2) * 1e-9 }));
    expect(strictBetaAt(pair, new Map(tiny.map((b) => [b.openTime, b])), 100).available).toBe(false);
    map.delete(btc[50].openTime);
    expect(strictBetaAt(pair, map, 100).available).toBe(false);
    const invalid = series(); invalid.pair[50].close = NaN;
    expect(strictBetaAt(invalid.pair, invalid.map, 100).available).toBe(false);
    const gap = series(); gap.pair.splice(50, 1);
    expect(strictBetaAt(gap.pair, gap.map, 100).available).toBe(false);
  });
  it("subtracts market movement, accumulates causally, and never reads future bars", () => {
    const { pair, btc } = series();
    const whole = buildBreakoutPaths(pair, btc), short = buildBreakoutPaths(pair.slice(0, 140), btc.slice(0, 140));
    expect(whole.residualPath.slice(0, 140)).toEqual(short.residualPath);
    expect(whole.fits.slice(0, 140)).toEqual(short.fits);
    expect(whole.residualReturns[110]).toBeCloseTo(0, 12);
    pair[140].close *= 1.01;
    const changed = buildBreakoutPaths(pair, btc);
    expect(changed.residualReturns[140]!).toBeGreaterThan(0);
    expect(changed.residualPath.slice(0, 140)).toEqual(whole.residualPath.slice(0, 140));
    expect(changed.residualPath[140]).toBeCloseTo(changed.residualPath[139]! + changed.residualReturns[140]!, 12);
  });
  it("resets residual history on missing BTC trigger bars", () => {
    const { pair, btc } = series(); btc.splice(130, 1);
    const p = buildBreakoutPaths(pair, btc);
    expect(p.residualReturns[130]).toBeNull();
    expect(p.residualPath[130]).toBeNull();
    expect(breakoutSide(p.residualPath, p.residualReturns, 131)).toBeNull();
  });
});

describe("breakout trigger", () => {
  it("requires strict preceding-20 breakout AND two of last three same-sign returns", () => {
    const p = Array.from({ length: 21 }, (_, i) => i);
    const r = p.map(() => 1);
    expect(breakoutSide(p, r, 20)).toBe("LONG");
    expect(breakoutSide(p.map((v) => -v), r.map((v) => -v), 20)).toBe("SHORT");
    p[20] = 19; expect(breakoutSide(p, r, 20)).toBeNull();
    p[20] = 20; r[18] = 0; r[19] = -1; expect(breakoutSide(p, r, 20)).toBeNull();
    r[19] = 1; expect(breakoutSide(p, r, 20)).toBe("LONG");
    p[3] = NaN; expect(breakoutSide(p, r, 20)).toBeNull();
    expect(breakoutSide(p, r, 19)).toBeNull();
  });
});

describe("next-open execution and portfolio replay", () => {
  it("enters next open with adverse costs, rejects incomplete/gappy horizons", () => {
    const c = candidate();
    expect(c.entryTime).toBe(step); expect(c.entry).toBeCloseTo(100.03);
    expect(c.r).toBeLessThan(0);
    const bars = c.bars.slice(); bars[2] = { ...bars[2], openTime: 99 * step };
    expect(priceCandidate("SOL", "LONG", bars, 0, 1, PORTFOLIO_SPEC)).toBeNull();
    expect(priceCandidate("SOL", "LONG", c.bars.slice(0, 5), 0, 1, PORTFOLIO_SPEC)).toBeNull();
  });
  it("uses adverse-first semantics and gap-aware stops for both sides", () => {
    for (const side of ["LONG", "SHORT"] as const) {
      const bars = Array.from({ length: 10 }, (_, j) => bar(j));
      bars[1] = { ...bars[1], high: 120, low: 80 };
      expect(priceCandidate("SOL", side, bars, 0, null, { ...PORTFOLIO_SPEC, horizonBars: 4 })!.reason).toBe("Stop");
      bars[1] = bar(1); bars[2] = bar(2, side === "LONG" ? 90 : 110);
      expect(priceCandidate("SOL", side, bars, 0, null, { ...PORTFOLIO_SPEC, horizonBars: 4 })!.r).toBeLessThan(-5);
    }
  });
  it("activates new locks only on following bars", () => {
    const bars = Array.from({ length: 10 }, (_, j) => bar(j));
    bars[1] = { ...bars[1], high: 103, low: 100 };
    const c = priceCandidate("SOL", "LONG", bars, 0, null, { ...PORTFOLIO_SPEC, horizonBars: 4 })!;
    expect(c.reason).toBe("Lock"); expect(c.exitTime).toBe(3 * step);
    // Next open gaps under the lock: fill at open, not an unattainable rung.
    expect(c.exitPrice).toBeLessThan(100);
  });
  it("enforces slots, pair locks, cooldown and refill independently per arm", () => {
    const cs = [candidate("A"), candidate("A", 1), candidate("B"), candidate("A", 4), candidate("C", 4)];
    const r = replay(cs, { ...PORTFOLIO_SPEC, maxOpen: 1 });
    expect(r.peakOpen).toBe(1); expect(r.blocked.position).toBe(1); expect(r.blocked.cap).toBe(2);
    expect(r.trades.map((c) => c.pair)).toEqual(["A", "A"]);
    expect(r.equityCurve[r.equityCurve.length - 1]!.equityR).toBeCloseTo(r.netR, 12);
    expect(r.maxDrawdownR).toBeGreaterThan(0);
    const cooldown = replay([candidate("A"), candidate("A", 4)], { ...PORTFOLIO_SPEC, cooldownMs: 8 * step });
    expect(cooldown.blocked.cooldown).toBe(1);
  });
  it("random placebos are reproducible and exactly matched by UTC day/side", () => {
    const pool = Array.from({ length: 12 }, (_, i) => candidate(`P${i}`, i, i % 2 ? "SHORT" : "LONG"));
    const target = replay(pool.slice(0, 4), PORTFOLIO_SPEC);
    const a = matchedControls(pool, target, PORTFOLIO_SPEC, 5, 7), b = matchedControls(pool, target, PORTFOLIO_SPEC, 5, 7);
    expect(a.exactMatched).toBe(true);
    expect(a.controls.map((r) => r.trades.map((c) => c.pair))).toEqual(b.controls.map((r) => r.trades.map((c) => c.pair)));
    for (const r of a.controls) expect(counts(r.trades)).toEqual(counts(target.trades));
    const impossible = matchedControls([], target, PORTFOLIO_SPEC, 2, 7);
    expect(impossible.exactMatched).toBe(false);
    expect(promotion(target, target, [], 0, 86_400_000, false).pass).toBe(false);
  });
  it("pads net/day with zero activity; undefined t and short samples cannot pass", () => {
    const c = candidate(); const stats = pairedDays([c], [], 0, 3 * 86_400_000);
    expect(stats.netPerDay.blocks).toBe(3); expect(stats.perTrade.blocks).toBe(0);
    const r = replay([c], PORTFOLIO_SPEC);
    expect(promotion(r, r, [r], 0, 20 * 86_400_000, true).pass).toBe(false);
    expect(pairedDays([c], [c], 0, 86_400_000).perTrade.t).toBeNull();
  });
});

describe("disk-only archive loader", () => {
  it("retains nonempty tail pages without refreshing, rewriting, or fetching", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "residual-l1-"));
    try {
      const f = path.join(dir, "p000.json"), contents = JSON.stringify({ count: 2, rows: [[2, []], [1, []]], nextStart: null });
      fs.writeFileSync(f, contents);
      expect(readDiskTicks(dir)).toEqual([[1, []], [2, []]]);
      expect(fs.readFileSync(f, "utf8")).toBe(contents);
      expect(() => readDiskTicks(path.join(dir, "missing"))).toThrow("Missing disk");
    } finally { fs.rmSync(dir, { recursive: true }); }
  });
});
