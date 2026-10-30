# DOWN-BLOCK LONG COHORT — which refused LONGs were worth taking? (2026-10-26)

Read-only study. No config, gate, threshold or cron was changed to produce this.

## The question

The BTC 4h down-block (`btcRegimeDownBlock`) refuses BOTH sides while the 4h EMA75
slope sits below −0.50%. On the long side it has been suspected of costing money:
earlier reads of the forward record showed the refused LONGs averaging **+0.51R**
and then **+0.26R**. If those longs are genuinely profitable, the block is
forfeiting them and the fix would be a narrower rule that admits only the good
ones. This study asks which of them were good.

## Cohort (stated, with its limits)

| item | value |
|---|---|
| source | `strategySignals`, LONG rows whose veto string carries `DOWN-BLOCK` |
| raw rows | 1,138 over 2026-10-25 01:18Z → 2026-10-26 13:48Z |
| dedupe | first print per (pair, 4h bucket) — the shadow record's own key |
| deduped setups | 279 |
| complete forward windows | **239** (40 dropped: their 4h window has not printed yet) |
| pairs | 40 |
| 4h buckets | **9** (2026-10-25 00:00Z → 2026-10-26 08:00Z) |

Pricing is the pre-registered bracket from `src/lib/down-block-forward.ts`:
entry at the signal bar's close, 1.5% adverse stop, 1R target (symmetric ±1.5%),
first touch inside 16 closed 15m bars, stop wins ties, otherwise the 4h mark.
That is the same convention as the number on the Down Block card.

**Pricing validated against the deployed resolver.** Restricted to the record's
own window (decisions ≥ 2026-10-25 11:33Z) this reprice gives **+0.012R** over 173
setups against the card's **+0.030R** over 167. The two agree to 0.02R, so the
figures below are not a pricing artifact.

**Cohort limits, inherited from the recorder and not neutral** (documented in
`src/convex/downBlockShadow.ts`): a rejection row exists only for a candidate in
the near-miss band and under the 60-rows/tick cap; the down-block sits AFTER the
advisor, 1h-advisor and HTF gates, so a setup those refused never appears here.
This is "candidates that reached the block", not "every long the block refused".

## Result: the premise does not survive the full window

