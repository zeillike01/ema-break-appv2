# Exit Sweep Journal — how to take profit, with the entry sequence held fixed

**Run:** 2026-09-25 · `bun run lab:exit` · raw output `data/lab/exit-sweep-lab.json`
**Code:** `src/lib/run-exit-sweep-lab.ts` · entries via `guardedEntries` (now shared in
`src/lib/lab-replay.ts`, moved out of the arm-score lab so every lab reasons about one sequence)

## The question, and the claim it was written to check

The live book's ledger is flat (+2.90R, −$0.38 after fees) and its biggest documented defect is
**not** where it enters: 10 stopped rows had already reached +1R before giving it back (−10.27R),
while 59 of 69 stops never reached +1R at all. Over those 111 rows, the audit's counterfactual
says moving the R-lock's **arming rung** from 1.5R down to 0.75R turns +2.90R into **+34.38R** —
and `LIVE_BOOK_TRADE_JOURNAL.md` recorded the conclusion "moving the arming rung down is worth
more than every other lever on this book combined."

That claim was an in-sample lower bound on **111 LONG-only trades from one five-day window**, and
0.75R sits *outside* the startR 1.0–2.0 plateau the shipped lock was validated on. So this lab
asks it properly.

## What is under test

Exactly the three numbers the exit is — `trailLockStartR` (arming rung), `trailLockStepR`
(ratchet), `trailLockMaxR` (full exit = the TP level: `liveBrokerRuntime.ts:1575` places the
exchange TP at `lockMaxR` whenever the lock is on) — plus two reference shapes. No new mechanism
is invented.

Held fixed: the **shipped entry sequence** (guards ON + the book's freshness rule), all gates as
shipped, gross R, 48 h forward bound. **8,525 entries (4,696 LONG / 3,829 SHORT) over 19 days**,
32 pairs. Identical trade count in every variant, so the comparison is per-trade rather than
per-filter.

Two guards on the lab itself:
- the baseline variant must **reproduce the harness's own shipped exits** (r *and* reason, every
  entry) or the run throws — **8,525/8,525 reproduced**, so the lab-local simulator has not
  drifted from `simulateExit`;
- every variant is paired against the baseline **by day** (identical counts per day), reported
  per half of the window, with the look-elsewhere bar `sqrt(2 ln k)` = **2.23** for k=12.

## The sweep

| variant | n | netR | R/t | WR% | PF | maxDD | net/DD | stops% | t vs shipped |
|---|---|---|---|---|---|---|---|---|---|
| **shipped 1.5 / 0.25 / 6R** | 8,525 | 1,598.45 | **0.19** | 44.0 | 1.34 | 296.79 | 5.39 | 54.7 | *(baseline)* |
| rung 1.25 | 8,525 | 1,491.82 | 0.17 | 47.8 | 1.34 | 226.60 | 6.58 | 51.0 | −0.83 |
| rung 1.0 | 8,525 | 1,242.11 | 0.15 | 52.2 | 1.31 | 199.50 | 6.23 | 46.8 | −1.33 |
| **rung 0.75** | 8,525 | 1,084.83 | 0.13 | 58.2 | 1.31 | 159.50 | 6.80 | 40.9 | **−1.19** |
| **rung 0.5** | 8,525 | 969.56 | 0.11 | 66.4 | 1.34 | **87.00** | **11.14** | 32.9 | −1.37 |
| rung 2.0 (looser) | 8,525 | 1,679.18 | 0.20 | 38.1 | 1.32 | 512.71 | 3.28 | 60.5 | +0.78 |
| step 0.5 | 8,525 | 1,484.20 | 0.17 | 44.0 | 1.32 | 316.79 | 4.69 | 54.7 | **−4.02** |
| target 3R | 8,525 | 1,557.45 | 0.18 | 44.0 | 1.33 | 298.04 | 5.23 | 54.7 | **−3.12** |
| **target 2R (TP = 2R)** | 8,525 | 1,352.95 | 0.16 | 44.0 | 1.29 | 319.04 | 4.24 | 54.7 | **−7.76** |
| target 12R | 8,525 | 1,604.20 | 0.19 | 44.0 | 1.34 | 296.79 | 5.41 | 54.7 | +1.21 |
| break-even at +1R | 8,525 | 1,406.89 | 0.17 | 15.7 | 1.34 | 1,085.62 | 1.30 | 48.4 | −0.56 |
| no lock (SL + 6R TP) | 8,525 | 2,076.82 | **0.24** | 24.5 | 1.33 | 1,403.77 | 1.48 | 73.5 | +0.06 |

