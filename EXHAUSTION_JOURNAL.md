# EXHAUSTION LAB — the 15m exhaustion audit (2026-09-23)

**Question.** "Is exhaustion our problem on the 15m? Did you look at its exhaustion scoring?"
**Answer.** Yes — fully, for the first time. The shipped exhaustion gates are near-neutral,
the "entering into a pullback" fear is **refuted by the data**, and the one exhaustion term
with a reproducible sign is RSI(7) on the entry candle — two-sided, with the shipped
78-long-only threshold too loose. It fails the promotion bar on paired evidence, so the
verdict is **NULL: change nothing today**, with one forward-test candidate (§5).

Replay: `bun run lab:exhaustion` (`src/lib/run-exhaustion-lab.ts`,
`data/lab/exhaustion-lab.json`). L1 archive 2026-09-05 → 09-22, 32 pairs, 29,142 scored
bars, shipped rlock exit held constant, 192-bar outcome bound, per-pair completeness.

---

## 1. Guard audit — are the shipped exhaustion gates earning their keep?

Counterfactual: the same signal stream with `maxEmaStretchPct = 0` and
`rsiLongGuard = false` (trend gates and funding left exactly as shipped).

| arm | n | netR | R/t | WR | PF | maxDD | net/DD |
|---|---|---|---|---|---|---|---|
| no exhaustion guards | 5,589 | 1,165.4 | 0.21 | 44.7% | 1.38 | 282.0 | 4.13 |
| **shipped (1.5% / RSI78)** | 5,616 | 1,194.3 | 0.21 | 44.8% | 1.39 | 296.8 | 4.02 |

The guards delete 340 entries worth **+75.4R (+0.22 R/t)** — *profitable* trades — and
return +28.9R of sampled difference that is almost entirely DD-noise reshuffling.
Kept-vs-deleted day-paired t = **1.91** (14 day blocks): directionally right (guards do
delete slightly worse trades than they keep) but far short of the ≥2.5 convention, and the
net effect on the book is ≈0.

**The shipped stretch veto measures a symptom with almost no reach**: after the hard trend
gates (2026-09-10) already require EMA alignment, only 340/5,929 guard-off entries exceed
1.5% stretch — and those entries were, on balance, fine.

## 2. Threshold curves (each arm re-freshened, RSI guard long-only as shipped)

Stretch (vs fast EMA): R/t is flat 0.21–0.22 at every setting 0 → 4.0%. The current 1.5%
sits on no optimum — there is nothing to tune. net/DD meanders 3.77–4.02 with no interior
peak.

RSI(7) long ceiling: **tightening the guard helps monotonically**:

| maxRsiLong | n | netR | R/t | PF | net/DD |
|---|---|---|---|---|---|
| off | 5,627 | 1,199.4 | 0.21 | 1.39 | 4.36 |
| 78 (shipped) | 5,616 | 1,194.3 | 0.21 | 1.39 | 4.02 |
| 70 | 5,522 | 1,227.4 | 0.22 | 1.41 | 4.21 |
| **65** | 5,291 | **1,246.6** | **0.24** | **1.44** | **4.50** |

+52R and a DD *reduction* vs shipped — but only 325 trades differ, the day-paired
evidence for the tighter ceiling is the same t≈1.8 class as §5, and the calibration is
7 months stale. Reported, not armed.

## 3. The "entering at a possible pullback" hypothesis — refuted

The user's stated weakness. Tested as the candidate's affirmative pullback filter
("dip into the EMA": require side-aligned extAtr < 0.55 vs the slow EMA):

- kept n=2,003, R/t **0.20**, netR 406.9 — vs deleted n=3,613 R/t **0.22**, netR 787.5
- day-paired kept-vs-deleted t = **−0.16** (no ranking at all)

The trend-following half of the book **is** the profit: entries made 0.55–2 ATR *into*
extension (n=3,095) return 0.21–0.25 R/t — as good as or better than near-EMA dips
(0.19). Requiring pullback entries would delete 64% of volume and take R/t *down*.

## 4. Candidate exhaustion terms, ablated on the fixed shipped entry set (n=5,616)

