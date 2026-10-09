/**
 * Deterministic FAKE Wolfe rows for pipeline verification. Never used by the
 * live tick. Rows are typed against the Convex schema so the seed mutation
 * needs no casts. Values are plausible, not real market data.
 */
import type { Doc } from "../convex/_generated/dataModel";

export type SeedSignal = Omit<Doc<"signals">, "_id" | "_creationTime" | "configVersionId">;
export type SeedTrade = Omit<Doc<"trades">, "_id" | "_creationTime" | "signalId" | "configVersionId">;
export interface SeedRow {
  signal: SeedSignal;
  taken: boolean;
  skipReason?: string;
  outcome48: { mfeR: number; maeR: number; complete: boolean };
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
    const direction = rnd() < 0.5 ? "long" : "short";
    const sign = direction === "long" ? 1 : -1;
    const symbol = SYMBOLS[Math.floor(rnd() * SYMBOLS.length)];
    const ts = START + n * 9 * HOUR_MS + Math.floor(rnd() * 4) * HOUR_MS;
    const entry = 50 + rnd() * 50;
    const atr = entry * (0.01 + rnd() * 0.02);
    const sym = 0.4 + rnd() * 1.6;
    const over = -0.5 + rnd() * 2;
    const trendRoll = rnd();
    const trend4h = trendRoll < 0.4 ? "up" : trendRoll < 0.8 ? "down" : "flat";
    const withTrend = trend4h === "flat" ? "neutral" : (direction === "long") === (trend4h === "up") ? "with" : "against";
    const p5Ts = ts - 2 * HOUR_MS;
    const p1 = { ts: ts - 12 * HOUR_MS, price: entry * 1.1 };
    const p2 = { ts: ts - 10 * HOUR_MS, price: entry * 1.2 };
    const p3 = { ts: ts - 8 * HOUR_MS, price: entry * 1.0 };
    const p4 = { ts: ts - 6 * HOUR_MS, price: entry * 1.15 };
    const p5 = { ts: p5Ts, price: entry * 1.02 };
    const confirmation = CONF[Math.floor(rnd() * CONF.length)];
    const session = SESSIONS[Math.floor(rnd() * SESSIONS.length)];
    const taken = rnd() < 0.8;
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
    const signal: SeedSignal = {
      symbol,
      direction,
      ts,
      p1, p2, p3, p4, p5,
      waveBars: [2, 2, 2, 2],
      waveSlopesAtr: [-0.2, 0.2, -0.2, 0.2].map((x) => +(x * sign).toFixed(4)),
      symmetryRatio: sym,
      channelWidthAtr: 1 + rnd() * 2,
      overshootAtr: over,
      sweetZone: over >= 0 && over <= 1,
      epaPrice: entry * (1 + sign * 0.04),
      entryToEpaAtr: 2 + rnd() * 2,
      entryToEpaR: 2 + rnd() * 2,
      projectedEtaBars: etaBars,
      confirmation,
      barsP5ToEntry: 2,
      trend4h,
      withTrend,
      atr14: atr,
      atrPercentile: rnd(),
      volVsAvg20: 0.5 + rnd() * 2,
      session,
      dayOfWeek: Math.floor(rnd() * 7),
      distanceToKeyLevelAtr: rnd() * 3,
      entryPrice: entry,
      atrPctAtEntry: (100 * atr) / entry,
      taken,
      skipReason: taken ? undefined : "position open",
      paperTradeId: undefined,
      loggedAt: ts + HOUR_MS,
      outcomePending: false,
      outcome24: undefined,
      outcome48,
    };
    const row: SeedRow = { signal, taken, skipReason: signal.skipReason, outcome48 };
    if (taken) {
      const stopDist = atr;
      row.trade = {
        isClosed: true,
        paperTradeId: undefined,
        symbol,
        direction,
        intendedEntry: entry,
        actualEntry: entry,
        slippageBps: 0,
        sizeCoin: 1,
        sizeUsd: entry,
        initialRiskUsd: stopDist,
        entryTs: ts,
        exitTs: ts + barsHeld * HOUR_MS,
        exitPrice: entry + sign * rMultiple * stopDist,
        exitReason,
        rMultiple,
        mfeR,
        maeR,
        barsHeld,
        pctToEpa,
        targetBeforeEta: exitReason === "target" && barsHeld <= etaBars,
        feesUsd: entry * 0.001,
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