**The only variants that clear the bar are all negative** — a 0.5 ratchet (t −4.02), a 3R target
(t −3.12) and a 2R target (t −7.76). Nothing beats the shipped exit on R/trade with significance.

### Both halves (days split at the median)

| variant | first half R/t | second half R/t |
|---|---|---|
| shipped | **+0.06** | +0.27 |
| rung 0.75 | +0.06 | +0.17 |
| rung 0.5 | +0.04 | +0.16 |
| no lock (SL + 6R TP) | **−0.12** | +0.47 |
| break-even at +1R | **−0.17** | +0.37 |

The two highest-R/t cells are carried entirely by the second half: `no lock` and `break-even` are
*negative* in the first half. That is the same instability pattern the arm score showed, and it is
why neither is adoptable despite the headline number.

### What the live book's costs do to each exit

The live book's own measured cost is **0.083R per trade** ($0.010091/trade ÷ $0.1221/R). Fees do
not depend on the exit, so they shift every variant by the same amount — they cannot change the
ranking, only whether the book is worth running:

| variant | R/t | net R/t after fees | edge multiple consumed by fees |
|---|---|---|---|
| shipped | 0.19 | **+0.10** | 0.44× |
| rung 0.75 | 0.13 | +0.04 | 0.65× |
| rung 0.5 | 0.11 | +0.03 | 0.73× |
| no lock | 0.24 | +0.16 | 0.34× |

Fees eat **over half the edge** of any low-rung exit, and less than half of the shipped exit's.
At this position size the exit with the highest R/trade is not automatically the one to run.

## Verdict

1. **The 111-row counterfactual did NOT survive the full archive.** Lowering the rung to 0.75R
   does not add R/trade — it *costs* it (0.19 → 0.13, t −1.19, not significant). Both journals are
   correct: on 111 live longs in one window the salvaged 1.0–1.5R rows paid for themselves; over
   8,525 entries on 19 days, the runners that the lower rung clips pay more. **It is a
   variance reducer, not an edge improver.**
2. **Do not cap winners lower.** `target 2R` is the single worst change tested (t **−7.76**), and a
   coarser 0.5 ratchet is also significantly worse (t −4.02). Whatever else changes, the 0.25
   ratchet and a ≥6R full exit stay.
3. **If the objective is the flattest equity curve** — which is the stated requirement — the lower
   rungs are the only thing in this lab that delivers it: rung 0.5 gives **maxDD 87R vs 297R
   (−71%)** and the best drawdown efficiency in the table (net/DD 11.14 vs 5.39), positive in both
   halves, at 58% of the shipped R/trade. That is a *trade-off family*, not a free lunch, and it is
   the one arm here worth a forward test under a DD-focused bar.
4. **No change was made.** Nothing is armed, no config row is written: this lab is a reading, and
   the shipped exit is still the best R/trade cell that clears significance.

**Cross-check:** this lab's baseline (8,525 entries, netR 1,598.45, R/t 0.19) matches the arm-score
lab's walk-forward book (8,020 entries, netR 1,434.89, R/t 0.18 — the difference is the two days
the walk-forward needs for its first refit). Two labs, same exit, same numbers.

**Checks:** `tsc -b --noEmit` clean · tests green · `bun run lab:exit` completes in 6.1 s and
writes `data/lab/exit-sweep-lab.json`.
