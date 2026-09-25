# DD-REDUCTION LAB — the invented breadth indicator + portfolio throttles (2026-09-23)

**Question.** "Invent a new indicator if needed just to reduce the drawdowns of our stack."

**Answer.** The invention (Universe Breadth Index) has real signal — but the
wrong sign for a naive veto. The mechanical throttles (daily stop, DD pause)
cut maxDD by 10–100× but destroy the book's profitability. Honest output:
**UBI as a side-alignment read is a forward-test candidate; the throttles are
not shippable as tested; the best DD levers remain risk-per-trade + the
existing circuit breaker.**

## Run

```
bun run lab:dd        # src/lib/run-dd-reduction-lab.ts
```

Base: shared harness, L1 09-05 → 09-22, 32 pairs, 20,124 base entries,
shipped rlock exit. Base book: net +4,787.85R, R/t 0.24, WR 45.6%, PF 1.44,
maxDD 1,284R (17 days — the DD scale of a 20k-entry replay, not of the live
$10 book).

## ARM A — the invented indicator: Universe Breadth Index (UBI)

UBI(t) = (#{pairs with 15m EMA50 rising over the last 4h} − #{falling}) / n —
one number for whole-universe trend health, from the cache already on disk,
no new fetches.

| UBI at entry | n | R/t | WR | PF |
|---|---|---|---|---|
| ≤ −0.5 (broad down) | 4,307 | +0.14 | 41.6% | 1.23 |
| −0.5..−0.2 | 3,608 | +0.22 | 44.3% | 1.39 |
| −0.2..+0.2 (chop) | 3,861 | +0.07 | 39.1% | 1.11 |
| +0.2..+0.5 | 1,862 | −0.02 | 36.3% | 0.98 |
| ≥ +0.5 (broad up) | 6,486 | **+0.49** | **55.4%** | **2.13** |

**The book makes its money in broad-up tape (PF 2.13) and bleeds in the
middle.** The chop band (+0.2..−0.2... wait, the mild-breadth band) is the
worst. And the side-split is the clean signal of the session:

- **LONG** with UBI < −0.2: **−0.09 R/t** (n=1,989) — longs into falling
  universe are the poison. LONG with UBI ≥ +0.2: +0.48.
- **SHORT** with UBI < −0.2: **+0.26** (n=5,926) — shorts in broad-down tape
  are the book's bread and butter. SHORT with UBI ≥ +0.2: +0.01.

So the invented indicator's value is **side-alignment**: the winning rule
would be "longs only when the universe agrees (UBI ≥ 0), shorts only when it
disagrees" — a *mirror* of the naive "block everything when breadth is
negative" idea.

**But the veto arms failed their bar** (paired-t 0.84–1.36, all < 2.5):
- UBI<−0.2 long-only: deletes 1,989 entries at −0.09 R/t (kept maxDD 1,198
  vs 1,284 — barely moves).
- UBI<−0.5 both-sides: deletes 4,307 at +0.14 — deletes shorts' income.
- The DD *did* halve under the −0.5 both-sides veto (517 vs 1,284) but at the
  cost of 27% of entries and a t that fails the bar.

Verdict: **directionally real, not significant, and the naive veto is the
wrong cut.** The promising arm (long-side alignment) needs a forward test
under the pre-committed bar — a `ubi` shadow tag on both books is the cheap
way to accumulate it (same machinery as the h4 tags).

## ARM B — daily soft stop: the side-effect disqualifies it

| arm | kept | blocked | net R | R/t | maxDD |
|---|---|---|---|---|---|
| stop −6R/day | 6,728 | 13,396 | 5,096 | **0.76** | **40** |
| stop −10R/day | 7,337 | 12,787 | 5,062 | 0.69 | 80 |

R/t 0.24 → 0.76 and maxDD 1,284 → 40 looks like a miracle. **It is an
artifact**: the simulation refuses entries for the REST OF THE DAY after the
threshold trips, so the "kept" book only trades on days that never went bad —
it deletes the days, not the losses. The paired-t is NEGATIVE (−2.83 / −3.03)
because the surviving days are unrepresentative. In live trading the book
would simply miss the next morning's recovery entries. **Not shippable as a
20k-entry replay verdict; the real answer needs the live book's actual daily
loss distribution.** The live circuit breaker (3 straight losses → 12h) is
already the honest version of this idea, and it's armed.

## ARM C — DD throttle: max DD 12R, book crippled

Pausing new entries at 12R off peak cut maxDD to exactly 12R — and kept only
804 of 20,124 entries (the book spends 96% of the replay paused). Net 495R
over 17 days instead of 4,788. This is the mathematical proof of the
trade-off: **a hard DD cap converts drawdown into opportunity cost**. At the
live book's scale (risk 1.5%, 12R ≈ 18% of equity ≈ exactly the $2 drop the
user asked about), the honest version is: the DD throttle doesn't exist as a
free lunch; you choose between shallower equity and fewer trades.

