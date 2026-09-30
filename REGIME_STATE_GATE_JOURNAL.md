# Regime-State Gate Journal — UBI latch × BTC trend age, priced and refuted

**Run:** 2026-09-30 · `bun run lab:regimegate` · code `src/lib/run-regime-state-gate-lab.ts`
**Plan:** `REGIME_STATE_GATE_PLAN.md` (hypothesis, grid, kill conditions — declared before running)
**Standard:** the repo promotion bar (≥30 rows · day-paired |t| ≥ 2.5 · placebo p ≤ 0.05 · ≥10 day
blocks · OOS confirmation) + the UBI-sweep lab's both-halves rule and net-effect accounting.

## The question

The 4H exhaustion veto journal refuted per-entry oscillator bands and named regime-state as the
honest next direction: can a slow, market-wide state variable — a **UBI hysteresis latch**
(armed on breadth collapse, released only after recovery holds) or **BTC trend age** (fresh
regime transitions blocked) — separate the drawdown's bleed from the recovery trades that the
bands conflated?

## Result — refuted, cleanly, on every axis

**0 of 40 cohorts cleared the promotion bar.** No OOS confirmation engaged; no net-effect
table to compute. The full grid (27 latch arms, 9 age windows, 4 raw bands) is in the run log;
the shape:

| family | strongest arm | n | R/t | Δ vs rest | t | p |
|---|---|---|---|---|---|---|
| UBI latch | arm<−0.5, rel≥−0.2, hold1 | 104 | +0.10 | +0.08 | 2.06 | 0.018 — **wrong sign** |
| UBI latch (typical) | arm<−0.2, rel≥0, hold8 | 327 | −0.18 | −0.25 | 0.73 | 0.240 |
| BTC age | ≤6 fresh-any | 315 | −0.14 | −0.21 | −1.89 | 0.960 |
| BTC age (fresh-down) | ≤3 fresh-down | 23 | −0.13 | −0.15 | −0.48 | 0.674 |
| UBI raw band | ≤ −0.5 | 71 | +0.05 | +0.03 | 2.08 | 0.022 — **wrong sign** |

Three findings worth keeping, all in the "the market is teaching us" direction:

1. **Deep breadth collapse was a BUY zone over 6 months, not a veto zone.** UBI ≤ −0.5 longs
   averaged +0.05 R/t (t 2.08 — the closest thing to a signal in the whole lab, and it points
   the *wrong way* for a gate). The drawdown's bleed happened while breadth was merely
   middling (−0.2..+0.2 band, −0.12 R/t) — the engine's own 4H EMA75 filter keeps it trading
   the chop, and that is where the −0.05..−0.18 R/t lives. The damage is not at the panic low;
   it is in the drift after.
2. **BTC fresh transitions lean the right way but never clear.** age≤6 fresh-any: −0.21 R/t
   Δ, t −1.89 — the biggest right-signed cohort, still short of |t| ≥ 2.5, and its placebo p
   (0.960) shows the day-pairing carries the direction, not a real effect.
3. **Latch economics fail as often as they pass.** The arms with deep floors and quick release
   (hold1) skipped *profitable* capitulation longs (gate costs up to +0.10 R/t of deleted
   profit); the arms with slow release delete bleeding trades (−0.25 R/t) but never
   significantly. The hysteresis knob trades one failure mode for the other without a clear
   win — exactly the plateau-less result the UBI-sweep lab's both-halves rule exists to catch.

## Why this is the third refutation, and what it establishes

Per-entry bands (4H exhaustion lab), market-wide state (this lab), and the shipped advisor's
own divergence machinery (silent, 0 votes, loss journal) have now all been priced against the
same 6-month engine set and none separates the drawdown cohort from the recovery trades. The
convergent conclusion: **this engine's losses are not concentrated in a state that any single
market-wide or per-entry indicator identifies.** The −0.2..+0.2 UBI band result (−0.12 R/t on
n=642, the largest cohort in the lab) points instead at *pair-selection in ordinary
conditions* — the mid-breadth drift — as where the residual edge lives. That is an entry-quality
question (the arm-score / quality-tier lab line), not a gate question.

## Verdict

**Refuted — no regime gate ships.** Logged-only. The kill conditions declared in the plan all
fired as designed: nothing cleared in-sample, OOS never engaged, and the net-effect table
would have rejected the deep-floor arms even had they cleared (they delete profit).

## What changed in code

- **Shipped:** `src/lib/run-regime-state-gate-lab.ts` + `lab:regimegate` — the regime-gate
  harness (UBI latch state machine, BTC age timeline, full promotion-bar sweep + OOS +
  net-effect). Any future state variable prices through it in one line of sweep grid.
- **Engine/gates:** unchanged.

---

## VERIFICATION — regime-state gate lab

- **date / harness / window:** 2026-09-30 · `src/lib/run-regime-state-gate-lab.ts` · engine
  window 2026-03-20 00:00 → 2026-09-20 00:00 UTC, local kline cache only (no network,
  reproducible from `data/klines/`)
- **sample:** 3,212 engine trades / 25 pairs / 0 skipped / 0 unpriceable — identical engine set
  to the 4H-exhaustion lab (parity anchor: same runBacktest, same CFG, same SEP11_25_SNAPSHOT,
  same pnlPercent/75 R conversion) · LONGs 1,513 (SHORTs 1,699 untouched by design)
- **state stamping:** UBI 3,212/3,212 (30-min buckets, 15m EMA50, 16-bar lookback — the shipped
  dd-reduction definitions); BTC age 3,212/3,212 via `btcRegimeFromKlines` with the labs'
  slice(0, i+2) no-lookahead read; latch = pure hysteresis state machine over the bucketed
  timeline, no lookahead (a bucket's value only feeds state at its own timestamp)
- **promotion-bar verdict: REFUTED** — 0 of 40 cohorts cleared ≥30 rows + |t| ≥ 2.5 +
  p ≤ 0.05 + ≥10 blocks; OOS confirmation never triggered; the near-misses are wrong-signed
  (deep-UBI arms delete profitable capitulation longs) or short of t (BTC fresh-transition,
  t −1.89 at best)
- **autopsy:** the drawdown's losses sit in the mid-breadth drift (UBI −0.2..+0.2, n=642,
  −0.12 R/t), not in any identifiable extreme state; combined with the 4H-band refutation this
  establishes that no single market-wide or per-entry indicator isolates this engine's bad
  trades — the search moves to entry quality, not gating
- **what changed in code:** shipped = the new lab harness only; logged-only = the sweep table
  above (full raw output in the run log); refuted = UBI-latch LONG veto and BTC-trend-age LONG
  veto at every swept configuration
- **caveats:** engine R is pnlPercent/75 (relative shape, not cash); one 6-month window, one
  cycle; the UBI deep-band wrong-sign result (t 2.08) is reported for shape, not promoted —
  it would need its own OOS pass and net-effect economics to even be a hypothesis
