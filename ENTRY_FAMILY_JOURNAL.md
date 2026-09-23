# THE ENTRY FAMILY — concurrency cap + contested-setup veto + cluster pause, and whether the drawdown is real

Asked 2026-09-23 as the antagonist question: *stop looking for another entry filter — what in this stack
could actually lower the drawdown?* Two candidates were pre-registered, then approved by the operator
**together, as one family**, with an explicit exchange rate:

> **DD POLICY (operator): a rule may spend up to 25% of net R to remove at least 30% of max drawdown.**
> Both conditions, not either.

This journal is the result. Harness: `src/lib/run-entry-family-lab.ts` — `bun run lab:entryfamily`
(paper) / `bun run lab:entryfamily:live`.

---

## 1. Verdict

| question | answer |
|---|---|
| Does the pre-registered family clear the DD policy? | **No.** It spends **50.4%** of net R (budget 25%) for a 49.0% DD cut on paper. |
| Is its drawdown cut a mechanism or just dilution? | **Cannot be distinguished from dilution.** Its 49.0% cut sits *below* the p90 of a volume-matched random block (**56.4%**); a random block of the same size cuts **41.8%** at the median. |
| Did it improve risk-adjusted return? | **No — it went backwards.** netR/DD **11.58 → 11.45**. It cut profit and drawdown in almost exactly the same proportion. |
| Which of the three rules is responsible? | **The cap is the culprit.** Cap 8 alone cuts DD **21.7%**, *less than a random block of the same size* (median 27.9%), and takes netR/DD to **6.85 (−4.72)**. |
| Which rule actually works? | **The cluster pause**, and only with the contest veto. Best arm: **contest q20 + cap 12 + pause** → netR/DD **14.18 (+2.61, +22.5%)**, DD cut 49.0% (beats control p90 47.8%), for 37.6% of net R. |
| Does that best arm clear the policy? | **No as written** (retains 62.4% of R, needs 75%). **Borderline as priced** — 0.77–0.88% of net R per 1% of DD against the policy's own 0.83% (§8). |
| Is the drawdown cut robust across resampling? | **Yes on the ordering axis, unproven on the selection axis.** P(≥30% cut) = **75.5%**; resampled DD 7.24R vs anchor 14.28R. But a bootstrap permutes the *selected set* — it cannot test whether the *selection* generalises (§6). |
| Does live replicate it? | **No.** Live already runs `maxOpenPositions: 7`, so the cap is a **no-op** there; the pause is noise on 86 trades / 3.1 days (P(cut≥30%) = 41.3%, DD cut **−3.4%**). |
| Can candidate 2 ever be validated as things stand? | **No.** **0 of 86** live trades record `longScore`/`shortScore`, so the two-sided margin cannot be reconstructed on live — or on the 6-month kline proxy (no order-flow history). The paper book is the population it was discovered on (§7). |
| Anything armed? | **Nothing.** No config row written; both books run unchanged. |

---

## 2. What was pre-registered

Named before the run, on the operator's instruction, and tested as one family — because the cap and the
pause both exist to stop the book opening new risk while a same-side stop cluster is firing, so measured
separately each would claim the other's wins.

| # | rule | mechanism it attacks |
|---|---|---|
| 1 | **Contested-setup veto** — block when \|own − opp\| score margin falls in the bottom **quintile** | the 2026-09-22 two-sided lab: ambiguous fifth −0.062 R/t at 33% WR vs +0.935 R/t at 68%, opposing-score t = −2.89 |
| 2 | **Concurrency cap** — never hold more than **8** positions | the 2026-09-21 live cluster: 16 stops in 2h55m while 18 new entries opened, 5 of them at 15:18Z |
| 3 | **Cluster pause** — after **3** same-side losing closes inside **60m**, block that side for **120m** | same event: entries opened *during* the firing cluster |

Exploratory grid for plateau inspection only (margin cuts 10/15/25%, margin ≤ 0/5/10, caps 6/10/12/15/20,
pause 2/60→60, 4/120→120). A grid point is never a promotion basis.

**Verified against the deployment while building this (2026-09-23):**

- **Paper (`layer2` account) has no open-position cap at all** — recorded peak concurrency 25, median 13.
  So rule 2 is a genuinely new rule on paper.
- **Live already runs `maxOpenPositions: 7`** (`liveAccount` doc) and its recorded peak concurrency *is* 7 —
  the cap is already shipped and already binding on live. The `--book=live` cap arms are therefore no-ops,
  which is a fact about the deployment, not a finding about the strategy.
- The existing cooldown in the engine is **per-pair, 1 hour** (`COOLDOWN_MS` in `strategyEngine.ts`) — it
  stops re-entering the *same coin*. Rule 3 is a **side-level** pause across all coins. Not the same rule,
  and not already shipped.

