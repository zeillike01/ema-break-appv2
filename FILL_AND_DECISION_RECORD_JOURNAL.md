# THE FILL LAB + THE DECISION RECORD — is execution losing the edge, and why can't we measure rejects?

Asked 2026-09-23, after the entry-family family failed (see `ENTRY_FAMILY_JOURNAL.md`): the operator picked
two items off the outside-the-box list — **#3** (measure the signal→fill gap) and **#6** (persist the
decision vector on every scan, including rejects).

They answer different questions and one of them is not a strategy result at all. Both are recorded here
because both change what is measurable next.

---

## 1. Verdict

| question | answer |
|---|---|
| How late does the book act on a signal bar? | **3.1 minutes** after the bar closes — median *and* p90, every UTC hour, every session. 0 trades a full bar late. |
| What does that delay cost? | **~nothing.** Mean chase vs the signal bar's close is **+0.005%** against a one-side fee of 0.06% — **0.09× the fee**. Median 0.010 of one 15m ATR. |
| Does chase predict R? | **No.** Spearman **+0.103**, day-paired t **+0.218** → inside date noise. Quintiles non-monotone (50.0 / 48.5 / 63.2 / 48.5 / 62.5% WR). |
| So is execution the problem? | **No.** Execution is clean. The edge is not lost in the fill, and the "we entered late" story is **dead** as an execution hypothesis. |
| Is the stored price gap usable? | **No — it is zero by construction.** `signalPrice: entryPrice` (strategyEngine.ts:1087), so `entrySlippageBps` at :1730 measures nothing. |
| Why couldn't rejects ever be measured? | **The scan destroyed the numbers.** `processPair` returned `{pair, result: string}` and the tick rebuilt the veto list with a **regex over that string**, so `logVeto` could only write zeros. |
| Was #6 fixed? | **Yes.** Numeric decision rows now land: verified live, 4 rows on the first tick. |
| Anything armed or retuned? | **No.** #6 is a record; no gate, threshold, side or session changed. |

---

## 2. #3 — the fill is not the problem

Harness: `src/lib/run-signal-fill-lab.ts`, `bun run lab:signalfill` (paper) / `:live`.

The strategy's own spec says the Higher Low alone is enough — price need not retest the EMA. So the setup is
confirmed at a 15m close and the only open question is execution. The lab measures it against the **real
signal-bar close from a fetched 15m series**, because the stored `signalPrice` is a copy of `entryPrice`.

**Paper, 344 closed trades, 2026-09-13 → 09-23, 100% matched to their signal bar:**

| measurement | result |
|---|---|
| delay after bar close | min 1.6m · **median 3.1m · p90 3.1m** · max 3.1m |
| bars late | `0:344` — **never** a full bar late |
| acted before the close | 0 (impossible on closed candles — confirms the timestamps) |
| chase vs bar close | min −1.175% · median **+0.009%** · p90 +0.389% · max +1.834% |
| mean chase | **+0.005%** · adverse on **50.9%** (a coin flip) |
| as a fraction of one 15m ATR | mean 0.006 · median 0.010 |
| **cost vs fee** | **0.09× the 0.06% one-side fee** |

**It does not predict R.** Spearman(chase, R) = **+0.103**, day-paired t = **+0.218** (6 qualifying days).
Chase-as-ATR: ρ +0.087, t +0.060. Lag: ρ −0.022, t −1.216. Quintiles are non-monotone.

**The chain is broken too:** Spearman(lag, chase) = −0.047. Acting later does not cause paying up.

**And the delay is not infrastructure.** Median lag is 3.1 minutes in *all five sessions* and in *all 24 UTC
hours* — the signature of a clean 15m bar-aligned scan, not a drifting cron.

**Conclusion: this hypothesis class is closed.** Execution, latency and scheduling are not where the edge
goes. That also reframes the existing anti-chase ceiling: it is a *setup* guard (distance from the EMA at
signal time), not a slippage guard, and the two were never the same thing.

### 2a. A look-ahead bug this lab had, and the same bug in an earlier lab

The first run reported Spearman(chase, R) = **−0.250** with day-paired t **−3.37** and a top quintile at
**70.6% WR / +1.024 avgR**. All of it was manufactured.

`resolveSignalBarTime` (strategy-utils.ts:19) returns `klines[last].**closeTime**` — so `signalTime` is when
the signal bar **closed**, not when it opened. The lab selected the bar with `openTime <= signalTime`, which
is the bar that *opens* at the close instant — one whose close lands 15 minutes **after** the fill. Comparing
a fill against a future price that has already moved in the trade's favour produces exactly that gradient.
Correcting to `openTime <= signalTime − 15m` collapsed t from −3.37 to +0.218.

**`src/lib/run-ema-shape-lab.ts` has the identical off-by-one** — `featuresAt` selects
`bars[j].openTime <= sigMs` with the same close-time argument. So the EMA-shape lab very likely read one bar
into the future, which is the lab that produced the `+0.132` stretch correlation behind the stretch-floor
work. That gate has since been removed for failing its own 6-month A/B, so no live behaviour depends on it,
but **`STRETCH_FLOOR_JOURNAL.md` §4/§8 feature tables should not be quoted until it is re-run.** Fixing and
re-running that lab is open work.

