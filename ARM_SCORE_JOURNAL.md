# Arm Score Journal — an entry score whose target is the event that pays

**Run:** 2026-09-25 · `bun run lab:armscore` · raw output in `data/lab/arm-score-lab.json`
**Re-run:** 2026-09-25 on the extended 19-day archive — see *Re-run* before the verdict summary.
**Code:** `src/lib/run-score.ts` (score + fit, 18 tests in `run-score.test.ts`) · `src/lib/run-arm-score-lab.ts`
**Harness:** `src/lib/lab-replay.ts` — `simulateExitDetailed` (the shipped exit PLUS the
realised peak) now wired into `buildBaseBars`, so every base bar carries `longPeak`/`shortPeak`.

## The question this was built to answer

The live book's own journal left one fact on the floor: **33 of 33 rows whose peak reached
the 1.5R arming rung won — every one — and 59 of the 69 stop-outs never reached +1R.** So the
outcome of a row is decided by one binary event: did price travel 1.5R in our favour before the
stop. Call it **ARMING**.

Every score this project ships predicts a generic "good setup", with weights a human chose.
This one is different in three ways, all deliberate:

1. **Target = the measured event**, not a label: `armed = peakR ≥ trailLockStartR`.
2. **Weights are fitted**, from the same replay, on days held out from the report.
3. **New features** the shipped scores do not carry, all readable at the signal-bar close:
   *headroom* to the 21-bar extreme in R, *range position* (chasing the top vs buying the base),
   *volume participation* vs the prior 20 bars, *compression* (window vol ÷ ATR).

It is a scoreboard, not a black box: per feature, coarse bins, and each bin's measured lift in
arming rate (percentage points vs the population base rate). Bins thinner than 40 contribute
zero. Gates are untouched — trend gates, the 4H filter, funding and the two exhaustion vetoes
all run as shipped; the score only **ranks what survived them**. The exit is held constant in
every cell, so the only thing under test is entry selection.

## Sample

| | |
|---|---|
| L1 ticks | **4,736** · 32 pairs · 2026-09-05 07:52 → 2026-09-22 07:35 UTC (17.0 d) |
| bars scored | 29,142 (10,726 skipped on stale L1 reads) |
| shipped-gated entries | **5,616** (all with features; 0 dropped on thin windows) |
| ARM base rate (peak ≥ 1.5R) | **43.8%** of entries |
| scoreable days (192-bar outcome horizon) | **14** — TRAIN 09-05..09-13 (9 d, n=3,294) · TEST 09-14..09-18 (5 d, n=2,322) |
| fit | train days only, coarse bins, `minBinN = 40` |

**Headline arm was declared before any OOS number was printed:** `score ≥ train median`
(keep ≈ top half). Everything else in the sweep is reported for shape, not picked over.

## Part 1 — what the fit believes (train days)

Base arming rate on train: 38.9%. Strongest surviving bins:

| feature | bin | n | arming lift |
|---|---|---|---|
| consecutive-close streak | ≥4 | 212 | **−15.4 pts** |
| consecutive-close streak | <−4 | 40 | **+13.6 pts** |
| taker-flow bias | <0 | 120 | −12.3 pts |
| RSI(7) in trade frame | ≥70 | 637 | −6.8 pts |
| position in the 21-bar range | <0.25 | 210 | +6.8 pts |
| volume vs 20-bar mean | ≥2.5× | 240 | −5.6 pts |
| headroom to the 21-bar high | [2,4) R | 60 | −5.6 pts |
| spread | ≥0.03% | 659 | −5.6 pts |
| book imbalance | <−0.12 | 658 | +4.8 pts |
| extension above fast EMA | ≥0.49% | 659 | −4.5 pts |

The story it tells is coherent and unexciting: **the entries that fail to arm are the ones that
chase** (long streaks, hot RSI, price extended, volume spike) and the ones with no room left;
the ones that arm start from the base of the recent range. Coherent is not the same as true —
Part 7 is where that gets decided.

## Part 2 — OOS ranking (score fitted on train, unseen days)