---

## 3. The instrument, and its three controls

Walk the recorded closed-trade stream in entry-time order, admit or block each candidate, and score the
admitted set on **net R** and **maxDD in R** (each trade risks 1R, so R is already risk-normalised).

**Admission is a replay, not a subtraction.** A blocked entry contributes no state, so its slot is free for
the next signal in the stream — the same causality the live engine has. Kept% at cap 8 is 57%, not 100%:
the slots genuinely run out. Not priced: signals the live book never recorded (its cap bound at least once),
capital idling when no signal is live, and that a real trader would *rank* simultaneous signals instead of
taking them first-come-first-served.

Three controls, because a headline number from one of them alone is worthless:

1. **Volume-matched random control.** Shrinking a book shrinks its drawdown. Every arm is compared against
   **400 deterministic random blocks of the same size** (seed 7). An arm must beat the control's **p90** DD
   cut to count as mechanism.
2. **Ratio check.** If kept% ≈ R-kept% ≈ DD-kept%, the rule is a volume filter wearing a risk rule's coat.
   `netR/DD` is the tell: unchanged means it bought nothing.
3. **Circular block bootstrap** (block 8, 2000 draws, paired). maxDD over 10 days is roughly *one episode*,
   so "DD cut ≥ 30%" read off the realised curve is a one-sample test.

---

## 4. Paper: the anchor

**344 closed trades · 2026-09-13 → 2026-09-23 · LONG 313 / SHORT 31**

| metric | value |
|---|---|
| net | **163.04R** |
| avgR | 0.474 |
| WR | 54.7% |
| PF | 2.02 |
| maxDD | **14.09R** |
| netR/DD | **11.58** |
| concurrency | median 12.0 · **peak 25** (no cap) |
| margin \|own−opp\| | min 2.9 · p10 20.3 · p20 27.2 · median 42.5 |

Resampled maxDD (block bootstrap): **median 14.28R · p90 21.40R · p99 31.77R**. The realised 14.09R is a
*typical* drawdown, not an outlier — so the anchor is not a fluke, and the p99 (31.77R) is what a policy
should be sized against.

**The ambiguity split the contest veto rests on** (in-sample by construction — this is the population the
feature was discovered on):

| quintile | n | WR | net R | avgR | PF |
|---|---|---|---|---|---|
| **Q1** (2.9–27.2) | 68 | **42.6%** | 9.63 | **0.142** | 1.24 |
| Q2 (27.2–36.8) | 68 | 60.3% | 38.99 | 0.573 | 2.42 |
| Q3 (36.8–56.0) | 68 | 55.9% | 35.48 | 0.522 | 2.16 |
| Q4 (56.0–74.2) | 68 | 55.9% | 35.82 | 0.527 | 2.17 |
| Q5 (74.2–106.1) | 72 | 58.3% | 43.12 | 0.599 | 2.41 |

Q1 is genuinely bad. **Q2–Q5 are flat** — the effect is "the bottom fifth is bad", not "more margin is
better". That matters: it makes the veto a *cut*, not a gradient, and it is why the arm below is q20.

---

## 5. The pre-registered family, and why it fails

**PRIMARY = contest q20 + cap 8 + pause 3/60m→120m**

| | anchor | family |
|---|---|---|
| trades | 344 | **147 (42.7% kept)** |
| WR | 54.7% | 57.1% |
| net R | 163.04R | **82.16R (50.4% retained)** |
| avgR | 0.474 | 0.559 |
| PF | 2.02 | 2.28 |
| maxDD | 14.09R | **7.18R (49.0% cut)** |
| netR/DD | 11.58 | **11.45 (−0.13)** |

Blocked: contested 69 · cap 85 · cluster pause 43 (total 197). Concurrency median 7 (was 12), peak 8 (was 25).

**Control (same n = 147): random DD cut median 41.8% · p05 7.7% · p90 56.4% · random netR/DD p90 12.61.**
The family's 49.0% cut is above the median and **below p90** → it cannot be distinguished from deleting
147 trades at random. Verdict: **dilution**.

**The ratio is the smoking gun:** it kept 42.7% of trades, **50.4% of R** and **51.0% of drawdown**. R-kept
and DD-kept are the same number to within a point — it removed profit and risk in equal proportion, which is
the dilution signature. Credit where due: R-kept (50.4%) sits *above* kept% (42.7%), so the selection does
add something on the profit axis. It just buys nothing on the risk axis.

Yet the bootstrap says the cut is not an ordering artifact: **P(cut ≥ 30%) = 75.5%**, resampled DD **7.24R**
vs anchor 14.28R (p90 10.38, p99 13.96). Both readings are true, and §6 explains why they disagree.

