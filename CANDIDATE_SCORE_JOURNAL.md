# Candidate Score Journal — evaluating the proposed microstructure scorer

**Run:** 2026-09-23 · `bun run lab:candidatescore` · results in `data/lab/candidate-score-lab.json`
**Code:** `src/lib/candidate-score.ts` (faithful port, 18 tests) · `src/lib/run-candidate-score-lab.ts`

## What was evaluated

An externally proposed two-sided scorer: EMA 8/21 stack (base 50/50, trend tilt
+16/−10), book imbalance ±22, 5s taker flow ±22, funding ±6, shared penalties
(spread +4/−14, ATR spike −28, no-volume −20), an exhaustion overlay
(extension-in-ATR / consecutive-run / RSI(7) / wick terms), gate = own score
≥ `minScore` AND ≥ opposite + `edge`.

**Sample** (the only full sample that exists for its snapshot inputs — the
proposal reads order-book/deal/funding fields that live nowhere in historical
klines, but marketData's L1 archive records exactly those at the bar close):

| | |
|---|---|
| eligible (pair, 15m bar) cells | **29,142** · 32 pairs · 13.2 days (2026-09-05 → 09-18) |
| L1 ticks | 4,736 (17.0 days) · 10,726 cells skipped on stale/invalid reads |
| outcome model | shipped rlock exit held constant in **every** cell (stop 1.5%, lock 1.5/0.25/6, gross R) — so only the ENTRY SCORING varies |
| sweep | 4 structures (exhaustion × microstructure) × minScore {56,60,64,68,72} × edge {0,4,6,8,12} = **k = 100 cells** · noise threshold √(2 ln k) = **3.03** |
| promotion bar | (a) netR > p90 of 500 volume-matched random trend-anchor books at matched n, (b) same-sign R/trade IS/OOS, (c) day-paired \|t\| > 2.0 on the winner's own-margin Q5−Q1 |

## The audit (read the code before running it — all pins in `candidate-score.test.ts`)

1. **Blockers never block.** The side rule never consults `blockers`; a bar
   labelled "ATR spike / wide spread / no 24h volume" still trades if it
   clears minScore+edge. Pinned.
2. **Missing order book is rewarded.** No depth ⇒ `spreadPct` falls back to 0
   ⇒ `0 < 0.04` ⇒ the *tight-spread* +4/+4 bonus fires — absent data scores
   exactly like a perfect book, 4 points better than a normal one. Pinned.
3. **Shared penalties cancel in the margin only above the floor.** −14/−28/−20
   hit both sides identically, but the 0-clamp lifts the losing side to the
   floor first: margin 26 → 4 on a fully-penalised bar. So the penalties are
   not pure level shifts — they erode decisiveness. Pinned as a defect.
4. **Weight 22 sits on a mostly-missing field.** `flowBias == 0` in **61.9%**
   of eligible cells — 0 doubles as the L1 fetcher's missing-window fallback.
   The flow term (a) cannot discriminate on those bars and (b) fires at full
   ±44 margin authority on the other 38%, unverified.
5. **The `useExhaustion` toggle swaps two different scorers.** The EMA-gap
   bonus runs only when exhaustion is OFF (inverted branch), so the flag is
   not an overlay — it changes the trend term's semantics. Pinned.
6. **The `edge` knob is nearly dead.** At fixed minScore, R/trade moves ≤
   0.008 across edge 0→12 — the trend tilt already puts ~26 between the
   sides. Same failure mode as the shipped `minGap` dead knob.
7. **No trend gate** (soft tilt only, vs the shipped hard
   long/shortTrendGate). At permissive thresholds the book goes **~50/50
   LONG/SHORT** (winner: 4451/4483) instead of riding the trend.
8. **`stopTakePrices` not adopted, on purpose:** worst-case R:R is 0.175:1
   (stop 1.6% / take 0.28%), unbounded below — and the shipped exit is
   validated against live exchange fills to ~3 bps. The sweep varies entries
   only.

## Results

**Benchmarks, same window, same exit model:**

| book | n | netR | R/trade | WR | PF | maxDD |
|---|---|---|---|---|---|---|
| **SHIPPED `computeLayer2Signal`** | 5,054 | 1,179 | **0.233** | 45.6% | 1.43 | 324 |
| **random trend-anchor (control, p50)** | 8,934 | 1,786 | **0.200** | — | — | 537 |
| proposal — best cell of 100 (exh+micro, 72/-) | 5,346 | 1,048 | **0.196** | 44.1% | 1.35 | 244 |
| proposal — all-on default (64/6) | 7,744 | 992 | 0.128 | 42.0% | 1.22 | 157 |
| proposal — as literally written (64/6 bare) | 2,474 | 240 | 0.097 | 39.9% | 1.16 | 171 |
| proposal — net/DD "winner" (56/0) | 8,934 | 1,042 | 0.117 | 41.6% | 1.20 | 100 |

**Structure ranking (best R/trade per structure)** — the answer to "does any
part of this scoring earn a place":

| structure | best R/trade | vs bare |
|---|---|---|
| exhaustion + micro | 0.196 | +0.075 |
| exhaustion only | 0.185 | **+0.064 (the proposal's one real idea)** |
| micro only | 0.174 | +0.053 |
| bare (EMA + funding + spread) | 0.121 | — |

**There is no interior sweet spot.** The two metrics pull to opposite
boundaries:

- R/trade rises **monotonically** with minScore (0.117 → 0.196 from 56 → 72,
  still climbing at the sweep's top edge),
- net/DD falls **monotonically** with minScore (10.4 → 4.3, still climbing as
  you loosen toward 56),

so minScore is a volume/dilution dial, not a selectivity optimum, and edge
barely registers. No cell is a local optimum in both directions.

**Promotion bar on the net/DD winner (exh+micro, 56/0):**

- (a) **FAIL** — netR 1,042 loses to **100% of 500** control draws at matched
  n (control R/trade 0.200 p50 / 0.214 p90 vs winner 0.117).
  (Its net/DD of 10.39 vs the control's 3.32 is an artifact: a ~50/50
  two-sided book nets opposing sides against each other and cancels its own
  equity swings — net/DD is not comparable across side mixes. Decided on
  netR instead, for that reason.)
- (b) pass — IS 0.095 / OOS 0.163, same sign (but both under the control
  median).
- (c) **FAIL** — day-paired t = **0.85** (14 days) on the score's own margin
  Q5−Q1: among the proposal's own entries, its decisive scores do not rank
  outcomes. Threshold for k=100 is 3.03.

**VERDICT: NULL.** Nothing to adopt.

## The honest bottom line

- The best tuning of the proposal reaches **0.196 R/trade — below random
  thinning of the same bars (0.200) and 16% below the shipped score (0.233)**
  on this tape. Per trade, the stack's current scorer beats it, and so does
  luck with the trend anchor.
- The proposal's gates don't select; they redistribute. Its own margin does
  not rank its entries (t = 0.85).
- The one idea with signal-shaped juice is the **exhaustion overlay**
  (+0.064 R/trade over bare) — but the shipped v4 already carries equivalents
  (EMA-stretch block, RSI(7) long guard, RSI-pullback machinery), which is
  where that concept lives in the stack today.
- If it were ever to be revisited, the precondition is fixing the data, not
  the weights: `flowValid` is not in the L1 export, so a field with weight 22
  is unmeasurable whenever the 5s window was empty (61.9% zero-share here).

## What did NOT change

No gate, threshold, weight, side, session, EMA or entry/exit rule of either
book; no config row written; nothing armed. Both books ran the config they
ran before. The only additions are lab code, 18 tests, this journal, and a
`lab:candidatescore` script.

**Checks:** Convex ready · `tsc -b --noEmit` clean · **619 tests / 41 files**.
