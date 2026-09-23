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

## Config impact

None. Lab-only. `lab:dd` command + `data/lab/dd-reduction-lab.json`.
`tsc -b --noEmit` clean; 650 tests unaffected.
