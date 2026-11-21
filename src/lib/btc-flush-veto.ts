/**
 * BTC 1H FLUSH VETO — SHORT side only (2026-11-21).
 *
 * A SHORT fired immediately after BTC dumps hard in the last CLOSED hour is
 * entering the tail of a move that already happened: the break the setup wants
 * to sell has printed, and what tends to follow is the bounce that tags the
 * stop. Measured on the 437 closed paper shorts (2026-11-07 → 11-21, 94%
 * trend-down): the `btcChange1h ≤ −0.6` cohort ran 39.6% wins and +0.000R,
 * a 64% stop rate (vs 44% for the rest) and a median peak of 0.66R (vs 1.54R).
 * It is the only one of the three 2026-11-21 candidate filters that repeated in
 * both halves of the window, held WITHIN each day (day-stratified Δ −0.344R,
 * p=0.002) and survived a leave-one-day-out sweep (Δ −0.52…−0.75R).
 *
 * Mechanism, not a proxy: in that cohort the pair's own 1h trend was still UP
 * in 76 of 101 trades and volume was below its 20-bar average in 42 of them —
 * i.e. the pair had not broken down, BTC had just flushed. The good shorts fire
 * while BTC is flat/bouncing (62–64% wins), not while it is selling off.
 *
 * Contract: SHORT only, fail-open. A missing/non-finite btcChange1h ALLOWS the
 * trade (a data blackout must never freeze a side), and the rule is inert
 * unless the stored config flag is exactly `true`. No gate, score, size or exit
 * other than this one reads it.
 */

/** The measured threshold: BTC's last closed 1h candle fell this much or more. */
export const BTC_FLUSH_VETO_PCT = -0.6;

/** Forward-record tag: the cohort this veto removed (record-only, no rule). */
export const SHADOW_TAG_BTC_FLUSH_SHORT = "btc-flush-short";

export interface BtcFlushVetoInput {
  /** Stored config flag; only an explicit true arms the veto. */
  enabled?: boolean | null;
  /** The candidate side. Anything but "SHORT" passes untouched. */
  side?: string | null;
  /** BTC % change over the last closed 1h candle at decision time. */
  btcChange1h?: number | null;
}

/**
 * Veto reason when a SHORT would be entered into a BTC flush, else null.
 * Pure: no I/O, no clock, no config read — the caller supplies all three.
 */
export function btcFlushVetoBlocks(input: BtcFlushVetoInput): string | null {
  if (input.enabled !== true) return null;
  if (input.side !== "SHORT") return null;
  const change = input.btcChange1h;
  // Fail-open: no reading is not a reading of zero.
  if (change == null || !Number.isFinite(change)) return null;
  if (change > BTC_FLUSH_VETO_PCT) return null;
  return `BTC 1H flush (btcChange1h ${change.toFixed(2)}% <= ${BTC_FLUSH_VETO_PCT}%) — shorting into a BTC sell-off`;
}
