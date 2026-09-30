# Mid-Breadth Quality Journal — where the drift losses hide

**Run:** 2026-09-30 · `bun run lab:midquality` · code `src/lib/run-midbreadth-quality-lab.ts`
**Parent:** `REGIME_STATE_GATE_JOURNAL.md` — the refutation that located the bleed in the
mid-breadth drift and redirected the search from gates to entry quality.
**Standard:** the repo promotion bar (≥30 rows · day-paired |t| ≥ 2.5 · placebo p ≤ 0.05 · ≥10
blocks) + train/test OOS read, machinery reused verbatim.

## The question

The regime gate lab showed the engine's losses live in ordinary conditions: LONG entries taken
while UBI sat in −0.2..+0.2 (the "nothing special" band) averaged −0.12 R/t while extremes were
fine. If timing is refuted, the remaining hypothesis is selection: **within those ordinary
conditions, do the quality features the arm-score lab identified separate the paying entries
from the bleeding ones?**

## Sample

Identical engine pass (3,212 trades / 25 pairs / 6 months / causal 15m+4H stamps). The drift
cohort with all features resolvable: **1,259 LONG entries, −101.81R, −0.081 R/t**. Split:
TRAIN < 2026-07-18 (n=1,107) · TEST ≥ (n=152).

## Result — the drift cohort is not uniform, but the split is the opposite of the story

Ranked bins (full table in the run log; every bin n ≥ 10 reported):

| feature bin (within drift cohort) | n | Δ R/t vs rest | t | p | halves t |
|---|---|---|---|---|---|
| **chasing the top (rangePos ≥ 0.75)** | 394 | **+0.35** | 2.00 | 0.018 | +0.47 / +3.18 |
| **RSI7 ≥ 70 (hot)** | 145 | **+0.34** | 2.30 | 0.008 | +1.75 / +1.54 |
| ATR% ≥ 1.0 (hot vol) | 109 | +0.31 | 0.51 | 0.268 | mixed |
| RSI7 ≤ 30 (cold) | 100 | +0.26 | 1.74 | 0.042 | +2.39 / −0.79 |
| extFast ≥ +1% | 367 | +0.22 | 0.97 | 0.164 | + |
| **volMult ≥ 2.5 (volume spike)** | 92 | **−0.27** | −2.07 | 0.972 | −1.84 / −0.96 |
| "clean" combo (base + headroom) | 257 | −0.12 | 0.12 | 0.444 | +0.67 / −1.08 |
| at the base (rangePos ≤ 0.25) | 356 | −0.07 | −0.10 | 0.584 | mixed |

**Nothing cleared the promotion bar** (best |t| 2.30 < 2.5; the near-clears fail the placebo or
the blocks bar). But the *shape* is decisive, and it is the mirror image of the arm-score lab's
in-sample story:

1. **In the drift, the entries that pay are the aggressive ones.** Buying the top of the range
   (+0.35 Δ), hot RSI (+0.34), extension above the break EMA (+0.22) — every "chase" feature is
   on the *winning* side here, with the two strongest bins stable across both halves. In flat
   breadth, drift entries only pay when something is actually moving; the momentum IS the edge.
2. **The bleed tags on volume spikes, not on chases.** volMult ≥ 2.5 is the worst bin (−0.27 Δ,
   direction holding OOS at −0.32): a 15m volume explosion inside ordinary breadth is the
   engine getting filled on a stop-run or a news candle — the worst fills in the worst spots.
3. **The "clean entry" aesthetic is refuted in this regime.** Base-of-range with headroom —
   the classic patient entry, and the arm-score fit's favourite — is *worse* than average here
   (−0.07 to −0.12). Buying quiet bases in quiet breadth buys drift.

## The valuable data, stated as testable rules

These are cohort-level shapes with honest uncertainty — promotion-bar failures that nonetheless
show stable, OOS-consistent structure worth one more iteration:

- **Candidate filter (next lab):** inside the drift regime, *demote or shrink* entries whose
  signal-bar volume is ≥ 2.5× the 20-bar mean. −0.27 Δ, 92 entries, sign stable across both
  halves and OOS. This is the only bin where the economics (deleting −24R of drift bleed) and
  the stability both point the right way.
- **Refuted for this regime:** base-of-range / low-extension "clean" entries as the preferred
  drift filter — the data says the opposite.
- **Context inversion discovered:** the arm-score features do not carry a universal sign. Hot
  and extended is good in flat breadth (momentum pays) but was the pre-peak killer in the live
  book's vertical run. Any future score must be regime-conditional — a single global entry
  score is now refuted twice.

## Verdict

**No filter ships. One candidate survives to the next iteration:** the volume-spike demotion
inside mid-breadth. Priced honestly: it fails the |t| bar (−2.07 < −2.5) on its own, so it is a
hypothesis with stable sign, not a gate. The next test is that bin against its placebo with more
splits, or combined with the hot-momentum bins as a two-sided score.

## What changed in code

- **Shipped:** `src/lib/run-midbreadth-quality-lab.ts` + `lab:midquality` — the reconnaissance
  harness (any feature, any cohort, one line of grid). Engine/gates unchanged.

---

## VERIFICATION — mid-breadth quality lab

- **date / harness / window:** 2026-09-30 · `src/lib/run-midbreadth-quality-lab.ts` · engine
  window 2026-03-20 → 2026-09-20 UTC, local cache only, reproducible
- **sample:** 3,212 engine trades / 25 pairs (identical engine set to the two prior labs —
  parity anchor) → drift cohort 1,259 LONGs / −101.81R / −0.081 R/t, all features causal
  (15m bars closed at entry; streak, RSI7 via shipped `wilderRsi`, ATR(14), vol vs prior-20
  mean, 21-bar range position, headroom in R)
- **promotion-bar verdict: no bin clears** (best t 2.30 at p 0.008 — short of |t| ≥ 2.5; the
  other near-misses fail placebo or blocks). Logged-only; nothing shipped.
- **OOS:** both headline bins hold direction on the test third (volMult-spike −0.32, chase +0.45),
  reported as direction-only — test n (16/49) is below belief threshold
- **what changed in code:** the new lab harness only; logged-only = the ranked bin table;
  refuted = "clean" base-of-range entries as a drift filter; candidate = volume-spike demotion
- **caveats:** engine R is pnlPercent/75 (shape, not cash); 16 feature bins × 1 cohort = the
  multiple-comparisons caveat is real — the two near-clear bins would not all survive a
  Bonferroni-style correction, which is exactly why nothing is promoted; one 6-month window