| window | n | buckets | pooled mean | cluster mean | se | WR |
|---|---|---|---|---|---|---|
| **whole window** | 239 | 9 | **−0.152R** | −0.181R | 0.196 | 44% |
| block's first 11.5h (pre-record) | 66 | 3 | **−0.580R** | −0.321R | 0.342 | 12% |
| after 11:33Z (the record's window) | 173 | 6 | **+0.012R** | −0.112R | 0.256 | 57% |
| drop first 2 buckets | 176 | 7 | +0.017R | −0.048R | 0.226 | 57% |

**The sign of the answer is the block's opening hours.** The forward record only
starts collecting at 11:33Z on 25 Oct, and those first ~11 hours were the two
worst buckets in the window (−0.476R at 00:00Z, −0.819R at 04:00Z, 12% win rate).
Every positive reading of this cohort — +0.51R, +0.26R, the card's +0.030R — is a
reading of the phase AFTER that opening. Include the opening and refusing these
longs saved money.

Distribution, because the mean hides it:

```
WR 44.4% (106W / 133L)   net −36.2R   sd 0.767
exits   47 target · 113 time · 79 stop
MFE med 0.59%   MAE med 1.08%
R quantiles  p10 −1.00 · p25 −1.00 · p50 −0.13 · p75 +0.46 · p90 +1.00
tail     79 at −1R · 17 in (−1,−0.5) · 49 small wins
best 10% of setups +24R · worst 10% −23R
```

Per 4h bucket — one row per market event, `n` counts correlated pairs:

| bucket (UTC) | n | WR | mean R |
|---|---|---|---|
| 10-25 00:00 | 36 | 14% | −0.476 |
| 10-25 04:00 | 27 | 4% | −0.819 |
| 10-25 08:00 | 3 | 67% | +0.333 |
| 10-25 12:00 | 32 | 91% | +0.541 |
| 10-25 16:00 | 38 | 82% | +0.431 |
| 10-25 20:00 | 27 | 7% | −0.788 |
| 10-26 00:00 | 16 | 6% | −0.875 |
| 10-26 04:00 | 25 | 44% | −0.291 |
| 10-26 08:00 | 35 | 69% | +0.312 |

cluster mean −0.181R · sd across buckets 0.587R · se 0.196R · 4 of 9 buckets positive

## Fields: the pooled tables are mostly measuring the tape

Every numeric field was bucketed into quintiles and every categorical split was
reported. Most of it is a **confound, not a discriminator**: bucket means swing
from −0.88R to +0.54R, so any field that loads unevenly across buckets inherits
that swing. The clearest example is the one that looked best pooled:

| split | pooled pass | pooled fail | verdict |
|---|---|---|---|
| `ubiAtDecision` ≥ 0.45 | +0.106R (n=157) | −0.625R (n=114) | 71% vs 9% WR — **tape, not setup** |
| tag `lsi-lockstep-long` | +0.023R (n=175) | −0.629R (n=64) | tag present in good buckets only |
| tag `adv4h-veto-long` | +0.061R (n=60) | −0.223R (n=179) | 2 buckets carry all of it |

UBI is nearly constant inside a bucket (it is a 4h universe reading), so it cannot
be tested on this cohort at all: only 1 bucket contained both a high and a low
group. It belongs in a regime discussion, not a setup filter.

## The decisive test: within-bucket (paired) lifts

For each filter, pass-vs-fail was compared **inside each 4h bucket** and then
averaged, so anything constant across a bucket cancels. `k` = buckets holding at
least 3 rows on each side; `t` = mean lift / (sd / √k).

| filter | k | within lift | se | t | buckets + |
|---|---|---|---|---|---|
| lockstep (LSI) ≥ 0.72 | 4 | **−0.332R** | 0.128 | **−2.60** | 0/4 |
| lockstep3h ≥ 0.65 | 2 | −0.291R | 0.035 | −8.41 | 0/2 |
| shadow RSI7 ≤ 57 | 4 | **−0.272R** | 0.091 | **−2.99** | 0/4 |
| d1 upper wick ≥ 22% | 5 | +0.263R | 0.201 | 1.31 | 3/5 |
| 4h range ≥ 3% | 5 | +0.226R | 0.168 | 1.34 | 3/5 |
| ATR% ≥ 0.11 (median) | 7 | +0.215R | 0.148 | 1.46 | 5/7 |
| EMA7−EMA30 ≥ +0.2% | 7 | +0.131R | 0.125 | 1.05 | 4/7 |
| shadow RSI7 ≥ 70 | 5 | +0.081R | 0.105 | 0.78 | 3/5 |
| spread ≤ median | 8 | +0.068R | 0.127 | 0.54 | 3/8 |
| book imbalance > 0.17 | 7 | +0.059R | 0.104 | 0.57 | 3/7 |
| longScore ≥ 30 | 8 | +0.040R | 0.085 | 0.47 | 4/8 |
| longScore ≥ 40 | 7 | +0.017R | 0.097 | 0.18 | 3/7 |
| d1StochK ≥ 20 | 7 | +0.148R | 0.128 | 1.16 | 4/7 |
| flowBias > 0.2 | 8 | −0.052R | 0.102 | −0.51 | 3/8 |
| imbalance < −0.09 | 7 | −0.055R | 0.062 | −0.88 | 2/7 |
| 4h volume ≥ median | 7 | −0.139R | 0.077 | −1.81 | 2/7 |
| EMA7−EMA30 < +0.15% | 7 | −0.164R | 0.092 | −1.78 | 1/7 |
| 4h range < 2% | 8 | −0.126R | 0.104 | −1.22 | 3/8 |

**Sign reversal worth naming.** Pooled, a high LSI looks like a *good* filter for
longs (+0.078R vs −0.454R). Within buckets it is **−0.332R**: high lockstep longs
did worse than their own bucket's average. The pooled figure is Simpson's
paradox — high LSI happened to cluster in the two good buckets. Any filter picked
from the pooled table here would have been backwards.

Stability, recomputed on each half of the window (5 buckets / 4 buckets):

| filter | 1st half | 2nd half | same sign |
|---|---|---|---|
| lockstep ≥ 0.72 | −0.656R | −0.224R | yes |
| RSI7 ≤ 57 | −0.266R | −0.278R | yes |
| ATR% ≥ median | +0.138R | +0.319R | yes |
| 4h range ≥ 3% | +0.482R | +0.055R | yes |
| longScore ≥ 30 | +0.181R | −0.100R | NO |
| flowBias > 0.2 | +0.109R | −0.213R | NO |
| imbalance > 0.17 | +0.148R | −0.059R | NO |
| d1R5 > −6% | −0.086R | +0.347R | NO |

## Answer to "which longs are good"

Nothing here is strong enough to gate on. Two conditions are stable and point the
same way in both halves, but they are **negative** — they mark the longs that are
*worse*:

1. **LSI ≥ 0.72** — high basket correlation: the long is one bet in forty
   costumes and the down tape drags it. −0.332R within bucket, 0/4 buckets.
2. **shadow RSI7 ≤ 57** — already-cold longs keep falling in a down tape.
   −0.272R within bucket, 0/4 buckets.

If either is ever promoted it makes the long gate **stricter**, not more
permissive. Neither clears the significance bar this study needs (≈0.39R at 2se),
and neither is a reason to admit longs.

The positive candidates (ATR ≥ 0.11%, 4h range ≥ 3%, d1 upper wick ≥ 22%) hold
sign in both halves but sit around t ≈ 1.3, which on 5-7 buckets is indistinguishable
from noise. `longScore` — the obvious "quality" measure — is flat (t 0.47) and
flips sign, so score does not separate good refused longs from bad ones here.

## What is still needed

Bucket sd is 0.587R, so at 9 buckets the standard error on the cohort mean is
0.196R. At 2se:

| effect to detect | buckets needed | continuous down tape |
|---|---|---|
| 0.1R | ~138 | ~23 days |
| **0.2R** | **~35** | **~6 days** |
| 0.3R | ~16 | ~2.6 days |

The recorder already collects exactly what is needed; nothing has to be built.
Re-read at ~35 buckets, applying the same within-bucket test (the pooled one is
not usable at this sample size).

## Practical note: the question is currently moot

`btcRegimeLongSlopeMin` (+1.00%) fires immediately after the down-block and
refuses every one of these longs anyway — the 4h slope was between −0.87% and
−0.69% throughout the window. Flipping the down-block off changes nothing in
either book today, so there is no cost to waiting for the sample.

## Reproduce

```
bun tmp/cohort-study.ts     # cohort, outcome, pooled field tables, hold-out
bun tmp/within-bucket.ts    # paired within-bucket lifts + stability
bun tmp/report-numbers.ts   # window splits, power, tails
```
