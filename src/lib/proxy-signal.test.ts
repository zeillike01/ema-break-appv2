/**
 * Tests for the proxy book's mechanics.
 *
 * Two things are being protected here:
 *   1. the SIGNAL — a zero-cross of the MACD histogram that the EMA7/30 trend
 *      agrees with, and nothing else (no flip against the trend, no repeat on
 *      the bar after a flip);
 *   2. the EXIT — the bracket the book's forward record depends on. The
 *      tie-break matters most: a bar whose range spans both the stop and the
 *      target must resolve to the STOP, or every ambiguous bar would silently
 *      be booked as a winner and the book would report an edge it never had.
 */
import { describe, expect, it } from "vitest";
import {
  PROXY_BAR_MS,
  PROXY_MAX_HOLD_BARS,
  emaSeeded,
  findProxySignals,
  isTradeableSignalBar,
  macdHistogram,
  proxySignalAt,
  resolveProxyExit,
  type ProxyExitBar,
} from "./proxy-signal";

const bar = (
  openTime: number,
  o: number,
  h: number,
  l: number,
  c: number,
): ProxyExitBar => ({ openTime, closeTime: openTime + PROXY_BAR_MS, high: h, low: l, close: c });

describe("emaSeeded", () => {
  it("seeds on the SMA of the first period, then recurses", () => {
    const out = emaSeeded([1, 2, 3, 4, 5], 3);
    expect(out[0]).toBeNaN();
    expect(out[1]).toBeNaN();
    expect(out[2]).toBe(2); // (1+2+3)/3
    expect(out[3]).toBeCloseTo(4 * 0.5 + 2 * 0.5, 10); // k = 2/4
    expect(out[4]).toBeCloseTo(5 * 0.5 + out[3] * 0.5, 10);
  });

  it("returns all-NaN when there is not enough history", () => {
    expect(emaSeeded([1, 2], 5).every((v) => Number.isNaN(v))).toBe(true);
  });
});

describe("macdHistogram", () => {
  it("is NaN before the slow EMA is ready and finite after", () => {
    const closes = Array.from({ length: 80 }, (_, i) => 100 + i);
    const hist = macdHistogram(closes);
    expect(hist[20]).toBeNaN();
    expect(Number.isFinite(hist[79])).toBe(true);
  });
});

describe("proxySignalAt / findProxySignals", () => {
  /**
   * A downtrend, a first rally, a pullback, then a rally the trend gate agrees
   * with — exactly one qualifying LONG flip.
   *
   * The pullback is not decoration: on a clean V reversal the histogram
   * up-crosses while EMA7 is still BELOW EMA30 (the MACD reacts first, the
   * 30-EMA takes another ~60 bars), and because a monotonic rally never
   * re-crosses, that bar is the only flip the series ever offers and the gate
   * rejects it. The dip turns the histogram negative again so the next up-cross
   * lands after EMA7 has taken the lead — which is what the real mechanic
   * needs, and why real signal counts are far below histogram cross counts.
   */
  function downThenUp(): number[] {
    const closes: number[] = [];
    for (let i = 0; i < 120; i++) closes.push(100 - i * 0.4); // downtrend
    for (let i = 0; i < 40; i++) closes.push(52 + i * 0.9); // rally, gate still false
    for (let i = 0; i < 25; i++) closes.push(88 - i * 0.35); // pullback
    for (let i = 0; i < 80; i++) closes.push(79.6 + i * 1.1); // rally, gate true
    return closes;
  }

  it("fires LONG on the histogram's up-cross when EMA7 > EMA30", () => {
    const closes = downThenUp();
    const flips = findProxySignals(closes, 60);
    expect(flips.length).toBeGreaterThan(0);
    expect(flips[0].side).toBe("LONG");
    expect(flips[0].histPrev).toBeLessThan(0);
    expect(flips[0].histCur).toBeGreaterThanOrEqual(0);
    expect(flips[0].emaFast).toBeGreaterThan(flips[0].emaSlow);
  });

  it("mirrors to SHORT on the down-cross with EMA7 < EMA30", () => {
    const closes = downThenUp().slice().reverse();
    const flips = findProxySignals(closes, 60);
    expect(flips.length).toBeGreaterThan(0);
    expect(flips[0].side).toBe("SHORT");
    expect(flips[0].histPrev).toBeGreaterThan(0);
    expect(flips[0].histCur).toBeLessThanOrEqual(0);
    expect(flips[0].emaFast).toBeLessThan(flips[0].emaSlow);
  });

  it("does NOT fire a flip that the trend gate disagrees with", () => {
    // Histogram oscillates while EMA7 stays below EMA30 (a flat, drifting-down
    // series): up-crosses happen, but no LONG is allowed because the trend gate
    // requires EMA7 > EMA30.
    const closes = Array.from({ length: 200 }, (_, i) => 100 - i * 0.05 + Math.sin(i) * 0.6);
    const flips = findProxySignals(closes, 60);
    for (const f of flips) {
      if (f.side === "LONG") expect(f.emaFast).toBeGreaterThan(f.emaSlow);
      else expect(f.emaFast).toBeLessThan(f.emaSlow);
    }
  });

  it("returns null for warm-up bars and out-of-range indices", () => {
    const closes = downThenUp();
    expect(proxySignalAt(closes, 0)).toBeNull();
    expect(proxySignalAt(closes, closes.length)).toBeNull();
  });
});

