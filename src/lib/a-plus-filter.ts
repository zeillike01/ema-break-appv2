/**
 * THE A+ ENTRY FILTER — the one rule that cleared both bars.
 *
 * SOURCE (bun run lab:paperquality -> data/lab/paper-quality-lab.json)
 * 468 closed paper trades over 12 days (2026-09-13 -> 09-25). 27 causal fields
 * screened on the train half at |Fisher z| > sqrt(2*ln 27) = 2.57; every arm
 * then priced against 400 size-matched random subsets of the same book (a
 * filter that trades less flatters itself mechanically, so the null is the
 * only fair comparison) and required to beat the whole-book R/t in BOTH
 * chronological halves.
 *
 * THE ARM: `shortScore` in the LOWEST 15% (direction -1). Note this is NOT the
 * margin rule (longScore - shortScore): that variant was priced too and it
 * FAILS the second half (0.315 R/t), so the shipped rule is the single-field
 * cutoff the lab actually validated.
 *
 * FROZEN THRESHOLD: -28.38 (the 15th-percentile boundary of the lab window).
 * The lab swept a QUANTILE; a live book cannot re-fit a quantile without the
 * rule changing meaning under it, so the boundary is frozen here once. It is a
 * FITTED constant and must stay fixed — re-deriving it from the forward record
 * would turn the test into another in-sample fit.
 *
 * CLEAN-UP NOTE: the lab's own "kept 70" slice sorted all 468 rows including
 * ones with a missing shortScore, so 6 unscored rows rode along on NaN sort
 * behaviour. Restricting to rows that actually HAVE a shortScore gives 64
 * trades and a BETTER result (PF 4.129 vs 3.553), so the rule below is the
 * substantive one, not the artifact.
 *
 * MEASURED ON THE LAB WINDOW (64 trades, 100% LONG):
 *   R/t 0.947   PF 4.129   WR 70.3%   net +60.63R   maxDD 3.06R
 *   whole book: R/t 0.377  PF 1.753  WR 51.1%  net +176.27R  maxDD 15.33R
 *   half1 n 49 R/t 0.977 | half2 n 15 R/t 0.849 | both above base: YES
 *
 * WHAT THIS DOES NOT KNOW:
 *  - 64 trades is small and the second half holds 15. That is a thin tail.
 *  - `shortScore` is the bot's own score, and that score has already lost an
 *    out-of-sample test once on a different book (data/lab/arm-score-lab.json:
 *    walk-forward PF 1.321 vs 1.326, 49.4% beat rate = a coin flip). This
 *    result differs — different book, side-signed raw field, 4/4 folds — but
 *    the underlying variable has been wrong before.
 *  - It selects which LONGS to take. It says nothing about shorts, which it
 *    drops entirely.
 *  - The threshold is fitted on 12 days of one book.
 *
 * Verdict discipline: paper only. Accumulate a forward record before it goes
 * anywhere near the live engine.
 */

/** Same side vocabulary as layer2-signal's Signal ("LONG" | "SHORT"). */
export type APlusSide = "LONG" | "SHORT";

/**
 * Maximum `shortScore` a LONG may carry to qualify as an A+ setup.
 *
 * Fitted and frozen — see the module header. Lower is stricter.
 */
export const A_PLUS_SHORT_SCORE_MAX = -28.38;

/**
 * Does this decision qualify as an A+ setup?
 *
 * Reads exactly one decision-time field: `shortScore`, as recorded by the scan
 * at the moment it decided. No outcome field is read here, and none may be
 * added — see src/lib/paper-feature-contract.ts for the guard this project
 * keeps against post-hoc leakage.
 *
 * `shortScore` may legitimately be absent (the field is optional on rows from
 * before it was recorded). Missing data must never grant the label, so those
 * decisions are declined rather than guessed.
 */
export function isAPlusSetup(side: APlusSide, shortScore: number | null | undefined): boolean {
  if (side !== "LONG") return false;
  if (shortScore == null || !Number.isFinite(shortScore)) return false;
  return shortScore <= A_PLUS_SHORT_SCORE_MAX;
}