---

## 3. #6 — record the decisions you don't take

### The gap, precisely

`strategySignals` already stored the full decision vector and even had an `entered: boolean` field. But:

- `logSignal` runs **only on entry** (crons.ts:361). 344 rows over 10 days — *all of them trades we took*.
- `logVeto` (2026-09-17) records that a candidate was blocked and why, as **prose**, with every numeric
  column written as **zero** — because by then the numbers were gone.
- The scanner collapsed each pair to a string first: `processPair(): Promise<{pair: string; result: string}>`,
  and the tick recovered the veto list with `result.match(/^(\S+): (LONG|SHORT) blocked — (.+)$/)`.

So the only complete decision record in the database was the trades taken. Every candidate feature in this
repo has therefore been judged on a **reconstructed proxy**, which is why five-plus entry filters have failed
and why every conclusion lands in-sample.

### What was added

- `processPair` takes a per-pair `sink` and fills it with a `RejectionRow` at the single point where the full
  score vector is still alive — the same numbers an entry row carries (scores, EMA values, imbalance, flowBias,
  funding, spread, ATR), plus `signalBarClose` and the gate's own `veto` words.
- `logRejections` writes one row per candidate, `entered: false`, in **one batched call per tick**, wrapped in
  `.catch(() => {})` — an audit trail must never be able to block, delay or fail a tick.
- Admission filter: recorded when the pair produced a **side**, when a **blocker fired**, or when it came within
  `NEAR_MISS_BAND = 3` of qualifying. The blocker clause matters: shared penalties (wide spread −14, ATR spike
  −28) depress *both* scores, so a score-band test alone would silently drop exactly the candidates the veto
  journal lists.
- `MAX_REJECTION_ROWS_PER_TICK = 60`, and two new optional schema fields (`signalBarClose`, `veto`).
- Retention split: entry rows keep the existing 60-day cap; rejection rows get `pruneStrategyRejections` at
  **21 days** and delete **only rows tagged with `veto`**, so the pass can never eat an entry. ~2,800
  reject/day vs ~34 entries/day ⇒ ~59k rows, versus ~170k at the entry retention.

### Verified live, first tick

| pair | side | scores | recorded veto |
|---|---|---|---|
| TIA | LONG | L 24.0 · S −4.0 | HTF advisor veto (2/2 signals: …) |
| SOL | SHORT | L 9.8 · S **10.2** | score margin |
| PUMP | LONG | L 14.5 · S 5.5 | trend-gate veto |

**This immediately contradicts a documented claim.** SOL's short score is **10.2, above `minScore` 8**, and
the side failed on the **margin (0.4 < `minGap` 2)**. The `minGap` doc comment in `layer2-signal.ts` states
it is a **DEAD KNOB** — "the comparison has never once decided a trade", because the hard trend gate forces a
26-point lead before any book/flow term is added. Here the lead was 0.4. The claim holds only when the EMA
term is the sole contributor; with offsetting flow/book terms it does not. The veto label now distinguishes
`blocker` / `below minScore` / `score margin` rather than defaulting to `below minScore`.

This is the point of #6 in one row: the first tick produced a fact that 10 days of entry-only logging could
not.

---

## 4. Limits

1. **The fill result is a negative, and negatives on ten days are cheap to over-believe.** It is nevertheless
   a structural one: the delay is uniform to the minute across all 24 hours, so there is no session, cadence
   or latency effect left to find. Coverage was 100% and nothing was dropped.
2. **The decision record is entry-path only.** It does not cover the pairs rejected *before* scoring (cooldown,
   open-position lock, blocklist, bad candles) — those return before the capture point, and they are not
   candidate evaluations.
3. **Reject rows are a *new* dataset.** Nothing can be mined from them until a few weeks accumulate, and the
   `NEAR_MISS_BAND` + 60/tick cap + 21-day retention are judgement calls that bound what will be available.
4. **The enrich features (churn, OI, pair-vs-BTC, distance-to-S/R, HTF volumes) are still NOT recorded for
   rejects** — they are computed only for the pair that is about to enter, because computing them per scanned
   pair would multiply MEXC calls ~29×. Phase 2 would hoist that enrichment; it is deliberately not done here.
5. **The EMA-shape look-ahead is unquantified.** The magnitude is unknown until that lab is corrected and
   re-run; the only evidence of scale is that the same bug moved t from −3.37 to +0.22 in the fill lab.

---

## 5. What this changes

- **Execution is off the table** as an explanation for the missing edge. Stop looking there.
- **Rejects are now measurable.** Any future counter-scoring or counter-measure idea can be screened on the
  setups gates refused, instead of only on the trades taken — which is the difference between an in-sample fit
  and a testable hypothesis.
- **The verification discipline earned its keep twice in one turn**: the look-ahead bug (caught by an
  implausible constant), and the `minGap` dead-knob contradiction (caught by reading the first real row).
- **Open work, in order:** (a) fix and re-run `run-ema-shape-lab.ts`, (b) let rejects accumulate, then (c)
  screen the Tier-2 counter measures (churn, OI crowding, cross-asset, graded 4H, staleness) on the reject
  population *plus* the taken population — the first time that comparison will be possible.
