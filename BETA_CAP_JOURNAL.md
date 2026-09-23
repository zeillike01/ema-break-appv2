# Beta Cap Journal — bounding NET BTC-BETA instead of position count

**Date:** 2026-09-23
**Lab:** `src/lib/run-beta-cap-lab.ts`
**Run:** `bun run lab:betacap` · `bun run lab:betacap:live`
**Verdict: NULL. The cap never beats a volume-matched random block on either book, so `maxNetBtcBeta` stays at its default `0` (off).**
**Shipped:** the estimator, the gate in both engines, the config surface, and the lab. All inert.

---

## 1. The hypothesis this was built on

The book's only real damage event was a **concurrency** event. From the live ledger:
16 correlated alts stopped out together 2026-09-21 15:17–18:12Z while **18 new entries
opened during the window**, 5 of them at 15:18Z.

The response was a **position-count cap** — and on the paper book that cap cut max drawdown
**21.7% against a volume-matched random block's 27.9% median**, i.e. it removed *less* risk
than deleting the same number of trades at random. I read that as the signature of bounding
the wrong variable:

> A count cap cannot tell 8 alts that each move **0.6** BTC-betas apart from 8 that each
> move **1.8**. The damage was not "too many positions", it was **Σ beta to one factor**.

So the change was: bound the **signed** sum of per-position BTC-beta. Longs add, shorts
subtract, so a hedge is not charged the way a count cap charges it. Two properties were
claimed for it, and **both were wrong**, which is most of what this journal is about:

| claim made before the run | what the data said |
|---|---|
| "attacks the real killer" | it attacks the *count* of trades, one-for-one (§4) |
| "deletes nothing" | it deletes ~30–70% of the book and is **no better than random** (§4) |

## 2. Design

Wired 2026-09-23 into both engines, **default off** (`maxNetBtcBeta: 0` resolves to the
disabled path, so the shipped behaviour is byte-identical to before):

- `src/lib/btc-beta.ts` — pure: `estimateBtcBeta` (OLS of 15m returns on BTC's, aligned on
  `openTime`, 96-bar lookback, clamped `[0.2, 3.0]`, **fallback 1.0** so an unfittable
  window fails *safe* rather than counting as zero), `netBtcBeta`, `betaCapBlocks`.
- `strategyEngine.ts` (paper) and `liveBroker.ts` (live) — one gate per candidate, before
  sizing/before the order, with the per-tick BTC fetch shared and skipped entirely when the
  cap is off. The check and the increment are synchronous, so sibling pairs in the same
  parallel batch cannot both pass.
- A candidate that **reduces** |net| is never blocked, even from above the cap — refusing a
  de-risking trade would forbid hedging the very cluster the cap exists to bound.

The lab replays the recorded signal stream in entry-time order: a blocked entry contributes
no state, so its beta never reaches a later decision. Every arm is reported against a
volume-matched random block (400 deterministic draws keeping the same n); the verdict
requires the arm's DD cut to exceed the control's **p90**, and the operator's DD policy
(retain ≥75% of net R **and** cut ≥30% of maxDD) is applied on top.

## 3. The books

| | paper | live |
|---|---|---|
| n | 349 | 86 |
| period | 09-13 → 09-23 | 09-19 → 09-22 |
| beta (median / p90) | 1.56 / 2.67 | 1.55 / 3.00 |
| anchor net / maxDD / netR-DD | +160.68R / 14.09R / **11.41** | +17.52R / 7.11R / **2.46** |
| peak \|net beta\| | **48.39** at 09-21T00:18Z | **14.39** at 09-20T20:03Z |
| peak position count | 25 | 7 |

The exposure was real and large: **48 units of one-sided factor risk** at the peak on paper
against a count of 25. The cap's premise survived contact with the data.

## 4. Result — it is a count cap in different units

Paper, at every cap tested (3 … 29):

| cap | kept% | R kept% | **ctrl R kept%** | DD cut | **ctrl p90** | netR/DD | Δ | verdict |
|---|---|---|---|---|---|---|---|---|
| 3 | 22.9% | 18.7% | 23.5% | 56.6% | **71.0%** | 4.90 | −6.51 | = control |
| 4 | 29.2% | 19.1% | 29.5% | 42.1% | 63.8% | 3.76 | −7.65 | = control |
| 6 | 41.0% | 25.6% | 41.5% | 41.8% | 56.0% | 5.01 | −6.40 | = control |
| 8 | 50.7% | 30.3% | 51.4% | 27.3% | 49.3% | 4.76 | −6.65 | = control |
| 12 | 67.9% | 60.2% | 67.7% | 5.3% | 34.8% | 7.25 | −4.16 | = control |
| 22 | 86.8% | 86.5% | 86.4% | 5.3% | 19.8% | 10.42 | −0.98 | = control |

Live replicates it exactly in shape: best realised DD cut **29.4%** against a control p90 of
**42.8%**, netR/DD worse at every cap.

Three things fall out of that table:

