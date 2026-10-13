import { describe, expect, it } from "vitest";
import {
  evaluateShortMeanReversion,
  isExtremeBullRegime,
  shortMrAllowsSide,
  shortMrBtcRegimeCacheHit,
  shortMrBtcRegimeBarClose,
  shortMrExpectedRsiBarClose,
  shortMrNeedsRsiRefresh,
  shortMrCooldownHours,
  shortMrEntrySize,
  shortMrTodayRealizedPnl,
  shortMrAccumulateDailyPnl,
  shortMrDailyPnlAfterClose,
  shortMrCircuitBreaker,
  shortMrMaxOpenPositions,
  SHORT_MR_MAX_OPEN_LIMIT,
  shortMrFeesUsd,
  shortMrExitFill,
  shortMrFundingCashflow,
  shortMrExitReason,
  shortMrNetRewardRisk,
  shortMrStopBreach,
  shortMrStopPct,
  shortMrThresholds,
} from "../short-mean-reversion";
import type { Kline } from "../types";
import { LAYER1_PAIRS } from "../tracked-pairs";

function candlesFrom(closes: number[]): Kline[] {
  return closes.map((close, i) => ({
    openTime: i * 900_000,
    closeTime: (i + 1) * 900_000,
    open: close * 0.999,
    high: close * 1.002,
    low: close * 0.998,
    close,
    volume: 100,
    quoteVolume: 100,
    trades: 1,
    isClosed: true,
  }));
}

