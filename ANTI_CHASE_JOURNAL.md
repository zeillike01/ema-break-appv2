# ANTI-CHASE Journal — Mech-4: can the chase profile be traded?

**Run:** 2026-10-03 · `bun mech4-anti-chase.ts` (+ `STREAK_N=3/5` sensitivity) ·
raw outputs in `data/lab/mech4-anti-chase.json`, `mech4-s1n3.json`, `mech4-s1n5.json`
**Shipped:** chase-streak veto (S1) in `computeLayer2Signal` (`src/lib/layer2-signal.ts`,
`CHASE_STREAK_VETO_N=4`, hardcoded) + `src/lib/__tests__/streak-veto.test.ts` (10 tests).
**Verdict: SHIP S1 only. REJECT S2 (vol-spike) and S3 (range-position).**

## Context

Score→win AUC is 0.543 (no discrimination); book/flow ±22 swamp the EMA +16 trend
term; the fitted ARM_SCORE failed OOS (day-paired t −1.76). The chase profile is
consistent across audits: losers chase (long streaks, hot RSI, extended price,
volume spikes, no headroom); winners buy the range base.

## Anti-overfit design

No fitted weights. Three PRE-COMMITTED single-rule veto arms (thresholds frozen
from ARM-train lifts before the run), each tested ALONE vs the shipped base on
the same 20-day L1 window (Sep 05–25, 5,184 ticks, 32 pairs, closed candles
only, shipped r-lock outcomes). Every veto is a pure function of closed bars —
no L1, no future. FRESH dedup tracked per arm. Base reproduces the battery
baseline exactly (7,672 / +1,542.9R / 0.201 R/t), so contrasts are clean.

## Results

| arm | n | net R | R/trade | WR | maxDD | day-paired t (19d) | halves (train/test diff) |
|---|---|---|---|---|---|---|---|
| base (shipped) | 7,672 | +1,542.9 | 0.2011 | 44.5% | 324.5 | — | — |
| **S1 streak≥4** | 7,882 | **+1,690.0** | **0.2144** | 45.0% | 322.5 | **+2.58 ✅** | +0.016/+0.012 same sign ✅ |
| S2 vol≥2.5×20-bar | 8,237 | +1,614.3 | 0.1960 | 44.4% | 353.1 | −0.58 ❌ | sign flips ❌ |
| S3 range-pos Q4 | 5,715 | +1,366.8 | 0.2392 | 45.8% | 278.4 | +1.80 (sub-bar) | +0.018/+0.054 same sign |

- **S1 decomposition** (from persisted setups): vetoed cohort 370 setups @
  **−0.080 R/t, WR 34.3%** (163 LONG + 207 SHORT — bad on BOTH sides); added
  dedup-boundary cohort 580 @ 0.202 (neutral fill). The +147R comes from deleting
  losers, not adding winners — exactly the hypothesized mechanism.
- **S1 plateau, not a peak** (validation, N=4 pre-committed): N=3 → R/t 0.2172,
  t +2.18, same-sign; N=5 → R/t 0.2053, t +3.11, same-sign. Same direction at
  every neighbor — the flat-surface shape this project ships (cf. r-lock).
- S2 fails outright (worse R/t, higher DD, flipped halves). S3 has the best R/t
  but t=1.80 < 2.0 bar — suggestive, not shippable; kept as a future candidate,
  tested alone if revisited. No bundling (S1+S3 untested as a combo by design).

## What shipped (minimal, revertible)

- `streakVetoBlocks(closes, side)` + `CHASE_STREAK_VETO_N=4` in the shared pure
  module — paper + live inherit together (live/paper parity preserved). Runs
  AFTER the trend gates (a counter-trend chase already reports trend) and BEFORE
  stretch/RSI so a chase reports its own cause. Adds `streakBlocked` to
  `SignalResult` (read-only consumers unaffected — verified no fabrication
  sites). Reason strings name the veto for the decision log.
- **Deliberately hardcoded, NOT a config knob:** the plateau holds at 3/4/5, so
  a tunable threshold would invite single-threshold overfit. No `DEFAULT_CONFIG`
  change; risk/costs untouched; blocklist/cap/sessions untouched.
- Fixture fallout (expected): 18 tests across trend-gate/rsi-pullback/htf/vol-floor
  used monotone fixtures that ARE streak-chases under the new rule. Each was
  re-pointed at a run-broken fixture preserving its original intent (bands/RSI
  recomputed from the same series where applicable); the veto has its own suite.
  Full unit suite: **42 files / 626 tests pass** (was 616 + 10 new).
- `tsc -b` times out in-sandbox (pre-existing constraint); platform post-turn
  check covers it. Change is type-contained (one interface + its sole return
  literal + one type-import consumer).

## What was rejected, and what is next

- S2 (volume-spike veto): dead. S3 (range-position): watchlist, needs its own
  future A/B at full power — do not fold into S1 without a combo test.
- Dead knobs confirmed again: minScore/minGap (see MIN_SCORE_JOURNAL.md).
- Suggested Mech-5 candidates from this turn's tables (each alone, each with its
  own A/B): london-SHORT / ldn-ny-SHORT session restrict (Mech-2 table), S3
  re-test on a longer window.
