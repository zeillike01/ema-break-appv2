/**
 * R-LOCK TRAILING EXIT — shared pure logic (2026-09-20).
 *
 * WHY THIS EXISTS
 * An audit of the paper book's 96 stop-outs against the 15m EMA30 found the
 * losing cohort is not "entries with no trend" (that degeneracy is already
 * priced — those cohorts net ~break-even because their wins average 1.69R).
 * It is trades that RAN and then gave it back: 74% of stop-outs saw price
 * trade back through the 15m EMA30 with the EMA30 slope rolling over, after
 * the position had already been in profit.
 *
 * A fixed 2R target cannot exploit that: it truncates the right tail, while
 * the 1.5% stop eats the base. Measured on the project's own backtest engine
 * (25 pairs, 2026-05-28 → 09-13, 1,878 out-of-sample signals, net of fees):
 *
 *   fixed 2R target            -0.062 R/trade   (-111.5R)
 *   best fixed TP (1.25R)      -0.047 R/trade    (-90.4R)
 *   R-lock from 1.5R, 0.25 step +0.038 R/trade   (+70.6R)
 *
 * The gain is the tail the fixed target cannot reach: 110 out-of-sample
 * trades exited above 2R under the lock, none could under a 2R cap. It held
 * in-sample (+0.139), in all five out-of-sample months, on both sides, and
 * across a PLATEAU of parameters (start 1.0-2.0R, either step size, any max
 * from 3R to 12R) rather than a single tuned value.
 *
 * 6-MONTH RE-RUN (2026-09-20, src/lib/run-6m-rlock-backtest.ts): the same
 * measurement over 2026-03-20 → 09-19 (25 era-frozen pairs, 3,071/3,212
 * trades) reproduces the window above almost exactly — sub-window parity
 * −0.064 R/t vs the documented −0.062, +0.032 vs +0.038 — and holds for the
 * full six months: fixed 2R −0.065 R/t (−199.8R) vs the shipped lock
 * 1.5R/0.25/6R +0.026 R/t (+82.9R). The lock beat FIXED in all 7 months, both
 * sides, 20 of 25 pairs, and every member of the fixed-TP family (1.0R −0.070
 * … 3.0R −0.090); paired-day test t = 5.62. The edge is somewhat smaller over
 * the longer window (lock +0.026 R/t vs the documented +0.038; Δ vs fixed
 * +0.091 vs +0.100) and the step-size arm of the plateau is not uniform
 * (step 0.25R is the good end at +0.026, step 0.5R +0.011, step 1R ~flat to
 * slightly negative) — so treat 0.25R as load-bearing, not arbitrary. Note the
 * lock does not make a losing month profitable (April 2026 stays −0.311 R/t):
 * it reduces the loss.
 *
 * SEMANTICS — deliberately identical to `src/lib/backtest.ts` (tpMode
 * "rlock"), which is where the numbers above were measured:
 *   0. if this sample already breached the ORIGINAL stop, stand down and let
 *      the book's own stop logic own the outcome (the backtest tests
 *      `bar.low <= slPrice` before it tests the lock, precisely so a bar that
 *      hit BOTH books −1R rather than the rung);
 *   1. breach of the STORED lock is checked against the current price, BEFORE
 *      this sample may ratchet the lock (the backtest checks within-bar low
 *      vs the previous bar's lock);
 *   2. then the max-target full exit, on the current price;
 *   3. only then does the sample update the peak and ratchet the lock.
 * The lock ratchets one-way only. `startR <= 0` disables the lock entirely,
 * in which case the caller keeps its fixed TP unchanged.
 *
 * Ordering note: the host engines poll on a 5-minute cadence, so one sample
 * is one price, not a bar's high/low. A caller wanting exact backtest parity
 * feeds low then high in that order (see the parity test in run-rlock-parity).
 */

export type RLockParams = {
  /** R multiple at which locking starts. <= 0 = lock off. */
  startR: number;
  /** Ratchet step in R (lock jumps to each whole step once past startR). */
  stepR: number;
  /** Full-exit level in R — replaces the fixed TP while the lock is on. */
  maxR: number;
};

export type RLockState = {
  /** Best R multiple reached since entry. */
  peakR: number;
  /** Current locked exit price (0 = not locked yet). */
  lockPrice: number;
};

export type RLockOutcome = {
  peakR: number;
  lockPrice: number;
  /** Locked R multiple; 0 when not locked yet. */
  lockR: number;
  /** True when peakR/lockPrice moved and should be persisted. */
  changed: boolean;
  /**
   * Set when this sample should close the position.
   *
   * `rungPrice` is the LEVEL that was breached, for logging/attribution ONLY —
   * it is NOT the fill price. The host closes at market at the `price` it
   * sampled, so it must book the fill there (plus stop-style slippage). The
   * backtest books at the rung because it assumes a resting order; a 5-minute
   * poll does not get one, and booking at the rung would flatter both books and
   * make paper disagree with what live actually fills.
   */
  exit: { reason: "Trail Lock" | "R-Lock Max"; rungPrice: number; lockR: number } | null;
};