describe("isTradeableSignalBar", () => {
  const T = 1_700_000_000_000;

  it("accepts the bar that just closed, however the tick is delayed in its slot", () => {
    // The tick runs ~1 min after the close; a late tick can be up to a slot
    // late and still be trading the same live bar.
    expect(isTradeableSignalBar(T, T)).toBe(true);
    expect(isTradeableSignalBar(T, T + 60_000)).toBe(true);
    expect(isTradeableSignalBar(T, T + PROXY_BAR_MS)).toBe(true);
  });

  it("rejects the previous bar — and the 52/82-minute catch-up cases that shipped", () => {
    expect(isTradeableSignalBar(T, T + PROXY_BAR_MS + 1)).toBe(false);
    // Observed on this book's seed run: flips entered at the then-current
    // ticker with their signal bar 51.79m and 81.79m old.
    expect(isTradeableSignalBar(T, T + 51.79 * 60_000)).toBe(false);
    expect(isTradeableSignalBar(T, T + 81.79 * 60_000)).toBe(false);
  });

  it("is monotone in age, so a larger age is never narrowly accepted", () => {
    let seenFalse = false;
    for (let age = 0; age <= 3 * PROXY_BAR_MS; age += 60_000) {
      const ok = isTradeableSignalBar(T, T + age);
      if (!ok) seenFalse = true;
      else expect(seenFalse).toBe(false);
    }
    expect(seenFalse).toBe(true);
  });
});

