/**
 * BTC regime side gate — pure classification + blocking rule. (2026-09-13)
 *
 * BTC's own 4h EMA75 slope classifies the macro tape as up/down/chop from
 * CLOSED bars only (no lookahead): slope = (EMA75[t] − EMA75[t−lookback]) /
 * EMA75[t−lookback]; up > +th, down < −th, else chop.
 *
 * The pre-registered blocking rule (run-btc-regime-gate-lab.ts): block LONG
 * in chop, block SHORT in up. The gauntlet: blocked cohort 251t at −72.1R
 * (WR 27.9%) on the armed stack, all four books lifted (+0.065…+0.083
 * net/t), OOS ≈ 2× IS on every arm, every threshold/lookback neighborhood
 * held. Wired at ±0.5% over 18 bars (the primary parameters).
 *
 * Shared by the proxy engine (proxy-v5) so the shipped code and the lab can
 * never drift. Fail-open contract: insufficient/invalid data → undefined →
 * the caller allows the trade (a blackout must not freeze the book).
 */

import type { Kline } from "./types";
import { emaSeeded } from "./proxy-signal";

export const BTC_REGIME_EMA = 75;
export const BTC_REGIME_LOOKBACK = 18;
export const BTC_REGIME_TH_PCT = 0.5;

/** Minimum bars for a valid classification: EMA seed + lookback + the
 * forming bar excluded (read at length−2). */
export const BTC_REGIME_MIN_BARS = BTC_REGIME_EMA + BTC_REGIME_LOOKBACK + 2;

export interface BtcRegime {
  ema: number;
  slopePct: number;
  regime: "up" | "down" | "chop";
}

/** Classify BTC's macro regime from a 4h kline series (closed bars only —
 * reads index length−2, the last CLOSED bar, matching the EMA75 gate's
 * convention). Undefined = insufficient/invalid data → caller fails open. */
export function btcRegimeFromKlines(kl: Kline[]): BtcRegime | undefined {
  if (!kl || kl.length < BTC_REGIME_MIN_BARS) return undefined;
  const closes = kl.map((k) => k.close);
  const e = emaSeeded(closes, BTC_REGIME_EMA);
  const i = kl.length - 2;
  const now = e[i], before = e[i - BTC_REGIME_LOOKBACK];
  if (!Number.isFinite(now) || !Number.isFinite(before) || before <= 0) return undefined;
  const slopePct = (100 * (now - before)) / before;
  const regime = slopePct > BTC_REGIME_TH_PCT ? "up" : slopePct < -BTC_REGIME_TH_PCT ? "down" : "chop";
  return { ema: now, slopePct, regime };
}

export const BTC_REGIME_TF_MS = 4 * 60 * 60 * 1000;

/**
 * Cache-validity rule for the bar-guarded regime cache (2026-09-16).
 *
 * The verdict is a PURE function of the closed 4h series, and that series only
 * advances when a 4h bar closes — so a cached verdict is reusable exactly
 * while `now` sits in the same 4h bucket (i.e. while the newest CLOSED bar is
 * still the one the fetch saw). `cachedBarOpenTime` is the newest CLOSED bar
 * openTime at the time of the fetch (the same quantity `newestClosedBarOpen`
 * derives), so `>=` is the whole rule: a cache entry from the current or a
 * newer bucket is valid, anything older is a miss → fetch (old behavior).
 *
 * Kept pure and separate from Convex so the invariant is unit-testable.
 */
export function btcRegimeCacheValid(
  cachedBarOpenTime: number,
  now: number,
  tfMs: number = BTC_REGIME_TF_MS,
): boolean {
  const newestClosed = Math.floor(now / tfMs) * tfMs - tfMs;
  return cachedBarOpenTime >= newestClosed;
}

/** The pre-registered blocking rule: LONG dies in chop, SHORT dies in up. */
export function btcRegimeBlocks(regime: "up" | "down" | "chop", side: "LONG" | "SHORT"): boolean {
  if (side === "LONG") return regime === "chop";
  return regime === "up";
}

/** The DOWN-BLOCK extension (2026-09-14, layer2-only): in regime "down",
 * block BOTH sides. Grind-fix lab (run-layer2-grind-fix-lab.ts): the Jun–Jul
 * autopsy found LONG-in-up −149.8R and SHORT-in-down −84.3R as the bleeders;
 * vetoing all down-regime entries lifts the layer2 full-stack surrogate era
 * +17.9 → +156.3R with both profitable windows intact (Mar–May +73.5 →
 * +91.8R, Aug–Sep +153.4 → +157.4R), cohort poison (2,303t at −137.2R,
 * −0.060/t), and every threshold/lookback neighborhood era-positive.
 * Layer2-only by measurement: the proxy's SHORT-in-down cohort is its best
 * (+28.5R era), so the proxy engine never reads this rule. */
export function btcRegimeDownBlocks(regime: "up" | "down" | "chop"): boolean {
  return regime === "down";
}
