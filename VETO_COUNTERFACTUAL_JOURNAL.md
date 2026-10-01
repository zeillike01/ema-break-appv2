# Veto Counterfactual Journal — what the gates refused, priced on both sides

**Run:** 2026-10-01 · `CONVEX_URL=https://tacit-cow-15.convex.cloud bun run lab:veto` · code
`src/lib/run-veto-counterfactual-lab.ts` (v3)
**Parent:** `FILL_AND_DECISION_RECORD_JOURNAL.md` — the per-candidate DECISION RECORD
(2026-09-23) is the table this lab consumes. The v2 run (2026-09-27) covered the newest 1,000
rows, LONG-only; this pass extends it to the full log and both sides after the 2026-10-01
question: *"how many signals are vetoed, and what if the book took them?"*

## The question

Two things, measured on the **production signal log** (not a backtest):

1. how many candidates the gates refused, and for what reasons;
2. if the books had **taken** every refused setup — side-aware, costs paid — would that have
   helped or hurt, and which blockers are carrying the protection?

## The method

- **Source:** `strategyEngine.getRecentSignals` on the production deployment — the full
  `strategySignals` table (5,992 rows; the log is pruned at 60 days, so this is everything).
- **Veto set:** `entered=false` rows with `side` LONG/SHORT — the per-candidate decision
  record. Batched tick rows (`side="VETO"`, prose journal) are excluded from setups and
  counted separately.
- **Dedup:** first occurrence per `pair+side+4h bucket` (an ongoing block counts once per
  bucket — see caveats).
- **Simulation (identical for both sides):** entry at the close of the bar containing the
  decision (5m arm / 1m arm), stop 1.5% on the adverse side of entry, R-lock 1.5R/0.25/6R via
  the shared `rLockBarStep`, exits booked at the **rung** (backtest parity). Costs from
  `src/lib/costs.ts`: taker ×2 + 3 bps entry slip + 5 bps exit slip + funding ≈ 0.133R round
  trip.
- **Coverage is explicit:** a setup whose entry predates the fetched window is reported as
  out-of-window, never as open and never silently dropped.

## The sample

| | |
|---|---|
| log window | 2026-09-13 23:31 → 2026-10-01 22:48 UTC (18.0 d) |
| log rows | 5,992 |
| **refused candidates** | **3,944** — LONG 1,500 · SHORT 2,444 |
| batched tick veto rows | 1,404 |
| entered rows | 644 — identity check: 501 layer2 + 143 live = 644 ✓ |
| unique setups (4h dedup) | **302 LONG · 327 SHORT** |

## The answer — taking the vetoes would have lost ≈100R

Net R after costs (negative = the gates saved money):

| arm | LONG (302 setups) | SHORT (327 setups) |
|---|---|---|
| **5m clock** | **−52.9R** · −0.175 R/t · WR 37% · PF 0.94 | **−46.3R** · −0.142 R/t · WR 36% · PF 0.99 |
| **1m clock** | **−43.9R** · −0.145 R/t · WR 38% · PF 0.99 | **−67.7R** · −0.207 R/t · WR 36% · PF 0.89 |

Both sides are negative on **both** clocks — the verdict is not a fill-timing artifact of the
5m proxy (−99R @5m, −112R @1m over the 629 setups). For contrast, over the same window the
book that the gates actually let through realized ≈ **+220R** (layer2 +228.9R over 501 closed;
live −9.3R over 143).

## Per-blocker breakdown — net R if taken (negative = the gate saved R)

**LONG** — n from the 5m arm:

| blocker | n | 5m | 1m |
|---|---|---|---|
| trend-gate veto | 180 | +0.3 | +6.8 |
| HTF advisor veto | 32 | **−26.1** | −23.4 |
| score margin | 23 | −8.2 | −11.2 |
| ema-stretch veto | 9 | −7.7 | −7.7 |
| 5m confluence gate | 8 | −6.6 | −6.6 |
| UBI gate | 9 | +3.3 | +4.0 |
| 4h candle-size gate | 6 | +3.4 | +0.7 |
| last 4H close BELOW 4H EMA 75 | 5 | −3.2 | −3.2 |
| below minScore | 5 | −2.9 | −0.7 |
| RSI wick veto | 9 | −2.7 | −2.5 |
| 1H advisor veto | 8 | −0.9 | +1.4 |
| blocker (misc) | 7 | −0.5 | −0.5 |
| 4h volume climax gate | 1 | −1.1 | −1.1 |

**SHORT:**

| blocker | n | 5m | 1m |
|---|---|---|---|
| HTF advisor veto | 91 | **−12.7** | −20.5 |
| BTC 4h regime up | 73 | **−13.2** | −10.2 |
| trend-gate veto | 76 | +3.4 | −2.4 |
| 1H advisor veto | 32 | −7.6 | −10.1 |
| ema-stretch veto | 13 | −4.8 | −7.0 |
| RSI heat gate | 8 | −4.1 | −4.1 |
| 4h candle-size gate | 7 | −2.9 | −2.9 |
| blocker (misc) | 9 | −2.2 | −2.7 |
| score margin | 15 | −1.0 | −6.8 |
| 4h dead-candle gate | 1 | −1.2 | −1.2 |
| below minScore | 2 | +0.2 | +0.2 |

## The honest read

- **The advisor layers are the savers.** HTF + 1H together: ≈ −27R of refused LONG losses and
  ≈ −20R of refused SHORT losses. The **BTC-regime block on shorts** is next (−13.2R), then
  score margin, ema-stretch, 5m confluence and the RSI heat/wick gates — all negative on both
  clocks.