| quintile | n | armed% | R/trade | stops% |
|---|---|---|---|---|
| Q1 (lowest score) | 464 | 53.2 | 0.47 | 45.7 |
| Q2 | 464 | 55.4 | 0.54 | 41.4 |
| Q3 | 465 | 51.4 | 0.44 | 46.7 |
| Q4 | 464 | 45.3 | 0.28 | 50.4 |
| Q5 (highest score) | 465 | 48.6 | 0.40 | 44.1 |

**Not monotone, and not in the fitted direction.** Day-paired t on the score's own top-half vs
bottom-half: **−1.76** over 5 days.

## Part 3 — the sweep (OOS = unseen days; every arm filters the same 2,322 entries)

| arm | n | netR | R/trade | maxDD | stops% | keep% | armed% | IS twin R/t |
|---|---|---|---|---|---|---|---|---|
| **book (no score filter)** | 2,322 | **991.49** | **0.43** | 82.75 | 45.7 | 100 | — | — |
| score ≥ train p30 (33.6) | 1,573 | 599.24 | 0.38 | 83.50 | 46.8 | 67.7 | 48.8 | 0.16 |
| **score ≥ train p50 (40.7) — headline** | 1,056 | 358.36 | 0.34 | 55.00 | 47.8 | 45.5 | 46.9 | 0.23 |
| score ≥ train p70 (46.5) | 610 | 227.77 | 0.37 | 16.00 | 45.6 | 26.3 | 48.0 | 0.32 |
| top 1/day by score | 5 | 2.04 | 0.41 | 1.00 | 40.0 | 0.2 | 40.0 | 0.69 |
| top 2/day by score | 10 | 5.29 | 0.53 | 2.00 | 50.0 | 0.4 | 40.0 | 0.75 |
| **SHIPPED own-score ≥ p50 (26.4)** | 1,372 | 650.54 | 0.47 | 45.75 | 44.2 | 59.1 | 52.4 | 0.05 |

Every cut of the arm score lands **below the unfiltered book** on R/trade, and the entries it
throws away do better than the ones it keeps. The shipped own-score comparator is the only
ranking that improved OOS — and its IS twin is 0.05 R/trade with a 181 maxDD, which is the same
instability pointed the other way. The top-K/day arms are 5–10 trades: reported, not evidence.

## Part 4 — controls (matched-n random thinning of the same OOS pool)

| | netR p50 | netR p90 | arm beats |
|---|---|---|---|
| uniform draws (n=1,056, 500 draws) | 454.89 | 494.15 | **0.8%** |
| side-matched to the arm's L/S mix | 423.25 | 467.76 | **1.8%** |

Headline arm netR **358.36**; the entries it dropped: **633.13** (R/trade 0.50, stops 43.8%).
A random half of the same book beats it 99% of the time.

## Part 6 — power check (all 14 days, fit and evaluation share data — optimistic)

This is the diagnostic that separates "no signal in this sample" from "signal that did not
transfer":

- base arming rate 43.8% · in-sample margin **t = 3.70** over 14 days (multiplicity bar for k=9 cells: 2.10)
- kept: armed **48.9%**, R/trade 0.35 · dropped: armed **38.8%**, R/trade 0.07
- control: the arm beats **100%** of matched-n random draws

So the features *do* carry arming information when the fit is allowed to see the outcomes.

## Part 7 — walk-forward (the decisive test)

Model refitted before **every** day using strictly earlier days only; each day judged against
**its own** train median, never the test day's scores. 12 test days, 5,111 entries.

| | n | netR | R/trade | maxDD | stops% | armed% |
|---|---|---|---|---|---|---|
| walk-forward arm | 2,492 | 524.29 | 0.21 | 170.32 | 53.8 | 43.3 |
| walk-forward dropped | 2,619 | 506.49 | 0.19 | 138.25 | 55.9 | 43.5 |
| walk-forward book (all) | 5,111 | 1,030.77 | 0.20 | — | 54.9 | — |

