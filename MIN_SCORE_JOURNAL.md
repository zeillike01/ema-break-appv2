# MIN-SCORE Journal — Mech-3: minScore-12 alone

**Run:** 2026-10-03 · `SINGLE_ARM=1 MIN_SCORE_ARM=12 bun mech1-short-gate-lab.ts` ·
raw output in `data/lab/mech3-minscore12.json` (exact rescore: shipped gates,
minScore 12, same 20-day L1 window Sep 05–25, same r-lock outcomes, FRESH dedup)
**Verdict: REJECT the change. Keep `minScore: 8`. The knob stays documented-dead.**

## Result

| arm | n | net R | R/trade | WR | maxDD | train / test R/t |
|---|---|---|---|---|---|---|
| minScore 8 (shipped) | 7,672 | +1,542.9 | 0.2011 | 44.5% | 324.5 | 0.091 / 0.311 |
| minScore 12 (alone) | 7,777 | +1,557.3 | 0.2002 | 44.5% | 335.7 | 0.090 / 0.310 |

- Day-paired 12-minus-8 per-day mean-R contrast: **t = +0.17 over 19 days** —
  dead neutral, confirming the 2026-10-02 battery read (+2.4R near-no-op; here
  +14.3R net at −0.0009 R/t).
- minScore-12 has MORE setups (7,777 > 7,672): the higher floor splits gated runs
  into more FRESH pieces. Count comparisons across thresholds are a dedup
  artifact; R/t and the paired-t are the reads, and both say nothing changed.
- Lowest closed score on this window still clears 8 with room (prior forensics:
  floor 11.4); the margin floor (2.03, median ~35) means minGap-2 likewise never
  binds. Both knobs remain safety theater with a paper trail, which is exactly
  what `gateReachabilityWarnings()` documents — raising either "to make it bite"
  would be unvalidated tuning of a non-predictive quantity (margin day-paired
  t = +0.43, sign-flipping).

## Decision

No `DEFAULT_CONFIG` change, no tests change, no engine change. Keep 8 as the
shipped value and keep the dead-knob documentation where it is. If a future
score ever becomes predictive (AUC >> 0.5 OOS), re-test the floor against THAT
score — not this one.