Stability is poor: **IS** R retained 41.0% · DD cut 46.2% · ΔavgR **−0.100**; **OOS** 63.1% · 63.7% ·
ΔavgR **+0.324**. One half gets worse per trade, the other much better.

---

## 6. The grid: which primitive actually works

| arm | kept% | R ret | DD cut | ctrl DD med→p90 | netR/DD | verdict |
|---|---|---|---|---|---|---|
| contest only · q20 | 79.9% | 93.2% | 14.5% | 13.1%→27.0% | 12.61 | dilution band |
| contest only · bottom 15% | 84.9% | **100.9%** | 14.5% | 7.2%→21.7% | **13.66** | dilution band |
| book only · cap 8 | 57.3% | 46.3% | **21.7%** | **27.9%**→42.1% | **6.85** | DD cut short |
| book only · cap 6 | 44.5% | 33.1% | 46.2% | 39.2%→55.8% | 7.12 | dilution band |
| book only · pause 3/60→120 | 69.8% | 71.6% | 5.6% | 20.1%→34.8% | 8.78 | DD cut short |
| **PRIMARY** cap 8 + pause | 42.7% | 50.4% | 49.0% | 41.8%→56.4% | 11.45 | dilution band |
| **contest q20 + cap 12 + pause** | 52.6% | 62.4% | **49.0%** | 34.6%→**47.8%** | **14.18** | too expensive (as written) |
| contest q20 + cap 15 + pause | 55.5% | 62.2% | 49.0% | 29.0%→44.0% | 14.13 | too expensive (as written) |
| contest q20 + cap 20 + pause | 57.0% | 62.4% | 49.0% | 28.4%→42.1% | 14.17 | too expensive (as written) |
| contest q20 + cap 15 (no pause) | 74.4% | 83.0% | 21.7% | 15.3%→29.0% | 12.27 | dilution band |

Three findings, in order of how much they matter:

**(a) The cap is the part to drop.** Cap 8 alone cuts DD **21.7%** against a random block's **27.9% median** —
it removes *less* drawdown than deleting the same number of trades at random, while taking netR/DD from
11.58 to **6.85**. It is not a risk rule. Note cap ≥12 is indistinguishable once the pause is on (cap 12, 15
and 20 + pause all land on 7.18R), i.e. **the cap stops doing anything at all above ~12.**

**(b) The cluster pause is the only genuine mechanism.** Every arm carrying the pause lands at 7.18R
realised and 66–75% P(≥30% cut) in the bootstrap. The best combination is **contest q20 + cap 12 + pause**:
netR/DD **14.18 (+2.61, +22.5%)**, DD cut 49.0% — and crucially it **beats the control p90 (47.8%)**, so unlike
the PRIMARY it is not explainable by dilution.

**(c) The pause and the veto are strongly non-additive, and that is a warning, not a win.**

| | DD cut |
|---|---|
| contest q20 alone | 14.5% |
| pause alone | 5.6% |
| **both together** | **49.0%** |

Two rules that each cut drawdown by 5–15% combine to 49%. On a book containing **one** drawdown episode,
that is the signature of fitting that episode. The bootstrap controls for trade *ordering* within the
selected set — it does **not** control for the *selection*, because the selection was made on this same
10-day history. **This is the single largest open risk in this document.**

---

## 7. Live: the independent slice that isn't

**86 closed trades · 2026-09-19 → 2026-09-22 · LONG 86 / SHORT 0 · net 17.52R · maxDD 7.11R · netR/DD 2.46**
Concurrency median 4.0 · peak 7 (the configured `maxOpenPositions: 7`).

- **The cap never binds.** Cap 8, 10, 12, 15 and 20 all return the anchor unchanged. Candidate 1's cap arm
  is already shipped on live.
- **The pause is noise.** It blocks 14 of 86 trades (16.3%), *keeps* 114.7% of net R (the blocked trades were
  net losers) and moves drawdown **−3.4%** — i.e. slightly the wrong way. Bootstrap: P(cut ≥ 30%) = **41.3%**.
  No arm reaches the DD bar.
- **Candidate 2 is untestable here: 0 of 86 rows carry `longScore`/`shortScore`.** The two-sided margin
  cannot be reconstructed from the trade log, and the 6-month kline proxy has no order-flow history either.
  So there is **no out-of-sample slice for the contest veto anywhere in this repo**.

My earlier statement that "the live book is the only independent slice" was **wrong for candidate 2** —
it was true only for the book-state rules, and those are the ones live already has. That claim is retracted
here and the lab now prints the gap explicitly instead of implying a validation that cannot happen.

