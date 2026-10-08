# COOLDOWN/SESSION Journal — Mech-2: do the blocked cohorts earn re-admission?

**Run:** 2026-10-03 · `bun mech2-cooldown-session.ts` · raw output in `data/lab/mech2-cooldown-session.json`
**Population:** shipped-arm (ON) FRESH setups from `data/lab/mech1-short-gate.json`
(7,672 setups, same 20-day L1 window Sep 05–25, same r-lock outcomes, closed candles only)
**Verdict: REJECT both re-admits. Keep the 1h per-coin cooldown; keep live session
allowlists as-is. No config change.**

## Hypothesis

MISSED_GATES_JOURNAL (Sep 19–25 live window) found the 1h cooldown blocked 21
setups @ +1.215 R/t (81% WR) and the live session allowlist blocked 16 setups @
+0.825 R/t (all ldn-ny). If those rates hold at full-population scale with a
day-paired |t| > 2.0, re-admit selectively; otherwise the small-n cohorts were
selection bias (the journal's own warning: the cooldown cohort is "selected for
pairs that were already working, and 21 trades cannot carry a rule change").

## Results — cooldown

| arm | n | net R | R/trade | WR | maxDD |
|---|---|---|---|---|---|
| KEEP 1h cooldown | 5,620 | +1,144.2 | 0.2036 | 44.5% | 247.7 |
| DROP (take all) | 7,672 | +1,542.9 | 0.2011 | 44.5% | 324.5 |
| blocked cohort | 2,052 | +398.8 | 0.1943 | 44.6% | 77.7 |

- Day-paired KEEP-minus-DROP per-day mean-R contrast: **t = -0.34 over 19 days**
  (no difference). Dropping the cooldown adds +398.8R total at *identical* R/t
  (0.194 vs 0.201) while maxDD rises 247.7 → 324.5. The cooldown is R/t-neutral
  and drawdown-reducing — it costs nothing in expectancy and buys -77R of
  drawdown. **KEEP.**
- The +1.215 R/t does NOT replicate: at full scale the blocked cohort earns
  0.194 R/t ≈ book rate. Small-n selection bias confirmed.
- Descriptive only (peeks, NOT shippable): blocked-after-WIN-taken +1.12 R/t
  (n=903) vs blocked-after-LOSS-taken −0.53 R/t (n=1,149). Not live-implementable
  — at block time the prior trade (taken <1h ago) is usually still open, so its
  outcome is unknown without peeking. Recorded as a hypothesis for a future
  closed-trade-conditioned test, not a rule.

## Results — session

| session/side | n | R/t | WR | net R |
|---|---|---|---|---|
| asia LONG / SHORT | 1,198 / 1,034 | +0.216 / +0.197 | 45/46% | +258.6 / +203.8 |
| london LONG / **SHORT** | 1,003 / 959 | **+0.377 / −0.025** | 50/36% | +377.6 / −24.2 |
| ldn-ny LONG / **SHORT** | 803 / 489 | **+0.219 / −0.095** | 45/34% | +175.6 / −46.4 |
| ny LONG / SHORT | 957 / 592 | +0.263 / +0.255 | 46/49% | +251.3 / +151.0 |
| late LONG / SHORT | 309 / 328 | +0.559 / +0.070 | 56/40% | +172.8 / +22.9 |

- ldn-ny cohort (both sides, what live blocks): 1,292 setups, +129.2R @ **0.100
  R/t**, WR 40.8% — positive but HALF the book rate (0.201). The +0.825 R/t over
  16 does not replicate at scale.
- LIVE allowlist (no ldn-ny) vs UNRESTRICTED: 6,380 @ 0.2216 R/t vs 7,672 @
  0.2011; day-paired t = +1.61 over 19 days — favors exclusion but below the
  2.0 bar, so no reverse change either (and paper/live parity argues against
  splitting the books on a sub-bar read). **No session change.**
- New candidates for future single-mechanism tests (NOT this turn — no bundling):
  london-SHORT (−0.025, n=959) and ldn-ny-SHORT (−0.095, n=489) lose while every
  LONG session wins. A short-session restrict is a Mech-5 candidate, tested alone
  with its own A/B.

## Honesty notes

- This replay window (Sep 05–25) overlaps the missed-gates window (Sep 19–25),
  so it is a full-population same-window test, not pure OOS. A true forward OOS
  needs the production decision-record stream — flaw-4c (merged 2026-10-03) now
  logs zero-vector SKIP rows for cooldown blocks, so the next forward window can
  price this exactly. The economic answer is unlikely to change: blocked cohorts
  earn ≤ book rate at n=2,052/n=1,292.
- FRESH setups approximate engine entry opportunities (engine ticks every 5 min
  with cap/position state; harness scores 15m bars). Identical population for
  both arms of each contrast, so the gate effect is clean.
