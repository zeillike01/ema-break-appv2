# 4H Exhaustion Veto Journal — the drawdown's pattern, priced and refuted

**Run:** 2026-09-30 · `bun run lab:4hexhaustion` · code `src/lib/run-4h-exhaustion-veto-lab.ts`
**Parent:** `LOSSES_HTF_ADVISOR_JOURNAL.md` §4 — the candidate veto family it named
**Standard:** the repo promotion bar (≥30 rows · day-paired |t| ≥ 2.5 · placebo p ≤ 0.05 · ≥10 day
blocks · OOS confirmation on a held-out test third of days), machinery reused from
`run-daily-advisor-lab.ts` verbatim.

## The question

The loss journal established that during the −32.81R drawdown, LONG entries bought with the last
closed 4H StochRSI %D under 20 lost 80%, entries with a falling 4H EMA20 lost 82%, both together
87% — and the shipped advisor never vetoed (0.3 votes, zero LONG vetoes in 143 entries). The
obvious fix is a veto on exactly those readings. The obvious fix is exactly what this lab tests —
and **refutes**.

## Design (declared before reading results)

- **Engine pass:** `runBacktest` over the same 6-month window and config as the structure /
  daily-advisor labs (2026-03-20 → 2026-09-20, 32-pair snapshot, 1.5% stop, 50×, r-lock
  1.5/0.25/6). Result: **3,212 trades across 25 pairs**, 0 skipped, 0 unpriceable.
- **Causal stamping:** every entry gets the SHIPPED `stochRsiSeries` (14/14/3/3) %D/%K and a
  3-bar EMA20 slope read on the last 4H bar fully closed at the entry time (binary search on
  `openTime + 4h ≤ entryTime`). **3,212/3,212 rows stamped** — zero fail-opens, no survivorship
  wiggle room.
- **Splits:** 184 days — TRAIN < 2026-07-20 (n=2,125), TEST ≥ (n=1,087). Band edges are read on
  the full window; belief is judged on the halves.
- **Sweep:** %D and %K bottom/top bands at 15 edges, 4 slope cuts, 6 combined cells — every cell
  with n ≥ 10 reported, no cherry-picking (all cells printed in the run log).

## Result — refuted, on every axis

**Nothing cleared the promotion bar. Not one cohort of 34 tested.**

| candidate cohort | n | R/t | Δ vs rest | day-paired t | placebo p | verdict |
|---|---|---|---|---|---|---|
| %D ≤ 20 (bottom) | 277 | −0.016 | −0.045 | 0.18 | 0.434 | nothing (sign right, magnitude ~0) |
| %D ≤ 10 (deepest oversold) | 128 | −0.141 | −0.176 | −0.41 | 0.626 | sign right, noise |
| slope < 0 (falling EMA20) | 279 | −0.055 | −0.092 | 1.00 | 0.152 | weak, doesn't clear |
| **%D < 20 AND slope < 0** | **134** | **+0.073** | **+0.058** | **1.17** | **0.122** | **WRONG SIGN — profitable** |
| %D < 20 only (slope ≥ 0) | 143 | −0.099 | −0.132 | −1.09 | 0.842 | noise, wrong p |
| %D < 20 AND slope < +0.05 | 159 | +0.092 | +0.080 | 1.38 | 0.062 | wrong sign again |

The headline: **the drawdown's killer pattern was the 6-month engine's moneymaker.** Buying
oversold-4H-with-falling-EMA20 averaged +0.073 R/t over the window — vetoing it would have
*removed +9.79R of profit* (book 82.89R → 73.10R). The 80–87% loss rates in the live window were
one regime, not a law.

The OOS machinery never even engaged: no cohort cleared in-sample, so there was nothing to
confirm on the held-out test third.

## Why the two windows disagree (and why that's the finding)

- **Base rates.** During the drawdown, 61–64% of ALL longs lost — the whole book was bad, so
  any cohort inside it looks predictive. Over 6 months the long book is ~59% stops with +0.03
  R/t average; a "veto" needs to beat *that* bar, and these bands don't.
- **Regime, not indicator.** The drawdown was a market-wide break (BTC down days, every pair
  bleeding). Oversold-%D simply tagged *when* the book was trading, not *which* trades died.
  The matched-random-deletion placebo formalizes this: a random 134-trade subset of the
  drawdown window would have shown the same loss rate.
- **The journal predicted this possibility.** LOSSES_HTF_ADVISOR_JOURNAL §4 said
  "hypotheses that a 6-month engine-replay lab must price before anything ships." Priced.
  Failed. That is the system working — the same bar that refused to promote the pattern also
  refused to let a plausible story ship and cost +9.79R.

## Verdict

**Refuted — do not ship an oversold-%D / falling-EMA20 LONG veto.** Logged-only, permanently:
this cell is now measured at n=134 across 6 months and 76 day-blocks, wrong-signed. Re-testing
it needs new mechanism (not new data), e.g. a regime *state* variable (BTC trend age, UBI
latch) rather than a per-entry oscillator band.

## What changed in code

- **Shipped:** `src/lib/run-4h-exhaustion-veto-lab.ts` + `lab:4hexhaustion` script — a reusable
  harness: any future 4H-band veto candidate can be priced with one line added to the sweep.
- **Engine/gates:** unchanged. The shipped advisor stays as-is; its silence during the drawdown
  stands corrected only by the honest finding that these specific readings carry no veto edge.

---

## VERIFICATION — 4H exhaustion veto lab

- **date / harness / window:** 2026-09-30 · `src/lib/run-4h-exhaustion-veto-lab.ts` · engine
  window 2026-03-20 00:00 → 2026-09-20 00:00 UTC, 15m+4h cache (localOnly — no network, fully
  reproducible from `data/klines/`)
- **sample:** 3,212 engine trades / 25 pairs / 0 unpriceable / 3,212 causal 4H readings (0
  missing) / 184 day-blocks — TRAIN 2,125 · TEST 1,087
- **parity anchors:** engine pass identical to run-structure-6m / run-daily-advisor-lab (same
  `runBacktest`, same CFG, same SEP11_25_SNAPSHOT, same R conversion pnlPercent/75); StochRSI
  is the shipped `stochRsiSeries` with `ADVISOR_STOCHRSI_DEFAULTS`; causality audited by
  construction (bars cut at `closeTime ≤ entryTime`, same rule as the loss journal's
  parity-exact replay)
- **promotion-bar verdict: REFUTED** — 0 of 34 cohorts cleared ≥30 rows + |t| ≥ 2.5 + p ≤ 0.05
  + ≥10 blocks; the named candidate (%D<20 ∧ slope<0) is wrong-signed (+0.073 R/t, p 0.122)
  and OOS confirmation correctly never triggered
- **autopsy:** the live drawdown's 80–87% cohort loss rates were a base-rate artifact of one
  bad regime (all longs lost ~62% in-window), not a per-entry edge; the placebo test was the
  instrument that separated the two
- **what changed in code:** shipped = the new lab harness only; logged-only = the sweep table
  above (full raw output in the run log); refuted = oversold-StochRSI + EMA-decay LONG veto
- **caveats:** engine R is pnlPercent/75 (relative shape, not cash); engine entries are the
  backtest's own set, not the live book's (the live book's 143 rows are n=30/113 cohorts —
  too thin to price a gate); one window, 6 months, one market cycle — the refutation is for
  THIS pattern, not for all regime gates