| cut | deleted n | deleted R/t | verdict |
|---|---|---|---|
| del fastStretch ≥2.0% | 0 | — | dead knob (shipped 1.5% already covers it) |
| del extAtr ≥2.0 (slow EMA) | 518 | 0.17 | mild ✓ (t 1.18) |
| del extAtr ≥1.25 | 1,791 | 0.23 | ✗ deletes winners |
| **del run ≥5 aligned** | 139 | **−0.08** | ✓ but tiny (t 0.84) |
| del run ≥3 | 705 | 0.05 | marginal (t 1.44) |
| del RSI7 ≥80 both sides | 129 | **−0.19** | ✓ (t 0.62) |
| del RSI7 ≥70 both sides | 1,107 | 0.11 | biggest R/t lift (t 1.82) |
| del wick ≥0.7 against | 253 | 0.23 | ✗ deletes winners |
| require dip (extAtr<0.55) | 3,613 | 0.22 | ✗ §3 |

Buckets confirm the shape: close-run ≥5 → **−0.08 R/t, 33.8% WR**; RSI7 ≥80 → **−0.19 R/t,
29.5% WR** (n=129); RSI7 70–80 → 0.15; everything below is 0.19–0.25 with no gradient.
Extension itself is *not* the poison — heat and RSI are, and they overlap (§5 note: the
run≥5 and RSI7≥80 buckets share ~40% of members; the paired evidence for either alone is
weak, which is why §5 tests the conjunction, not the pieces).

## 5. Promotion bar on the best cut (del RSI7 ≥70, both sides)

- **(a) matched-n random-deletion control: FAIL.** netR 1,076 vs 500 volume-matched
  random deletions — 0.4% of draws keep more netR, i.e. the filter beats 99.6% of random
  deletion *on netR*… but that is exactly the wrong reading: deleting 1,107 mostly-winning
  trades cuts netR by 118R, and the control shows the *DD* benefit (25.4% cut vs control
  p90 9.7%) is the only part that beats chance. On netR the cut loses to keeping
  everything by construction of §4.
- **(c) day-paired kept-vs-deleted t = 1.82** (14 blocks) — below the ≥2.5 bar. FAIL.
- IS/OOS both positive (IS R/t 0.16 / OOS 0.32) but the OOS window is the trending
  09-13→09-22 regime that flattered everything (§4: whole-sample R/t only 0.21).

**VERDICT: NULL — do not change the shipped thresholds.** Same outcome class as the beta
cap and the candidate-score sweep: the exhaustion narrative is intuitive, the data does
not price it.

## 6. What the lab did find worth carrying

1. **The "pullback entry" fear is data-dead.** Stop blaming exhaustion-by-extension for
   the stop-out clusters; the extension buckets are profitable. If anything hurts, it is
   *heat* (run ≥5, RSI7 ≥80) — a state, not a location.
2. **RSI(7) is the one term with a reproducible sign**, and it is two-sided (the ≥80
   aligned bucket is −0.19 R/t on n=129 across BOTH sides, while the shipped guard is
   long-only at a looser 78). The 2026-09-09 "short mirror failed" finding does not
   replicate on the 17-day L1 replay.
3. **Forward-test candidate (parked, needs live `longScore` rows anyway):** tighten the
   wick guard to a two-sided RSI7 ≤ 70 veto (or a run≥5 ∧ RSI7≥70 conjunction), paper
   first. Sample needed: the ≥70-aligned bucket accrues ~65 entries/day on the replay
   rate — 2–3 paper weeks for a clean read.
4. The shipped stretch veto (1.5%) is a placebo at current trend-gate strictness — keep
   or drop costs ≈29R of 1,194 over 17 days either way. Leave as-is (do not churn the
   config for a wash).

## 7. Mechanics note

The two guards are pure post-side vetoes, so the signal is computed **once per bar** with
the guards off and every arm is a filter over the same base decisions — bit-equivalent to
re-running `computeLayer2Signal` per arm (the guards only null `side` after scoring;
trend gates/funding are in the base pass). Freshness, exits, controls and the promotion
bar follow the repo conventions from `run-candidate-score-lab.ts`.

Checks: `tsc -b --noEmit` clean · 619 tests / 41 files · nothing armed, no config touched.