- **The trend gate flipped from hero to ≈neutral.** On the v2 3.4-day sample it was the single
  biggest saver (−24.9R on 51 setups); on the full 18 days it is +0.3R @5m / +6.8R @1m on 180
  LONG setups — i.e. blocking cost a couple of R, not saved tens. A small-sample attribution
  that did not survive the full window; exactly why gate-level claims need the whole log.
- **Thin buckets are noise.** Five buckets carry n ≤ 9; their signs are not evidence. The
  aggregate and the large buckets (advisor, regime, trend) carry the signal.
- **This is a cohort measurement, not an arm test.** Nothing above is a gate comparison with a
  control arm, so the promotion bar (≥30 rows · day-paired |t| ≥ 2.5 · placebo p ≤ 0.05 · ≥10
  blocks · OOS halves) cannot be applied to promote anything — and equally, nothing here is
  refuted. What it does bound is the cost of loosening the veto layer in this regime: ≈100R of
  avoided losses over 18 days.

## Verdict

**Logged-only. Change nothing.** The veto layer is economically protective in this window
(≈ −100R refused vs ≈ +220R taken); the only blocker whose long-side protection did not show
up at full-window scale is the trend gate (+0.3R @5m / +6.8R @1m on 180 long setups) — noted
for a future dedicated A/B **if** the entry drought becomes the binding constraint, but not
licensed by this pass. Re-run after the log accumulates a different regime (or monthly); the
suspicion to test then is whether the savers hold outside chop.

## What changed in code

- **Shipped:** `src/lib/run-veto-counterfactual-lab.ts` v3 — full-log read (`VETO_LIMIT`,
  default 20000), LONG+SHORT side-aware simulation, per-arm fetch caps with explicit coverage
  (`VETO_BARS_5M` / `VETO_BARS_1M`), concurrent pair fetching (`VETO_FETCH_POOL`), plus the
  `lab:veto` script. Harness only — engine and gates untouched.

---

## VERIFICATION — veto counterfactual v3

- **date / harness / window / universe:** 2026-10-01 · `src/lib/run-veto-counterfactual-lab.ts`
  (v3) · full `strategySignals` table — every refusal since the 2026-09-13 ledger reset (the
  log is pruned at 60 days, nothing older exists) · 2026-09-13 23:31 → 2026-10-01 22:48 UTC ·
  302 LONG + 327 SHORT unique setups on the production deployment ·
  `CONVEX_URL=https://tacit-cow-15.convex.cloud bun run lab:veto` (26 s)
- **parity anchors:** exit mechanic — `r-lock-engine-parity.test.ts` 4/4 pass at time of
  writing: expected 0 mismatches → observed 0 over 20,000 random bars per side (the asserts
  require >1,000 exits and >1,000 locked states, so the pin is not vacuous), with `backtest.ts`
  source-guarded to keep calling the shared `rLockBarStep` this lab calls; sample identity —
  entered rows expected 501 layer2 + 143 live → observed 644
- **promotion bar: NOT met — N/A by design.** This is a counterfactual cohort, not a gate arm:
  no control arm, no paired-day t, so the bar (diff > 0 AND paired-day |t| ≥ 2) cannot be
  applied and nothing is promoted. The one observation worth a future dedicated arm test is the
  trend gate's long side (≈ neutral: +0.3R @5m / +6.8R @1m over 180 setups); it does not meet
  the bar today.
- **autopsy (refused set, 5m arm):** −109.8R of refused losers vs **+10.6R of would-be winners
  given up** (positive buckets: trend-gate LONG +0.3, UBI +3.3, 4h candle-size +3.4,
  trend-gate SHORT +3.4, below-minScore SHORT +0.2) → net protective by **−99.2R**. Side skew:
  LONG savers are the advisor/quality gates (HTF −26.1, score margin −8.2, ema-stretch −7.7,
  5m confluence −6.6); SHORT savers are advisor + regime (BTC 4h regime up −13.2, HTF −12.7,
  1H −7.6). Pair skew is not broken out by this harness (it aggregates by side/blocker) —
  stated as a gap, not measured.
- **result / coverage:** LONG −52.9R (5m) / −43.9R (1m) · SHORT −46.3R (5m) / −67.7R (1m) —
  every side/clock negative; 629/629 setups resolved on both arms (0 open, 0 out-of-window,
  0 no-bars); per-blocker tables sum back to the aggregates (LONG −52.9 exact; SHORT −46.1 vs
  −46.3, rounding)
- **what changed in code:** shipped — the v3 lab harness
  (`src/lib/run-veto-counterfactual-lab.ts`) + the `lab:veto` script; engine and gates
  untouched. Logged-only: nothing promoted, nothing refuted.
- **check status:** `bun tsc -b --noEmit` ✓ clean · `bun run test` ✓ 65 files / 981 tests pass
  (2026-10-01 23:02 UTC)
- **caveats:** the 4h dedup counts an ongoing block once per bucket, so n counts repeat
  opportunities (most of the trend gate's 180 are long-running blocks), not distinct ideas;
  entries are booked at the signal-bar close and exits at the rung (approximate vs the real
  ~30–60 s fill and market booking); the cost model covers fees + slippage + funding but no
  latency or partial fills; one 18-day window in a chop/down-block regime; the log does not tag
  which book refused a candidate (layer2 vs live), and the live book was disarmed from ~Sep 28;
  buckets with n ≤ 9 are noise
