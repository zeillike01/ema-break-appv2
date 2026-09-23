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
 * THE 6-MONTH A/B — FAILED (2026-09-23). `bun run backtest:stretchfloor`
 * (src/lib/run-stretch-floor-backtest.ts) puts the floor through the audited
 * `entryVeto` hook on the SAME harness/window/universe/anchors as the chop
 * gate's A/B, so the book is RE-SIMULATED with freed slots instead of filtered
 * after the fact. Parity reproduced exactly (3,212t · +0.026 R/t; fixed 2R
 * 3,071t · −0.065 — both matched the documented numbers).
 *
 *   PRIMARY (this rule, floor 0%, BOTH sides):
 *     Δnet/t −0.025 · 2,361 of 3,212 trades blocked (73%) · paired-day t 0.48
 *     → does NOT clear the bar (Δ>0 & |t|≥2); negative in BOTH halves
 *       (−0.009 IS, −0.041 OOS), positive in 4 of 7 months.
 *     Autopsy: removes 1,015 winners worth 1,665.9R to remove 1,420 losers
 *     worth −1,586.0R — the kept book is ~80R worse than the anchor.
 *   No arm clears: floor −0.75% Δ0.000 (t 0.78) · −0.25% Δ−0.013 (t 0.96) ·
 *   LONG-only 0% Δ+0.005 (t −0.64) · SHORT-only 0% Δ−0.020 (t −0.46) ·
 *   EMA30-slope arms Δ−0.006 / Δ0.000. CONTROL (a −5% floor) blocked 1 trade
 *   and moved Δnet/t −0.002 → the harness is not manufacturing a lift.
 *   The A/B also re-read the cohort claim on 3,212 trades and found NO
 *   monotone gradient (LONG s<−0.75%: +0.073 net/t; −0.25…0%: −0.006;
 *   +0.25…+0.75%: +0.378 — but ≥+0.75%: −0.210), i.e. the 9-day decile curve
 *   above was small-sample noise, and the EMA30 slope split (the user's other
 *   question) puts the BEST long cohort in slope ≤ 0 (+0.423 net/t, n=39), so
 *   blocking it costs money — the opposite of the "EMA30 is dead" prediction.
 *
 * WHY IT IS PARKED. The counterfactual above can only re-read trades that were
 * ALREADY TAKEN: it cannot take the entry a blocked trade displaced, and it
 * cannot see the bad entry the gate would have allowed. On the one instrument
 * that can, the rule is net-negative. That is why no gate in this project ships
 * on a cohort table — the chop gate was rejected by the same harness.
 *
 * Caveat, stated because it cuts BOTH ways: this A/B's entry core is the
 * EMA50-break proxy (ema15m 50), not layer2's scored entry, so the stretch
 * distribution it filters is not literally the live book's — and no harness in
 * this repo can replay a score-core knob. So this is strong evidence against
 * ARMING the floor, not proof that layer2's own entries would lose. The gate
 * stays in the tree, OFF, re-runnable, with its verdict attached.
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

/**
 * The MEASURED primary arm, shared by the backtest lab and the config defaults
 * so the shipped floor and the tested floor cannot drift:
 *
 *   emaPeriod — the fast EMA the floor was measured against: the LIVE row's
 *               EMA 7 (the feature the shape lab ranked at Spearman +0.132).
 *               The GATE itself never reads this constant — it is evaluated
 *               against whatever `cfg.emaFast` the book runs, so a 5/20 book
 *               applies the same floor to its own fast EMA — but a lab that
 *               re-measures must use the period the threshold was fitted on.
 *   floorPct  — 0%: block only what sits UNDER the fast EMA (a real setting,
 *               never a sentinel — the enable flag is separate).
 *   floorPctShort — null = the SHORT side shares the floor (unmeasured; see
 *               the caveat in STRETCH_FLOOR_JOURNAL.md §6).
 *
 * Purely declarative: no verdict, gate or engine reads this object.
 */
export const STRETCH_FLOOR_DEFAULTS = {
  emaPeriod: 7,
  floorPct: 0,
  floorPctShort: null,
} as const;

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