- day-paired t on kept-vs-dropped: **−0.02** (bar 2.10)
- control: arm beats **69.4%** of matched-n random draws (p90 bar not cleared)
- maxDD is *worse* for the kept set (170.32 vs 138.25) — the opposite of the goal

**The in-sample edge (t 3.70) is gone (t −0.02), and the arming rates of kept and dropped are
identical to one decimal place (43.3% vs 43.5%).** That gap — big in-sample, zero out-of-time —
is the signature of a fit that learned the 9 days it saw, not a mechanism.

## Verdict: NULL

Promotion bar on the pre-declared headline arm:

- (a) OOS netR above p90 of matched-n random thinning — **FAIL** (0.8% of draws beaten)
- (b) same sign R/trade IS/OOS — pass (0.23 / 0.34, both under the book)
- (c) day-paired \|t\| on kept-vs-dropped > 2.0 — **FAIL** (−1.79; walk-forward −0.02)

## The honest bottom line

- **The requested outcome — better entries than the live book with lower drawdown — was NOT
  delivered.** Nothing to adopt from this score, and nothing was adopted.
- Predicting arming from these twelve features is learnable in-sample (48.9% vs 38.8% armed,
  t 3.70, beats 100% of controls) and worthless out-of-time (t −0.02 over 12 days). The only
  read consistent with both is that the fit captured ~9 days of regime, not a rule.
- The shipped own-score comparator is **equally unstable** on this window (IS 0.05 R/trade /
  181 maxDD vs OOS 0.47 / 45.75), and the unfiltered book's own R/trade swings 0.43 → 0.20
  depending on which days you count. **14 days is too short for any entry-ranking claim**, and
  this lab's verdict rests on the walk-forward precisely because a single split can be made to
  say either thing.