describe("short-only mean reversion rules", () => {
  it("is short-only and applies longer stop cooldowns", () => {
    expect(shortMrAllowsSide("SHORT")).toBe(true);
    expect(shortMrAllowsSide("LONG")).toBe(false);
    expect(shortMrCooldownHours("BTC", false)).toBe(2);
    expect(shortMrCooldownHours("WIF", true)).toBe(8);
  });

  it("reuses BTC regime data within a 4h bar and invalidates it at the next close", () => {
    const fourHours = 4 * 60 * 60 * 1000;
    const now = 10 * fourHours + 17 * 60_000;
    const currentClose = shortMrBtcRegimeBarClose(now);
    expect(currentClose).toBe(10 * fourHours);
    expect(shortMrBtcRegimeCacheHit(currentClose, now)).toBe(true);
    expect(shortMrBtcRegimeCacheHit(currentClose, now + fourHours)).toBe(false);
    expect(shortMrBtcRegimeCacheHit(undefined, now)).toBe(false);
  });

  it("refreshes RSI once per new completed 15m candle", () => {
    const fifteenMinutes = 15 * 60 * 1000;
    const now = 20 * fifteenMinutes + 7 * 60_000;
    const currentClose = shortMrExpectedRsiBarClose(now);
    expect(currentClose).toBe(20 * fifteenMinutes);
    expect(shortMrNeedsRsiRefresh(undefined, now)).toBe(true);
    expect(shortMrNeedsRsiRefresh(currentClose, now)).toBe(false);
    expect(
      shortMrNeedsRsiRefresh(currentClose, currentClose + fifteenMinutes - 1),
    ).toBe(false);
    expect(
      shortMrNeedsRsiRefresh(currentClose, currentClose + fifteenMinutes),
    ).toBe(true);
  });

  it("keeps daily realized PnL in an account summary without scanning closed trades", () => {
    const day = Date.UTC(2026, 9, 13, 0, 0, 0);
    const dayKey = "2026-10-13";
    expect(shortMrTodayRealizedPnl(dayKey, -2.5, day + 60_000)).toBe(-2.5);
    expect(shortMrTodayRealizedPnl("2026-10-12", -2.5, day + 60_000)).toBe(0);
    expect(shortMrAccumulateDailyPnl(dayKey, -2.5, day + 60_000, 0.75)).toEqual(
      {
        day: dayKey,
        pnl: -1.75,
      },
    );
    expect(
      shortMrAccumulateDailyPnl("2026-10-12", -2.5, day + 60_000, 0.75),
    ).toEqual({
      day: dayKey,
      pnl: 0.75,
    });
    expect(shortMrAccumulateDailyPnl(dayKey, -2.5, day - 1, 0.25)).toEqual({
      day: "2026-10-12",
      pnl: 0.25,
    });
    expect(
      shortMrDailyPnlAfterClose(dayKey, -2.5, "2026-10-13", -4, 0.75),
    ).toBe(-1.75);
    expect(shortMrDailyPnlAfterClose("2026-10-12", -9, dayKey, -4, 0.75)).toBe(
      -3.25,
    );
  });

  it("circuit breaker trips on a recent losing sample and recovers as losses age out", () => {
    const now = Date.UTC(2026, 9, 13, 12);
    const day = 24 * 3_600_000;
    const losers = Array.from({ length: 12 }, (_, i) => ({
      pnlUsd: -1,
      exitTime: now - (i + 1) * 3_600_000,
    }));
    expect(shortMrCircuitBreaker(losers, now).tripped).toBe(true);
    // Too few closes: never trips on noise.
    expect(shortMrCircuitBreaker(losers.slice(0, 9), now).tripped).toBe(false);
    // Same losses, but older than the 7-day window: no longer a halt.
    const stale = losers.map((t) => ({ ...t, exitTime: now - 8 * day }));
    expect(shortMrCircuitBreaker(stale, now)).toEqual({
      tripped: false,
      wins: 0,
      sample: 0,
    });
  });

  it("clamps the short-book position cap to a whole number from 1 to 30, default 3", () => {
    expect(shortMrMaxOpenPositions(undefined)).toBe(3);
    expect(shortMrMaxOpenPositions(null)).toBe(3);
    expect(shortMrMaxOpenPositions(NaN)).toBe(3);
    expect(shortMrMaxOpenPositions(2.5)).toBe(3);
    expect(shortMrMaxOpenPositions(0)).toBe(1);
    expect(shortMrMaxOpenPositions(-4)).toBe(1);
    expect(shortMrMaxOpenPositions(5)).toBe(5);
    expect(shortMrMaxOpenPositions(10)).toBe(10);
    expect(shortMrMaxOpenPositions(30)).toBe(30);
    expect(shortMrMaxOpenPositions(99)).toBe(SHORT_MR_MAX_OPEN_LIMIT);
    // One position per coin is the hard ceiling.
    expect(SHORT_MR_MAX_OPEN_LIMIT).toBeLessThanOrEqual(LAYER1_PAIRS.length);
  });

  it("uses stricter thresholds and wider stop allowance for alts", () => {
    expect(shortMrThresholds("BTC").rsi7).toBeLessThan(
      shortMrThresholds("WIF").rsi7,
    );
    expect(shortMrThresholds("ETH").maxStopPct).toBe(2);
    expect(shortMrThresholds("WIF").maxStopPct).toBe(4);
  });

  it("detects a high-RSI alt pump followed by a closed bearish reversal bar", () => {
    const closes = [
      ...Array(40).fill(100),
      ...Array.from({ length: 16 }, (_, i) => 100 * 1.018 ** (i + 1)),
    ];
    const lastPumpClose = closes[closes.length - 1];
    closes.push(lastPumpClose * 0.95);
    const candles = candlesFrom(closes).map((bar, index) =>
      index === closes.length - 2
        ? { ...bar, volume: 250 }
        : index === closes.length - 1
          ? { ...bar, open: bar.close * 1.02, high: bar.close * 1.025 }
          : bar,
    );
    const signal = evaluateShortMeanReversion("WIF", candles);
    expect(signal.signal).toBe(true);
    expect(signal.rsi7).toBeLessThan(100);
    expect(signal.rsi14).toBeGreaterThan(72);
    expect(signal.volumeRatio).toBeGreaterThanOrEqual(1.5);
  });

  it("requires enough data and never signals on ordinary quiet candles", () => {
    expect(
      evaluateShortMeanReversion(
        "BTC",
        candlesFrom(Array.from({ length: 30 }, (_, i) => 100 + i * 0.1)),
      ).signal,
    ).toBe(false);
    const result = evaluateShortMeanReversion(
      "BTC",
      candlesFrom(Array.from({ length: 80 }, (_, i) => 100 + Math.sin(i / 3))),
    );
    expect(result.signal).toBe(false);
  });

  it("skips setups whose volatility requires a stop wider than the class cap", () => {
    expect(shortMrStopPct("BTC", 1.2)).toBeNull();
    expect(shortMrStopPct("WIF", 1.2)).toBeCloseTo(1.8);
  });

  it("prices MEXC maker/taker fees, adverse exit slip and short funding signs", () => {
    expect(shortMrFeesUsd(10_000, true)).toBeCloseTo(14);
    expect(shortMrFeesUsd(10_000, false)).toBeCloseTo(16);
    expect(shortMrExitFill(100, false)).toBeCloseTo(100.05);
    expect(shortMrExitFill(100, true)).toBe(100);
    expect(
      shortMrFundingCashflow({
        notional: 10_000,
        entryRate: 0.001,
        entryTime: 1,
        exitTime: 9 * 3_600_000,
        settlements: [{ rate: 0.0005, settleTime: 4 * 3_600_000 }],
      }),
    ).toBe(-5);
    expect(
      shortMrFundingCashflow({
        notional: 10_000,
        entryRate: 0.001,
        entryTime: 0,
        exitTime: 9 * 3_600_000,
      }),
    ).toBe(-10);
  });

  it("applies cost-aware reward/risk and 0.5% risk / 3x notional cap", () => {
    expect(shortMrNetRewardRisk(100, 96.8, 2, 5)).toBeGreaterThan(1.25);
    expect(shortMrNetRewardRisk(100, 99, 2, 15)).toBeLessThan(1.25);
    // Exit slippage is counted once (5 bps = 0.05%). The entry price already
    // includes entry slippage, so it must not be subtracted again.
    const rrNoSlip = shortMrNetRewardRisk(100, 96.8, 2, 0);
    const rrSlip = shortMrNetRewardRisk(100, 96.8, 2, 5);
    expect(rrNoSlip).toBeGreaterThan(rrSlip);
    expect(rrNoSlip - rrSlip).toBeLessThan(0.2);
  });

  it("catches a stop breached by an upward wick between polls", () => {
    // Polled price is safely below the 102 stop, but a 5m bar wicked to 102.5.
    const wick = shortMrStopBreach({
      price: 100,
      recentHighs: [101, 102.5],
      stopPrice: 102,
    });
    expect(wick.hit).toBe(true);
    expect(wick.fillPrice).toBe(102.5);
    // No wick and polled price below stop: no breach, fill is the polled price.
    const calm = shortMrStopBreach({
      price: 100,
      recentHighs: [100.5, 101],
      stopPrice: 102,
    });
    expect(calm.hit).toBe(false);
    expect(calm.fillPrice).toBe(101);
    // Polled price above stop is a breach even with no kline data.
    expect(
      shortMrStopBreach({ price: 102.2, recentHighs: [], stopPrice: 102 }).hit,
    ).toBe(true);
    // Non-finite highs are ignored.
    expect(
      shortMrStopBreach({
        price: 100,
        recentHighs: [Number.NaN],
        stopPrice: 102,
      }).hit,
    ).toBe(false);
    const qty = shortMrEntrySize(1000, 100, 1);
    expect(qty * 100).toBeLessThanOrEqual(3000);
    expect(qty * 100 * 0.01).toBeLessThanOrEqual(5);
  });

  it("blocks short entry during strong BTC bull conditions", () => {
    const closes = Array.from({ length: 100 }, (_, i) => 100 + i * 0.3);
    const bars = candlesFrom(closes).map((bar) => ({
      ...bar,
      high: bar.close * 1.001,
      low: bar.close * 0.999,
    }));
    expect(isExtremeBullRegime(bars)).toBe(true);
  });

  it("prioritizes stop and target, then RSI and holding-time exits", () => {
    expect(
      shortMrExitReason({
        price: 105,
        stopPrice: 104,
        targetPrice: 98,
        rsi7: 30,
        entryTime: 0,
        now: 1,
        coin: "BTC",
      }),
    ).toBe("Stop Loss");
    expect(
      shortMrExitReason({
        price: 97,
        stopPrice: 104,
        targetPrice: 98,
        rsi7: 30,
        entryTime: 0,
        now: 1,
        coin: "BTC",
      }),
    ).toBe("Mean Reversion Target");
    expect(
      shortMrExitReason({
        price: 100,
        stopPrice: 104,
        targetPrice: 98,
        rsi7: 45,
        entryTime: 0,
        now: 1,
        coin: "BTC",
      }),
    ).toBe("RSI Mean Reversion");
    expect(
      shortMrExitReason({
        price: 100,
        stopPrice: 104,
        targetPrice: 98,
        rsi7: null,
        entryTime: 0,
        now: 24 * 3_600_000,
        coin: "BTC",
      }),
    ).toBe("Time Exit");
  });
});