**Consequence worth acting on:** the score fields have to be persisted at decision time before this family
can ever be validated. Until then, the veto is permanently in-sample.

---

## 8. The frontier: what the policy asks for vs what this book can deliver

Policy bar on paper: **net R ≥ 122.28R AND maxDD ≤ 9.86R**.

**Arms meeting both conditions: NONE.** The cheapest arm that reaches the DD bar is
**contest q20 + cap 12 + pause** → net 101.79R, spending **37.6%** of net R for a **49.0%** DD cut.

Read instead as a **price**, the policy says: 25% of net R buys 30% of DD → **0.833% of net R per 1% of DD
removed**.

| arm | R spent | DD cut (realised) | rate | DD cut (resampled) | rate | priced? |
|---|---|---|---|---|---|---|
| book only · cap 8 | 53.7% | 21.7% | 2.470 | 22.5% | 2.385 | **no** |
| book only · cap 6 | 66.9% | 46.2% | 1.447 | 37.6% | 1.778 | **no** |
| **PRIMARY** cap 8 + pause | 49.6% | 49.0% | 1.011 | 49.3% | 1.006 | **no** |
| contest q20 + cap 10 + pause | 43.8% | 49.0% | 0.893 | 47.4% | 0.925 | no |
| **contest q20 + cap 12 + pause** | 37.6% | 49.0% | **0.766** | 42.9% | **0.877** | **borderline** |
| contest q20 + cap 15 + pause | 37.8% | 49.0% | 0.771 | 42.0% | 0.900 | borderline |
| contest q20 + cap 15 (no pause) | 17.0% | 21.7% | **0.783** | 24.5% | **0.693** | **YES** |
| contest q20 + cap 20 + pause | 37.6% | 49.0% | 0.767 | 40.7% | 0.924 | borderline |

So: **as written, the policy rejects the whole family. As priced, the best family is borderline** — 0.77 on
the realised curve clears 0.83, but 0.88 on the resampled median does not. The only arm that clears both
readings, `contest q20 + cap 15` without the pause, cuts DD by just **21.7%**, short of the 30% the policy
explicitly names — it is the cheapest DD per unit of R, but it does not buy enough DD to matter.

**This is the operator's call, not mine.** The honest framing: the policy's two thresholds are conjunctive
absolutes, and on this book they are not simultaneously satisfiable. Either the 25% budget moves, or the 30%
DD target does, or the family waits for a longer history.

---

## 9. Limits — what would change this answer

1. **Ten days, one drawdown episode, ~90% LONG, one regime.** Every DD number above is computed on a book
   that has seen exactly one risk-off cluster. The bootstrap table is the only reading that is not
   one-sample, and it controls ordering only (§6c).
2. **Candidate 2 is in-sample by construction and has no OOS slice anywhere** (§7). Its quintile split is a
   fit. Its live test requires persisting the two scores.
3. **Five-plus entry filters have already failed on adjacent instruments** — chop gate (6m), stretch floor
   (6m A/B), RSI pullback (6m grid), displacement core, EMA-shape features. A pass here is a licence to
   forward-test, never a licence to arm.
4. **The replay is not the engine.** Rank-order admission, idle capital and unrecorded signals are all
   unpriced (§3). The real confirmation instrument remains the 17-day L1 archive replayed through
   `computeLayer2Signal`.
5. **The floor/ceiling asymmetry is unresolved.** The stretch floor was removed on 2026-09-23 for failing
   its own A/B; the same harness style has now been applied here, which is at least consistent.

---

## 10. Recommendation

1. **Do not arm the family as specified.** It fails the operator's own policy on the written reading and is
   inside the random-dilution band on the DD axis. Nothing was armed; no config row was written.
2. **Drop the cap from the design.** On paper it is worse than random deletion at cutting DD (21.7% vs
   27.9%) and costs 41% of risk-adjusted return. On live it is already shipped at 7 and already binding.
   A cap above ~12 does nothing at all once the pause is on.
3. **The one thing worth forward-testing is the cluster pause + contest veto (cap ≥12)** — the only
   combination that beats the volume-matched control and improves netR/DD (+22.5%). It should be tested
   forward, at the price boundary (0.77–0.88 vs policy 0.83), not armed on this evidence.
4. **Before that test means anything: persist `longScore`/`shortScore` on live trades.** 0 of 86 rows carry
   them today, which is why the ambiguity feature can never leave the population it was found on. This is a
   small, additive recording change with no effect on trading behaviour, and it is the binding constraint on
   validating candidate 2 at all.
5. **Re-run this lab on the 6-month kline proxy before believing the pause on paper**, accepting that the
   proxy's entry core is not layer2's scored entry — which is the same gap that has now blocked every entry
   idea in this repo.
