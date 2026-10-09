/**
 * Deterministic FAKE Wolfe rows for pipeline verification. Never used by the
 * live tick. Journal rows are typed against the wolfeSignals schema (with
 * codeVersion "fake-seed"); trades against the trades schema. Values are
 * plausible, not real market data.
 */
import type { Doc } from "../convex/_generated/dataModel";

export type SeedJournal = Omit<Doc<"wolfeSignals">, "_id" | "_creationTime" | "configVersionId">;
export type SeedTrade = Omit<Doc<"trades">, "_id" | "_creationTime" | "signalId" | "configVersionId">;
export interface SeedRow {
  journal: SeedJournal;
  trade?: SeedTrade;
}

/** mulberry32: small seeded PRNG so the same count always yields the same rows. */
export function prng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SYMBOLS = ["ADA", "AVAX", "DOT", "LINK", "XRP", "SOL", "ETH", "PENDLE"];
const SESSIONS = ["asia", "europe", "us", "late"] as const;
const CONF = ["hammer", "engulfing", "pin", "none"] as const;
const HOUR_MS = 3_600_000;
const START = Date.UTC(2026, 6, 1);

export function buildSeedRows(count: number): SeedRow[] {
  const rnd = prng(20261009);
  const rows: SeedRow[] = [];
  for (let n = 0; n < count; n++) {
    const type = rnd() < 0.5 ? "LONG" : "SHORT";
    const sign = type === "LONG" ? 1 : -1;
    const coin = SYMBOLS[Math.floor(rnd() * SYMBOLS.length)];
    const signalTime = START + n * 9 * HOUR_MS + Math.floor(rnd() * 4) * HOUR_MS;
    const signalPrice = 50 + rnd() * 50;
    const atr = signalPrice * (0.01 + rnd() * 0.02);
    const stopDist = atr; // STOP_ATRS = 1
    const sym = 0.4 + rnd() * 1.6;
    const over = -0.5 + rnd() * 2;
    const trendRoll = rnd();
    const trend4h = trendRoll < 0.4 ? "up" : trendRoll < 0.8 ? "down" : "flat";
    const dir = type === "LONG" ? "long" : "short";
    const withTrend = trend4h === "flat" ? "neutral" : (dir === "long") === (trend4h === "up") ? "with" : "against";
    const confirmation = CONF[Math.floor(rnd() * CONF.length)];
    const session = SESSIONS[Math.floor(rnd() * SESSIONS.length)];
    const entered = rnd() < 0.8;
    const r = rnd();
    // Win ≈ 42% at +2R, else stop at -1R or a signal exit in between.
    const rMultiple = r < 0.42 ? 2 : r < 0.8 ? -1 : -0.5 + rnd() * 1.2;
    const exitReason = r < 0.42 ? "target" : r < 0.8 ? "stop" : "invalidation";
    const barsHeld = 1 + Math.floor(rnd() * 30);
    const mfeR = Math.max(rMultiple, 0) + rnd() * 0.8;
    const maeR = Math.max(-rMultiple, 0) * 0.6 + rnd() * 0.8;
    const etaBars = 4 + Math.floor(rnd() * 20);
    const pctToEpa = Math.min(150, Math.max(0, mfeR * 60 + rnd() * 20));
    const outcome48 = { mfeR: +(mfeR * 0.9 + rnd() * 0.3).toFixed(4), maeR: +(maeR * 0.9).toFixed(4), complete: true };
    const journal: SeedJournal = {
      book: "wolfe",
      coin,
      type,
      signalTime,
      signalPrice,
      variant: "wolfe-v1",
      codeVersion: "fake-seed",
      stopAtrs: 1,
      targetR: 2,
      riskPct: 0.01,
      stopDist,
      universeSize: 39,
      entered,
      blockReason: entered ? undefined : "open-position",
      session,
      regime: trend4h,
      atrPctAtEntry: (100 * atr) / signalPrice,
      volRatioAtEntry: 0.5 + rnd() * 2,
      mfe24hR: +(mfeR * 0.8).toFixed(4),
      mae24hR: +(maeR * 0.8).toFixed(4),
      resolvedAt: signalTime + 25 * HOUR_MS,
      p1: { ts: signalTime - 12 * HOUR_MS, price: signalPrice * 1.1 },
      p2: { ts: signalTime - 10 * HOUR_MS, price: signalPrice * 1.2 },
      p3: { ts: signalTime - 8 * HOUR_MS, price: signalPrice * 1.0 },
      p4: { ts: signalTime - 6 * HOUR_MS, price: signalPrice * 1.15 },
      p5: { ts: signalTime - 2 * HOUR_MS, price: signalPrice * 1.02 },
      waveBars: [2, 2, 2, 2],
      waveSlopesAtr: [-0.2, 0.2, -0.2, 0.2].map((x) => +(x * sign).toFixed(4)),
      symmetryRatio: sym,
      channelWidthAtr: 1 + rnd() * 2,
      overshootAtr: over,
      sweetZone: over >= 0 && over <= 1,
      epaPrice: signalPrice * (1 + sign * 0.04),
      entryToEpaAtr: 2 + rnd() * 2,
      entryToEpaR: 2 + rnd() * 2,
      projectedEtaBars: etaBars,
      confirmation,
      barsP5ToEntry: 2,
      trend4h,
      withTrend,
      atrPercentile: rnd(),
      volVsAvg20: 0.5 + rnd() * 2,
      distanceToKeyLevelAtr: rnd() * 3,
      paperTradeId: undefined,
      outcome48,
    };
    const row: SeedRow = { journal };
    if (entered) {
      row.trade = {
        isClosed: true,
        paperTradeId: undefined,
        symbol: coin,
        direction: dir,
        intendedEntry: signalPrice,
        actualEntry: signalPrice,
        slippageBps: 0,
        sizeCoin: 1,
        sizeUsd: signalPrice,
        initialRiskUsd: stopDist,
        entryTs: signalTime,
        exitTs: signalTime + barsHeld * HOUR_MS,
        exitPrice: signalPrice + sign * rMultiple * stopDist,
        exitReason,
        rMultiple,
        mfeR,
        maeR,
        barsHeld,
        pctToEpa,
        targetBeforeEta: exitReason === "target" && barsHeld <= etaBars,
        feesUsd: signalPrice * 0.001,
        fundingUsd: 0,
        decisionLatencyMs: 13 * 60_000,
        rejectedOrders: 0,
        partialFills: 0,
        apiErrors: 0,
        missedCandles: 0,
      };
    }
    rows.push(row);
  }
  return rows;
}
