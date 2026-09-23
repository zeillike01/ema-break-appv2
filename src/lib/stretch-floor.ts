/**
 * STRETCH FLOOR (2026-09-22) — the LOWER bound on price-vs-fast-EMA distance.
 *
 * The scoring engine already bounds stretch from ABOVE: `maxEmaStretchPct`
 * (1.5%) vetoes a LONG whose close sits more than 1.5% above the fast EMA, as
 * "the bot chased the breakout". It has never bounded it from BELOW, so a LONG
 * can be entered with price well *under* the fast EMA as long as the fast/slow
 * alignment holds — which is the shape that produced the worst cohort in both
 * books.
 *
 * MEASURED (src/lib/run-ema-shape-lab.ts, `bun run lab:emashape`; 394 closed
 * LONGs across 29 coins, paper 09-13→09-22 + live 09-19→09-22, real 15m series
 * fetched and EMAs recomputed at each trade's signal bar):
 *
 *   Spearman(close vs EMA7, realized R) = +0.132 — the only EMA-shape feature
 *   with any order (gap magnitude +0.031, |gap|/ATR +0.100, EMA30 slope +0.016,
 *   EMA7 slope −0.028, bars-since-cross +0.088 — all noise).
 *
 *   deciles of close-vs-EMA7: D1 (−2.46%…−0.71%) 41% WR / +0.127 avgR …
 *   D7 (+0.34%…+0.46%) 64% / +0.819. The gradient lives in the LOWER half —
 *   entries below the fast EMA are the bad ones.
 *
 *   floor at 0%:   pooled avgR 0.431 → 0.567 (n 394 → 243)
 *                  LIVE   avgR 0.204 → 0.370 with netR 19.6 vs 17.5 — the same
 *                  money from 38% fewer trades, which is what a capacity-capped
 *                  book (live holds 7) wants.
 *   floor at −0.75%: pooled netR 169.8 → 170.2 (+0.4R, i.e. free) and avgR
 *                  +0.035; LIVE netR 17.5 → 19.4.
 *   It holds in BOTH windows independently (keep 17:00–12:59Z: 0.521 → 0.646;
 *   block 13:00–16:59Z: 0.001 → 0.167), so it is not a repackaged session rule.
 *   Guards: Spearman(stretch, ATR%) = −0.138 and Spearman(stretch, |gap|/ATR) =
 *   +0.241, so it is not a re-labelled ATR or EMA-gap filter.
 *
 * WHY A GATE AND NOT A SCORE WEIGHT. The user asked for it "in the scoring
 * system". A weight cannot do this job: an aligned candidate already banks +16
 * (EMA fast > slow) + 6 (gap) = 22 against minScore 8, and minGap 2. A demotion
 * of a few points can never push such a candidate below 8, so a negative weight
 * is inert exactly on the trades it is meant to catch. The instrument that
 * changes the decision is the veto — same shape as the ceiling it mirrors.
 *
 * WHY IT SHIPS OFF. Per the project convention stated in layer2-signal.ts
 * ("Enforced by the paper engine; live is wired after the lab validates it"),
 * a new layer-2 gate is forward-tested on paper before it arms on live. The
 * 9-day measurement above is a prior, not a verdict — and note that
 * `backtest:6m` CANNOT settle it: that harness runs src/lib/strategy.ts's
 * original EMA50 core (ema15m: 50), which has no stretch term at all, so no
 * layer-2 score knob is covered by the 6-month instrument.
 *
 * WHERE IT RUNS (wired 2026-09-22). Inside `computeLayer2Signal`, beside the
 * ceiling it mirrors — the one scoring function both engines share, so a book
 * arms it by setting `stretchFloorEnabled` on its own config row (panel row:
 * "EMA stretch floor", knobs `stretchFloorPct` / `stretchFloorPctShort`). The
 * result also carries `stretchFloorBlocked`, so the signal log can tell this
 * veto from the anti-chase ceiling (`stretchBlocked`). SHIPS OFF by default:
 * one config write arms it per book, no code change.
 *
 * Pure logic — no I/O, no clock. Fail OPEN on a missing/non-finite reading,
 * the same convention as the volatility and chop gates.
 */

export interface StretchFloorConfig {
  stretchFloorEnabled: boolean;
  /** Minimum % the close must sit ABOVE the fast EMA for a LONG. */
  stretchFloorPct: number;
  /** SHORT mirror (see the short-stretch convention below). null = use the row above. */
  stretchFloorPctShort: number | null;
}

export interface StretchFloorVerdict {
  blocked: boolean;
  /** The floor actually applied to this side, or null when the gate is off. */
  floor: number | null;
  reason: string | null;
}

/**
 * `stretchPct` follows the engine's existing convention, which is already
 * side-signed: LONG passes `(close − emaFast) / emaFast × 100` (positive above),
 * SHORT passes `(emaFast − close) / emaFast × 100` (positive below). So one
 * comparison covers both sides and a stretched-UP long can never block a short.
 */
export function stretchFloorVerdict(
  stretchPct: number,
  side: "LONG" | "SHORT",
  cfg: StretchFloorConfig,
): StretchFloorVerdict {
  if (!cfg.stretchFloorEnabled) return { blocked: false, floor: null, reason: null };
  const floor =
    side === "LONG"
      ? cfg.stretchFloorPct
      : cfg.stretchFloorPctShort ?? cfg.stretchFloorPct;
  if (!Number.isFinite(floor)) return { blocked: false, floor: null, reason: null };
  if (!Number.isFinite(stretchPct)) return { blocked: false, floor, reason: null };
  if (stretchPct >= floor) return { blocked: false, floor, reason: null };
  const sideWord = side === "LONG" ? "below" : "above";
  return {
    blocked: true,
    floor,
    reason:
      `Price ${Math.abs(stretchPct).toFixed(2)}% ${sideWord} the fast EMA — ` +
      `under the stretch floor (min ${floor}%)`,
  };
}