1. **It never beats the control.** Not at one cap, on either book. The DD cut it achieves is
   the DD cut that deleting the same *number* of trades achieves — so the beta weighting buys
   nothing a coin flip would not.
2. **`R kept%` ≈ `ctrl R kept%` at nearly every cap.** The rule is not deleting winners
   preferentially; it is deleting, full stop. (At 3 of 11 caps, cap 8 among them, it *is*
   mildly anti-selective — 30.3% of R kept against a random 51.4% — consistent with §5, but
   not a reliable effect.)
3. **netR/DD strictly worsens at every cap.** If a rule cuts net R and maxDD in the same
   proportion it bought nothing, and that is what happens here: 11.41 → 4.90 at cap 3,
   11.41 → 10.90 even at cap 29.

### Why: on a one-sided book, |net| ≈ 1.56 × count

Median beta is **1.56** and the paper book is **313 LONG / 31 SHORT**. So
`|net beta| ≈ 1.56 × position count` — the beta cap is *close to a monotone transform of the
count cap*, and the count cap had already failed the same control. The mechanism the cap was
actually built for — longs adding, shorts subtracting, a hedge not being charged — **cannot
fire on a book that is 91% one-sided.** Structurally: on live, not one SHORT was blocked at
any cap.

### It is not a timing problem

The obvious objection is "the cap bites too late, the damage is already open". Measured
(§5 of the lab): **89.6% of the episode's damage on paper and 90.8% on live came from
positions opened *inside* the drawdown window** — exactly the ones a cap can refuse. At cap 3
the rule removes **87% of the window's realized R** (55.99R → 7.15R) and still only cuts maxDD
56.6%, no better than random. So the failure is not reach, it is **agency**: an entry cap can
only delete, and the damage is spread thinly enough across the book that deleting at random
does just as well.

## 5. The one real signal, and it argues the opposite way

Does crowding predict R *within* the book? Spearman ρ(|net beta| at entry, realized R):

| book | ρ | Q1 lightest | Q4 most crowded |
|---|---|---|---|
| paper (n=349) | **+0.123** | avgR +0.085 | avgR +0.545 (net +47.97R) |
| live (n=86) | **+0.124** | avgR −0.227 | avgR +0.895 · WR 63.6% (net +19.69R) |

**Crowding is a mildly *positive* predictor of R, replicated across two disjoint books.**
That is what a trend-following book should look like: exposure is a proxy for a broad, one-sided
trend, and a broad one-sided trend is where this book's edge is largest. The 14R episode and the
161R of profit are produced by *the same condition*.

This is the second independent measurement in this project to land on that conclusion — the
first was the exit study (53.5% of losers were ≥ +0.5R in profit before dying, and every
protective exit rule lost money, because the give-back and the runners are one population).
**The book's variance and its edge are not separable.**

## 6. What ships, and what does not

- **Not armed.** `maxNetBtcBeta` remains `0`. Neither book changed behaviour, no config row was
  written, and the gate is dead code until someone sets a threshold.
- **Kept**, because the negative is worth having: the estimator and gate are correct, tested
  (31 unit tests in `btc-beta.test.ts` / `trade-analytics.test.ts`), and the lab is the
  falsifier for anyone who proposes a beta cap again. `btc-beta.ts`'s header now carries this
  result so it cannot be re-armed on the old reasoning.
- **The honest correction:** I recommended this as the top change on the grounds that it
  "attacks the real killer and deletes nothing". It deletes about as much as it saves, its DD
  cut is indistinguishable from a random block's, and its distinctive mechanism (signed net,
  hedge-aware) is inert on a 91%-long book. The earlier count-cap measurement was real; my
  inference from it — *"so the variable is wrong"* — was not. On this evidence the variable is
  not wrong, **a cap is simply deletion**, and deletion has now failed every control it has
  been put against.

## 7. What would change the answer

- **A two-sided book.** The hedge asymmetry is the only thing here a count cap cannot express.
  With 313 LONG / 31 SHORT it was never tested. If the book ever runs balanced, re-run this lab
  — it is one command.
- **A partial de-risking rule instead of a hard gate.** Every arm here is binary (admit/refuse).
  Sizing down in the top exposure quintile (rather than refusing) is the version that could use
  §5's gradient *with* its sign instead of against it — and it is the same "allocation, not
  filtering" family that has been the only one to survive a control in this project.
- **Not priced here:** capital idling when the cap blocks a signal, and the count-capped stream
  the live book produced (thin against a tighter rule).

## 8. Bounds on the result

Beta is an **estimate**: clamped to `[0.2, 3.0]`, fitted on 96 closed 15m bars, and charged a
conservative 1.0 when it cannot be fitted. maxDD on a 10-day book is **one episode** — which is
why the lab prints a circular block bootstrap beside the realised curve and the policy is read
against the control's p90, not the realised cut. Selection is isolated from compounding and
sizing (each taken trade keeps its recorded R), so the R figures are selection effects, not P&L.