## The option menu this leaves (ranked)

1. **UBI shadow tag** (long-side alignment read) — write-only, zero risk,
   forward test under the standing promotion bar. The one invention with
   live evidence behind it.
2. **Risk-per-trade** — the only lever that directly bounds dollar DD.
   1.5% → 1.0% turns a 12R month into ~12% equity instead of ~18%.
3. **Keep the circuit breaker as the daily stop** — it already implements
   the "stop digging" idea with a measured trigger.
4. **Don't ship** the daily soft stop or DD throttle as replayed — their
   replay gains are artifacts of deleting days, not skill.

## Re-run 2026-09-25 — same verdicts on 50% more entries

The two fences that held every lab on a frozen window were fixed the same day (see
L1_ARCHIVE_FENCE_JOURNAL.md), so this lab was re-run: 42,720 bars and **30,168 base entries**
instead of 20,124, over L1 2026-09-05 07:52 → 09-25 02:45 (19.8 d). Base book: net **+6,178.34R**,
R/t **0.20**, WR 44.5%, PF 1.37, maxDD 1,284.02R.

**ARM A (UBI) — the shape is identical, the bar is still not cleared.**

| UBI at entry | n | R/t | WR | PF |
|---|---|---|---|---|
| ≤ −0.5 (broad down) | 5,423 | +0.02 | 37.8% | 1.03 |
| −0.5..−0.2 | 3,789 | +0.21 | 44.2% | 1.38 |
| −0.2..+0.2 (chop) | 5,968 | +0.05 | 38.8% | 1.09 |
| +0.2..+0.5 | 3,111 | +0.04 | 38.8% | 1.07 |
| ≥ +0.5 (broad up) | 11,877 | **+0.41** | **52.1%** | **1.88** |

The money is still made in broad-up tape. Side-split, again: **LONG with UBI < −0.2 → 0.00 R/t**
(n=2,307) against 0.44 for UBI ≥ +0.2 (n=11,501); **SHORT with UBI < −0.2 → 0.13** (n=6,905)
against −0.03 for UBI ≥ +0.2 (n=3,487). And the veto arms fail their bar again, exactly where
they failed before:

| arm | kept | deleted | deleted R/t | t | maxDD (base 1,284.02) |
|---|---|---|---|---|---|
| veto UBI < −0.2 (both sides) | 20,956 | 9,212 | 0.10 | 0.59 | 683.05 |
| veto UBI < −0.5 (both sides) | 24,745 | 5,423 | 0.02 | 1.59 | **517.52** |
| veto UBI < −0.2 (long only) | 27,861 | 2,307 | 0.00 | 0.96 | 959.52 |
| veto UBI < −0.5 (long only) | 29,179 | 989 | −0.05 | 0.66 | 1,198.27 |

So the one arm that halves maxDD (517 vs 1,284) is still the one whose paired-t (1.59) misses the
bar, and the long-side alignment read that looks cleanest in the buckets still needs the forward
test it was left to. **Nothing to promote.**

**ARM B — still an artifact.** stop −6R/day: kept 8,625, blocked 21,543, R/t 0.63, maxDD 105.67,
paired-t **−3.31**. stop −10R/day: R/t 0.58, maxDD 121.42, t **−3.77**. The negative t is the
tell: the arm deletes days, not losses. Not shippable, unchanged.

**ARM C — still a trade-off, not a lever.** pause ≥ 12R off peak: kept 804 of 30,168 entries,
maxDD exactly 12.00R, net 494.76R instead of 6,178.34R. Appending three days to the window left
ARM C's maxDD identical to the 17-day run, which is what a *hard* cap does — it truncates the
same peak-to-trough at the same place rather than removing the losses that created it.

## Config impact

None. Lab-only. `lab:dd` command + `data/lab/dd-reduction-lab.json`.
`tsc -b --noEmit` clean; 650 tests unaffected.
