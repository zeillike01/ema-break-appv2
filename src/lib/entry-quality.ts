/**
 * ENTRY QUALITY SCORE (2026-12-26, LIVE book only) — five checks, one point each.
 *
 * The score answers one question at decision time: is this a good place to
 * enter, or is the book buying/selling the tail of a move that already
 * happened? It is stored raw (`q` plus its four inputs) on every live trade row
 * so a later lab can price it without reconstructing anything.
 *
 * The five checks (+1 / -1 each, range -5..+5):
 *   1. side            SHORT +1, LONG -1
 *   2. priceChange2h   pair fell over the 2h before entry (+1), else -1
 *   3. btcChange1h     BTC 1h change under +0.05% (+1), else -1
 *   4. coinWinRate20   the coin's own last-20 win rate under 65% (+1), else -1
 *   5. imbalance       bid share of the book under 0.55 (+1), else -1
 *
 * Every boundary is inclusive on the LOSING side, exactly as specified:
 * BTC 0.05% -> -1, imbalance 0.55 -> -1, win rate 65% -> -1, flat price -> -1.
 *
 * Contract: PURE. No I/O, no clock, no config read — the caller supplies all
 * inputs. A missing or non-finite input makes the score INCOMPLETE (`q: null`)
 * and the gate FAILS OPEN, so a data blackout can never freeze a side.
 */

/** The gate floor: a new SHORT needs at least this score. */
export const ENTRY_QUALITY_MIN_Q = 3;

/** Score range: five checks, one point each. */
export const ENTRY_QUALITY_MIN_SCORE = -5;
export const ENTRY_QUALITY_MAX_SCORE = 5;

/** BTC 1h % change at or above this makes check 3 a -1. */
export const ENTRY_QUALITY_BTC_1H_MAX_PCT = 0.05;

/** Coin last-20 win rate (percent) at or above this makes check 4 a -1. */
export const ENTRY_QUALITY_WIN_RATE_MAX_PCT = 65;

/** Bid share of the book at or above this makes check 5 a -1. */
export const ENTRY_QUALITY_IMBALANCE_MAX = 0.55;

export interface EntryQualityInput {
  /** Candidate side: "SHORT" or "LONG". Anything else = incomplete. */
  side?: string | null;
  /** The pair's % price change over the 2 hours before entry. */
  priceChange2h?: number | null;
  /** BTC's % change over the last closed 1h candle. */
  btcChange1h?: number | null;
  /** The coin's own win rate (percent, 0-100) over its last 20 closed trades. */
  coinWinRate20?: number | null;
  /** Bid share of the book, bid / (bid + ask), 0-1. */
  bidAskImbalance?: number | null;
}

export interface EntryQualityResult {
  /** -5..+5, or null when any input is missing / non-finite. */
  q: number | null;
  /** True only when every input was present and finite. */
  complete: boolean;
  /** The five individual checks, in the order above (+1 / -1). Empty if incomplete. */
  checks: number[];
}

const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);

/**
 * Score one entry. Pure and total: never throws, never reads anything outside
 * its input.
 */
export function scoreEntryQuality(input: EntryQualityInput): EntryQualityResult {
  const side = input.side;
  if (side !== "SHORT" && side !== "LONG") return { q: null, complete: false, checks: [] };
  if (
    !finite(input.priceChange2h) ||
    !finite(input.btcChange1h) ||
    !finite(input.coinWinRate20) ||
    !finite(input.bidAskImbalance)
  ) {
    return { q: null, complete: false, checks: [] };
  }

  const checks = [
    side === "SHORT" ? 1 : -1,
    input.priceChange2h < 0 ? 1 : -1,
    input.btcChange1h < ENTRY_QUALITY_BTC_1H_MAX_PCT ? 1 : -1,
    input.coinWinRate20 < ENTRY_QUALITY_WIN_RATE_MAX_PCT ? 1 : -1,
    input.bidAskImbalance < ENTRY_QUALITY_IMBALANCE_MAX ? 1 : -1,
  ];
  const q = checks.reduce((sum, c) => sum + c, 0);
  return { q, complete: true, checks };
}

export interface EntryQualityGateInput {
  /** Resolved config flag. An explicit false disarms; unset means ON. */
  enabled?: boolean | null;
  side?: string | null;
  q?: number | null;
}

/**
 * Gate reason when a new entry must be refused, else null.
 *
 * SHORT only: LONG never blocks, and an INCOMPLETE score (q null) fails open.
 * Armed unless the resolved flag is exactly false, so an unset live config row
 * protects the book (operator direction: default ON for shorts).
 */
export function entryQualityBlocks(input: EntryQualityGateInput): string | null {
  if (input.enabled === false) return null;
  if (input.side !== "SHORT") return null;
  const q = input.q;
  if (q == null || !Number.isFinite(q)) return null;
  if (q >= ENTRY_QUALITY_MIN_Q) return null;
  return `entry quality q ${q} < ${ENTRY_QUALITY_MIN_Q} (SHORT) — weak entry context`;
}