/** True when a lock parameter set actually enables the trailing exit. */
export function rLockEnabled(params?: Partial<RLockParams> | null): boolean {
  const start = Number(params?.startR ?? 0);
  return Number.isFinite(start) && start > 0;
}

/**
 * Advance the R-lock on one price sample.
 *
 * Pure: no I/O, no clock. The caller persists `peakR`/`lockPrice` and acts on
 * `exit`. `state` may be partial/absent for a fresh position.
 */
export function rLockStep(args: {
  side: "LONG" | "SHORT";
  entryPrice: number;
  slPrice: number;
  price: number;
  params?: Partial<RLockParams> | null;
  state?: Partial<RLockState> | null;
}): RLockOutcome {
  const sideSign = args.side === "LONG" ? 1 : -1;
  const risk = Math.abs(args.entryPrice - args.slPrice);
  const prevPeak = Number.isFinite(args.state?.peakR) ? Number(args.state!.peakR) : 0;
  const prevLock = Number.isFinite(args.state?.lockPrice) ? Number(args.state!.lockPrice) : 0;
  const startR = Number(args.params?.startR ?? 0);
  const maxR = Number(args.params?.maxR ?? 0);
  const rawStep = Number(args.params?.stepR ?? 0);

  const idle: RLockOutcome = {
    peakR: prevPeak,
    lockPrice: prevLock,
    lockR: 0,
    changed: false,
    exit: null,
  };
  if (!(risk > 0) || !(args.price > 0) || !(startR > 0)) return idle;

  const step = rawStep > 0 ? rawStep : 1;
  const curR = (sideSign * (args.price - args.entryPrice)) / risk;

  // 0. Stop already breached on this sample? Stand down — the book's own stop
  //    logic closes it (and the exchange bracket would have fired first on the
  //    live book). Without this the lock would book the rung on a sample that
  //    also gapped through the stop, which is exactly the optimism the backtest
  //    guards against by testing the stop before the lock.
  const stopHit =
    args.slPrice > 0 && (sideSign > 0 ? args.price <= args.slPrice : args.price >= args.slPrice);
  if (stopHit) return idle;

  // 1. Stored lock breached? (checked before any ratchet from this sample)
  const lockHit =
    prevLock > 0 && (sideSign > 0 ? args.price <= prevLock : args.price >= prevLock);
  if (lockHit) {
    return {
      peakR: Math.max(prevPeak, curR),
      lockPrice: prevLock,
      lockR: (sideSign * (prevLock - args.entryPrice)) / risk,
      changed: false,
      exit: {
        reason: "Trail Lock",
        rungPrice: prevLock,
        lockR: (sideSign * (prevLock - args.entryPrice)) / risk,
      },
    };
  }

  // 2. Max-target full exit.
  if (maxR > 0 && curR >= maxR) {
    return {
      peakR: Math.max(prevPeak, curR),
      lockPrice: prevLock,
      lockR: maxR,
      changed: false,
      exit: {
        reason: "R-Lock Max",
        rungPrice: args.entryPrice + sideSign * risk * maxR,
        lockR: maxR,
      },
    };
  }

  // 3. Ratchet the peak, then the lock.
  const peakR = Math.max(prevPeak, curR);
  let lockPrice = prevLock;
  let lockR = 0;
  if (peakR >= startR) {
    lockR = startR + Math.floor((peakR - startR) / step) * step;
    if (maxR > 0 && lockR > maxR) lockR = maxR;
    const candidate = args.entryPrice + sideSign * risk * lockR;
    // One-way: the lock may only move in the trade's favour. `0` means unset,
    // and for a SHORT every locked price is BELOW entry — so an unset lock
    // must be replaced unconditionally rather than compared numerically.
    if (lockPrice === 0 || (sideSign > 0 ? candidate > lockPrice : candidate < lockPrice)) {
      lockPrice = candidate;
    }
  }
  return { peakR, lockPrice, lockR, changed: peakR !== prevPeak || lockPrice !== prevLock, exit: null };
}

/** Locked R multiple implied by a lock price, for display/reporting. 0 when unlocked. */
export function lockRFromPrice(args: {
  side: "LONG" | "SHORT";
  entryPrice: number;
  slPrice: number;
  lockPrice: number;
}): number {
  const risk = Math.abs(args.entryPrice - args.slPrice);
  if (!(risk > 0) || !(args.lockPrice > 0)) return 0;
  const sideSign = args.side === "LONG" ? 1 : -1;
  return (sideSign * (args.lockPrice - args.entryPrice)) / risk;
}
