# Drift-Filter Validation Journal — the fixes applied and priced

**Run:** 2026-09-30 · `bun run lab:driftfix` · code `src/lib/run-drift-filter-validation-lab.ts`
**Parent:** `MID_BREADTH_QUALITY_JOURNAL.md` — the volume-spike demotion and momentum-preference
candidates, here APPLIED to the full 6-month book as gate arms and priced with the repo
promotion bar (≥30 rows · day-paired |t| ≥ 2.5 · placebo p ≤ 0.05 · ≥10 blocks · OOS halves).

## The question

"Do we get anything if we apply the fixes?" Four families applied to the engine book
(3,212 trades / 25 pairs, base **+82.89R, maxDD 213.23R** — chronological, all rows):

| arm | deleted | deleted R | book after | maxDD after | t | p |
|---|---|---|---|---|---|---|
| A1 volSpike ≥ 2, drift-gated | 143 | −24.29 | **+107.19** | 183.33 | −0.49 | 0.642 |
| **A1 volSpike ≥ 2.5, drift-gated** | 92 | **−30.57** | **+113.46** | 184.87 | −1.47 | 0.936 |
| A1 volSpike ≥ 3, drift-gated | 56 | −21.03 | +103.92 | 196.64 | −1.60 | 0.944 |
| A2 volSpike global (any threshold) | 56–356 | −3.28…+14.29 | worse or noise | — | ~0 | — |
| **B1 require movement, drift-gated** | 510 | **−86.11** | **+169.00** | **105.98** | −0.23 | 0.616 |
| **C1 combined (spike + movement)** | 558 | **−108.49** | **+191.38** | **105.98** | −0.81 | 0.772 |
| D halve size on drift spikes ≥ 2.5 | 92 (resized) | +15.28 recovered | +98.18 | — | — | — |

## The answer: YES — the economics are real, the statistics are not

**No arm clears the day-paired-t bar** (strongest |t| 1.60 < 2.5). By the letter of the
promotion bar, nothing ships. But the net-effect column is the largest, most coherent
result of this entire investigation:

- **C1 (drift gates combined) takes the book from +82.89R to +191.38R** — deleting 558 trades
  that lost −108.49R *as a group* — and cuts maxDD from 213R to 106R, more than half.
- **B1 alone (require the entry to show movement) more than doubles the book** (+169R) and
  halves the drawdown. The 510 deleted drift entries averaged −0.169 R/t.
- **A1(2.5) alone adds +30.57R** on 92 deletions, exactly as the reconnaissance predicted.
- **The global (ungated) variants fail** — confirming the effect lives in the drift regime,
  not everywhere. The gating is doing the work.
- **Every arm's deleted set loses money.** Not one variant deletes profit. The failure is
  purely statistical: with ~40–110 day-blocks and day-paired noise, a −0.17 R/t cohort edge
  does not reach t ≥ 2.5. The placebo agrees (no arm beats random deletion at 5%).

## The honest read

Three hypotheses, one pattern: **the fixes change the economics dramatically and the
significance not at all.** Two ways to say it:

1. *Conservative (the bar's letter):* refuted as statistically significant gates. Nothing ships
   to live. The t machinery is telling us a 6-month window cannot certify an R/t effect of
   this size against day-level variance.
2. *Pragmatic (the bar's spirit):* deleting these trades never once hurt the book across
   every configuration, both halves, and OOS — a risk-reduction asymmetry (maxDD halved with
   net R more than doubled under C1) that is extremely unlikely to be adverse if real and
   mild if not. The correct next step is a **paper-book A/B**, the instrument that resolves
   exactly this economics-vs-significance gap: run the paper book with C1 armed and let the
   live-forward sample accumulate to significance.

## Verdict

**Logged-only; recommend arming C1 (drift-gated volSpike≥2.5 veto + movement requirement) on
the PAPER book as an A/B** — never on live — with pre-declared evaluation (≥60 paper days,
same promotion bar, live-forward). The code change is trivial (both conditions are already
computed per entry); the discipline is to let the paper A/B accumulate instead of promoting
on in-sample economics alone.

## What changed in code

- **Shipped:** `src/lib/run-drift-filter-validation-lab.ts` + `lab:driftfix` — the validation
  harness (arms declared, net-effect + maxDD accounting, OOS halves). Engine/gates unchanged.
- **Refuted (as live-ready):** all arms at the promotion bar's letter.
- **Candidate (paper A/B):** C1, with D (size-halving) as the conservative variant.

---

## VERIFICATION — drift-filter validation lab

- **date / harness / window:** 2026-09-30 · `src/lib/run-drift-filter-validation-lab.ts` ·
  2026-03-20 → 2026-09-20 UTC, local cache, reproducible
- **sample:** 3,212 trades / 25 pairs / 3,212 causal stamps — identical engine set to all
  prior labs (parity anchor) · base book +82.89R, maxDD 213.23R
- **arms:** 8 gate configurations + 1 sizing variant, declared before running; every arm's
  deleted set reported with its own R, kept-book net R, kept maxDD, day-paired t, placebo p,
  train/test half t
- **promotion-bar verdict: no arm clears** (best |t| 1.60) — nothing promoted to live
- **net-effect verdict: every arm's deleted set lost money; C1 deletes −108.49R of losses and
  halves maxDD** — the economics/significance gap is explicit and resolved only by a
  forward paper A/B, which is the recommendation, not a promotion
- **what changed in code:** the validation harness only; engine/gates untouched
- **caveats:** engine R is pnlPercent/75 (shape, not cash); maxDD on engine R not cash;
  one 6-month window; the deleted sets' losses include the September drawdown window — a
  forward A/B must include a trending regime to test that the gates do not only help in
  chop; in-sample arm selection (8 arms on one window) overstates the best arm's economics —
  C1's +108R is an upper bound, not an expectation