describe("resolveProxyExit", () => {
  const T0 = 1_700_000_000_000;
  const long = { type: "LONG", entryPrice: 100, slPrice: 98.5, tpPrice: 103, entryTime: T0 };
  const short = { type: "SHORT", entryPrice: 100, slPrice: 101.5, tpPrice: 97, entryTime: T0 };

  it("returns null while the trade is unexited and inside the hold cap", () => {
    const bars = [bar(T0, 100, 100.5, 99.6, 100.2), bar(T0 + PROXY_BAR_MS, 100.2, 100.8, 99.9, 100.5)];
    expect(resolveProxyExit(long, bars, { now: T0 + 2 * PROXY_BAR_MS })).toBeNull();
  });

  it("takes the stop on first touch for a LONG", () => {
    const bars = [bar(T0, 100, 100.4, 99.9, 100.1), bar(T0 + PROXY_BAR_MS, 100.1, 100.3, 98.4, 98.6)];
    const ex = resolveProxyExit(long, bars, { now: T0 + 2 * PROXY_BAR_MS });
    expect(ex?.reason).toBe("Stop Loss");
    expect(ex?.exitPrice).toBe(98.5);
  });

  it("takes the target on first touch for a LONG", () => {
    const bars = [bar(T0, 100, 101, 99.9, 100.9), bar(T0 + PROXY_BAR_MS, 100.9, 103.4, 100.5, 103.2)];
    const ex = resolveProxyExit(long, bars, { now: T0 + 2 * PROXY_BAR_MS });
    expect(ex?.reason).toBe("Take Profit");
    expect(ex?.exitPrice).toBe(103);
  });

  it("resolves the STOP when one bar spans BOTH levels (pessimistic tie-break)", () => {
    const bars = [bar(T0, 100, 103.5, 98.2, 101)];
    const ex = resolveProxyExit(long, bars, { now: T0 + PROXY_BAR_MS });
    expect(ex?.reason).toBe("Stop Loss");
  });

  it("mirrors the bracket for a SHORT", () => {
    const tp = resolveProxyExit(short, [bar(T0, 100, 100.2, 96.5, 97)].concat(), {
      now: T0 + PROXY_BAR_MS,
    });
    expect(tp?.reason).toBe("Take Profit");
    expect(tp?.exitPrice).toBe(97);

    const sl = resolveProxyExit(short, [bar(T0, 101.8, 102, 101.4, 101.9)], {
      now: T0 + PROXY_BAR_MS,
    });
    expect(sl?.reason).toBe("Stop Loss");
    expect(sl?.exitPrice).toBe(101.5);
  });

  it("ignores bars that opened before the fill", () => {
    // The pre-entry bar would have stopped the trade out; it must not count.
    const bars = [
      bar(T0 - PROXY_BAR_MS, 100, 100.2, 97.0, 98.0),
      bar(T0, 100, 100.4, 99.9, 100.2),
    ];
    expect(resolveProxyExit(long, bars, { now: T0 + PROXY_BAR_MS })).toBeNull();
  });

  it("applies the time stop at the hold cap, at the last close", () => {
    const bars = [bar(T0, 100, 100.4, 99.9, 100.3)];
    const now = T0 + PROXY_MAX_HOLD_BARS * PROXY_BAR_MS;
    const ex = resolveProxyExit(long, bars, { now });
    expect(ex?.reason).toBe("Time Stop");
    expect(ex?.exitPrice).toBe(100.3);
  });

  it("does not time-stop one bar before the cap", () => {
    const bars = [bar(T0, 100, 100.4, 99.9, 100.3)];
    const now = T0 + (PROXY_MAX_HOLD_BARS - 1) * PROXY_BAR_MS;
    expect(resolveProxyExit(long, bars, { now })).toBeNull();
  });

  it("reports the excursion profile reached before the exit, in R", () => {
    // Risk = 1.5. The trade runs up to +2.2667R, pulls back to -0.4R, then hits
    // the target on the third bar. (The run-up is capped by the target: any bar
    // that reaches 103 exits on that bar, so mfe here is 103.4 — the high of
    // the bar that actually takes the target.)
    const bars = [
      bar(T0, 100, 102.4, 99.9, 102.2),
      bar(T0 + PROXY_BAR_MS, 102.2, 102.3, 99.4, 100.2),
      bar(T0 + 2 * PROXY_BAR_MS, 100.2, 103.4, 100.0, 103.2),
    ];
    const ex = resolveProxyExit(long, bars, { now: T0 + 3 * PROXY_BAR_MS });
    expect(ex?.reason).toBe("Take Profit");
    expect(ex?.mfeR).toBeCloseTo(2.2667, 3);
    expect(ex?.maeR).toBeCloseTo(0.4, 3);
  });

  it("returns null when there are no bars at/after the fill", () => {
    expect(resolveProxyExit(long, [bar(T0 - PROXY_BAR_MS, 100, 101, 99, 100)], {
      now: T0 + PROXY_BAR_MS,
    })).toBeNull();
  });
});