- The one shape worth remembering (not adopting): the p70 cut reduced maxDD in *both* splits
  (16.0 OOS / 42.5 IS vs the book's 82.75). It is cell 3 of a 9-cell sweep, it cut trades by
  ~74%, and it did **not** improve R/trade — so it fails the same multiplicity bar as everything
  else here. If a drawdown-focused entry cut is ever revisited, that is where to look first.
- The precondition for any future entry-score work is more days of archive, not more weights.
  At 17 days of L1 and a 48h outcome horizon the lab has 14 scoreable days, and every split of
  14 days has 5–12 test days in it. **That precondition was met the same day and did not change
  the answer — see the Re-run section.**

## Re-run 2026-09-25 — the precondition met (19 d), verdict unchanged

This journal ended by naming the precondition for any future entry-score work: *more days of
archive, not more weights*. Both fences holding the window shut were then fixed — the shared L1
loader no longer trusts a cached `nextStart: null`, and the kline cache was topped up to 09-25
(see L1_ARCHIVE_FENCE_JOURNAL.md). Same lab, same code, same pre-declared arm (`score ≥ train
median`), **19 scoreable days instead of 14**.

| | first run | re-run |
|---|---|---|
| L1 archive | 09-05 07:52 → 09-22 07:35 (17.0 d) | → 09-25 02:45 (19.8 d) |
| scoreable days | 14 (train 9 / test 5) | **19 (train 13 / test 6)** |
| gated entries | 5,616 | **8,525** |
| OOS pool / walk-forward | 2,322 / 5,111 over 12 d | **3,217 / 8,020 over 17 d** |
| ARM base rate (peak ≥ 1.5R) | 43.8% | 42.0% |

**Part 2 — OOS ranking (unseen days).** Still inverted: Q1 (lowest score) 45.4% armed / 0.29
R/t, Q5 (highest) 35.1% / 0.10. Day-paired t on top-half vs bottom-half: **−1.49** over 6 days
(was −1.76 over 5).

**Part 3 — the sweep (OOS; every arm filters the same 3,217 entries).**

| arm | n | netR | R/t | maxDD | stops% | keep% | armed% |
|---|---|---|---|---|---|---|---|
| **book (no score filter)** | 3,217 | **605.50** | **0.19** | 145.62 | 52.9 | 100 | — |
| score ≥ train p30 (39.4) | 2,228 | 405.58 | 0.18 | 114.77 | 51.9 | 69.3 | 39.1 |
| **score ≥ train p50 (44.1) — headline** | 1,594 | 247.25 | 0.16 | 88.10 | 51.7 | 49.5 | 37.5 |
| score ≥ train p70 (48.4) | 902 | 96.01 | 0.11 | 56.29 | 51.8 | 28.0 | 35.3 |
| top 1/day by score | 6 | 2.23 | 0.37 | 2.00 | 33.3 | 0.2 | 50.0 |
| top 2/day by score | 12 | −1.27 | −0.11 | 4.50 | 58.3 | 0.4 | 33.3 |
| shipped own-score ≥ p50 (26.9) | 1,820 | 371.66 | 0.20 | 92.33 | 53.2 | 56.6 | 40.8 |

Every cut still lands **below the unfiltered book** on R/trade. The entries the headline arm
threw away: **358.25 netR at 0.22 R/trade** — the discards beat the keeps again.

**Part 4 — controls (matched-n random thinning of the same pool).** The headline arm beats
**10.6%** of uniform draws and **34.6%** of side-matched draws — i.e. it loses to ~89% of random
halves of the same book (was 0.8% / 1.8%; the arm is *less* bad here, not good).

**Part 6 — power check (all 19 days; fit and evaluation share data, so optimistic).** Base
arming 42.0%, in-sample margin **t = 2.43** over 19 days — *down from 3.70 over 14*, with the
sweep's multiplicity bar at 2.10. Kept 45.9% armed at 0.26 R/t vs dropped 38.2% at 0.11, beating
100% of controls. Read together with Part 7, this says the same thing it said before: the
features carry arming information **in sample** and the information does not survive refitting.

**Part 7 — walk-forward (refit before every day, 17 test days, 8,020 entries).**

| | n | netR | R/t | maxDD | stops% | armed% |
|---|---|---|---|---|---|---|
| walk-forward arm | 3,959 | 705.75 | 0.18 | 170.32 | 55.2 | 41.9 |
| walk-forward dropped | 4,061 | 729.15 | 0.18 | 138.25 | 54.6 | 41.5 |
| walk-forward book | 8,020 | 1,434.89 | 0.18 | 296.79 | 54.9 | — |

- day-paired t on kept-vs-dropped: **−0.41** (was −0.02); control: beats 49.4% of draws
- kept-vs-dropped arming **41.9% vs 41.5%** — the one event the score exists to predict is
  indistinguishable across its own cut out of time (was 43.3% vs 43.5%)
- maxDD is still *worse* for the kept set (170.32 vs 138.25)

**Verdict: UNCHANGED — NULL.** (a) beat p90 of matched-n random thinning: **FAIL** · (b) same
sign R/trade IS/OOS: pass (0.31 / 0.16, both under the book) · (c) day-paired |t| > 2.0:
**FAIL** (−1.52 in the split, −0.41 walk-forward).

What the extra days actually bought is a **cleaner reading of the failure**: the in-sample edge
fell from t 3.70 to 2.43 the moment five more days were added, which is what a fit that learned
its own window does as the window moves — so the "learnable arming" result was already an
overstatement at 14 days. And the drawdown shape repeated for the third straight run: **p70 cut
maxDD 56.29 vs the book's 145.62 (−61%) while R/trade fell 0.19 → 0.11.** Deleting 72% of trades
to get a shallower equity curve is a smaller book, not a better entry — it fails the same bar.

## What did NOT change

No gate, threshold, weight, side, session, EMA, entry or exit rule of either book; no config row
written; nothing armed; no live-engine or UI surface touched. Additions only: `run-score.ts`,
`run-arm-score-lab.ts`, 18 tests, `lab:armscore`, the peak wiring in the shared harness, and this
journal. The arm score is **not** wired into the live engine — deliberately, on this verdict.

**Checks:** `tsc -b --noEmit` clean · **746 tests / 48 files** pass · `bun run lab:armscore`
completes and writes `data/lab/arm-score-lab.json`.
